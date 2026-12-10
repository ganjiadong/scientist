"""宿主机调研区适配器：根目录锁死在 ``{project_root}/research/``。

安全硬约束：**禁用自由 Shell**。调研区只允许通过文件工具读写资料
（``view_file`` / ``apply_patch`` / ``grep_search`` / ``find_files`` /
``rollback_to_commit``），任何 ``run_command`` 调用立刻抛
``PermissionError("Host research workspace does not allow arbitrary shell
execution")``，绝不允许 Agent 在宿主机上执行任意命令。

文件能力复用 :class:`~backend.app.workspace.file_engine.FileEngine`，
因此路径穿越拦截、唯一命中补丁、Git 快照等行为与容器实验区**完全一致**。
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path

from ..core.paths import PathEscapesRootError, ensure_within, realpath
from ..services.workspace import RESEARCH_DIRNAME
from .base import (
    ADAPTER_HOST_RESEARCH,
    AdapterInfo,
    ApplyPatchResult,
    CommandRejectedError,
    CommandResult,
    FindResult,
    GrepResult,
    PathNotAllowedError,
    RollbackResult,
    ViewFileResult,
    WorkspaceAdapter,
)
from .file_engine import FileEngine

logger = logging.getLogger("app.workspace.host_research")

#: 宿主机调研区拒绝 Shell 的固定错误文案（契约字符串，勿随意改动）
SHELL_FORBIDDEN_MESSAGE = "Host research workspace does not allow arbitrary shell execution"


class HostResearchAdapter(WorkspaceAdapter):
    """``research/`` 目录的只读友好型适配器（可写文件、不可执行命令）。"""

    kind = ADAPTER_HOST_RESEARCH

    def __init__(
        self,
        project_root: str | Path,
        *,
        auto_snapshot: bool = True,
        project_id: str | None = None,
        research_subdir: str = RESEARCH_DIRNAME,
    ) -> None:
        root = Path(realpath(project_root))
        research_root = root / research_subdir
        try:
            resolved = ensure_within(research_root, root, label="research root")
        except PathEscapesRootError as exc:  # pragma: no cover - 目录名固定
            raise PathNotAllowedError(str(exc)) from exc
        resolved.mkdir(parents=True, exist_ok=True)
        super().__init__(resolved, auto_snapshot=auto_snapshot)
        self.project_root = root
        self.project_id = project_id
        self.engine = FileEngine(
            resolved,
            auto_snapshot=auto_snapshot,
            snapshot_label="research",
        )

    # ------------------------------------------------------------------ 元信息
    def allow_shell(self) -> bool:
        return False

    async def info(self) -> AdapterInfo:
        return AdapterInfo(
            kind=self.kind,
            root=str(self.root),
            allow_shell=False,
            extra={
                "project_id": self.project_id,
                "auto_snapshot": self.auto_snapshot,
                "enforced": "read/write files only, no shell",
            },
        )

    # ------------------------------------------------------------------ 文件
    async def view_file(
        self, rel_path: str, start_line: int = 1, end_line: int = 200
    ) -> ViewFileResult:
        return await asyncio.to_thread(self.engine.view_file, rel_path, start_line, end_line)

    async def apply_patch(
        self,
        rel_path: str,
        search_block: str,
        replace_block: str,
        *,
        create_if_missing: bool = False,
    ) -> ApplyPatchResult:
        return await asyncio.to_thread(
            self.engine.apply_patch,
            rel_path,
            search_block,
            replace_block,
            create_if_missing=create_if_missing,
        )

    async def grep_search(
        self, pattern: str, rel_dir: str = ".", max_results: int = 50
    ) -> GrepResult:
        return await asyncio.to_thread(self.engine.grep_search, pattern, rel_dir, max_results)

    async def find_files(
        self, glob_pattern: str = "*", rel_dir: str = ".", max_results: int = 200
    ) -> FindResult:
        return await asyncio.to_thread(self.engine.find_files, glob_pattern, rel_dir, max_results)

    async def rollback_to_commit(
        self, commit_sha: str, *, remove_untracked: bool = True
    ) -> RollbackResult:
        return await asyncio.to_thread(
            self.engine.rollback_to_commit, commit_sha, remove_untracked=remove_untracked
        )

    # ------------------------------------------------------------------ 命令
    async def run_command(
        self, cmd: str, *, cwd: str | None = None, timeout_sec: int | None = None
    ) -> CommandResult:
        """恒定拒绝：调研区不允许自由 Shell（阶段2 的安全硬约束）。"""
        logger.warning("拒绝在宿主机调研区执行命令: %r", cmd)
        raise CommandRejectedError(SHELL_FORBIDDEN_MESSAGE)


__all__ = ["HostResearchAdapter", "SHELL_FORBIDDEN_MESSAGE"]
