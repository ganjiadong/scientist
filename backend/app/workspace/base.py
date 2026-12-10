"""双工作区适配器的统一契约（阶段2）。

宿主机调研区（``research/``）与容器实验区（``experiments/{exp_id}/workspace/``）
共用**同一套**文件引擎与**同一套**返回模型，Agent 侧只需面向
:class:`WorkspaceAdapter` 编程，不必关心文件究竟落在宿主机还是容器挂载卷里。

设计约束（阶段2）：
* 所有路径参数都是**逻辑相对路径**（``src/train.py`` 或 ``/workspace/src/train.py``），
  绝对路径一律拒绝，最终由 ``ensure_within()`` + ``os.path.realpath`` 双保险拦截穿越。
* 适配器方法一律 ``async``：内部对阻塞的文件/子进程调用统一走
  ``asyncio.to_thread()``，绝不在 FastAPI 事件循环里做同步 IO。
* ``run_command`` 是否可用由 :meth:`WorkspaceAdapter.allow_shell` 显式声明，
  宿主机调研区返回 ``False`` 并在调用时抛 :class:`PermissionError`。
"""

from __future__ import annotations

import abc
from typing import Any

from pydantic import BaseModel, Field

#: 容器内工作区挂载点（唯一暴露给 Agent 的可写逻辑根）
WORKSPACE_MOUNT = "/workspace"
#: 容器内 Agent 元数据目录（与宿主机 ``experiments/{exp_id}/.agent_meta`` 同源）
AGENT_META_SUBDIR = ".agent_meta"

#: 文件引擎/适配器的稳定工作区类型标识
ADAPTER_HOST_RESEARCH = "host_research"
ADAPTER_CONTAINER = "container"


# ---------------------------------------------------------------------------
# 异常族（API 层据此映射 HTTP 状态码）
# ---------------------------------------------------------------------------
class WorkspaceError(RuntimeError):
    """工作区操作失败（不可预期之外的全部失败都收敛到这里）。"""


class PathNotAllowedError(WorkspaceError, ValueError):
    """路径非法：绝对路径、``..`` 穿越、软链逃逸或越界访问。"""


class WorkspaceFileNotFoundError(WorkspaceError, FileNotFoundError):
    """目标文件/目录在工作区内不存在。"""


class BinaryFileError(WorkspaceError):
    """拒绝按文本处理二进制文件。"""


class FileTooLargeError(WorkspaceError):
    """单次读取/编辑超过大小上限。"""


class PatchAmbiguousError(WorkspaceError):
    """``search_block`` 命中超过 1 处，拒绝歧义修改。"""

    def __init__(self, message: str, *, candidate_lines: list[int] | None = None) -> None:
        super().__init__(message)
        self.candidate_lines = list(candidate_lines or [])


class PatchConflictError(WorkspaceError):
    """``search_block`` 命中 0 处，附带附近上下文帮助 Agent 自愈。"""

    def __init__(
        self, message: str, *, context: str = "", nearby_line: int | None = None
    ) -> None:
        super().__init__(message)
        self.context = context
        self.nearby_line = nearby_line


class GitSnapshotError(WorkspaceError):
    """Git 快照/回滚失败（含未安装 git 的可读提示）。"""


class CommandRejectedError(WorkspaceError, PermissionError):
    """工作区策略不允许执行该命令（宿主机调研区的自由 Shell）。"""


# ---------------------------------------------------------------------------
# 统一结果模型
# ---------------------------------------------------------------------------
class ViewFileResult(BaseModel):
    """带行号的文本视图（``content`` 每行形如 ``"    12\\tcode"``）。"""

    path: str
    start_line: int
    end_line: int
    total_lines: int
    truncated: bool
    size_bytes: int
    content: str


class ApplyPatchResult(BaseModel):
    """补丁写入结果：标准 unified diff + 自动快照 commit sha。"""

    path: str
    created: bool
    diff: str
    lines_before: int
    lines_after: int
    commit_sha: str | None = None
    snapshot_skipped_reason: str | None = None


class GrepMatch(BaseModel):
    path: str
    line_number: int
    text: str


class GrepResult(BaseModel):
    pattern: str
    root: str
    engine: str = "python"
    """``rg`` 或 ``python``（降级后的纯 Python 正则遍历）。"""
    matches: list[GrepMatch] = Field(default_factory=list)
    truncated: bool = False

    @property
    def match_count(self) -> int:  # pragma: no cover - 便捷属性
        return len(self.matches)


class FindEntry(BaseModel):
    path: str
    size_bytes: int
    is_dir: bool = False


class FindResult(BaseModel):
    pattern: str
    root: str
    entries: list[FindEntry] = Field(default_factory=list)
    truncated: bool = False

    @property
    def count(self) -> int:  # pragma: no cover - 便捷属性
        return len(self.entries)


class RollbackResult(BaseModel):
    commit_sha: str
    head_sha: str | None = None
    removed_untracked: bool = False
    output: str = ""


class CommandResult(BaseModel):
    """容器内一条命令的非流式结果（业务流式命令请走 TaskManager）。"""

    command: str
    exit_code: int
    stdout: str = ""
    stderr: str = ""
    duration_ms: int = 0


class AdapterInfo(BaseModel):
    """前端/Agent 用于自省的能力描述。"""

    kind: str
    root: str
    allow_shell: bool
    session_id: str | None = None
    extra: dict[str, Any] = Field(default_factory=dict)


# ---------------------------------------------------------------------------
# 抽象基类
# ---------------------------------------------------------------------------
class WorkspaceAdapter(abc.ABC):
    """工作区适配器抽象基类（宿主机 / 容器两套实现）。"""

    kind: str = "abstract"

    def __init__(self, root: Any, *, auto_snapshot: bool = True) -> None:
        self._root = root
        self.auto_snapshot = bool(auto_snapshot)

    # ------------------------------------------------------------------ 元信息
    @property
    def root(self) -> Any:
        """工作区宿主机根目录。"""
        return self._root

    @abc.abstractmethod
    def allow_shell(self) -> bool:
        """是否允许任意 Shell 命令（宿主机调研区恒为 ``False``）。"""

    @abc.abstractmethod
    async def info(self) -> AdapterInfo:
        """返回能力描述。"""

    # ------------------------------------------------------------------ 文件
    @abc.abstractmethod
    async def view_file(
        self, rel_path: str, start_line: int = 1, end_line: int = 200
    ) -> ViewFileResult:
        """按行分页读取文本。"""

    @abc.abstractmethod
    async def apply_patch(
        self,
        rel_path: str,
        search_block: str,
        replace_block: str,
        *,
        create_if_missing: bool = False,
    ) -> ApplyPatchResult:
        """`search/replace` 语义的补丁写入（唯一命中才允许改）。"""

    @abc.abstractmethod
    async def grep_search(
        self, pattern: str, rel_dir: str = ".", max_results: int = 50
    ) -> GrepResult:
        """正则内容搜索。"""

    @abc.abstractmethod
    async def find_files(
        self, glob_pattern: str = "*", rel_dir: str = ".", max_results: int = 200
    ) -> FindResult:
        """按 glob 列举文件。"""

    @abc.abstractmethod
    async def rollback_to_commit(
        self, commit_sha: str, *, remove_untracked: bool = True
    ) -> RollbackResult:
        """回滚到某个快照 commit。"""

    # ------------------------------------------------------------------ 命令
    @abc.abstractmethod
    async def run_command(
        self, cmd: str, *, cwd: str | None = None, timeout_sec: int | None = None
    ) -> CommandResult:
        """执行命令（宿主机调研区直接抛 ``PermissionError``）。"""


__all__ = [
    "ADAPTER_CONTAINER",
    "ADAPTER_HOST_RESEARCH",
    "AGENT_META_SUBDIR",
    "AdapterInfo",
    "ApplyPatchResult",
    "BinaryFileError",
    "CommandRejectedError",
    "CommandResult",
    "FileTooLargeError",
    "FindEntry",
    "FindResult",
    "GitSnapshotError",
    "GrepMatch",
    "GrepResult",
    "PatchAmbiguousError",
    "PatchConflictError",
    "PathNotAllowedError",
    "RollbackResult",
    "ViewFileResult",
    "WORKSPACE_MOUNT",
    "WorkspaceAdapter",
    "WorkspaceError",
    "WorkspaceFileNotFoundError",
]
