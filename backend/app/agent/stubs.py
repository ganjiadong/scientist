"""可脚本化 Stub 子 Agent：零真实 LLM 费用跑通全部 6 阶段与所有判决分支。

两类行为：

1. **确定性默认输出**——每个角色都返回符合 :mod:`backend.app.agent.contracts`
   强类型 Schema 的占位结果，且默认取「论文顺利路径」：局限一次通过、子集/全量
   评审 Good、消融 Good、审稿分 ≥ 阈值、元评审 Accept。因此默认 Stub 一定能从
   Stage 1 走到 Stage 6 ``completed``。
2. **脚本化判决分支**——``run_config.stub_script`` 里按 ``role_id`` 配置判决序列，
   第 N 次调用该角色时应用第 N 条；条目支持三种写法：

   .. code-block:: json

      {
        "subset_critic": [{"verdict": "Engineer"}, {"verdict": "Good", "sticky": true}],
        "peer_reviewer":  [{"score": 6.5}, {"score": 8.6, "calls": [2, 3]}],
        "meta_reviewer":  [{"decision": "Refine"}, {"decision": "Accept"}],
        "result_comparator": [{"strictly_better": true}],
        "ablation_critic": [{"verdict": "Refine"}]
      }

   * 顺序消费：第 i 次调用用第 i 条；
   * ``"sticky": true``：该条之后的所有调用都复用它（用于「一直 Bad」这类场景）；
   * ``"calls": [2, 3]``：显式指定命中的调用序号（1 基）。
   * 序列耗尽后回落到确定性默认输出。
"""

from __future__ import annotations

import logging
from typing import Any, Iterable, Mapping

from pydantic import BaseModel

from .base import AgentContext, BaseSubAgent
from .contracts import (
    AblationComponent,
    AblationPlan,
    AblationVerdict,
    AgentTaskBrief,
    CoderResult,
    ComparisonResult,
    CriticVerdict,
    DraftArtifact,
    EvolutionBatch,
    IdeaCandidate,
    IdeaSelection,
    Limitation,
    LimitationSet,
    LimitationVerification,
    MetaReviewDecision,
    MethodCodeAuditReport,
    NoveltyCheck,
    PeerReviewReport,
    RebuttalPlan,
    RefIntegrityReport,
    SpecAuditReport,
)
from .roles import ROLE_REGISTRY, AgentRoleRegistry

logger = logging.getLogger("app.agent.stubs")

#: 脚本条目里不参与「覆盖输出」的控制字段
_CONTROL_KEYS = frozenset({"sticky", "calls", "note"})


class StubScriptError(ValueError):
    """``stub_script`` 结构非法（非列表 / 未知角色 / 条目不是对象）。"""


def validate_stub_script(
    raw: Mapping[str, Any] | None, roles: AgentRoleRegistry | None = None
) -> dict[str, list[dict[str, Any]]]:
    """校验并规范化 ``stub_script``；非法输入抛 :class:`StubScriptError`。"""
    if raw is None:
        return {}
    if not isinstance(raw, Mapping):
        raise StubScriptError("stub_script 必须是 {role_id: [条目, ...]} 形式的对象")
    registry = roles or ROLE_REGISTRY
    normalized: dict[str, list[dict[str, Any]]] = {}
    for role_id, entries in raw.items():
        key = str(role_id).strip()
        if not registry.has(key):
            raise StubScriptError(f"stub_script 引用了未注册的角色: {key}")
        if isinstance(entries, Mapping):
            entries = [dict(entries)]
        if not isinstance(entries, Iterable) or isinstance(entries, (str, bytes)):
            raise StubScriptError(f"stub_script[{key}] 必须是条目列表")
        cleaned: list[dict[str, Any]] = []
        for entry in entries:
            if not isinstance(entry, Mapping):
                raise StubScriptError(f"stub_script[{key}] 的条目必须是对象")
            cleaned.append(dict(entry))
        normalized[key] = cleaned
    return normalized


class StubSubAgent(BaseSubAgent):
    """确定性占位实现 + 脚本化判决分支。"""

    implementation = "stub"

    def __init__(self, *, name: str | None = None) -> None:
        self.name = name or "stub"

    # ------------------------------------------------------------------ 入口
    async def execute(self, ctx: AgentContext, payload: BaseModel) -> BaseModel:
        base = self._default_output(ctx, payload)
        override = self._scripted_override(ctx)
        if override:
            merged = base.model_dump(mode="json") if isinstance(base, BaseModel) else {}
            merged.update(override)
            try:
                return type(base).model_validate(merged)
            except Exception as exc:  # noqa: BLE001 - 脚本写错时应显式失败
                logger.error(
                    "stub_script 覆盖 %s 失败（第 %d 次调用）: %s / override=%s",
                    ctx.role_id,
                    ctx.call_index,
                    exc,
                    override,
                )
                raise StubScriptError(
                    f"stub_script 覆盖 {ctx.role_id} 第 {ctx.call_index} 次调用失败: {exc}"
                ) from exc
        return base

    # -------------------------------------------------------------- 脚本解析
    @staticmethod
    def _payload_dict(payload: BaseModel) -> dict[str, Any]:
        if isinstance(payload, BaseModel):
            return payload.model_dump(mode="json")
        return {}

    def _scripted_override(self, ctx: AgentContext) -> dict[str, Any]:
        entries = ctx.script_entries()
        if not entries:
            return {}
        index = max(1, int(ctx.call_index))
        # 1) 显式 calls 选择器优先
        for entry in entries:
            calls = entry.get("calls")
            if isinstance(calls, (list, tuple)):
                try:
                    if index in {int(item) for item in calls}:
                        return {k: v for k, v in entry.items() if k not in _CONTROL_KEYS}
                except (TypeError, ValueError):
                    raise StubScriptError(
                        f"stub_script[{ctx.role_id}] 的 calls 必须是整数列表: {calls!r}"
                    ) from None
        # 2) 顺序消费 + sticky 复用
        selected: dict[str, Any] | None = None
        for position, entry in enumerate(entries, start=1):
            if position == index:
                selected = entry
                break
            if position < index and entry.get("sticky"):
                selected = entry
        if selected is None:
            return {}
        return {k: v for k, v in selected.items() if k not in _CONTROL_KEYS}

    # ------------------------------------------------------- 确定性默认输出
    def _default_output(self, ctx: AgentContext, payload: BaseModel) -> BaseModel:
        role = ctx.role_id
        data = self._payload_dict(payload)
        call = ctx.call_index
        budget = ctx.budget

        # ---------------- Stage 1
        if role == "limitation_extractor":
            topic = (ctx.problem_statement or data.get("problem_statement") or "研究问题").strip()
            return LimitationSet(
                limitations=[
                    Limitation(
                        limitation_id=f"lim-{call}-1",
                        statement=f"{topic} 在现有方法下对长尾样本失效（stub 占位）",
                        evidence=f"seed-paper-{call}",
                        severity="high",
                    ),
                    Limitation(
                        limitation_id=f"lim-{call}-2",
                        statement="现有评测协议未覆盖计算预算约束（stub 占位）",
                        evidence=f"benchmark-card-{call}",
                        severity="medium",
                    ),
                ],
                round_index=call,
                verified=False,
                summary=f"第 {call} 轮局限提取：2 条待验证局限",
            )
        if role == "limitation_verifier":
            ids = data.get("limitations") or []
            accepted = [
                str(item.get("limitation_id"))
                for item in ids
                if isinstance(item, Mapping) and item.get("limitation_id")
            ]
            return LimitationVerification(
                verified=True,
                accepted_ids=accepted,
                rejected_ids=[],
                rationale="全部局限均有可追溯实证支撑（stub 默认通过）",
                round_index=call,
            )
        if role == "idea_generator":
            round_index = int(data.get("round_index") or ctx.extras.get("round_index") or 1)
            return IdeaCandidate(
                idea_id=f"idea-{call}",
                title=f"候选想法 #{call}：针对局限的稀疏适配方法（stub 占位）",
                summary="把局限转化为可验证的实验假设；由 idea_generator 占位生成。",
                novelty_score=0.0,
                feasibility_score=0.7,
                source="seed",
                round_index=round_index,
                measured=False,
                good=False,
            )
        if role == "novelty_checker":
            idea_id = str(data.get("idea_id") or f"idea-{call}")
            score = round(max(0.05, 0.92 - 0.08 * (call - 1)), 3)
            return NoveltyCheck(
                idea_id=idea_id,
                novelty_score=score,
                is_novel=True,
                rationale="与最近邻工作的差异度足够（stub 占位打分）",
            )

        # ---------------- Stage 2
        if role == "baseline_coder":
            return CoderResult(
                artifact_id="artifact-baseline",
                idea_id="",
                scope="baseline",
                entrypoint="baseline/run.py",
                files={"baseline/run.py": "# stub baseline\nprint('baseline')\n"},
                metrics={"score": 0.5},
                primary_metric="score",
                primary_metric_value=0.5,
                notes="基线代码（每个 run 只生成一次，后续复用）",
            )
        if role in ("subset_coder", "fullset_coder"):
            idea_id = str(data.get("idea_id") or ctx.extras.get("idea_id") or "")
            scope = "subset" if role == "subset_coder" else "fullset"
            value = 0.62 if scope == "subset" else 0.68
            return CoderResult(
                artifact_id=f"artifact-{scope}-{idea_id or call}",
                idea_id=idea_id,
                scope=scope,
                entrypoint=f"{scope}/run.py",
                files={f"{scope}/run.py": f"# stub {scope} for {idea_id}\n"},
                metrics={"score": value},
                primary_metric="score",
                primary_metric_value=value,
                notes=f"{scope} 实现（stub 占位）",
            )
        if role in ("subset_engineer", "fullset_engineer"):
            idea_id = str(data.get("idea_id") or ctx.extras.get("idea_id") or "")
            scope = "subset" if role == "subset_engineer" else "fullset"
            base_value = float(data.get("primary_metric_value") or 0.62)
            return CoderResult(
                artifact_id=f"artifact-{scope}-{idea_id or call}-eng{call}",
                idea_id=idea_id,
                scope=scope,
                entrypoint=f"{scope}/run.py",
                files={f"{scope}/run.py": f"# stub {scope} repaired round {call}\n"},
                metrics={"score": round(base_value + 0.02 * call, 4)},
                primary_metric="score",
                primary_metric_value=round(base_value + 0.02 * call, 4),
                notes=f"第 {call} 次工程精修（stub 占位）",
                engineer_rounds=call,
            )
        if role in ("subset_critic", "fullset_critic"):
            scope = "subset" if role == "subset_critic" else "fullset"
            return CriticVerdict(
                verdict="Good",
                scope=scope,
                score=7.5 if scope == "subset" else 8.0,
                rationale=f"{scope} 实现满足评审要求（stub 默认 Good）",
                required_fixes=[],
                artifact_id=str(data.get("artifact_id") or ""),
            )
        # fold-candidate: spec_auditor 的合规结论可并入 fullset_critic 输出
        if role == "spec_auditor":
            return SpecAuditReport(
                passed=True,
                coverage=0.95,
                mismatches=[],
                rationale="代码与想法规格一致（stub 默认通过）",
            )

        # ---------------- Stage 3
        if role == "idea_evolver":
            round_index = int(data.get("round_index") or ctx.extras.get("round_index") or 2)
            ideas = [
                IdeaCandidate(
                    idea_id=f"idea-evolved-{round_index}-{index}",
                    title=f"进化想法 R{round_index}-{index}（stub 占位）",
                    summary="由已测结果驱动的进化候选。",
                    novelty_score=round(0.8 - 0.05 * index, 3),
                    feasibility_score=0.75,
                    source="evolved",
                    round_index=round_index,
                )
                for index in range(1, budget.n_k + 1)
            ]
            return EvolutionBatch(
                ideas=ideas, round_index=round_index, rationale="基于已测结果进化（stub 占位）"
            )
        if role == "idea_selector":
            candidates = [
                IdeaCandidate.model_validate(item)
                for item in (data.get("candidates") or [])
                if isinstance(item, Mapping)
            ]
            ordered = sorted(candidates, key=lambda item: -item.novelty_score)
            keep = max(1, min(budget.h_best, len(ordered) or 1))
            return IdeaSelection(
                selected=ordered[:keep],
                h_best=keep,
                rationale=f"按 novelty_score 选出 h_best={keep}（stub 占位）",
            )

        # ---------------- Stage 4
        if role == "ablation_planner":
            idea_id = str(data.get("idea_id") or ctx.extras.get("idea_id") or "")
            return AblationPlan(
                plan_id=f"ablation-plan-{call}",
                idea_id=idea_id,
                components=[
                    AblationComponent(component="核心模块", expectation="移除后指标显著下降"),
                    AblationComponent(component="辅助损失", expectation="移除后指标小幅下降"),
                ],
                metric="score",
                rationale="消融计划（stub 占位）",
            )
        if role == "ablation_coder":
            idea_id = str(data.get("idea_id") or ctx.extras.get("idea_id") or "")
            return CoderResult(
                artifact_id=f"artifact-ablation-{call}",
                idea_id=idea_id,
                scope="ablation",
                entrypoint="ablation/run.py",
                files={"ablation/run.py": "# stub ablation\n"},
                metrics={"score": 0.66},
                primary_metric="score",
                primary_metric_value=0.66,
                notes="消融实验结果（stub 占位）",
            )
        if role == "ablation_critic":
            return AblationVerdict(
                verdict="Good",
                score=8.0,
                rationale="消融结论充分（stub 默认 Good）",
                required_fixes=[],
                artifact_id=str(data.get("artifact_id") or ""),
            )
        if role == "result_comparator":
            baseline_value = float(
                data.get("baseline_metric_value")
                or data.get("primary_metric_value")
                or 0.68
            )
            candidate = data.get("candidate")
            candidate_value = baseline_value
            if isinstance(candidate, Mapping):
                candidate_value = float(candidate.get("primary_metric_value") or baseline_value)
            else:
                candidate_value = float(
                    data.get("candidate_metric_value") or baseline_value + 0.02
                )
            return ComparisonResult(
                strictly_better=candidate_value > baseline_value,
                baseline_metric_value=baseline_value,
                candidate_metric_value=candidate_value,
                delta=round(candidate_value - baseline_value, 4),
                rationale="严格比较（stub 由指标差值推导）",
            )

        # ---------------- Stage 5
        if role == "initial_drafter":
            title = str(data.get("title") or ctx.extras.get("title") or "论文初稿")
            return DraftArtifact(
                draft_id=f"draft-{call}",
                title=title,
                sections={
                    "abstract": "（stub 占位）本文提出……",
                    "method": "（stub 占位）方法章节",
                    "experiments": "（stub 占位）实验章节",
                },
                word_count=1200,
                revision_index=0,
            )
        if role == "peer_reviewer":
            threshold = float(budget.review_accept_threshold)
            score = round(max(threshold + 0.5, 8.5), 2)
            return PeerReviewReport(
                score=score,
                decision="Accept",
                summary="初稿达到接收线（stub 默认通过）",
                strengths=["问题定义清晰"],
                weaknesses=["消融讨论可再展开"],
                required_revisions=[],
                review_index=call,
            )
        if role == "rebuttal_planner":
            return RebuttalPlan(
                plan_id=f"rebuttal-plan-{call}",
                response_points=["逐条回应评审意见（stub 占位）"],
                revision_targets=["experiments", "related_work"],
                rationale="把评审意见拆成可执行修改（stub 占位）",
            )
        if role in ("rebuttal_coder", "paper_enhancer"):
            revision = call
            return DraftArtifact(
                draft_id=f"draft-{role}-{call}",
                title=str(data.get("title") or ctx.extras.get("title") or "论文修订稿"),
                sections={
                    "abstract": "（stub 占位）修订后的摘要",
                    "method": "（stub 占位）修订后的方法",
                    "experiments": "（stub 占位）补充实验与消融",
                },
                word_count=1400 + 100 * revision,
                revision_index=revision,
                rebuttal_notes="（stub 占位）作者答复要点",
            )

        # ---------------- Stage 6
        if role == "meta_reviewer":
            score = float(data.get("score") or 0.0)
            threshold = float(budget.review_accept_threshold)
            return MetaReviewDecision(
                decision="Accept",
                score=round(max(score, threshold + 0.8), 2),
                rationale="同行评审与实验结论一致，建议接收（stub 默认 Accept）",
                targeted_fixes=[],
                review_index=call,
            )
        if role == "ref_verifier":
            return RefIntegrityReport(passed=True, checked=12, suspicious=[])
        if role == "method_code_auditor":
            return MethodCodeAuditReport(passed=True, checked=8, mismatches=[])

        # ---------------- 兜底
        logger.warning("角色 %s 没有专用 Stub 输出，返回通用 AgentTaskBrief", role)
        return AgentTaskBrief(task=role, round_index=call)


__all__ = ["StubScriptError", "StubSubAgent", "validate_stub_script"]
