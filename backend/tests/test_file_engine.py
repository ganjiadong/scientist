"""共用文件引擎与宿主机调研区适配器的单元测试（不需要 Docker）。"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

import pytest

from backend.app.workspace.base import (
    BinaryFileError,
    FileTooLargeError,
    PatchAmbiguousError,
    PatchConflictError,
    PathNotAllowedError,
    WorkspaceFileNotFoundError,
)
from backend.app.workspace.file_engine import FileEngine
from backend.app.workspace.host_research import (
    SHELL_FORBIDDEN_MESSAGE,
    HostResearchAdapter,
)

GIT_AVAILABLE = shutil.which("git") is not None


@pytest.fixture()
def engine(tmp_path: Path) -> FileEngine:
    root = tmp_path / "workspace"
    root.mkdir()
    return FileEngine(root)


def _write(engine: FileEngine, rel_path: str, text: str) -> Path:
    target = engine.root / rel_path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")
    return target


# ---------------------------------------------------------------------------
# view_file
# ---------------------------------------------------------------------------
def test_view_file_paging_and_truncation(engine: FileEngine) -> None:
    content = "\n".join(f"line-{index}" for index in range(1, 31)) + "\n"
    _write(engine, "train.py", content)

    first = engine.view_file("train.py", 1, 10)
    assert first.total_lines == 30
    assert first.truncated is True
    assert first.start_line == 1 and first.end_line == 10
    lines = first.content.splitlines()
    assert len(lines) == 10
    assert lines[0].endswith("line-1")
    assert lines[0].split("\t")[0].strip() == "1"
    assert lines[-1].endswith("line-10")

    tail = engine.view_file("train.py", 25, 30)
    assert tail.truncated is False
    assert tail.end_line == 30
    assert len(tail.content.splitlines()) == 6

    # 起始行超出文件长度 → 空窗口但不报错
    beyond = engine.view_file("train.py", 100, 200)
    assert beyond.content == ""
    assert beyond.total_lines == 30


def test_view_file_rejects_binary_and_oversized(engine: FileEngine) -> None:
    binary = engine.root / "model.bin"
    binary.write_bytes(b"PK\x03\x04\x00\x00\x00\x00data")
    with pytest.raises(BinaryFileError):
        engine.view_file("model.bin")

    big = engine.root / "huge.log"
    big.write_text("x" * 4096, encoding="utf-8")
    small_engine = FileEngine(engine.root, max_view_bytes=1024)
    with pytest.raises(FileTooLargeError):
        small_engine.view_file("huge.log")


def test_view_file_missing_path(engine: FileEngine) -> None:
    with pytest.raises(WorkspaceFileNotFoundError):
        engine.view_file("nope.py")


# ---------------------------------------------------------------------------
# apply_patch
# ---------------------------------------------------------------------------
def test_apply_patch_creates_file_with_parent_dirs(engine: FileEngine) -> None:
    result = engine.apply_patch(
        "src/new_module.py", "", "def main():\n    return 1\n", create_if_missing=True
    )
    assert result.created is True
    assert result.lines_before == 0
    assert result.lines_after == 2
    assert (engine.root / "src" / "new_module.py").read_text(encoding="utf-8") == (
        "def main():\n    return 1\n"
    )
    assert result.diff.startswith("--- /dev/null")
    assert "+++ b/src/new_module.py" in result.diff
    assert result.commit_sha is not None
    if GIT_AVAILABLE:
        assert len(result.commit_sha) >= 7
    else:  # pragma: no cover - 仅在无 git 的宿主机
        assert result.snapshot_skipped_reason == "git_not_installed"


def test_apply_patch_exact_match(engine: FileEngine) -> None:
    _write(engine, "train.py", "lr = 0.001\nbatch = 32\n")
    result = engine.apply_patch("train.py", "batch = 32", "batch = 64")
    assert result.created is False
    assert (engine.root / "train.py").read_text(encoding="utf-8") == "lr = 0.001\nbatch = 64\n"
    assert "-batch = 32" in result.diff
    assert "+batch = 64" in result.diff


def test_apply_patch_fuzzy_ignores_trailing_whitespace(engine: FileEngine) -> None:
    _write(engine, "train.py", "def train():   \n    return 1   \n")
    result = engine.apply_patch("train.py", "def train():\n    return 1", "def train():\n    return 2")
    assert result.created is False
    assert (engine.root / "train.py").read_text(encoding="utf-8") == "def train():\n    return 2\n"


def test_apply_patch_rejects_ambiguous_match(engine: FileEngine) -> None:
    _write(engine, "dup.py", "x = 1\ny = 2\nx = 1\n")
    with pytest.raises(PatchAmbiguousError) as excinfo:
        engine.apply_patch("dup.py", "x = 1", "x = 99")
    assert excinfo.value.candidate_lines == [1, 3]
    assert "2 处" in str(excinfo.value)
    # 文件未被改动
    assert (engine.root / "dup.py").read_text(encoding="utf-8") == "x = 1\ny = 2\nx = 1\n"


def test_apply_patch_zero_match_returns_context(engine: FileEngine) -> None:
    _write(engine, "train.py", "def load_data():\n    return [1, 2, 3]\n")
    with pytest.raises(PatchConflictError) as excinfo:
        engine.apply_patch("train.py", "return [4, 5, 6]", "return []")
    assert "def load_data" in excinfo.value.context
    assert excinfo.value.nearby_line >= 1
    assert "未命中" in str(excinfo.value)


def test_apply_patch_requires_search_block_on_existing_file(engine: FileEngine) -> None:
    _write(engine, "train.py", "a = 1\n")
    with pytest.raises(PatchConflictError):
        engine.apply_patch("train.py", "", "b = 2\n")


def test_apply_patch_missing_file_without_create_flag(engine: FileEngine) -> None:
    with pytest.raises(WorkspaceFileNotFoundError):
        engine.apply_patch("ghost.py", "", "print(1)\n")


# ---------------------------------------------------------------------------
# 路径穿越
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    "bad_path",
    ["../outside.txt", "sub/../../outside.txt", "/etc/passwd", "C:/Windows/win.ini", "a/\x00b"],
)
def test_resolve_rejects_escaping_paths(engine: FileEngine, bad_path: str) -> None:
    with pytest.raises(PathNotAllowedError):
        engine.resolve(bad_path, must_exist=False)


def test_resolve_accepts_logical_workspace_prefix(engine: FileEngine) -> None:
    _write(engine, "src/a.py", "print(1)\n")
    assert engine.resolve("/workspace/src/a.py") == (engine.root / "src" / "a.py").resolve()


def test_symlink_escape_is_blocked(engine: FileEngine, tmp_path: Path) -> None:
    outside = tmp_path / "secret.txt"
    outside.write_text("top secret\n", encoding="utf-8")
    link = engine.root / "escape.txt"
    try:
        os.symlink(outside, link)
    except (OSError, NotImplementedError, AttributeError):
        # Windows 普通用户无法创建符号链接：用等价的 realpath 穿越路径覆盖同一条校验
        (engine.root / "sub").mkdir(exist_ok=True)
        with pytest.raises(PathNotAllowedError):
            engine.resolve("sub/../../secret.txt")
        return
    with pytest.raises(PathNotAllowedError):
        engine.view_file("escape.txt")


# ---------------------------------------------------------------------------
# Git 快照与回滚
# ---------------------------------------------------------------------------
def test_auto_snapshot_and_rollback(engine: FileEngine) -> None:
    if not GIT_AVAILABLE:
        # 无 git 的宿主机：写入仍成功，只降级掉快照（详细断言见下一条用例）
        degraded = engine.apply_patch("a.py", "", "value = 1\n", create_if_missing=True)
        assert degraded.commit_sha is None
        return
    engine.apply_patch("a.py", "", "value = 1\n", create_if_missing=True)
    first = engine.apply_patch("a.py", "value = 1", "value = 2")
    assert first.commit_sha
    second = engine.apply_patch("b.py", "", "temp = True\n", create_if_missing=True)
    assert second.commit_sha
    assert engine.snapshot_count >= 3
    # 局部仓库的提交者身份来自局部配置，不依赖全局 git
    assert (engine.root / ".git").is_dir()

    engine.rollback_to_commit(first.commit_sha, remove_untracked=True)
    assert (engine.root / "a.py").read_text(encoding="utf-8") == "value = 2\n"
    assert not (engine.root / "b.py").exists()


def test_rollback_rejects_invalid_sha(engine: FileEngine) -> None:
    with pytest.raises(Exception) as excinfo:
        engine.rollback_to_commit("not-a-sha")
    assert "sha" in str(excinfo.value)


def test_auto_snapshot_disabled(tmp_path: Path) -> None:
    root = tmp_path / "ws"
    root.mkdir()
    engine = FileEngine(root, auto_snapshot=False)
    result = engine.apply_patch("a.py", "", "x = 1\n", create_if_missing=True)
    assert result.commit_sha is None
    assert result.snapshot_skipped_reason == "auto_snapshot_disabled"
    assert not (root / ".git").exists()


def test_git_missing_degrades_gracefully(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "ws"
    root.mkdir()
    engine = FileEngine(root)
    monkeypatch.setattr(shutil, "which", lambda *_args, **_kwargs: None)
    result = engine.apply_patch("a.py", "", "x = 1\n", create_if_missing=True)
    assert result.commit_sha is None
    assert result.snapshot_skipped_reason == "git_not_installed"
    assert (root / "a.py").exists()


# ---------------------------------------------------------------------------
# grep / find
# ---------------------------------------------------------------------------
def test_grep_search_and_excluded_dirs(engine: FileEngine) -> None:
    _write(engine, "src/model.py", "import torch\nCUDA_ENABLED = True\n")
    _write(engine, "src/train.py", "from model import Model\nprint('train')\n")
    _write(engine, ".agent_meta/secret.txt", "CUDA_ENABLED = True\n")
    _write(engine, "__pycache__/junk.pyc", "CUDA_ENABLED = True\n")

    result = engine.grep_search(r"CUDA_ENABLED", ".", 10)
    assert result.engine in {"rg", "python"}
    assert [match.path for match in result.matches] == ["src/model.py"]
    assert result.matches[0].line_number == 2

    limited = engine.grep_search(r"import|from", ".", 1)
    assert len(limited.matches) == 1
    assert limited.truncated is True


def test_grep_search_invalid_regex(engine: FileEngine) -> None:
    with pytest.raises(Exception):
        engine.grep_search("([unclosed", ".", 5)


def test_find_files_glob(engine: FileEngine) -> None:
    _write(engine, "src/a.py", "print(1)\n")
    _write(engine, "src/b.txt", "hello\n")
    _write(engine, "src/nested/c.py", "print(3)\n")
    _write(engine, ".git/config", "[core]\n")

    result = engine.find_files("*.py", ".", 50)
    assert [entry.path for entry in result.entries] == ["src/a.py", "src/nested/c.py"]
    assert all(entry.size_bytes > 0 for entry in result.entries)

    nested = engine.find_files("src/nested/*.py", ".", 50)
    assert [entry.path for entry in nested.entries] == ["src/nested/c.py"]

    with pytest.raises(PathNotAllowedError):
        engine.find_files("../*.py", ".", 10)


def test_find_files_truncation(engine: FileEngine) -> None:
    for index in range(5):
        _write(engine, f"logs/{index}.log", "x\n")
    result = engine.find_files("*.log", "logs", 3)
    assert len(result.entries) == 3
    assert result.truncated is True


# ---------------------------------------------------------------------------
# 宿主机调研区适配器
# ---------------------------------------------------------------------------
@pytest.fixture()
def host_adapter(tmp_path: Path) -> HostResearchAdapter:
    project_root = tmp_path / "projects" / "p1"
    project_root.mkdir(parents=True)
    return HostResearchAdapter(project_root, project_id="p1")


async def test_host_adapter_forbids_shell(host_adapter: HostResearchAdapter) -> None:
    assert host_adapter.allow_shell() is False
    with pytest.raises(PermissionError) as excinfo:
        await host_adapter.run_command("rm -rf /")
    assert str(excinfo.value) == SHELL_FORBIDDEN_MESSAGE
    info = await host_adapter.info()
    assert info.kind == "host_research"
    assert info.allow_shell is False


async def test_host_adapter_root_is_locked_to_research(host_adapter: HostResearchAdapter) -> None:
    assert host_adapter.root.name == "research"
    assert host_adapter.root.parent.name == "p1"
    with pytest.raises(PathNotAllowedError):
        await host_adapter.view_file("../configs/server.yaml")


async def test_host_adapter_file_tools(host_adapter: HostResearchAdapter) -> None:
    created = await host_adapter.apply_patch(
        "notes/idea.md", "", "# 想法\n", create_if_missing=True
    )
    assert created.created is True

    patched = await host_adapter.apply_patch("notes/idea.md", "# 想法", "# 更好的想法")
    assert patched.path == "notes/idea.md"
    assert "更好的想法" in (host_adapter.root / "notes" / "idea.md").read_text(encoding="utf-8")

    viewed = await host_adapter.view_file("notes/idea.md")
    assert viewed.total_lines == 1
    assert "更好的想法" in viewed.content

    found = await host_adapter.find_files("*.md", ".", 10)
    assert [entry.path for entry in found.entries] == ["notes/idea.md"]

    grepped = await host_adapter.grep_search("更好的想法", ".", 10)
    assert grepped.matches and grepped.matches[0].line_number == 1
