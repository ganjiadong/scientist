"""SQLAlchemy 2.0 ORM 模型：阶段1 的 5 张核心表。

阶段2 的容器调度（``experiment_sessions`` / ``exec_tasks``）与 WebSocket 日志流
（``timeline_events`` + ``exec_tasks.log_path``）已在此预留字段与索引。
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from sqlalchemy import Boolean, DateTime, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def utcnow() -> datetime:
    """时区感知的当前时间（SQLite 存 UTC ISO 字符串）。"""
    return datetime.now(timezone.utc)


def new_id() -> str:
    return str(uuid4())


def dumps_json(payload: Any) -> str:
    """把 dict/list 序列化成列里存的 JSON 文本。"""
    import json

    if payload is None:
        return "{}"
    return json.dumps(payload, ensure_ascii=False, sort_keys=False)


def loads_json(text: str | None, default: Any = None) -> Any:
    import json

    if not text:
        return {} if default is None else default
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return {} if default is None else default


class Base(DeclarativeBase):
    """声明式基类（``Base.metadata`` 供建表使用）。"""


class CreatedAtMixin:
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )


class UpdatedAtMixin:
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )


class Project(CreatedAtMixin, UpdatedAtMixin, Base):
    """科研项目：一个项目对应宿主机上 ``{data_dir}/projects/{id}/`` 的双工作区。"""

    __tablename__ = "projects"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(128), nullable=False, unique=True, index=True)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    default_template: Mapped[str | None] = mapped_column(String(128), nullable=True)
    default_llm_profile: Mapped[str | None] = mapped_column(String(128), nullable=True)
    root_path: Mapped[str] = mapped_column(Text, nullable=False)

    proposals: Mapped[list["Proposal"]] = relationship(
        back_populates="project", cascade="all, delete-orphan", passive_deletes=True
    )
    sessions: Mapped[list["ExperimentSession"]] = relationship(
        back_populates="project", cascade="all, delete-orphan", passive_deletes=True
    )
    pipeline_runs: Mapped[list["PipelineRun"]] = relationship(
        back_populates="project", cascade="all, delete-orphan", passive_deletes=True
    )
    timeline_events: Mapped[list["TimelineEvent"]] = relationship(
        back_populates="project", cascade="all, delete-orphan", passive_deletes=True
    )

    def __repr__(self) -> str:  # pragma: no cover - 调试用
        return f"<Project id={self.id!r} name={self.name!r}>"


class Proposal(CreatedAtMixin, Base):
    """研究提案文档：由 Agent 生成，后续可孵化成实验会话。"""

    __tablename__ = "proposals"
    __table_args__ = (Index("ix_proposals_project_created", "project_id", "created_at"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title: Mapped[str] = mapped_column(String(256), nullable=False)
    doc_path: Mapped[str] = mapped_column(Text, nullable=False, default="")
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="draft", index=True)

    project: Mapped["Project"] = relationship(back_populates="proposals")
    sessions: Mapped[list["ExperimentSession"]] = relationship(
        back_populates="source_proposal", passive_deletes=True
    )


class ExperimentSession(CreatedAtMixin, UpdatedAtMixin, Base):
    """一次实验会话 = 一个容器（阶段2 由 docker 调度填充 container_id）。"""

    __tablename__ = "experiment_sessions"
    __table_args__ = (
        Index("ix_experiment_sessions_project_status", "project_id", "status"),
        Index("ix_experiment_sessions_parent", "parent_exp_id"),
        Index("ix_experiment_sessions_container", "container_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    source_proposal_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("proposals.id", ondelete="SET NULL"), nullable=True
    )
    parent_exp_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("experiment_sessions.id", ondelete="SET NULL"), nullable=True
    )
    container_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="created", index=True)
    effective_config_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
    workspace_path: Mapped[str | None] = mapped_column(Text, nullable=True)

    project: Mapped["Project"] = relationship(back_populates="sessions")
    source_proposal: Mapped["Proposal | None"] = relationship(back_populates="sessions")
    parent: Mapped["ExperimentSession | None"] = relationship(
        remote_side="ExperimentSession.id", back_populates="children"
    )
    children: Mapped[list["ExperimentSession"]] = relationship(back_populates="parent")
    tasks: Mapped[list["ExecTask"]] = relationship(
        back_populates="session", cascade="all, delete-orphan", passive_deletes=True
    )
    timeline_events: Mapped[list["TimelineEvent"]] = relationship(back_populates="session")


class ExecTask(CreatedAtMixin, Base):
    """容器内的一条命令执行（阶段2 记录 pgid 以支持进程组整组 kill）。"""

    __tablename__ = "exec_tasks"
    __table_args__ = (Index("ix_exec_tasks_session_status", "session_id", "status"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    session_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("experiment_sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    command: Mapped[str] = mapped_column(Text, nullable=False)
    cwd: Mapped[str] = mapped_column(Text, nullable=False, default="/workspace")
    pgid: Mapped[int | None] = mapped_column(Integer, nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="pending", index=True)
    exit_code: Mapped[int | None] = mapped_column(Integer, nullable=True)
    log_path: Mapped[str | None] = mapped_column(Text, nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    session: Mapped["ExperimentSession"] = relationship(back_populates="tasks")


class PipelineRun(CreatedAtMixin, UpdatedAtMixin, Base):
    """阶段4：一次 ScientistTwo 六阶段流水线会话（可暂停/单步/断点续跑）。

    * ``state_json``：整份 :class:`~backend.app.agent.contracts.PipelineState` 快照，
      每执行完一个子 Agent 就落库，进程重启后可从任意断点续跑；
    * ``agent_model_overrides_json``：本会话的角色→``llm_profile_name`` 覆盖表，
      运行中可随时热切换，**只影响本会话**；
    * ``budget_config_json``：硬预算参数（各阶段轮次上限 + 总调用数守卫）。
    """

    __tablename__ = "pipeline_runs"
    __table_args__ = (Index("ix_pipeline_runs_project_status", "project_id", "status"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    problem_statement: Mapped[str] = mapped_column(Text, nullable=False, default="")
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="pending", index=True)
    current_stage: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    current_role: Mapped[str | None] = mapped_column(String(64), nullable=True)
    step_mode: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    budget_config_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
    agent_model_overrides_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
    state_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)

    project: Mapped["Project"] = relationship(back_populates="pipeline_runs")

    def __repr__(self) -> str:  # pragma: no cover - 调试用
        return f"<PipelineRun id={self.id!r} status={self.status!r} stage={self.current_stage}>"


class TimelineEvent(CreatedAtMixin, Base):
    """项目时间线：项目创建、提案、实验、结论等事件的统一流水。"""

    __tablename__ = "timeline_events"
    __table_args__ = (
        Index("ix_timeline_events_project_created", "project_id", "created_at"),
        Index("ix_timeline_events_type", "event_type"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    project_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("projects.id", ondelete="CASCADE"), nullable=False, index=True
    )
    session_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("experiment_sessions.id", ondelete="CASCADE"), nullable=True
    )
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    payload_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")

    project: Mapped["Project"] = relationship(back_populates="timeline_events")
    session: Mapped["ExperimentSession | None"] = relationship(back_populates="timeline_events")


__all__ = [
    "Base",
    "CreatedAtMixin",
    "ExecTask",
    "ExperimentSession",
    "Project",
    "PipelineRun",
    "Proposal",
    "TimelineEvent",
    "UpdatedAtMixin",
    "dumps_json",
    "loads_json",
    "new_id",
    "utcnow",
]
