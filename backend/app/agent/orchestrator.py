"""ScientistTwo 六阶段异步状态机编排引擎（arXiv:2609.19644v1 §3.1–§3.6）。

状态机（与论文逐条对应，括号内为预算参数）::

    Stage 1  limitation_extractor ↔ limitation_verifier (max_limitation_rounds)
             idea_generator ↔ novelty_checker 收集 n_seed 个种子并按 novelty_score 降序
    Stage 2  run_a_coder(idea) = baseline_coder(每 run 一次)
             → subset_coder → subset_critic
                 Bad      → 淘汰
                 Engineer → subset_engineer ×(≤n_eng) → 重审
                 Good     → fullset_coder → fullset_critic
                              Engineer → fullset_engineer ×(≤n_eng) → 重审
                              Good     → spec_auditor
    Stage 3  首轮评估 top-n_0；此后 ≤max_evolve_rounds 轮：
             idea_evolver(n_k) + 未测种子(n_e) → run_a_coder
             累计 Good ≥ target_good_ideas 早停；0 Good → no_improvement；
             否则 idea_selector 选出 h_best
    Stage 4  ablation_planner → ablation_coder → ablation_critic
             Refine（≤n_abl）→ fullset_engineer + result_comparator
                  strictly_better=True  → 更新 h_best 产出并重跑消融
                  strictly_better=False → 丢弃回滚，保留原 h_best
    Stage 5  initial_drafter → peer_reviewer（score ≥ review_accept_threshold 早停）
             否则（≤n_peer）rebuttal_planner → rebuttal_coder → paper_enhancer → 重审
    Stage 6  meta_reviewer
             Accept  → ref_verifier + method_code_auditor → completed
             Refine（≤n_meta）→ fullset_engineer + result_comparator
                  strictly_better=True  → 更新 h_best 并回跳 Stage 4 → 5 → 6
                  strictly_better=False → 保留原最优产出并 completed

关键机制：

* **硬预算守卫**：每阶段轮次上限 + ``max_total_agent_calls`` 总调用上限；
* **断点持久化**：每执行完一个子 Agent 立刻把整份 ``PipelineState`` 写回
  ``pipeline_runs.state_json``，同时往 ``timeline_events`` 写审计事件；
* **按角色实时选配模型**：每次调用**之前**重新从库读本会话的角色覆盖表并解析
  ``LLMProfile``，因此会话内热切换对下一次调用立即生效，且在途步骤不受影响；
* **暂停 / 单步 / 恢复 / 取消**：每个子 Agent 调用前检查信号；``step_mode`` 下
  每执行完一个子 Agent 自动进入 ``paused``。
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

from pydantic import BaseModel

from ..core.config_manager import ConfigManager
from ..core.database import Database
from ..core.models import PipelineRun, TimelineEvent, dumps_json, loads_json
from ..services.workspace import EXPERIMENTS_DIRNAME, ensure_experiment_dirs
from .base import AgentContext, AgentWorkspace, SubAgentRegistry
from .contracts import (
    CoderOutcome,
    CoderResult,
    ComparisonResult,
    CriticVerdict,
    IdeaCandidate,
    IdeaSelection,
    IntegrityAuditReport,
    MethodCodeAuditReport,
    RefIntegrityReport,
    LimitationSet,
    LimitationVerification,
    MetaReviewDecision,
    NoveltyCheck,
    PeerReviewReport,
    PipelineState,
    SpecAuditReport,
    AblationPlan,
    AblationVerdict,
    AgentTaskBrief,
    DraftArtifact,
    EvolutionBatch,
    RebuttalPlan,
)
from .roles import ROLE_REGISTRY, AgentRoleRegistry

logger = logging.getLogger("app.agent.orchestrator")

# ---------------------------------------------------------------------------
# 事件类型（全部写进 timeline_events.event_type）
# ---------------------------------------------------------------------------
EVENT_PIPELINE_STARTED = "pipeline_started"
EVENT_STAGE_ENTERED = "stage_entered"
EVENT_AGENT_INVOKED = "agent_invoked"
EVENT_AGENT_COMPLETED = "agent_completed"
EVENT_CRITIC_VERDICT = "critic_verdict"
EVENT_MODEL_SWITCHED = "model_switched"
EVENT_PIPELINE_PAUSED = "pipeline_paused"
EVENT_PIPELINE_FINISHED = "pipeline_finished"

PIPELINE_EVENT_TYPES: tuple[str, ...] = (
    EVENT_PIPELINE_STARTED,
    EVENT_STAGE_ENTERED,
    EVENT_AGENT_INVOKED,
    EVENT_AGENT_COMPLETED,
    EVENT_CRITIC_VERDICT,
    EVENT_MODEL_SWITCHED,
    EVENT_PIPELINE_PAUSED,
    EVENT_PIPELINE_FINISHED,
)


class PipelineCancelled(Exception):
    """收到取消信号。"""


class PipelineBudgetExceeded(Exception):
    """硬预算守卫触发（轮次或总调用数超限）。"""


class PipelineNoImprovement(Exception):
    """Stage 3 没有任何想法通过全量评审。"""


class PipelineBusyError(RuntimeError):
    """同一个流水线会话已有在跑的后台任务。"""


# ---------------------------------------------------------------------------
# 运行时控制块
# ---------------------------------------------------------------------------
class PipelineGate:
    """单步 / 恢复的放行闸门（计数器 + 事件，杜绝「放行信号丢失」竞态）。

    用裸 ``asyncio.Event`` 时存在经典丢失唤醒窗口：编排器刚 ``clear()`` 而
    API 恰好在此之前 ``set()``，信号就被吞掉，单步会一直卡住。这里改成
    「先累计许可数，再按需唤醒」，``wait_permit()`` 每次消费一个许可。
    """

    def __init__(self) -> None:
        self._permits = 0
        self._event = asyncio.Event()

    @property
    def permits(self) -> int:
        return self._permits

    def release(self) -> None:
        """放行一次（可早于 ``wait_permit()`` 调用，不会丢失）。"""
        self._permits += 1
        self._event.set()

    def clear(self) -> None:
        self._permits = 0
        self._event.clear()

    async def wait_permit(self) -> None:
        while self._permits == 0:
            self._event.clear()
            if self._permits:  # release() 发生在 clear() 之前
                break
            await self._event.wait()
        self._permits -= 1


@dataclass
class PipelineRuntime:
    """一个会话的控制信号（暂停 / 单步 / 取消 / 后台任务）。"""

    run_id: str
    task: asyncio.Task | None = None
    paused: bool = False
    pause_requested: bool = False
    cancel_requested: bool = False
    step_mode: bool = False
    gate: PipelineGate = field(default_factory=PipelineGate)

    def reset(self) -> None:
        self.paused = False
        self.pause_requested = False
        self.cancel_requested = False
        self.gate.clear()

    @property
    def running(self) -> bool:
        return self.task is not None and not self.task.done()


# ---------------------------------------------------------------------------
# 编排器
# ---------------------------------------------------------------------------
class ScientistTwoOrchestrator:
    """6 阶段状态机引擎。"""

    def __init__(
        self,
        *,
        database: Database,
        config_manager: ConfigManager,
        roles: AgentRoleRegistry | None = None,
        agents: SubAgentRegistry | None = None,
    ) -> None:
        self._db = database
        self._cfg = config_manager
        self.roles = roles or ROLE_REGISTRY
        self.agents = agents or SubAgentRegistry(self.roles)

    # ------------------------------------------------------------------ 入口
    async def execute(
        self,
        runtime: PipelineRuntime,
        state: PipelineState,
        project_root: Path,
    ) -> PipelineState:
        """从当前 ``state`` 开始推进，直到完成 / 终止 / 暂停 / 失败。"""
        state.status = "running"
        state.error_message = None
        await self._persist(state)
        await self._emit(
            state,
            EVENT_PIPELINE_STARTED,
            {
                "title": state.title,
                "problem_statement": state.problem_statement,
                "step_mode": state.step_mode,
                "budget": state.budget.model_dump(mode="json"),
                "stage": state.current_stage,
            },
        )
        workspace = self._build_workspace(state, project_root)
        try:
            await self._drive(runtime, state, workspace)
        except PipelineCancelled:
            state.status = "cancelled"
            state.current_role = None
            state.finished_reason = "用户取消"
            logger.info("流水线 %s 已取消", state.run_id)
        except PipelineNoImprovement as exc:
            state.status = "no_improvement"
            state.current_role = None
            state.finished_reason = str(exc)
            logger.info("流水线 %s 无改进终态: %s", state.run_id, exc)
        except PipelineBudgetExceeded as exc:
            state.status = "failed"
            state.error_message = str(exc)
            state.finished_reason = "预算守卫触发"
            logger.warning("流水线 %s 触发硬预算守卫: %s", state.run_id, exc)
        except asyncio.CancelledError:  # pragma: no cover - 强制取消路径
            state.status = "cancelled"
            state.finished_reason = "任务被强制取消"
            await self._persist(state)
            raise
        except Exception as exc:  # noqa: BLE001 - 任何子 Agent 异常都转成 failed
            state.status = "failed"
            state.error_message = f"{type(exc).__name__}: {exc}"
            state.finished_reason = "执行异常"
            logger.exception("流水线 %s 执行失败", state.run_id)
        finally:
            state.current_role = None
            await self._persist(state)
            await self._emit(
                state,
                EVENT_PIPELINE_FINISHED,
                {
                    "status": state.status,
                    "stage": state.current_stage,
                    "finished_reason": state.finished_reason,
                    "total_agent_calls": state.total_agent_calls,
                    "good_ideas": len(state.good_ideas),
                    "best_review_score": state.best_review_score,
                },
            )
        return state

    # ------------------------------------------------------------- 阶段驱动
    async def _drive(
        self, runtime: PipelineRuntime, state: PipelineState, workspace: AgentWorkspace
    ) -> None:
        # 断点续跑：已完成的阶段直接跳过（阶段级恢复），未完成的阶段重新推进
        if state.stage_status.get("1") != "completed":
            await self._stage1(runtime, state, workspace)
        if state.stage_status.get("3") != "completed":
            await self._stage3(runtime, state, workspace)
        # Stage 4 → 5 → 6；Stage 6 的 Refine 严格更优时回跳 Stage 4
        while True:
            if state.stage_status.get("4") != "completed":
                await self._stage4(runtime, state, workspace)
            if state.stage_status.get("5") != "completed":
                await self._stage5(runtime, state, workspace)
            if state.stage_status.get("6") != "completed":
                reentry = await self._stage6(runtime, state, workspace)
                if reentry:
                    continue
                break
            # Stage 6 已完成但没有定终态（异常中断在写终态之前）→ 收敛为 completed
            if state.status in ("pending", "running", "paused"):
                state.status = "completed"
                state.finished_reason = state.finished_reason or "断点续跑：所有阶段均已完成"
                await self._persist(state)
            break

    # ------------------------------------------------------------------ Gate
    async def _gate(self, runtime: PipelineRuntime, state: PipelineState) -> None:
        """子 Agent 调用前检查取消/暂停信号（暂停态在此阻塞等待）。"""
        if runtime.cancel_requested:
            raise PipelineCancelled()
        if runtime.pause_requested and not runtime.paused:
            runtime.paused = True
            runtime.pause_requested = False
        if not runtime.paused:
            if state.status != "running":
                state.status = "running"
                await self._persist(state)
            return
        state.status = "paused"
        # 先写审计事件再落 paused 状态：界面上看到 paused 时，事件一定已经可查
        await self._emit(
            state,
            EVENT_PIPELINE_PAUSED,
            {
                "stage": state.current_stage,
                "current_role": state.current_role,
                "loops": dict(state.loops),
                "total_agent_calls": state.total_agent_calls,
            },
        )
        await self._persist(state)
        await runtime.gate.wait_permit()
        if runtime.cancel_requested:
            raise PipelineCancelled()
        if state.status != "running":
            state.status = "running"
            await self._persist(state)

    # --------------------------------------------------------------- 子 Agent
    async def _invoke(
        self,
        runtime: PipelineRuntime,
        state: PipelineState,
        workspace: AgentWorkspace,
        stage: int,
        role_id: str,
        payload: BaseModel,
    ) -> BaseModel:
        """执行一次子 Agent 调用（含预算守卫、实时模型解析与审计事件）。"""
        role = self.roles.get(role_id)
        state.current_role = role_id
        state.current_stage = stage
        call_index = state.bump_role_call(role_id)
        state.total_agent_calls += 1
        if state.total_agent_calls > state.budget.max_total_agent_calls:
            raise PipelineBudgetExceeded(
                f"子 Agent 调用总数超过硬预算 {state.budget.max_total_agent_calls}"
                f"（当前角色 {role_id}）"
            )
        await self._gate(runtime, state)

        # ★ 热切换关键点：每次调用前重新读取本会话覆盖表并实时解析模型
        overrides = await self.read_overrides(state.run_id)
        resolved = self._cfg.resolve_agent_model(role_id, overrides)
        agent = self.agents.resolve(role_id)
        context = AgentContext(
            run_id=state.run_id,
            project_id=state.project_id,
            stage=stage,
            role=role,
            budget=state.budget,
            workspace=workspace,
            llm_profile=resolved.profile,
            llm_profile_name=resolved.llm_profile_name,
            model=resolved.model,
            provider=resolved.provider,
            profile_source=resolved.source,
            call_index=call_index,
            problem_statement=state.problem_statement,
            stub_script=dict(state.stub_script),
            extras={
                "title": state.title,
                "idea_id": state.h_best.idea_id if state.h_best else "",
                "round_index": state.current_stage,
            },
        )
        await self._emit(
            state,
            EVENT_AGENT_INVOKED,
            {
                "stage": stage,
                "role_id": role_id,
                "role_display_name": role.display_name,
                "call_index": call_index,
                "llm_profile_name": resolved.llm_profile_name,
                "model": resolved.model,
                "provider": resolved.provider,
                "model_source": resolved.source,
                "implementation": agent.implementation,
            },
        )

        started = time.perf_counter()
        output = await agent.execute(context, payload)
        duration_ms = round((time.perf_counter() - started) * 1000, 2)
        if not isinstance(output, BaseModel):
            raise TypeError(f"子 Agent {role_id} 返回了非 Pydantic 模型: {type(output)!r}")

        output_dump = output.model_dump(mode="json")
        await self._emit(
            state,
            EVENT_AGENT_COMPLETED,
            {
                "stage": stage,
                "role_id": role_id,
                "role_display_name": role.display_name,
                "group": role.group,
                "call_index": call_index,
                "llm_profile_name": resolved.llm_profile_name,
                "model": resolved.model,
                "provider": resolved.provider,
                "model_source": resolved.source,
                "implementation": agent.implementation,
                "duration_ms": duration_ms,
                "output_type": type(output).__name__,
                "output_summary": self._summarize(output),
                "output": output_dump,
            },
        )
        verdict = self._verdict_payload(output)
        if verdict is not None:
            await self._emit(
                state,
                EVENT_CRITIC_VERDICT,
                {
                    "stage": stage,
                    "role_id": role_id,
                    **verdict,
                },
            )

        # 单步模式以 runtime 为准（界面「继续自动」会把 runtime.step_mode 关掉）
        state.step_mode = runtime.step_mode
        await self._persist(state)
        if runtime.step_mode and not runtime.cancel_requested:
            # 单步调试：每执行完一个子 Agent 自动进入 paused
            runtime.paused = True
        return output

    # -------------------------------------------------------------- Stage 1
    async def _stage1(
        self, runtime: PipelineRuntime, state: PipelineState, workspace: AgentWorkspace
    ) -> None:
        state.enter_stage(1)
        await self._emit(state, EVENT_STAGE_ENTERED, {"stage": 1, "label": state.stage_label(1)})

        limitation_set: LimitationSet | None = None
        for round_index in range(1, state.budget.max_limitation_rounds + 1):
            state.bump_loop("limitation")
            extracted = await self._invoke(
                runtime,
                state,
                workspace,
                1,
                "limitation_extractor",
                AgentTaskBrief(
                    task="extract_limitations",
                    round_index=round_index,
                    problem_statement=state.problem_statement,
                ),
            )
            assert isinstance(extracted, LimitationSet)
            verified = await self._invoke(
                runtime, state, workspace, 1, "limitation_verifier", extracted
            )
            assert isinstance(verified, LimitationVerification)
            limitation_set = extracted.model_copy(
                update={"round_index": round_index, "verified": bool(verified.verified)}
            )
            state.limitations = limitation_set
            if verified.verified:
                break
        if limitation_set is None:  # pragma: no cover - 预算下限保证至少一轮
            raise RuntimeError("Stage 1 未产出任何局限集合")

        seeds: list[IdeaCandidate] = []
        for index in range(1, state.budget.n_seed + 1):
            candidate = await self._invoke(
                runtime,
                state,
                workspace,
                1,
                "idea_generator",
                AgentTaskBrief(
                    task="generate_idea",
                    index=index,
                    round_index=1,
                    problem_statement=state.problem_statement,
                    context={"limitations": limitation_set.model_dump(mode="json")},
                ),
            )
            assert isinstance(candidate, IdeaCandidate)
            novelty = await self._invoke(
                runtime, state, workspace, 1, "novelty_checker", candidate
            )
            assert isinstance(novelty, NoveltyCheck)
            seeds.append(
                candidate.model_copy(
                    update={
                        "novelty_score": float(novelty.novelty_score),
                        "round_index": 1,
                        "source": "seed",
                    }
                )
            )
        state.seed_ideas = sorted(seeds, key=lambda item: (-item.novelty_score, item.idea_id))[
            : state.budget.n_seed
        ]
        state.finish_stage(1)
        await self._persist(state)

    # -------------------------------------------------------------- Stage 3
    async def _stage3(
        self, runtime: PipelineRuntime, state: PipelineState, workspace: AgentWorkspace
    ) -> None:
        state.enter_stage(3)
        await self._emit(state, EVENT_STAGE_ENTERED, {"stage": 3, "label": state.stage_label(3)})
        budget = state.budget

        await self._test_batch(
            runtime, state, workspace, state.seed_ideas[: budget.n_0], round_index=1
        )
        rounds = 1
        while (
            len(state.good_ideas) < budget.target_good_ideas
            and rounds <= budget.max_evolve_rounds
        ):
            evolve_round = state.bump_loop("evolve") + 1
            evolved = await self._invoke(
                runtime,
                state,
                workspace,
                3,
                "idea_evolver",
                AgentTaskBrief(
                    task="evolve_ideas",
                    round_index=evolve_round,
                    context={
                        "good": [item.model_dump(mode="json") for item in state.good_ideas],
                        "eliminated": [
                            item.model_dump(mode="json") for item in state.eliminated_ideas
                        ],
                    },
                ),
            )
            assert isinstance(evolved, EvolutionBatch)
            tested_ids = {item.idea_id for item in state.tested_ideas}
            untested = [item for item in state.seed_ideas if item.idea_id not in tested_ids][
                : budget.n_e
            ]
            batch = [
                idea.model_copy(update={"source": "evolved", "round_index": evolve_round})
                for idea in evolved.ideas
            ] + [idea.model_copy(update={"source": "merged"}) for idea in untested]
            await self._test_batch(runtime, state, workspace, batch, round_index=evolve_round)
            rounds += 1

        if not state.good_ideas:
            state.finish_stage(3, "failed")
            raise PipelineNoImprovement("Stage 3 累计 0 个 Good 想法，终止为 no_improvement")

        selection = await self._invoke(
            runtime,
            state,
            workspace,
            3,
            "idea_selector",
            AgentTaskBrief(
                task="select_best_ideas",
                context={
                    "candidates": [item.model_dump(mode="json") for item in state.good_ideas],
                    "h_best": budget.h_best,
                },
            ),
        )
        assert isinstance(selection, IdeaSelection)
        chosen = selection.selected[0] if selection.selected else state.good_ideas[0]
        state.h_best = chosen
        state.best_outcome = state.outcomes.get(chosen.idea_id)
        state.best_artifact = state.artifacts.get(chosen.idea_id) or state.baseline_artifact
        # Stage 2（run_a_coder）由 Stage 3 统一驱动，这里一并收尾
        state.finish_stage(2)
        state.finish_stage(3)
        await self._persist(state)

    async def _test_batch(
        self,
        runtime: PipelineRuntime,
        state: PipelineState,
        workspace: AgentWorkspace,
        batch: list[IdeaCandidate],
        *,
        round_index: int,
    ) -> None:
        """把一批想法依次送进 ``run_a_coder``，累计 Good 到 target 即早停。"""
        for idea in batch:
            if any(existing.idea_id == idea.idea_id for existing in state.tested_ideas):
                continue
            outcome = await self._run_a_coder(runtime, state, workspace, idea)
            measured = idea.model_copy(
                update={"measured": True, "good": outcome.good, "round_index": round_index}
            )
            state.tested_ideas.append(measured)
            state.outcomes[idea.idea_id] = outcome
            if outcome.good:
                state.good_ideas.append(measured)
            else:
                state.eliminated_ideas.append(measured)
            if len(state.good_ideas) >= state.budget.target_good_ideas:
                break

    # -------------------------------------------------------------- Stage 2
    async def _run_a_coder(
        self,
        runtime: PipelineRuntime,
        state: PipelineState,
        workspace: AgentWorkspace,
        idea: IdeaCandidate,
    ) -> CoderOutcome:
        """Stage 2 的复用单元：baseline → subset → critic → fullset → critic → spec。"""
        state.enter_stage(2)
        await self._emit(
            state,
            EVENT_STAGE_ENTERED,
            {"stage": 2, "label": state.stage_label(2), "idea_id": idea.idea_id},
        )
        if state.baseline_artifact is None:
            baseline = await self._invoke(
                runtime,
                state,
                workspace,
                2,
                "baseline_coder",
                AgentTaskBrief(task="code_baseline", problem_statement=state.problem_statement),
            )
            assert isinstance(baseline, CoderResult)
            state.baseline_artifact = baseline

        brief = AgentTaskBrief(
            task="code_idea",
            idea_id=idea.idea_id,
            title=idea.title,
            context={
                "idea": idea.model_dump(mode="json"),
                "baseline_artifact_id": state.baseline_artifact.artifact_id,
            },
        )
        subset = await self._invoke(runtime, state, workspace, 2, "subset_coder", brief)
        assert isinstance(subset, CoderResult)
        verdict = await self._invoke(runtime, state, workspace, 2, "subset_critic", subset)
        assert isinstance(verdict, CriticVerdict)
        engineer_rounds = 0
        while verdict.verdict == "Engineer" and engineer_rounds < state.budget.n_eng:
            engineer_rounds += 1
            state.bump_loop("subset_engineer")
            subset = await self._invoke(
                runtime,
                state,
                workspace,
                2,
                "subset_engineer",
                subset.model_copy(
                    update={"notes": "; ".join(verdict.required_fixes) or "subset engineer"}
                ),
            )
            assert isinstance(subset, CoderResult)
            verdict = await self._invoke(runtime, state, workspace, 2, "subset_critic", subset)
            assert isinstance(verdict, CriticVerdict)
        if verdict.verdict != "Good":
            state.current_stage = 3
            return CoderOutcome(
                idea_id=idea.idea_id,
                good=False,
                subset_verdict=verdict.verdict,
                artifact_id=subset.artifact_id,
                primary_metric_value=subset.primary_metric_value,
                engineer_rounds=engineer_rounds,
                eliminated_at="subset",
            )

        fullset = await self._invoke(runtime, state, workspace, 2, "fullset_coder", brief)
        assert isinstance(fullset, CoderResult)
        full_verdict = await self._invoke(
            runtime, state, workspace, 2, "fullset_critic", fullset
        )
        assert isinstance(full_verdict, CriticVerdict)
        while full_verdict.verdict == "Engineer" and engineer_rounds < state.budget.n_eng:
            engineer_rounds += 1
            state.bump_loop("fullset_engineer")
            fullset = await self._invoke(
                runtime,
                state,
                workspace,
                2,
                "fullset_engineer",
                fullset.model_copy(
                    update={"notes": "; ".join(full_verdict.required_fixes) or "fullset engineer"}
                ),
            )
            assert isinstance(fullset, CoderResult)
            full_verdict = await self._invoke(
                runtime, state, workspace, 2, "fullset_critic", fullset
            )
            assert isinstance(full_verdict, CriticVerdict)
        if full_verdict.verdict != "Good":
            state.current_stage = 3
            return CoderOutcome(
                idea_id=idea.idea_id,
                good=False,
                subset_verdict=verdict.verdict,
                fullset_verdict=full_verdict.verdict,
                artifact_id=fullset.artifact_id,
                primary_metric_value=fullset.primary_metric_value,
                engineer_rounds=engineer_rounds,
                eliminated_at="fullset",
            )

        # fold-candidate: 若收敛到 23 个角色，spec_auditor 可并入 fullset_critic 输出
        audit = await self._invoke(runtime, state, workspace, 2, "spec_auditor", fullset)
        assert isinstance(audit, SpecAuditReport)
        state.artifacts[idea.idea_id] = fullset
        state.current_stage = 3
        if not audit.passed:
            return CoderOutcome(
                idea_id=idea.idea_id,
                good=False,
                subset_verdict=verdict.verdict,
                fullset_verdict=full_verdict.verdict,
                spec_audit_passed=False,
                artifact_id=fullset.artifact_id,
                primary_metric_value=fullset.primary_metric_value,
                engineer_rounds=engineer_rounds,
                eliminated_at="spec",
            )
        return CoderOutcome(
            idea_id=idea.idea_id,
            good=True,
            subset_verdict=verdict.verdict,
            fullset_verdict=full_verdict.verdict,
            spec_audit_passed=True,
            artifact_id=fullset.artifact_id,
            primary_metric_value=fullset.primary_metric_value,
            engineer_rounds=engineer_rounds,
        )

    # -------------------------------------------------------------- Stage 4
    async def _stage4(
        self, runtime: PipelineRuntime, state: PipelineState, workspace: AgentWorkspace
    ) -> None:
        state.enter_stage(4)
        await self._emit(state, EVENT_STAGE_ENTERED, {"stage": 4, "label": state.stage_label(4)})
        idea = state.h_best
        plan = await self._invoke(
            runtime,
            state,
            workspace,
            4,
            "ablation_planner",
            AgentTaskBrief(
                task="plan_ablation",
                idea_id=idea.idea_id if idea else "",
                context={
                    "idea": idea.model_dump(mode="json") if idea else {},
                    "artifact": (
                        state.best_artifact.model_dump(mode="json")
                        if state.best_artifact is not None
                        else {}
                    ),
                },
            ),
        )
        assert isinstance(plan, AblationPlan)
        state.ablation_plan = plan

        rounds = 0
        while True:
            rounds += 1
            state.bump_loop("ablation")
            ablation = await self._invoke(runtime, state, workspace, 4, "ablation_coder", plan)
            assert isinstance(ablation, CoderResult)
            verdict = await self._invoke(
                runtime, state, workspace, 4, "ablation_critic", ablation
            )
            assert isinstance(verdict, AblationVerdict)
            state.ablation_verdict = verdict
            if verdict.verdict == "Good" or rounds > state.budget.n_abl:
                break
            engineered = await self._invoke(
                runtime,
                state,
                workspace,
                4,
                "fullset_engineer",
                ablation.model_copy(
                    update={"notes": "; ".join(verdict.required_fixes) or "ablation refine"}
                ),
            )
            assert isinstance(engineered, CoderResult)
            comparison = await self._invoke(
                runtime,
                state,
                workspace,
                4,
                "result_comparator",
                ComparisonResult(
                    baseline_metric_value=(
                        state.best_artifact.primary_metric_value
                        if state.best_artifact is not None
                        else 0.0
                    ),
                    candidate_metric_value=engineered.primary_metric_value,
                    delta=round(
                        engineered.primary_metric_value
                        - (
                            state.best_artifact.primary_metric_value
                            if state.best_artifact is not None
                            else 0.0
                        ),
                        4,
                    ),
                ),
            )
            assert isinstance(comparison, ComparisonResult)
            state.comparison = comparison
            if not comparison.strictly_better:
                # 丢弃回滚：保留原 h_best 与最优产出
                logger.info("流水线 %s Stage 4 Refine 非严格更优，丢弃并保留原 h_best", state.run_id)
                break
            self._adopt_engineered(state, engineered)
        state.finish_stage(4)
        await self._persist(state)

    # -------------------------------------------------------------- Stage 5
    async def _stage5(
        self, runtime: PipelineRuntime, state: PipelineState, workspace: AgentWorkspace
    ) -> None:
        state.enter_stage(5)
        await self._emit(state, EVENT_STAGE_ENTERED, {"stage": 5, "label": state.stage_label(5)})
        draft = await self._invoke(
            runtime,
            state,
            workspace,
            5,
            "initial_drafter",
            AgentTaskBrief(
                task="write_draft",
                title=state.title or "论文初稿",
                idea_id=state.h_best.idea_id if state.h_best else "",
                context={
                    "idea": state.h_best.model_dump(mode="json") if state.h_best else {},
                    "comparison": (
                        state.comparison.model_dump(mode="json") if state.comparison else {}
                    ),
                },
            ),
        )
        assert isinstance(draft, DraftArtifact)
        state.draft = draft
        review = await self._invoke(runtime, state, workspace, 5, "peer_reviewer", draft)
        assert isinstance(review, PeerReviewReport)
        state.peer_reviews.append(review)

        rounds = 0
        while review.score < state.budget.review_accept_threshold and rounds < state.budget.n_peer:
            rounds += 1
            state.bump_loop("peer")
            rebuttal_plan = await self._invoke(
                runtime, state, workspace, 5, "rebuttal_planner", review
            )
            assert isinstance(rebuttal_plan, RebuttalPlan)
            revised = await self._invoke(
                runtime, state, workspace, 5, "rebuttal_coder", rebuttal_plan
            )
            assert isinstance(revised, DraftArtifact)
            enhanced = await self._invoke(
                runtime, state, workspace, 5, "paper_enhancer", revised
            )
            assert isinstance(enhanced, DraftArtifact)
            state.draft = enhanced
            review = await self._invoke(runtime, state, workspace, 5, "peer_reviewer", enhanced)
            assert isinstance(review, PeerReviewReport)
            state.peer_reviews.append(review)
        state.finish_stage(5)
        await self._persist(state)

    # -------------------------------------------------------------- Stage 6
    async def _stage6(
        self, runtime: PipelineRuntime, state: PipelineState, workspace: AgentWorkspace
    ) -> bool:
        """返回 ``True`` 表示需要回跳 Stage 4 → 5 → 6。"""
        state.enter_stage(6)
        await self._emit(state, EVENT_STAGE_ENTERED, {"stage": 6, "label": state.stage_label(6)})
        meta = await self._invoke(
            runtime,
            state,
            workspace,
            6,
            "meta_reviewer",
            state.peer_reviews[-1] if state.peer_reviews else PeerReviewReport(),
        )
        assert isinstance(meta, MetaReviewDecision)
        state.meta_reviews.append(meta)

        if meta.decision == "Accept":
            references = await self._invoke(
                runtime, state, workspace, 6, "ref_verifier", state.draft or DraftArtifact(draft_id="")
            )
            method_code = await self._invoke(
                runtime,
                state,
                workspace,
                6,
                "method_code_auditor",
                state.best_artifact or CoderResult(artifact_id="", scope="fullset"),
            )
            issues: list[str] = []
            if not getattr(references, "passed", True):
                issues.extend(getattr(references, "suspicious", []) or ["引用核验未通过"])
            if not getattr(method_code, "passed", True):
                issues.extend(getattr(method_code, "mismatches", []) or ["方法-代码审计未通过"])
            state.integrity = IntegrityAuditReport(
                passed=not issues,
                references=(
                    references
                    if isinstance(references, RefIntegrityReport)
                    else RefIntegrityReport()
                ),
                method_code=(
                    method_code
                    if isinstance(method_code, MethodCodeAuditReport)
                    else MethodCodeAuditReport()
                ),
                issues=issues,
            )
            state.finish_stage(6)
            state.status = "completed"
            state.finished_reason = (
                "元评审 Accept 且完整性审计通过" if not issues else "元评审 Accept（完整性审计有问题项）"
            )
            await self._persist(state)
            return False

        # ---------------- Refine 分支
        meta_round = state.bump_loop("meta")
        if meta_round > state.budget.n_meta:
            state.finish_stage(6)
            state.status = "completed"
            state.finished_reason = "Stage 6 Refine 轮次用尽，保留原最优产出"
            await self._persist(state)
            return False

        base_artifact = state.best_artifact or state.baseline_artifact
        engineered = await self._invoke(
            runtime,
            state,
            workspace,
            6,
            "fullset_engineer",
            (base_artifact or CoderResult(artifact_id="", scope="fullset")).model_copy(
                update={"notes": "; ".join(meta.targeted_fixes) or "meta refine"}
            ),
        )
        assert isinstance(engineered, CoderResult)
        comparison = await self._invoke(
            runtime,
            state,
            workspace,
            6,
            "result_comparator",
            ComparisonResult(
                baseline_metric_value=(
                    base_artifact.primary_metric_value if base_artifact is not None else 0.0
                ),
                candidate_metric_value=engineered.primary_metric_value,
                delta=round(
                    engineered.primary_metric_value
                    - (base_artifact.primary_metric_value if base_artifact is not None else 0.0),
                    4,
                ),
            ),
        )
        assert isinstance(comparison, ComparisonResult)
        state.comparison = comparison
        if comparison.strictly_better:
            self._adopt_engineered(state, engineered)
            state.stage6_reentries += 1
            # 回跳：Stage 4 / 5 / 6 都需要重跑，重置为 pending 以便 _drive 重新进入
            for stage_key in ("4", "5", "6"):
                state.stage_status[stage_key] = "pending"
            logger.info("流水线 %s Stage 6 Refine 严格更优，回跳 Stage 4", state.run_id)
            await self._persist(state)
            return True
        state.finish_stage(6)
        state.status = "completed"
        state.finished_reason = "Stage 6 Refine 非严格更优，保留原最优产出完结"
        await self._persist(state)
        return False

    # ------------------------------------------------------------------ 工具
    @staticmethod
    def _adopt_engineered(state: PipelineState, engineered: CoderResult) -> None:
        """把精修后的产物采纳为新最优（仅 strictly_better 时才可调用）。"""
        state.best_artifact = engineered
        if state.best_outcome is not None:
            state.best_outcome = state.best_outcome.model_copy(
                update={
                    "artifact_id": engineered.artifact_id,
                    "primary_metric_value": engineered.primary_metric_value,
                }
            )
        if state.h_best is not None:
            state.artifacts[state.h_best.idea_id] = engineered

    @staticmethod
    def _summarize(output: BaseModel) -> dict[str, Any]:
        """把任意契约输出压成可读摘要（用于 ``agent_completed`` 审计事件）。"""
        summary: dict[str, Any] = {"output_type": type(output).__name__}
        for key in ("verdict", "decision", "score", "strictly_better", "passed", "verified"):
            value = getattr(output, key, None)
            if isinstance(value, (str, int, float, bool)):
                summary[key] = value
        if isinstance(output, CoderResult):
            summary["artifact_id"] = output.artifact_id
            summary["primary_metric_value"] = output.primary_metric_value
        elif isinstance(output, IdeaCandidate):
            summary["idea_id"] = output.idea_id
            summary["novelty_score"] = output.novelty_score
        elif isinstance(output, LimitationSet):
            summary["limitations"] = len(output.limitations)
        elif isinstance(output, IdeaSelection):
            summary["selected"] = len(output.selected)
        elif isinstance(output, EvolutionBatch):
            summary["ideas"] = len(output.ideas)
        elif isinstance(output, AblationPlan):
            summary["components"] = len(output.components)
        elif isinstance(output, DraftArtifact):
            summary["draft_id"] = output.draft_id
            summary["word_count"] = output.word_count
        elif isinstance(output, ComparisonResult):
            summary["delta"] = output.delta
        text = getattr(output, "rationale", None) or getattr(output, "summary", None) or getattr(
            output, "notes", None
        )
        if isinstance(text, str) and text:
            summary["text"] = text[:400]
        return summary

    @staticmethod
    def _verdict_payload(output: BaseModel) -> dict[str, Any] | None:
        """抽取判决类输出，用于写 ``critic_verdict`` 事件。"""
        if isinstance(output, CriticVerdict):
            return {"kind": "critic", "verdict": output.verdict, "score": output.score}
        if isinstance(output, AblationVerdict):
            return {"kind": "ablation", "verdict": output.verdict, "score": output.score}
        if isinstance(output, MetaReviewDecision):
            return {"kind": "meta_review", "verdict": output.decision, "score": output.score}
        if isinstance(output, PeerReviewReport):
            return {"kind": "peer_review", "verdict": output.decision, "score": output.score}
        if isinstance(output, ComparisonResult):
            return {
                "kind": "comparison",
                "verdict": "StrictlyBetter" if output.strictly_better else "NotBetter",
                "score": output.delta,
            }
        if isinstance(output, LimitationVerification):
            return {"kind": "limitation", "verdict": "Verified" if output.verified else "Rejected"}
        if isinstance(output, SpecAuditReport):
            return {"kind": "spec_audit", "verdict": "Passed" if output.passed else "Failed"}
        return None

    # ------------------------------------------------------------- 持久化
    async def read_overrides(self, run_id: str) -> dict[str, Any]:
        """读取本会话的角色→模型覆盖表（每步都读，支撑热切换即时生效）。"""
        async with self._db.session() as session:
            row = await session.get(PipelineRun, run_id)
            if row is None:
                return {}
            data = loads_json(row.agent_model_overrides_json, {})
            return dict(data) if isinstance(data, Mapping) else {}

    async def _persist(self, state: PipelineState) -> None:
        async with self._db.session() as session:
            row = await session.get(PipelineRun, state.run_id)
            if row is None:  # pragma: no cover - 会话被并发删除
                logger.warning("流水线 %s 已不存在，停止持久化", state.run_id)
                return
            row.state_json = state.model_dump_json()
            row.status = state.status
            row.current_stage = state.current_stage
            row.current_role = state.current_role
            row.step_mode = bool(state.step_mode)
            row.error_message = state.error_message

    async def _emit(self, state: PipelineState, event_type: str, payload: dict[str, Any]) -> None:
        body = {"run_id": state.run_id, "stage": state.current_stage, **payload}
        async with self._db.session() as session:
            session.add(
                TimelineEvent(
                    project_id=state.project_id,
                    event_type=event_type,
                    payload_json=dumps_json(body),
                )
            )

    def _build_workspace(self, state: PipelineState, project_root: Path) -> AgentWorkspace:
        research_root = project_root / "research"
        exp_id = f"pipeline-{state.run_id}"
        try:
            dirs = ensure_experiment_dirs(project_root, exp_id)
            experiment_root = dirs.root
        except (OSError, ValueError) as exc:  # pragma: no cover - 目录创建失败时降级
            logger.warning("流水线 %s 实验目录创建失败（降级为只读句柄）: %s", state.run_id, exc)
            experiment_root = project_root / EXPERIMENTS_DIRNAME / exp_id
        return AgentWorkspace(
            run_id=state.run_id, research_root=research_root, experiment_root=experiment_root
        )


# ---------------------------------------------------------------------------
# 进程内运行时池
# ---------------------------------------------------------------------------
class PipelineHub:
    """所有流水线会话的后台任务与暂停/单步/取消信号都在这里。"""

    def __init__(
        self,
        *,
        database: Database,
        config_manager: ConfigManager,
        orchestrator: ScientistTwoOrchestrator | None = None,
    ) -> None:
        self.database = database
        self.config_manager = config_manager
        self.orchestrator = orchestrator or ScientistTwoOrchestrator(
            database=database, config_manager=config_manager
        )
        self._runtimes: dict[str, PipelineRuntime] = {}

    def runtime(self, run_id: str) -> PipelineRuntime:
        runtime = self._runtimes.get(run_id)
        if runtime is None:
            runtime = PipelineRuntime(run_id=run_id)
            self._runtimes[run_id] = runtime
        return runtime

    async def start(self, state: PipelineState, project_root: Path) -> PipelineRuntime:
        runtime = self.runtime(state.run_id)
        if runtime.running:
            raise PipelineBusyError(f"流水线 {state.run_id} 已在运行")
        runtime.reset()
        runtime.step_mode = bool(state.step_mode)
        runtime.task = asyncio.create_task(
            self.orchestrator.execute(runtime, state, project_root)
        )
        return runtime

    def pause(self, run_id: str) -> PipelineRuntime:
        runtime = self.runtime(run_id)
        if runtime.running and not runtime.paused:
            runtime.pause_requested = True
        return runtime

    def resume(self, run_id: str, *, auto: bool = True) -> PipelineRuntime:
        """恢复运行；``auto=True``（默认）表示「继续自动」，关闭单步模式。"""
        runtime = self.runtime(run_id)
        runtime.pause_requested = False
        runtime.paused = False
        if auto:
            runtime.step_mode = False
        runtime.gate.release()
        return runtime

    def step(self, run_id: str) -> PipelineRuntime:
        """单步推进：放行一个子 Agent 调用，之后自动回到 paused。"""
        runtime = self.runtime(run_id)
        runtime.pause_requested = False
        runtime.paused = False
        runtime.gate.release()
        return runtime

    async def cancel(self, run_id: str, *, timeout: float = 10.0) -> PipelineRuntime:
        runtime = self.runtime(run_id)
        runtime.cancel_requested = True
        runtime.paused = False
        runtime.pause_requested = False
        runtime.gate.release()
        task = runtime.task
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout)
            except (asyncio.TimeoutError, asyncio.CancelledError):  # pragma: no cover - 强杀
                task.cancel()
                logger.warning("流水线 %s 未能优雅取消，已强制中断任务", run_id)
        return runtime

    def is_running(self, run_id: str) -> bool:
        return self.runtime(run_id).running

    async def shutdown(self) -> None:
        """停机清理：请求取消所有在跑的流水线任务。"""
        for run_id, runtime in list(self._runtimes.items()):
            runtime.cancel_requested = True
            runtime.gate.release()
            if runtime.task is not None and not runtime.task.done():
                runtime.task.cancel()
                try:
                    await runtime.task
                except (asyncio.CancelledError, Exception):  # noqa: BLE001 - 停机尽力而为
                    logger.debug("已中断流水线任务: %s", run_id)
        self._runtimes.clear()


__all__ = [
    "EVENT_AGENT_COMPLETED",
    "EVENT_AGENT_INVOKED",
    "EVENT_CRITIC_VERDICT",
    "EVENT_MODEL_SWITCHED",
    "PipelineGate",
    "EVENT_PIPELINE_FINISHED",
    "EVENT_PIPELINE_PAUSED",
    "EVENT_PIPELINE_STARTED",
    "EVENT_STAGE_ENTERED",
    "PIPELINE_EVENT_TYPES",
    "PipelineBudgetExceeded",
    "PipelineBusyError",
    "PipelineCancelled",
    "PipelineHub",
    "PipelineNoImprovement",
    "PipelineRuntime",
    "ScientistTwoOrchestrator",
]
