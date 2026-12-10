"""项目宿主机工作区目录树的规划与创建（方案A：宿主机直操挂载卷）。

一个项目对应 ``{data_dir}/projects/{project_id}/``：

* ``research/{papers,notes,proposals,reports}``：项目级研究资料（跨实验共享）
* ``experiments/``：实验容器目录，**每个实验自包含**，由
  :func:`ensure_experiment_dirs` 在阶段2 起容器前按 ``{exp_id}`` 创建
  ``experiments/{exp_id}/{workspace,logs,.agent_meta}``。

创建项目时**不再**平铺 ``experiments/runs`` / ``experiments/logs``，避免与
"每个实验一个自包含目录"的结构冲突。

安全要点：``project_id`` / ``exp_id`` 只允许 ``[A-Za-z0-9_-]``，并且最终路径
必须通过 ``realpath`` 校验落在各自根目录之下，防止路径穿越写穿宿主机。
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass, field
from pathlib import Path

from ..core.paths import PathEscapesRootError, ensure_within, is_within

logger = logging.getLogger("app.workspace")

PROJECTS_DIRNAME = "projects"
RESEARCH_DIRNAME = "research"
EXPERIMENTS_DIRNAME = "experiments"

RESEARCH_SUBDIRS: tuple[str, ...] = ("papers", "notes", "proposals", "reports")

#: 单个实验目录下的自包含子目录
EXPERIMENT_WORKSPACE_DIRNAME = "workspace"
EXPERIMENT_LOGS_DIRNAME = "logs"
EXPERIMENT_META_DIRNAME = ".agent_meta"
EXPERIMENT_SUBDIRS: tuple[str, ...] = (
    EXPERIMENT_WORKSPACE_DIRNAME,
    EXPERIMENT_LOGS_DIRNAME,
    EXPERIMENT_META_DIRNAME,
)

_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

#: 创建项目时必须存在的完整目录树（相对项目根）
REQUIRED_PROJECT_DIRS: tuple[str, ...] = (
    *(f"{RESEARCH_DIRNAME}/{name}" for name in RESEARCH_SUBDIRS),
    EXPERIMENTS_DIRNAME,
)


class InvalidProjectId(ValueError):
    """项目 ID 非法（可能试图路径穿越）。"""


class InvalidExperimentId(ValueError):
    """实验 ID 非法（可能试图路径穿越）。"""


@dataclass(frozen=True)
class ProjectWorkspace:
    """一个项目的宿主机目录布局。"""

    root: Path
    research_root: Path
    experiments_root: Path
    directories: tuple[Path, ...] = field(default_factory=tuple)

    def relative_directories(self) -> list[str]:
        return [
            path.relative_to(self.root).as_posix() for path in self.directories if path != self.root
        ]

    def as_view(self) -> dict[str, object]:
        return {
            "research_root": str(self.research_root),
            "experiments_root": str(self.experiments_root),
            "directories": self.relative_directories(),
        }

    def experiment_dir(self, exp_id: str) -> Path:
        return plan_experiment_dirs(self.root, exp_id).root


@dataclass(frozen=True)
class ExperimentWorkspaceDirs:
    """单个实验的自包含目录布局（阶段2 直接挂载 ``workspace``）。"""

    exp_id: str
    root: Path
    workspace: Path
    logs: Path
    meta: Path

    def relative_directories(self) -> list[str]:
        return [
            path.relative_to(self.root).as_posix() for path in (self.workspace, self.logs, self.meta)
        ]

    def as_view(self) -> dict[str, object]:
        return {
            "exp_id": self.exp_id,
            "root": str(self.root),
            "workspace": str(self.workspace),
            "logs": str(self.logs),
            "meta": str(self.meta),
            "directories": self.relative_directories(),
        }


def projects_root(data_dir: str | Path) -> Path:
    return Path(data_dir) / PROJECTS_DIRNAME


def _validate_id(raw: str, *, label: str, error: type[ValueError]) -> str:
    text = (raw or "").strip()
    if not _ID_PATTERN.match(text):
        raise error(f"非法的 {label}: {raw!r}")
    return text


def validate_project_id(project_id: str) -> str:
    return _validate_id(project_id, label="project_id", error=InvalidProjectId)


def validate_experiment_id(exp_id: str) -> str:
    return _validate_id(exp_id, label="exp_id", error=InvalidExperimentId)


def plan_project_workspace(projects_dir: str | Path, project_id: str) -> ProjectWorkspace:
    """只计算路径并做穿越校验，不落盘。"""
    base = Path(projects_dir)
    safe_id = validate_project_id(project_id)
    root = base / safe_id
    try:
        resolved_root = ensure_within(root, base, label="project root")
    except PathEscapesRootError as exc:
        raise InvalidProjectId(str(exc)) from exc
    directories = tuple(resolved_root.joinpath(*rel.split("/")) for rel in REQUIRED_PROJECT_DIRS)
    return ProjectWorkspace(
        root=resolved_root,
        research_root=resolved_root / RESEARCH_DIRNAME,
        experiments_root=resolved_root / EXPERIMENTS_DIRNAME,
        directories=directories,
    )


def create_project_workspace(projects_dir: str | Path, project_id: str) -> ProjectWorkspace:
    """幂等地创建项目目录树（``research/*`` 与空的 ``experiments/``）。"""
    workspace = plan_project_workspace(projects_dir, project_id)
    workspace.root.mkdir(parents=True, exist_ok=True)
    for directory in workspace.directories:
        directory.mkdir(parents=True, exist_ok=True)
    # 再校验一次：防止 root 是指向外部目录的符号链接
    if not is_within(workspace.root, projects_dir):
        raise InvalidProjectId(f"项目根目录逃出 projects 目录: {workspace.root}")
    logger.info("已创建项目工作区: %s", workspace.root)
    return workspace


def plan_experiment_dirs(project_root: str | Path, exp_id: str) -> ExperimentWorkspaceDirs:
    """只计算单个实验的目录布局并做穿越校验，不落盘。"""
    project_path = Path(project_root)
    safe_id = validate_experiment_id(exp_id)
    experiments_root = project_path / EXPERIMENTS_DIRNAME
    exp_root = experiments_root / safe_id
    try:
        resolved_root = ensure_within(exp_root, experiments_root, label="experiment root")
    except PathEscapesRootError as exc:
        raise InvalidExperimentId(str(exc)) from exc
    return ExperimentWorkspaceDirs(
        exp_id=safe_id,
        root=resolved_root,
        workspace=resolved_root / EXPERIMENT_WORKSPACE_DIRNAME,
        logs=resolved_root / EXPERIMENT_LOGS_DIRNAME,
        meta=resolved_root / EXPERIMENT_META_DIRNAME,
    )


def ensure_experiment_dirs(project_root: str | Path, exp_id: str) -> ExperimentWorkspaceDirs:
    """创建并返回 ``experiments/{exp_id}/{workspace,logs,.agent_meta}``（幂等）。

    供阶段2 在启动容器前调用：``workspace`` 挂载进容器作为工作目录，
    ``logs`` 存放命令输出，``.agent_meta`` 存放该实验的元数据/快照。
    """
    dirs = plan_experiment_dirs(project_root, exp_id)
    experiments_root = Path(project_root) / EXPERIMENTS_DIRNAME
    experiments_root.mkdir(parents=True, exist_ok=True)
    dirs.root.mkdir(parents=True, exist_ok=True)
    for path in (dirs.workspace, dirs.logs, dirs.meta):
        path.mkdir(parents=True, exist_ok=True)
    if not is_within(dirs.root, experiments_root):
        raise InvalidExperimentId(f"实验目录逃出 experiments 目录: {dirs.root}")
    logger.info("已创建实验目录: %s", dirs.root)
    return dirs


def existing_directories(projects_dir: str | Path, project_id: str) -> list[str]:
    """返回该项目实际已存在的相对目录（用于校验/诊断）。"""
    workspace = plan_project_workspace(projects_dir, project_id)
    return [rel for rel in REQUIRED_PROJECT_DIRS if (workspace.root / rel).is_dir()]


def existing_experiment_dirs(project_root: str | Path, exp_id: str) -> list[str]:
    """返回该实验实际已存在的相对目录（用于校验/诊断）。"""
    dirs = plan_experiment_dirs(project_root, exp_id)
    return [rel for rel in EXPERIMENT_SUBDIRS if (dirs.root / rel).is_dir()]


__all__ = [
    "EXPERIMENTS_DIRNAME",
    "EXPERIMENT_LOGS_DIRNAME",
    "EXPERIMENT_META_DIRNAME",
    "EXPERIMENT_SUBDIRS",
    "EXPERIMENT_WORKSPACE_DIRNAME",
    "ExperimentWorkspaceDirs",
    "InvalidExperimentId",
    "InvalidProjectId",
    "PROJECTS_DIRNAME",
    "ProjectWorkspace",
    "REQUIRED_PROJECT_DIRS",
    "RESEARCH_DIRNAME",
    "RESEARCH_SUBDIRS",
    "create_project_workspace",
    "ensure_experiment_dirs",
    "existing_directories",
    "existing_experiment_dirs",
    "plan_experiment_dirs",
    "plan_project_workspace",
    "projects_root",
    "validate_experiment_id",
    "validate_project_id",
]
