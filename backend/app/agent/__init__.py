"""阶段4：ScientistTwo 六阶段编排骨架（角色注册表 / 强类型契约 / 可插拔子 Agent）。

设计原则：
* **骨架先行**：6 阶段状态机、预算守卫、断点持久化全部真实实现；子 Agent 内部
  逻辑由 :class:`~backend.app.agent.stubs.StubSubAgent` 以确定性占位输出顶替，
  后续接真实 LLM 只需在 :class:`~backend.app.agent.base.SubAgentRegistry` 里按
  ``role_id`` 替换实现，编排器与 API 契约零改动。
* **按角色异构选配**：每次调用子 Agent 前**实时**解析该角色的 ``LLMProfile``
  （会话覆盖 > 全局映射 > 全局兜底 > 首个可用 Profile），因此运行中热切换模型
  对下一次调用立即生效，且不污染其他会话。
"""

from __future__ import annotations

from .base import AgentContext, AgentWorkspace, BaseSubAgent, SubAgentRegistry
from .contracts import (
    AblationDecision,
    AblationPlan,
    AblationVerdict,
    AgentTaskBrief,
    ComparisonResult,
    CoderOutcome,
    CoderResult,
    CriticDecision,
    CriticVerdict,
    DraftArtifact,
    EvolutionBatch,
    IdeaCandidate,
    IdeaSelection,
    IntegrityAuditReport,
    Limitation,
    LimitationSet,
    LimitationVerification,
    MetaDecision,
    MetaReviewDecision,
    NoveltyCheck,
    PeerReviewReport,
    PipelineBudgetConfig,
    PipelineState,
    RebuttalPlan,
    SpecAuditReport,
    STAGE_LABELS,
)
from .roles import (
    AGENT_GROUPS,
    AGENT_ROLES,
    GROUP_LABELS,
    ROLE_REGISTRY,
    WORKSPACE_SCOPES,
    AgentRole,
    AgentRoleRegistry,
)
from .stubs import StubSubAgent, StubScriptError

__all__ = [
    "AGENT_GROUPS",
    "AGENT_ROLES",
    "GROUP_LABELS",
    "ROLE_REGISTRY",
    "STAGE_LABELS",
    "WORKSPACE_SCOPES",
    "AblationDecision",
    "AblationPlan",
    "AblationVerdict",
    "AgentContext",
    "AgentTaskBrief",
    "AgentRole",
    "AgentRoleRegistry",
    "AgentWorkspace",
    "BaseSubAgent",
    "CoderOutcome",
    "CoderResult",
    "ComparisonResult",
    "CriticDecision",
    "CriticVerdict",
    "DraftArtifact",
    "EvolutionBatch",
    "IdeaCandidate",
    "IdeaSelection",
    "IntegrityAuditReport",
    "Limitation",
    "LimitationSet",
    "LimitationVerification",
    "MetaDecision",
    "MetaReviewDecision",
    "NoveltyCheck",
    "PeerReviewReport",
    "PipelineBudgetConfig",
    "PipelineState",
    "RebuttalPlan",
    "SpecAuditReport",
    "StubScriptError",
    "StubSubAgent",
    "SubAgentRegistry",
]
