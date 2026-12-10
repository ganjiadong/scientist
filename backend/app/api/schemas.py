"""API 层 Pydantic Schema（请求/响应契约）。

响应里的 ``api_key`` / ``secret_env`` 一律是脱敏视图，前端回传占位符时
配置中心会保留原密文。
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator

from ..agent.contracts import PipelineBudgetConfig, PipelineState
from ..core.config_manager import ContainerTemplate, LLMProfile, MountRule


# ---------------------------------------------------------------------------
# 系统 / 认证
# ---------------------------------------------------------------------------
class HealthResponse(BaseModel):
    status: str = "ok"
    sqlite_wal_enabled: bool
    allowed_cidrs_count: int
    config_loaded: bool
    journal_mode: str | None = None
    database: str | None = None
    version: str


class LoginRequest(BaseModel):
    password: str = Field(min_length=1, max_length=1024)


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int
    expires_at: int
    subject: str


class MeResponse(BaseModel):
    authenticated: bool = True
    subject: str
    issued_at: int
    expires_at: int


class SimpleMessage(BaseModel):
    detail: str


# ---------------------------------------------------------------------------
# 配置中心
# ---------------------------------------------------------------------------
class LLMProfileView(BaseModel):
    name: str
    provider: str
    base_url: str
    api_key: str
    model: str
    http_proxy: str
    timeout_sec: int
    extra_params: dict[str, Any] = Field(default_factory=dict)


class LLMProfileListResponse(BaseModel):
    items: list[LLMProfileView]
    count: int


class LLMProfilePutRequest(BaseModel):
    items: list[LLMProfile]


class ContainerTemplateView(BaseModel):
    name: str
    image: str
    gpu_ids: list[str]
    shm_size: str
    mem_limit: str | None = None
    timeout_sec: int
    shell_prefix: str
    default_cwd: str
    mounts: list[MountRule] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    secret_env: dict[str, str] = Field(default_factory=dict)


class TemplateListResponse(BaseModel):
    items: list[ContainerTemplateView]
    count: int


class TemplatePutRequest(BaseModel):
    items: list[ContainerTemplate]


# ---------------------------------------------------------------------------
# 项目
# ---------------------------------------------------------------------------
class ProjectCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str = ""
    default_template: str | None = Field(default=None, max_length=128)
    default_llm_profile: str | None = Field(default=None, max_length=128)


class ProjectWorkspaceView(BaseModel):
    research_root: str
    experiments_root: str
    directories: list[str]


class ProjectView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    description: str
    default_template: str | None = None
    default_llm_profile: str | None = None
    root_path: str
    created_at: datetime
    updated_at: datetime

    @field_validator("created_at", "updated_at", mode="after")
    @classmethod
    def _assume_utc(cls, value: datetime) -> datetime:
        """SQLite 读回的时间是 naive UTC，统一补上时区，避免 API 输出不一致。"""
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class ProjectDetailResponse(ProjectView):
    workspace: ProjectWorkspaceView


class ProjectListResponse(BaseModel):
    items: list[ProjectView]
    total: int
    limit: int
    offset: int


__all__ = [
    "ContainerTemplateView",
    "HealthResponse",
    "LLMProfileListResponse",
    "LLMProfilePutRequest",
    "LLMProfileView",
    "LoginRequest",
    "MeResponse",
    "ProjectCreateRequest",
    "ProjectDetailResponse",
    "ProjectListResponse",
    "ProjectView",
    "ProjectWorkspaceView",
    "SimpleMessage",
    "TemplateListResponse",
    "TemplatePutRequest",
    "TokenResponse",
]


# ---------------------------------------------------------------------------
# 实验会话 / 文件工具 / 任务（阶段2）
# ---------------------------------------------------------------------------
class SessionCreateRequest(BaseModel):
    """基于模板（可叠加 ``run_override``）创建实验会话。"""

    template: str | None = Field(default=None, max_length=128)
    run_override: dict[str, Any] | None = None
    source_proposal_id: str | None = Field(default=None, max_length=36)
    parent_exp_id: str | None = Field(default=None, max_length=36)
    image: str | None = Field(default=None, max_length=512)
    gpu_ids: list[str] = Field(default_factory=list)
    shell_prefix: str | None = None
    env: dict[str, str] | None = None


class SessionView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    project_id: str
    source_proposal_id: str | None = None
    parent_exp_id: str | None = None
    container_id: str | None = None
    status: str
    workspace_path: str | None = None
    created_at: datetime
    updated_at: datetime

    @field_validator("created_at", "updated_at", mode="after")
    @classmethod
    def _assume_utc(cls, value: datetime) -> datetime:
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class SessionDetailResponse(SessionView):
    """会话详情：附带生效配置、挂载计划与工作区路径。"""

    effective_config: dict[str, Any] = Field(default_factory=dict)
    workspace: dict[str, Any] = Field(default_factory=dict)
    gpu_ids: list[str] = Field(default_factory=list)
    allow_shell: bool = True


class SessionListResponse(BaseModel):
    items: list[SessionView]
    total: int
    limit: int
    offset: int


class SessionStopRequest(BaseModel):
    """停止容器（默认保留宿主机 ``workspace/`` 与 ``logs/``）。"""

    timeout_sec: int = Field(default=10, ge=1, le=600)
    remove_container: bool = False
    keep_workspace: bool = True


class SessionStopResponse(BaseModel):
    session_id: str
    status: str
    container_id: str | None = None
    released_gpus: list[str] = Field(default_factory=list)
    workspace_kept: bool = True


class FileViewRequest(BaseModel):
    rel_path: str
    start_line: int = Field(default=1, ge=1)
    end_line: int = Field(default=200, ge=1, le=20000)


class FilePatchRequest(BaseModel):
    rel_path: str
    search_block: str = ""
    replace_block: str = ""
    create_if_missing: bool = False


class FileGrepRequest(BaseModel):
    pattern: str = Field(min_length=1, max_length=2048)
    rel_dir: str = "."
    max_results: int = Field(default=50, ge=1, le=500)


class FileFindRequest(BaseModel):
    glob_pattern: str = "*"
    rel_dir: str = "."
    max_results: int = Field(default=200, ge=1, le=2000)


class FileRollbackRequest(BaseModel):
    commit_sha: str = Field(min_length=7, max_length=40)
    remove_untracked: bool = True


class ExecRequest(BaseModel):
    """提交命令：``wait_ms`` 之内完成则同步返回，否则立刻返回 running。"""

    cmd: str = Field(min_length=1, max_length=64 * 1024)
    cwd: str = "/workspace"
    wait_ms: int = Field(default=5000, ge=0, le=600000)
    env_override: dict[str, str] | None = None
    shell_prefix: str | None = None
    timeout_sec: int | None = Field(default=None, ge=1, le=86400)


class TaskWaitRequest(BaseModel):
    max_wait_sec: float = Field(default=600, ge=0, le=7200)
    wake_on_regex: str | None = Field(default=None, max_length=2048)


class TaskLogsResponse(BaseModel):
    task_id: str
    status: str
    exit_code: int | None = None
    log_path: str | None = None
    data: str = ""
    offset: int = 0
    next_offset: int = 0
    eof: bool = True
    size: int = 0


class GpuLeaseView(BaseModel):
    enabled: bool = True
    owners: dict[str, str] = Field(default_factory=dict)
    leases: dict[str, list[str]] = Field(default_factory=dict)
    devices: list[dict[str, Any]] = Field(default_factory=list)
    device_count: int = 0


# ---------------------------------------------------------------------------
# 阶段3：单条配置 Upsert（局部保存）
# ---------------------------------------------------------------------------
class LLMProfileUpsertRequest(BaseModel):
    """单条 LLM Profile 局部更新：字段为 ``None`` 表示"沿用现有值"。

    ``api_key`` / ``http_proxy`` 原样回传 ``***REDACTED***`` 占位符时同样保留原密文。
    """

    model_config = ConfigDict(extra="ignore")

    name: str | None = Field(default=None, max_length=128)
    provider: str | None = None
    base_url: str | None = None
    api_key: str | None = None
    model: str | None = None
    http_proxy: str | None = None
    timeout_sec: int | None = Field(default=None, ge=1)
    extra_params: dict[str, Any] | None = None


class TemplateUpsertRequest(BaseModel):
    """单条容器模板局部更新：字段为 ``None`` 表示"沿用现有值"。

    ``secret_env`` 整体替换（其中的 ``***REDACTED***`` 占位符保留原密文）；
    ``mem_limit`` 传空串表示清除该限制。
    """

    model_config = ConfigDict(extra="ignore")

    name: str | None = Field(default=None, max_length=128)
    image: str | None = Field(default=None, max_length=512)
    gpu_ids: list[str] | None = None
    shm_size: str | None = None
    mem_limit: str | None = None
    timeout_sec: int | None = Field(default=None, ge=1)
    shell_prefix: str | None = None
    default_cwd: str | None = None
    mounts: list[MountRule] | None = None
    env: dict[str, str] | None = None
    secret_env: dict[str, str] | None = None


# ---------------------------------------------------------------------------
# 阶段3：时间线 / 方案 / 会话任务列表
# ---------------------------------------------------------------------------
class TimelineEventView(BaseModel):
    """一条时间线事件：``payload`` 已解析为对象（损坏时退化为空对象）。"""

    model_config = ConfigDict(from_attributes=True)

    id: str
    project_id: str
    session_id: str | None = None
    event_type: str
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime

    @field_validator("created_at", mode="after")
    @classmethod
    def _assume_utc(cls, value: datetime) -> datetime:
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class TimelineListResponse(BaseModel):
    items: list[TimelineEventView]
    total: int
    limit: int
    offset: int


class ProposalCreateRequest(BaseModel):
    title: str = Field(min_length=1, max_length=256)
    doc_path: str = ""
    status: str = Field(default="draft", max_length=32)


class ProposalUpdateRequest(BaseModel):
    """``None`` 表示不修改该字段。"""

    title: str | None = Field(default=None, min_length=1, max_length=256)
    doc_path: str | None = None
    status: str | None = Field(default=None, max_length=32)


class ProposalView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    project_id: str
    title: str
    doc_path: str
    status: str
    created_at: datetime

    @field_validator("created_at", mode="after")
    @classmethod
    def _assume_utc(cls, value: datetime) -> datetime:
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class ProposalListResponse(BaseModel):
    items: list[ProposalView]
    total: int
    limit: int
    offset: int


class ExecTaskView(BaseModel):
    """``exec_tasks`` 行（供前端任务切换下拉框与历史日志查看）。"""

    model_config = ConfigDict(from_attributes=True)

    id: str
    session_id: str
    command: str
    cwd: str = "/workspace"
    status: str
    exit_code: int | None = None
    log_path: str | None = None
    pgid: int | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None
    created_at: datetime

    @field_validator("created_at", "started_at", "finished_at", mode="after")
    @classmethod
    def _assume_utc(cls, value: datetime | None) -> datetime | None:
        if value is None:
            return None
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class ExecTaskListResponse(BaseModel):
    items: list[ExecTaskView]
    total: int
    limit: int
    offset: int


# ---------------------------------------------------------------------------
# 阶段4：ScientistTwo 流水线 / 子 Agent 角色 / 会话内模型热切换
# ---------------------------------------------------------------------------
class AgentRoleView(BaseModel):
    """一个子 Agent 角色的元数据视图。"""

    role_id: str
    display_name: str
    stage: int
    stage_label: str
    group: str
    group_label: str
    workspace_scope: str
    description: str


class AgentGroupView(BaseModel):
    key: str
    label: str
    role_ids: list[str] = Field(default_factory=list)


class AgentStageView(BaseModel):
    stage: int
    label: str
    role_ids: list[str] = Field(default_factory=list)


class AgentRoleBindingView(BaseModel):
    """某角色**当前生效**的模型绑定（``source`` 标注来源）。"""

    role_id: str
    display_name: str
    stage: int
    group: str
    llm_profile_name: str | None = None
    model: str = ""
    provider: str = ""
    source: str = "unbound"


class AgentRoleListResponse(BaseModel):
    items: list[AgentRoleView]
    count: int
    groups: list[AgentGroupView]
    stages: list[AgentStageView]
    bindings: dict[str, str | None] = Field(default_factory=dict)
    default_binding: str | None = None
    profiles: list[str] = Field(default_factory=list)


class AgentModelBindingsUpdate(BaseModel):
    """"全局默认角色→模型映射"局部更新：``{role_id: llm_profile_name | null}``。"""

    bindings: dict[str, str | None] | None = None
    group_bindings: dict[str, str | None] | None = None
    replace: bool = False


class AgentModelBindingsResponse(BaseModel):
    bindings: dict[str, str | None] = Field(default_factory=dict)
    default_binding: str | None = None
    profiles: list[str] = Field(default_factory=list)
    items: list[AgentRoleBindingView] = Field(default_factory=list)


class PipelineCreateRequest(BaseModel):
    title: str = Field(min_length=1, max_length=256)
    problem_statement: str = Field(default="", max_length=20000)
    step_mode: bool = False
    budget_config: PipelineBudgetConfig | None = None
    agent_model_overrides: dict[str, str | None] | None = None
    stub_script: dict[str, Any] | None = None


class PipelineView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    project_id: str
    title: str
    problem_statement: str
    status: str
    current_stage: int
    current_role: str | None = None
    step_mode: bool
    error_message: str | None = None
    created_at: datetime
    updated_at: datetime

    @field_validator("created_at", "updated_at", mode="after")
    @classmethod
    def _assume_utc(cls, value: datetime) -> datetime:
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class PipelineStageProgressView(BaseModel):
    stage: int
    label: str
    status: str
    active: bool = False
    entered: int = 0
    active_role: str | None = None
    detail: str = ""


class PipelineProgressView(BaseModel):
    stages: list[PipelineStageProgressView] = Field(default_factory=list)
    current_stage: int = 1
    limitations: int = 0
    seed_ideas: int = 0
    good_ideas: int = 0
    eliminated_ideas: int = 0
    best_review_score: float | None = None
    agent_calls: int = 0
    total_agent_budget: int = 0
    loop_counters: dict[str, int] = Field(default_factory=dict)
    h_best_id: str | None = None
    h_best_title: str | None = None
    finished_reason: str | None = None


class PipelineEventView(BaseModel):
    id: str
    event_type: str
    payload: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime

    @field_validator("created_at", mode="after")
    @classmethod
    def _assume_utc(cls, value: datetime) -> datetime:
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


class PipelineListResponse(BaseModel):
    items: list[PipelineView] = Field(default_factory=list)
    total: int
    limit: int
    offset: int


class PipelineDetailResponse(PipelineView):
    budget: PipelineBudgetConfig = Field(default_factory=PipelineBudgetConfig)
    stub_script: dict[str, Any] = Field(default_factory=dict)
    overrides: dict[str, str | None] = Field(default_factory=dict)
    global_bindings: dict[str, str | None] = Field(default_factory=dict)
    agent_models: list[AgentRoleBindingView] = Field(default_factory=list)
    state: PipelineState
    progress: PipelineProgressView = Field(default_factory=PipelineProgressView)
    events: list[PipelineEventView] = Field(default_factory=list)


class PipelineAgentModelsPatch(BaseModel):
    """会话内热切换请求。

    * ``overrides``：逐角色设置（值为 ``null`` 表示清除该角色的会话覆盖）；
    * ``group_overrides``：按能力分组批量设置；
    * ``reset=True``：清空本会话全部覆盖，回退到全局默认。
    """

    overrides: dict[str, str | None] | None = None
    group_overrides: dict[str, str | None] | None = None
    reset: bool = False


class PipelineAgentModelsResponse(BaseModel):
    run_id: str
    overrides: dict[str, str | None] = Field(default_factory=dict)
    affected_roles: list[str] = Field(default_factory=list)
    items: list[AgentRoleBindingView] = Field(default_factory=list)
