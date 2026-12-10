"""共用文件引擎（宿主机调研区 + 容器实验区共享同一实现）。

为什么共用：两个工作区在**宿主机视角**下都是普通目录（容器实验区只是把
``experiments/{exp_id}/workspace`` 挂进容器），所以文件读写、路径校验、
Git 快照、grep/find 完全可以是同一份代码，避免两套实现漂移。

安全模型（每个入口都过一遍）：
1. 拒绝绝对路径与 ``..`` 段（含 Windows 盘符）；
2. ``ensure_within()`` 用 ``os.path.realpath`` 判断最终落点，
   软链接指向工作区外部会被拦下；
3. ``apply_patch`` 的 ``search_block`` 必须**唯一命中**，命中多处直接拒绝，
   命中 0 处返回附近上下文，避免 Agent 把补丁打到错误的同名片段上。

自动快照：写入成功后（可关闭）在**工作区内部**做局部 ``git init``（
``.git`` 位于工作区根），并显式设置局部 ``user.name`` / ``user.email``，
不依赖宿主机全局 git 配置；宿主机没有 ``git`` 时优雅降级为
``commit_sha=None`` + 一条 WARNING 日志，绝不因为快照失败而让写入失败。
"""

from __future__ import annotations

import difflib
import fnmatch
import logging
import os
import re
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Iterable, Sequence

from ..core.paths import PathEscapesRootError, ensure_within, is_within, realpath
from .base import (
    AGENT_META_SUBDIR,
    ApplyPatchResult,
    BinaryFileError,
    FileTooLargeError,
    FindEntry,
    FindResult,
    GitSnapshotError,
    GrepMatch,
    GrepResult,
    PatchAmbiguousError,
    PatchConflictError,
    PathNotAllowedError,
    RollbackResult,
    ViewFileResult,
    WorkspaceError,
    WorkspaceFileNotFoundError,
    WORKSPACE_MOUNT,
)

logger = logging.getLogger("app.workspace.file_engine")

#: 单次 ``view_file`` 允许读取的最大文件字节数（更大请改用 grep/find）
DEFAULT_MAX_VIEW_BYTES = 8 * 1024 * 1024
#: 单次 ``apply_patch`` 允许编辑的最大文件字节数
DEFAULT_MAX_PATCH_BYTES = 32 * 1024 * 1024
#: 二进制嗅探窗口
BINARY_SNIFF_BYTES = 8192
#: 默认回显行数
DEFAULT_VIEW_LINES = 200
#: 附近上下文行数（0 命中时的自愈提示）
CONTEXT_LINES = 5
#: grep 时始终忽略的目录（含 Agent 私有目录）
EXCLUDED_DIRS = frozenset({".git", "__pycache__", ".agent_meta", ".home", ".cache", ".mypy_cache",
                           ".pytest_cache", ".ruff_cache", ".ipynb_checkpoints", "node_modules"})
#: grep/find 遍历时忽略的单文件大小上限（超过按二进制/大文件跳过）
GREP_MAX_FILE_BYTES = 4 * 1024 * 1024

GIT_USER_NAME = "ScientistTwo Agent"
GIT_USER_EMAIL = "agent@scientist-two.local"
DEFAULT_GITIGNORE = """\
# 由 ScientistTwo FileEngine 自动生成的局部 .gitignore（避免快照把缓存吞进仓库）
.agent_meta/
.home/
.cache/
__pycache__/
*.pyc
.pytest_cache/
"""
COMMIT_SHA_PATTERN = re.compile(r"^[0-9a-f]{7,40}$")


# ---------------------------------------------------------------------------
# 逻辑路径工具
# ---------------------------------------------------------------------------
def to_relative_path(raw: str | os.PathLike[str] | None) -> str:
    """把 ``/workspace/a/b`` 之类逻辑路径规范成工作区内的 POSIX 相对路径。

    只做字符串规范化，**不做**安全判断（安全判断由 :meth:`FileEngine.resolve` 负责）。
    """
    text = "" if raw is None else str(raw)
    text = text.strip().replace("\\", "/")
    if text.startswith(WORKSPACE_MOUNT + "/"):
        text = text[len(WORKSPACE_MOUNT) + 1 :]
    elif text == WORKSPACE_MOUNT:
        text = ""
    while text.startswith("./"):
        text = text[2:]
    return text.strip("/")


def looks_like_absolute(raw: str) -> bool:
    """判断是否为绝对路径（同时识别 POSIX ``/`` 与 Windows 盘符/UNC）。"""
    text = (raw or "").strip().replace("\\", "/")
    if text.startswith("/"):
        return True
    if re.match(r"^[A-Za-z]:/", text):
        return True
    return text.startswith("//")


# ---------------------------------------------------------------------------
# 文件引擎
# ---------------------------------------------------------------------------
class FileEngine:
    """一个宿主机目录（工作区根）上的文件操作门面。"""

    def __init__(
        self,
        root: str | Path,
        *,
        auto_snapshot: bool = True,
        max_view_bytes: int = DEFAULT_MAX_VIEW_BYTES,
        max_patch_bytes: int = DEFAULT_MAX_PATCH_BYTES,
        snapshot_label: str = "workspace",
    ) -> None:
        self.root = Path(realpath(root))
        self.auto_snapshot = bool(auto_snapshot)
        self.max_view_bytes = int(max_view_bytes)
        self.max_patch_bytes = int(max_patch_bytes)
        self.snapshot_label = snapshot_label
        self._git_lock = threading.Lock()
        self._git_ready = False
        self._git_checked = False
        self.snapshot_count = 0

    # ------------------------------------------------------------------ 路径
    def resolve(
        self,
        rel_path: str | os.PathLike[str] | None,
        *,
        must_exist: bool = True,
        allow_root: bool = False,
    ) -> Path:
        """把逻辑相对路径解析成工作区内的真实宿主机路径（含穿越拦截）。"""
        raw = "" if rel_path is None else str(rel_path)
        if "\x00" in raw:
            raise PathNotAllowedError("路径包含 NUL 字节，拒绝访问")
        if looks_like_absolute(raw) and not raw.strip().replace("\\", "/").startswith(
            WORKSPACE_MOUNT
        ):
            raise PathNotAllowedError(f"只接受工作区内的相对路径: {raw!r}")
        relative = to_relative_path(raw)
        parts = [part for part in relative.split("/") if part not in ("", ".")]
        if any(part == ".." for part in parts):
            raise PathNotAllowedError(f"路径包含 '..' 段，拒绝访问: {raw!r}")
        target = self.root.joinpath(*parts) if parts else self.root
        if not parts and not allow_root:
            raise PathNotAllowedError("rel_path 不能为空")
        try:
            resolved = ensure_within(target, self.root, label=f"{self.snapshot_label} path")
        except PathEscapesRootError as exc:
            raise PathNotAllowedError(str(exc)) from exc
        if must_exist and not resolved.exists():
            raise WorkspaceFileNotFoundError(f"工作区内不存在该路径: {relative or '.'}")
        return resolved

    def relative(self, path: Path) -> str:
        return path.relative_to(self.root).as_posix()

    def ensure_root(self) -> Path:
        self.root.mkdir(parents=True, exist_ok=True)
        return self.root

    # ------------------------------------------------------------------ 读取
    def view_file(
        self,
        rel_path: str,
        start_line: int = 1,
        end_line: int = DEFAULT_VIEW_LINES,
    ) -> ViewFileResult:
        """分页读取文本，返回带行号内容、总行数与 ``truncated`` 标记。"""
        target = self.resolve(rel_path, must_exist=True)
        if target.is_dir():
            raise WorkspaceError(f"目标是目录，无法 view_file: {rel_path}")
        size = target.stat().st_size
        if size > self.max_view_bytes:
            raise FileTooLargeError(
                f"文件过大（{size} 字节 > 上限 {self.max_view_bytes}），"
                f"请改用 grep_search / find_files 定位，或分段查看: {rel_path}"
            )
        raw = target.read_bytes()
        if b"\x00" in raw[:BINARY_SNIFF_BYTES]:
            raise BinaryFileError(f"拒绝读取二进制文件: {rel_path}")
        text = raw.decode("utf-8", errors="replace")
        lines = text.splitlines()
        total_lines = len(lines)

        start = max(1, int(start_line or 1))
        end = int(end_line or DEFAULT_VIEW_LINES)
        if end < start:
            raise WorkspaceError(f"end_line({end}) 不能小于 start_line({start})")
        end = min(end, total_lines) if total_lines else 0
        window = lines[start - 1 : end] if total_lines and end >= start else []
        content = "\n".join(
            f"{number:>6}\t{line}"
            for number, line in enumerate(window, start=start if window else start)
        )
        return ViewFileResult(
            path=self.relative(target),
            start_line=start if window else start,
            end_line=end if window else start - 1,
            total_lines=total_lines,
            truncated=bool(total_lines and end < total_lines),
            size_bytes=size,
            content=content,
        )

    # ------------------------------------------------------------------ 写入
    def apply_patch(
        self,
        rel_path: str,
        search_block: str,
        replace_block: str,
        *,
        create_if_missing: bool = False,
    ) -> ApplyPatchResult:
        """``search_block`` → ``replace_block`` 的补丁写入。

        规则：
        * ``create_if_missing=True`` + 文件不存在 + ``search_block == ""`` → 新建文件；
        * 已有文件：先做精确子串匹配，未命中再退化为「忽略行尾空白」的模糊行匹配；
        * 命中 > 1 处 → :class:`PatchAmbiguousError`（附全部命中行号）；
        * 命中 0 处 → :class:`PatchConflictError`（附附近上下文）。
        """
        search_block = "" if search_block is None else str(search_block)
        replace_block = "" if replace_block is None else str(replace_block)
        target = self.resolve(rel_path, must_exist=False)
        created = False

        if not target.exists():
            if not (create_if_missing and search_block == ""):
                raise WorkspaceFileNotFoundError(
                    f"文件不存在: {rel_path}；如需新建请传 create_if_missing=true 且 search_block 为空"
                )
            before_text = ""
            new_text = replace_block
            created = True
        else:
            if target.is_dir():
                raise WorkspaceError(f"目标是目录，无法 apply_patch: {rel_path}")
            size = target.stat().st_size
            if size > self.max_patch_bytes:
                raise FileTooLargeError(
                    f"文件过大（{size} 字节 > 上限 {self.max_patch_bytes}），拒绝直接编辑: {rel_path}"
                )
            raw = target.read_bytes()
            if b"\x00" in raw[:BINARY_SNIFF_BYTES]:
                raise BinaryFileError(f"拒绝编辑二进制文件: {rel_path}")
            before_text = raw.decode("utf-8", errors="replace")
            if search_block == "":
                raise PatchConflictError(
                    f"编辑已有文件（{rel_path}）时 search_block 不能为空；"
                    "如需整体重写请显式提供可唯一命中的 search_block",
                )
            new_text = self._replace_once(before_text, search_block, replace_block, rel_path)

        # 落盘（新建时自动建父目录）
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            resolved_parent = ensure_within(target.parent, self.root, label="patch parent")
        except PathEscapesRootError as exc:  # pragma: no cover - resolve 已拦过
            raise PathNotAllowedError(str(exc)) from exc
        _ = resolved_parent
        with target.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(new_text)

        diff = self._unified_diff(before_text, new_text, self.relative(target))
        commit_sha, skipped = self._snapshot(
            f"patch: {self.relative(target)}" + (" (create)" if created else "")
        )
        return ApplyPatchResult(
            path=self.relative(target),
            created=created,
            diff=diff,
            lines_before=len(before_text.splitlines()),
            lines_after=len(new_text.splitlines()),
            commit_sha=commit_sha,
            snapshot_skipped_reason=skipped,
        )

    # -------------------------------------------------------------- 补丁内部
    def _replace_once(
        self, content: str, search_block: str, replace_block: str, rel_path: str
    ) -> str:
        positions = _find_all_positions(content, search_block)
        if len(positions) == 1:
            pos = positions[0]
            return content[:pos] + replace_block + content[pos + len(search_block) :]
        if len(positions) > 1:
            lines = [_line_number_at(content, pos) for pos in positions]
            raise PatchAmbiguousError(
                f"search_block 在 {rel_path} 命中 {len(positions)} 处（行号 {lines}），"
                "拒绝歧义修改；请提供更长/更唯一的上下文",
                candidate_lines=lines,
            )
        # 精确匹配 0 处 → 忽略行尾空白的模糊行匹配
        content_lines = content.split("\n")
        search_lines = _split_block(search_block)
        fuzzy_hits = _fuzzy_locate(content_lines, search_lines)
        if len(fuzzy_hits) == 1:
            start = fuzzy_hits[0]
            replace_lines = _split_block(replace_block)
            rebuilt = (
                content_lines[:start] + replace_lines + content_lines[start + len(search_lines) :]
            )
            result = "\n".join(rebuilt)
            if content.endswith("\n") and not result.endswith("\n"):
                result += "\n"
            return result
        if len(fuzzy_hits) > 1:
            lines = [hit + 1 for hit in fuzzy_hits]
            raise PatchAmbiguousError(
                f"search_block 在 {rel_path} 忽略行尾空白后仍命中 {len(fuzzy_hits)} 处（行号 {lines}），"
                "拒绝歧义修改",
                candidate_lines=lines,
            )
        context, nearby = self._context_hint(content_lines, search_lines)
        raise PatchConflictError(
            f"search_block 在 {rel_path} 未命中（精确与模糊匹配均为 0）；"
            f"请核对缩进/内容。附近上下文（行 {nearby} 起）:\n{context}",
            context=context,
            nearby_line=nearby,
        )

    @staticmethod
    def _context_hint(
        content_lines: Sequence[str], search_lines: Sequence[str], *, limit: int = 10
    ) -> tuple[str, int]:
        """在文件里找最像 ``search_block`` 首行的位置，返回上下文与起始行号。"""
        anchor = ""
        for line in search_lines:
            if line.strip():
                anchor = line.strip()
                break
        index = 0
        if anchor:
            for i, line in enumerate(content_lines):
                if anchor in line:
                    index = i
                    break
        start = max(0, index - CONTEXT_LINES)
        end = min(len(content_lines), index + CONTEXT_LINES + 1)
        context = "\n".join(
            f"{number:>6}\t{line}" for number, line in enumerate(content_lines[start:end], start + 1)
        )
        if not context:
            context = "\n".join(
                f"{number:>6}\t{line}"
                for number, line in enumerate(content_lines[:limit], start=1)
            )
        return (context or "(文件为空)", start + 1)

    @staticmethod
    def _unified_diff(before: str, after: str, rel_path: str) -> str:
        before_lines = before.splitlines(keepends=True)
        after_lines = after.splitlines(keepends=True)
        diff_lines = list(
            difflib.unified_diff(
                before_lines,
                after_lines,
                fromfile=f"a/{rel_path}" if before_lines else "/dev/null",
                tofile=f"b/{rel_path}",
                lineterm="\n",
                n=3,
            )
        )
        return "".join(diff_lines)

    # ------------------------------------------------------------------ Git
    def _git_available(self) -> bool:
        if not self._git_checked:
            self._git_checked = True
            self._git_binary = shutil.which("git")
        return bool(getattr(self, "_git_binary", None))

    def _git(
        self, *args: str, timeout: float = 30.0
    ) -> subprocess.CompletedProcess[str]:
        binary = getattr(self, "_git_binary", None) or "git"
        env = dict(os.environ)
        env.update(
            {
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_TERMINAL_PROMPT": "0",
                "GIT_AUTHOR_NAME": GIT_USER_NAME,
                "GIT_AUTHOR_EMAIL": GIT_USER_EMAIL,
                "GIT_COMMITTER_NAME": GIT_USER_NAME,
                "GIT_COMMITTER_EMAIL": GIT_USER_EMAIL,
            }
        )
        return subprocess.run(  # noqa: S603 - 参数列表固定，无 shell
            [binary, "-C", str(self.root), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            env=env,
            check=False,
        )

    def _ensure_git_repo(self) -> bool:
        """在工作区根做局部 ``git init`` 并设置局部身份（不依赖全局配置）。"""
        with self._git_lock:
            if self._git_ready:
                return True
            self.ensure_root()
            if not (self.root / ".git").exists():
                init = self._git("init", "-q")
                if init.returncode != 0:
                    logger.warning(
                        "工作区 git init 失败（%s）: %s", self.root, (init.stderr or "").strip()
                    )
                    return False
            for key, value in (
                ("user.name", GIT_USER_NAME),
                ("user.email", GIT_USER_EMAIL),
                ("commit.gpgsign", "false"),
            ):
                self._git("config", key, value)
            gitignore = self.root / ".gitignore"
            if not gitignore.exists():
                try:
                    gitignore.write_text(DEFAULT_GITIGNORE, encoding="utf-8")
                except OSError:  # pragma: no cover - 只读工作区
                    logger.debug("无法写入 .gitignore: %s", gitignore)
            self._git_ready = True
            return True

    def _snapshot(self, message: str) -> tuple[str | None, str | None]:
        """执行一次自动快照，返回 ``(commit_sha, 跳过原因)``。"""
        if not self.auto_snapshot:
            return None, "auto_snapshot_disabled"
        if not self._git_available():
            logger.warning("宿主机未安装 git，跳过自动快照（写入已成功）: %s", message)
            return None, "git_not_installed"
        try:
            if not self._ensure_git_repo():
                return None, "git_init_failed"
            added = self._git("add", "-A")
            if added.returncode != 0:
                logger.warning("git add 失败（跳过快照）: %s", (added.stderr or "").strip())
                return None, "git_add_failed"
            committed = self._git("commit", "-q", "-m", message)
            if committed.returncode != 0:
                stderr = (committed.stderr or "").strip()
                if "nothing to commit" not in stderr and "nothing added" not in stderr:
                    logger.warning("git commit 失败（返回 HEAD）: %s", stderr)
            head = self._git("rev-parse", "HEAD")
            sha = (head.stdout or "").strip() if head.returncode == 0 else ""
            if not sha:
                return None, "git_head_missing"
            self.snapshot_count += 1
            return sha, None
        except (OSError, subprocess.SubprocessError) as exc:  # pragma: no cover - 环境异常
            logger.warning("自动快照异常（写入已成功）: %s", exc)
            return None, f"git_error: {exc}"

    def rollback_to_commit(
        self, commit_sha: str, *, remove_untracked: bool = True
    ) -> RollbackResult:
        """把工作区硬回滚到某个快照 commit（可选清理未跟踪文件）。"""
        sha = (commit_sha or "").strip().lower()
        if not COMMIT_SHA_PATTERN.match(sha):
            raise GitSnapshotError(f"非法的 commit sha: {commit_sha!r}（要求 7-40 位十六进制）")
        if not self._git_available():
            raise GitSnapshotError("宿主机未安装 git，无法回滚")
        if not self._ensure_git_repo():
            raise GitSnapshotError(f"工作区不是 git 仓库且初始化失败: {self.root}")
        exists = self._git("cat-file", "-e", f"{sha}^{{commit}}")
        if exists.returncode != 0:
            raise GitSnapshotError(f"工作区中不存在该 commit: {sha}")
        reset = self._git("reset", "--hard", sha)
        if reset.returncode != 0:
            raise GitSnapshotError(f"git reset --hard 失败: {(reset.stderr or '').strip()}")
        output = (reset.stdout or "").strip()
        removed = False
        if remove_untracked:
            clean = self._git("clean", "-fdq")
            removed = clean.returncode == 0
            if clean.stdout:
                output = f"{output}\n{clean.stdout.strip()}".strip()
        head = self._git("rev-parse", "HEAD")
        return RollbackResult(
            commit_sha=sha,
            head_sha=(head.stdout or "").strip() or None,
            removed_untracked=removed,
            output=output,
        )

    # ------------------------------------------------------------------ 搜索
    def grep_search(
        self, pattern: str, rel_dir: str = ".", max_results: int = 50
    ) -> GrepResult:
        """内容搜索：优先 ``rg``，缺失时降级为纯 Python 正则遍历。"""
        if not pattern:
            raise WorkspaceError("grep pattern 不能为空")
        try:
            compiled = re.compile(pattern)
        except re.error as exc:
            raise WorkspaceError(f"非法的正则 pattern: {exc}") from exc
        base = self.resolve(rel_dir or ".", must_exist=True, allow_root=True)
        if not base.is_dir():
            base = base.parent
        max_results = max(1, int(max_results))

        rg = shutil.which("rg")
        if rg:
            matches, truncated = self._grep_with_rg(rg, pattern, base, max_results)
            if matches is not None:
                return GrepResult(
                    pattern=pattern,
                    root=self.relative(base) if base != self.root else ".",
                    engine="rg",
                    matches=matches[:max_results],
                    truncated=truncated,
                )
        matches = self._grep_with_python(compiled, base, max_results)
        return GrepResult(
            pattern=pattern,
            root=self.relative(base) if base != self.root else ".",
            engine="python",
            matches=matches[:max_results],
            truncated=len(matches) > max_results,
        )

    def _grep_with_rg(
        self, rg: str, pattern: str, base: Path, max_results: int
    ) -> tuple[list[GrepMatch] | None, bool]:
        args = [
            rg,
            "--line-number",
            "--no-heading",
            "--color",
            "never",
            "--with-filename",
            "--max-filesize",
            f"{GREP_MAX_FILE_BYTES}",
            "--max-count",
            str(max_results + 1),
        ]
        for name in sorted(EXCLUDED_DIRS):
            args.extend(["--glob", f"!{name}"])
        args.extend(["--", pattern, str(base)])
        try:
            completed = subprocess.run(  # noqa: S603 - 参数列表固定，无 shell
                args,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=60,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:  # pragma: no cover - rg 异常
            logger.warning("rg 调用失败，降级为纯 Python 搜索: %s", exc)
            return None, False
        if completed.returncode not in (0, 1):
            logger.warning("rg 返回 %s，降级为纯 Python 搜索", completed.returncode)
            return None, False
        matches: list[GrepMatch] = []
        for line in (completed.stdout or "").splitlines():
            parts = line.split(":", 2)
            if len(parts) != 3 or not parts[1].isdigit():
                continue
            file_path = Path(parts[0])
            try:
                rel = self.relative(Path(realpath(file_path)))
            except ValueError:
                rel = self.relative(file_path.absolute()) if is_within(file_path, self.root) else parts[0]
            matches.append(
                GrepMatch(path=rel, line_number=int(parts[1]), text=parts[2][:1000])
            )
            if len(matches) > max_results:
                break
        return matches[: max_results + 1], len(matches) > max_results

    def _grep_with_python(
        self, compiled: re.Pattern[str], base: Path, max_results: int
    ) -> list[GrepMatch]:
        matches: list[GrepMatch] = []
        for path in self._walk_files(base):
            try:
                if path.stat().st_size > GREP_MAX_FILE_BYTES:
                    continue
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            if "\x00" in text[:BINARY_SNIFF_BYTES]:
                continue
            for number, line in enumerate(text.splitlines(), start=1):
                if compiled.search(line):
                    matches.append(
                        GrepMatch(
                            path=self.relative(path), line_number=number, text=line[:1000]
                        )
                    )
                    if len(matches) > max_results:
                        return matches
        return matches

    def find_files(
        self, glob_pattern: str = "*", rel_dir: str = ".", max_results: int = 200
    ) -> FindResult:
        """按 glob 列举文件（返回相对路径与字节大小）。"""
        pattern = (glob_pattern or "*").strip() or "*"
        if looks_like_absolute(pattern) or ".." in Path(pattern).parts:
            raise PathNotAllowedError(f"非法的 glob pattern: {glob_pattern!r}")
        base = self.resolve(rel_dir or ".", must_exist=True, allow_root=True)
        if not base.is_dir():
            raise WorkspaceError(f"rel_dir 不是目录: {rel_dir}")
        max_results = max(1, int(max_results))
        name_only = "/" not in pattern.replace("\\", "/")
        entries: list[FindEntry] = []
        truncated = False
        for path in self._walk_files(base):
            rel = self.relative(path)
            candidate = path.name if name_only else rel
            if not fnmatch.fnmatch(candidate, pattern):
                continue
            try:
                size = path.stat().st_size
            except OSError:  # pragma: no cover - 竞态删除
                continue
            entries.append(FindEntry(path=rel, size_bytes=size))
            if len(entries) >= max_results:
                truncated = True
                break
        entries.sort(key=lambda item: item.path)
        return FindResult(
            pattern=pattern,
            root=self.relative(base) if base != self.root else ".",
            entries=entries,
            truncated=truncated,
        )

    def _walk_files(self, base: Path) -> Iterable[Path]:
        """遍历 ``base`` 下的文件，跳过 :data:`EXCLUDED_DIRS`。"""
        for current, dirnames, filenames in os.walk(base, followlinks=False):
            dirnames[:] = sorted(
                name
                for name in dirnames
                if name not in EXCLUDED_DIRS and not name.startswith(".git")
            )
            for filename in sorted(filenames):
                path = Path(current) / filename
                if path.is_symlink() and not is_within(path, self.root):
                    # 软链指向工作区外：默认不跟随
                    continue
                yield path

    # ------------------------------------------------------------------ 其它
    def exists(self, rel_path: str) -> bool:
        try:
            return self.resolve(rel_path, must_exist=False).exists()
        except PathNotAllowedError:
            return False

    def meta_dir(self) -> Path:
        """Agent 元数据目录（工作区内的 ``.agent_meta``，与容器内路径同源）。"""
        path = self.root / AGENT_META_SUBDIR
        path.mkdir(parents=True, exist_ok=True)
        return path


# ---------------------------------------------------------------------------
# 纯函数工具（供补丁与测试复用）
# ---------------------------------------------------------------------------
def _find_all_positions(content: str, needle: str) -> list[int]:
    positions: list[int] = []
    if not needle:
        return positions
    start = 0
    while True:
        index = content.find(needle, start)
        if index < 0:
            return positions
        positions.append(index)
        start = index + 1


def _line_number_at(content: str, position: int) -> int:
    return content.count("\n", 0, position) + 1


def _split_block(block: str) -> list[str]:
    """把多行块拆成行列表，去掉结尾换行产生的伪空行。"""
    if block == "":
        return []
    lines = block.split("\n")
    if lines and lines[-1] == "":
        lines = lines[:-1]
    return lines


def _fuzzy_locate(content_lines: Sequence[str], search_lines: Sequence[str]) -> list[int]:
    """忽略行尾空白的模糊行匹配，返回所有 0 基起始下标。"""
    needle = [line.rstrip() for line in search_lines]
    if not needle:
        return []
    haystack = [line.rstrip() for line in content_lines]
    span = len(needle)
    hits: list[int] = []
    for index in range(0, len(haystack) - span + 1):
        if haystack[index : index + span] == needle:
            hits.append(index)
    return hits


__all__ = [
    "BINARY_SNIFF_BYTES",
    "COMMIT_SHA_PATTERN",
    "DEFAULT_MAX_PATCH_BYTES",
    "DEFAULT_MAX_VIEW_BYTES",
    "DEFAULT_VIEW_LINES",
    "EXCLUDED_DIRS",
    "FileEngine",
    "looks_like_absolute",
    "to_relative_path",
]
