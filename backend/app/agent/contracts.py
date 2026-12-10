"""ScientistTwo 6 阶段流程的强类型输入/输出契约（Pydantic v2）。

所有子 Agent 的输入与输出都必须是本模块中的模型之一：编排器据此做类型校验、
断点序列化与前端结构化展示。接真实 LLM 时，只需把模型输出解析成本模块的模型
即可，编排器与 API 契约保持不变。

判决枚举沿用论文原词以便与 §3.1–§3.6 对照：

* Stage 2 评审：``CriticDecision = Good | Bad | Engineer``
* Stage 4 消融评审：``AblationDecision = Good | Refine``
* Stage 6 元评审：``MetaDecision = Accept | Refine``
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .roles import STAGE_LABELS

# ---------------------------------------------------------------------------
# 判决与状态枚举
# ---------------------------------------------------------------------------
CriticDecision = Literal["Good", "Bad", "Engineer"]
AblationDecision = Literal["Good", "Refine"]
MetaDecision = Literal["Accept", "Refine"]
ReviewOutcome = Literal["Accept", "Reject"]

#: 流水线会话状态（与 ``pipeline_runs.status`` 列一一对应）
PipelineStatus = Literal[
    "pending", "running", "paused", "completed", "failed", "cancelled", "no_improvement"
]
StageStatus = Literal["pending", "running", "completed", "failed", "skipped"]

TERMINAL_PIPELINE_STATUSES: tuple[str, ...] = (
    "completed",
    "failed",
    "cancelled",
    "no_improvement",
)
ALL_STAGES: tuple[int, ...] = (1, 2, 3, 4, 5, 6)


class _Contract(BaseModel):
    """所有契约的公共配置：忽略未知字段（便于真实 LLM 多输出几个键）。"""

    model_config = ConfigDict(extra="ignore")


# ---------------------------------------------------------------------------
# Stage 1：局限与想法
# ---------------------------------------------------------------------------
class Limitation(_Contract):
    limitation_id: str
    statement: str
    evidence: str = ""
    severity: Literal["low", "medium", "high"] = "medium"
    verified: bool = False


class LimitationSet(_Contract):
    limitations: list[Limitation] = Field(default_factory=list)
    round_index: int = 1
    verified: bool = False
    summary: str = ""

    def ids(self) -> list[str]:
        return [item.limitation_id for item in self.limitations]


class LimitationVerification(_Contract):
    """``limitation_verifier`` 的判决：未通过则驱动提取器重跑。"""

    verified: bool = False
    accepted_ids: list[str] = Field(default_factory=list)
    rejected_ids: list[str] = Field(default_factory=list)
    rationale: str = ""
    round_index: int = 1


class IdeaCandidate(_Contract):
    idea_id: str
    title: str
    summary: str = ""
    novelty_score: float = 0.0
    feasibility_score: float = 0.0
    source: Literal["seed", "evolved", "merged"] = "seed"
    round_index: int = 1
    measured: bool = False
    good: bool = False


class NoveltyCheck(_Contract):
    idea_id: str
    novelty_score: float = 0.0
    is_novel: bool = True
    rationale: str = ""


class EvolutionBatch(_Contract):
    """``idea_evolver`` 输出：n_k 个进化想法。"""

    ideas: list[IdeaCandidate] = Field(default_factory=list)
    round_index: int = 1
    rationale: str = ""


class IdeaSelection(_Contract):
    """``idea_selector`` 输出：从累计 Good 候选中选出的 h_best。"""

    selected: list[IdeaCandidate] = Field(default_factory=list)
    h_best: int = 1
    rationale: str = ""


# ---------------------------------------------------------------------------
# Stage 2：编码
# ---------------------------------------------------------------------------
class CoderResult(_Contract):
    """一次编码产物（baseline / subset / fullset / ablation）。"""

    artifact_id: str
    idea_id: str = ""
    scope: Literal["baseline", "subset", "fullset", "ablation"] = "subset"
    entrypoint: str = "run.py"
    files: dict[str, str] = Field(default_factory=dict)
    metrics: dict[str, float] = Field(default_factory=dict)
    primary_metric: str = "score"
    primary_metric_value: float = 0.0
    notes: str = ""
    engineer_rounds: int = 0


class CriticVerdict(_Contract):
    verdict: CriticDecision = "Good"
    scope: Literal["subset", "fullset", "ablation"] = "subset"
    score: float = 0.0
    rationale: str = ""
    required_fixes: list[str] = Field(default_factory=list)
    artifact_id: str = ""


class SpecAuditReport(_Contract):
    passed: bool = True
    coverage: float = 1.0
    mismatches: list[str] = Field(default_factory=list)
    rationale: str = ""


class CoderOutcome(_Contract):
    """``run_a_coder(idea)`` 的聚合结果（存进 PipelineState 供前端展示）。"""

    idea_id: str
    good: bool = False
    subset_verdict: CriticDecision = "Good"
    fullset_verdict: CriticDecision = "Good"
    spec_audit_passed: bool = True
    artifact_id: str = ""
    primary_metric_value: float = 0.0
    engineer_rounds: int = 0
    eliminated_at: Literal["", "subset", "fullset", "spec"] = ""


# ---------------------------------------------------------------------------
# Stage 4：消融
# ---------------------------------------------------------------------------
class AblationComponent(_Contract):
    component: str
    expectation: str = ""
    metric: str = "score"


class AblationPlan(_Contract):
    plan_id: str
    idea_id: str = ""
    components: list[AblationComponent] = Field(default_factory=list)
    metric: str = "score"
    rationale: str = ""


class AblationVerdict(_Contract):
    verdict: AblationDecision = "Good"
    score: float = 0.0
    rationale: str = ""
    required_fixes: list[str] = Field(default_factory=list)
    artifact_id: str = ""


class ComparisonResult(_Contract):
    """``result_comparator``：只有 ``strictly_better=True`` 才允许更新 h_best。"""

    strictly_better: bool = False
    baseline_metric_value: float = 0.0
    candidate_metric_value: float = 0.0
    delta: float = 0.0
    rationale: str = ""

    @field_validator("delta", mode="before")
    @classmethod
    def _coerce_delta(cls, value: Any) -> Any:
        return 0.0 if value is None else value


# ---------------------------------------------------------------------------
# Stage 5：写作与同行评审
# ---------------------------------------------------------------------------
class DraftArtifact(_Contract):
    draft_id: str
    title: str = ""
    sections: dict[str, str] = Field(default_factory=dict)
    word_count: int = 0
    revision_index: int = 0
    rebuttal_notes: str = ""


class PeerReviewReport(_Contract):
    score: float = 0.0
    decision: ReviewOutcome = "Reject"
    summary: str = ""
    strengths: list[str] = Field(default_factory=list)
    weaknesses: list[str] = Field(default_factory=list)
    required_revisions: list[str] = Field(default_factory=list)
    review_index: int = 1


class RebuttalPlan(_Contract):
    plan_id: str
    response_points: list[str] = Field(default_factory=list)
    revision_targets: list[str] = Field(default_factory=list)
    rationale: str = ""


# ---------------------------------------------------------------------------
# Stage 6：元评审与完整性审计
# ---------------------------------------------------------------------------
class MetaReviewDecision(_Contract):
    decision: MetaDecision = "Accept"
    score: float = 0.0
    rationale: str = ""
    targeted_fixes: list[str] = Field(default_factory=list)
    review_index: int = 1


class RefIntegrityReport(_Contract):
    passed: bool = True
    checked: int = 0
    suspicious: list[str] = Field(default_factory=list)


class MethodCodeAuditReport(_Contract):
    passed: bool = True
    checked: int = 0
    mismatches: list[str] = Field(default_factory=list)


class IntegrityAuditReport(_Contract):
    """``ref_verifier`` + ``method_code_auditor`` 的合并报告（Accept 分支才产出）。"""

    passed: bool = True
    references: RefIntegrityReport = Field(default_factory=RefIntegrityReport)
    method_code: MethodCodeAuditReport = Field(default_factory=MethodCodeAuditReport)
    issues: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# 预算与流水线状态
# ---------------------------------------------------------------------------
class PipelineBudgetConfig(_Contract):
    """论文 §3.1–§3.6 的硬预算参数（全部有默认值，前端可覆盖）。"""

    # Stage 1
    max_limitation_rounds: int = Field(default=3, ge=1, le=20)
    n_seed: int = Field(default=3, ge=1, le=20)
    # Stage 2
    n_eng: int = Field(default=2, ge=0, le=10)
    # Stage 3
    n_0: int = Field(default=2, ge=1, le=20)
    max_evolve_rounds: int = Field(default=2, ge=0, le=20)
    n_k: int = Field(default=2, ge=1, le=20)
    n_e: int = Field(default=2, ge=0, le=20)
    target_good_ideas: int = Field(default=2, ge=1, le=50)
    h_best: int = Field(default=1, ge=1, le=10)
    # Stage 4
    n_abl: int = Field(default=2, ge=0, le=10)
    # Stage 5
    review_accept_threshold: float = Field(default=8.0, ge=0.0, le=10.0)
    n_peer: int = Field(default=2, ge=0, le=10)
    # Stage 6
    n_meta: int = Field(default=1, ge=0, le=10)
    # 硬预算守卫（所有阶段共享）：超过即 failed，避免 Stub/真实 Agent 死循环
    max_total_agent_calls: int = Field(default=400, ge=1, le=100000)


class AgentTaskBrief(_Contract):
    """通用任务简报：作为不需要专用输入模型的角色的强类型入参。"""

    task: str = ""
    round_index: int = 1
    index: int = 0
    idea_id: str = ""
    title: str = ""
    problem_statement: str = ""
    context: dict[str, Any] = Field(default_factory=dict)


def default_stage_status() -> dict[str, StageStatus]:
    return {str(stage): "pending" for stage in ALL_STAGES}


def default_loop_counters() -> dict[str, int]:
    return {
        "limitation": 0,
        "evolve": 0,
        "subset_engineer": 0,
        "fullset_engineer": 0,
        "ablation": 0,
        "peer": 0,
        "meta": 0,
    }


class PipelineState(_Contract):
    """一次流水线会话的**完整可恢复状态**（序列化进 ``pipeline_runs.state_json``）。"""

    run_id: str
    project_id: str
    title: str = ""
    problem_statement: str = ""
    status: PipelineStatus = "pending"
    current_stage: int = 1
    current_role: str | None = None
    step_mode: bool = False

    budget: PipelineBudgetConfig = Field(default_factory=PipelineBudgetConfig)
    #: 可脚本化 Stub 的判决分支（``{"<role_id>": [{...}, ...]}``）
    stub_script: dict[str, Any] = Field(default_factory=dict)

    stage_status: dict[str, StageStatus] = Field(default_factory=default_stage_status)
    stage_entered_count: dict[str, int] = Field(default_factory=dict)

    limitations: LimitationSet | None = None
    seed_ideas: list[IdeaCandidate] = Field(default_factory=list)
    good_ideas: list[IdeaCandidate] = Field(default_factory=list)
    tested_ideas: list[IdeaCandidate] = Field(default_factory=list)
    eliminated_ideas: list[IdeaCandidate] = Field(default_factory=list)
    h_best: IdeaCandidate | None = None

    baseline_artifact: CoderResult | None = None
    best_artifact: CoderResult | None = None
    best_outcome: CoderOutcome | None = None
    #: idea_id → 全量实现产物 / 编码结果（供 h_best 选择与前端展示）
    artifacts: dict[str, CoderResult] = Field(default_factory=dict)
    outcomes: dict[str, CoderOutcome] = Field(default_factory=dict)


    ablation_plan: AblationPlan | None = None
    ablation_verdict: AblationVerdict | None = None
    comparison: ComparisonResult | None = None

    draft: DraftArtifact | None = None
    peer_reviews: list[PeerReviewReport] = Field(default_factory=list)
    meta_reviews: list[MetaReviewDecision] = Field(default_factory=list)
    integrity: IntegrityAuditReport | None = None

    loops: dict[str, int] = Field(default_factory=default_loop_counters)
    role_calls: dict[str, int] = Field(default_factory=dict)
    total_agent_calls: int = 0
    stage6_reentries: int = 0
    finished_reason: str | None = None
    error_message: str | None = None

    # ------------------------------------------------------------- 便捷方法
    @property
    def best_review_score(self) -> float | None:
        if not self.peer_reviews:
            return None
        return max(item.score for item in self.peer_reviews)

    def bump_role_call(self, role_id: str) -> int:
        call_index = int(self.role_calls.get(role_id, 0)) + 1
        self.role_calls[role_id] = call_index
        return call_index

    def bump_loop(self, key: str) -> int:
        value = int(self.loops.get(key, 0)) + 1
        self.loops[key] = value
        return value

    def enter_stage(self, stage: int) -> None:
        self.current_stage = stage
        self.stage_status[str(stage)] = "running"
        self.stage_entered_count[str(stage)] = int(self.stage_entered_count.get(str(stage), 0)) + 1

    def finish_stage(self, stage: int, status: StageStatus = "completed") -> None:
        self.stage_status[str(stage)] = status

    def stage_label(self, stage: int) -> str:
        return STAGE_LABELS.get(stage, f"Stage {stage}")


__all__ = [
    "ALL_STAGES",
    "AgentTaskBrief",
    "AblationComponent",
    "AblationDecision",
    "AblationPlan",
    "AblationVerdict",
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
    "MethodCodeAuditReport",
    "NoveltyCheck",
    "PeerReviewReport",
    "PipelineBudgetConfig",
    "PipelineState",
    "PipelineStatus",
    "RebuttalPlan",
    "RefIntegrityReport",
    "STAGE_LABELS",
    "StageStatus",
    "SpecAuditReport",
    "TERMINAL_PIPELINE_STATUSES",
    "default_loop_counters",
    "default_stage_status",
]
