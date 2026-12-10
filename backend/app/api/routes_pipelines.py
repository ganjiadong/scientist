"""阶段4 REST API：ScientistTwo 六阶段流水线 / 子 Agent 角色 / 会话内模型热切换。

所有接口都在 ``/api/v1`` 下，天然受阶段1 的 ``IPWhitelistMiddleware``（非白名单 403）
与 ``AuthGateMiddleware``（未登录 401）保护；本模块只负责业务语义与错误码映射。

错误码约定：

* ``404`` 项目 / 流水线会话不存在；
* ``409`` 状态冲突（已结束的会话不能再启动、同一会话已在运行）；
* ``422`` 角色 id / ``llm_profile_name`` / ``stub_script`` 结构非法。

并发与一致性要点：

* 控制类接口（start / pause / resume / step / cancel）**不直接改写**
  ``pipeline_runs`` 的整行状态，而是把信号交给进程内的
  :class:`~backend.app.agent.orchestrator.PipelineHub`，由编排器在每一步落库，
  避免请求事务与后台任务互相覆盖；
* 会话内模型热切换只写 ``agent_model_overrides_json``（单列），因此不会影响任何
  其它会话的模型配置。
"""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Annotated, Any, Mapping, Sequence

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import ValidationError
from sqlalchemy import func, select

from ..agent.contracts import (
    ALL_STAGES,
    TERMINAL_PIPELINE_STATUSES,
    PipelineBudgetConfig,
    PipelineState,
)
from ..agent.orchestrator import (
    EVENT_MODEL_SWITCHED,
    EVENT_PIPELINE_FINISHED,
    PIPELINE_EVENT_TYPES,
    PipelineHub,
)
from ..agent.roles import (
    AGENT_GROUPS,
    GROUP_LABELS,
    ROLE_REGISTRY,
    STAGE_LABELS,
    AgentRoleRegistry,
)
from ..agent.stubs import StubScriptError, validate_stub_script
from ..core.config_manager import DEFAULT_BINDING_KEY, ConfigManager
from ..core.models import PipelineRun, Project, TimelineEvent, dumps_json, loads_json, new_id
from .deps import ConfigDep, DbSessionDep, PrincipalDep
from .schemas import (
    AgentGroupView,
    AgentModelBindingsResponse,
    AgentModelBindingsUpdate,
    AgentRoleBindingView,
    AgentRoleListResponse,
    AgentRoleView,
    AgentStageView,
    PipelineAgentModelsPatch,
    PipelineAgentModelsResponse,
    PipelineCreateRequest,
    PipelineDetailResponse,
    PipelineEventView,
    PipelineListResponse,
    PipelineProgressView,
    PipelineStageProgressView,
    PipelineView,
)

logger = logging.getLogger("app.api.pipelines")

router = APIRouter(prefix="/api/v1", tags=["pipelines"])

PIPELINE_HUB_STATE_KEY = "pipelines"
HTTP_422 = getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422)


# ---------------------------------------------------------------------------
# 依赖：进程内流水线运行时池（惰性构建，兼容不跑 lifespan 的测试）
# ---------------------------------------------------------------------------
def ensure_pipeline_hub(app: Any) -> PipelineHub:
    hub = getattr(app.state, PIPELINE_HUB_STATE_KEY, None)
    if isinstance(hub, PipelineHub):
        return hub
    database = getattr(app.state, "db", None)
    manager = getattr(app.state, "config_manager", None)
    if database is None or manager is None:  # pragma: no cover - 装配错误
        raise HTTPException(status_code=500, detail="pipeline hub unavailable: app not initialised")
    hub = PipelineHub(database=database, config_manager=manager)
    app.state.pipelines = hub
    logger.info("已惰性初始化 PipelineHub")
    return hub


def get_pipeline_hub(request: Request) -> PipelineHub:
    return ensure_pipeline_hub(request.app)


PipelineHubDep = Annotated[PipelineHub, Depends(get_pipeline_hub)]


# ---------------------------------------------------------------------------
# 通用工具
# ---------------------------------------------------------------------------
def _unprocessable(message: str) -> HTTPException:
    return HTTPException(status_code=HTTP_422, detail=message)


def _clean_name(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _load_overrides(row: PipelineRun) -> dict[str, str]:
    raw = loads_json(row.agent_model_overrides_json, {})
    if not isinstance(raw, Mapping):
        return {}
    return {
        str(key): str(value)
        for key, value in raw.items()
        if value is not None and str(value).strip()
    }


def _load_budget(row: PipelineRun) -> PipelineBudgetConfig:
    raw = loads_json(row.budget_config_json, {})
    if not isinstance(raw, Mapping):
        return PipelineBudgetConfig()
    try:
        return PipelineBudgetConfig.model_validate(raw)
    except ValidationError:  # pragma: no cover - 库内数据损坏
        logger.error("流水线 %s 的 budget_config_json 非法，回退默认预算", row.id)
        return PipelineBudgetConfig()


def load_state(row: PipelineRun) -> PipelineState:
    """从 ``state_json`` 还原状态；缺字段/损坏时用行上的核心字段重建。"""
    raw = loads_json(row.state_json, {})
    state: PipelineState | None = None
    if isinstance(raw, Mapping) and raw:
        try:
            state = PipelineState.model_validate(raw)
        except ValidationError:
            logger.error("流水线 %s 的 state_json 非法，回退为空状态", row.id)
            state = None
    if state is None:
        state = PipelineState(
            run_id=row.id,
            project_id=row.project_id,
            title=row.title,
            problem_statement=row.problem_statement,
        )
    # 行上的控制列为权威来源
    state.run_id = row.id
    state.project_id = row.project_id
    state.title = row.title
    state.problem_statement = row.problem_statement
    state.status = row.status  # type: ignore[assignment]
    state.current_stage = row.current_stage or state.current_stage
    state.current_role = row.current_role
    state.step_mode = bool(row.step_mode)
    state.budget = _load_budget(row)
    state.error_message = row.error_message
    return state


async def _require_run(session: Any, run_id: str) -> PipelineRun:
    row = await session.get(PipelineRun, run_id)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"流水线会话不存在: {run_id}"
        )
    return row


async def _require_project(session: Any, project_id: str) -> Project:
    project = await session.get(Project, project_id)
    if project is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"项目不存在: {project_id}"
        )
    return project


def _row_view(row: PipelineRun) -> PipelineView:
    return PipelineView.model_validate(row)


def _assert_startable(row: PipelineRun) -> None:
    if row.status in TERMINAL_PIPELINE_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"会话已结束（{row.status}），请新建流水线会话",
        )


# ---------------------------------------------------------------------------
# 角色与模型绑定
# ---------------------------------------------------------------------------
def _role_binding_views(
    manager: ConfigManager,
    overrides: Mapping[str, str] | None = None,
    *,
    roles: AgentRoleRegistry | None = None,
) -> list[AgentRoleBindingView]:
    registry = roles or ROLE_REGISTRY
    profiles = manager.load_llm_profiles()
    bindings = manager.get_agent_model_bindings()
    items: list[AgentRoleBindingView] = []
    for role in registry:
        resolved = manager.resolve_agent_model(
            role.role_id, overrides, profiles=profiles, bindings=bindings
        )
        items.append(
            AgentRoleBindingView(
                role_id=role.role_id,
                display_name=role.display_name,
                stage=role.stage,
                group=role.group,
                llm_profile_name=resolved.llm_profile_name,
                model=resolved.model,
                provider=resolved.provider,
                source=resolved.source,
            )
        )
    return items


def _validate_role_ids(role_ids: Sequence[str], *, roles: AgentRoleRegistry | None = None) -> None:
    registry = roles or ROLE_REGISTRY
    unknown = registry.unknown(list(role_ids))
    if unknown:
        raise _unprocessable(f"未注册的子 Agent 角色: {', '.join(sorted(unknown))}")


def _validate_profile_names(manager: ConfigManager, names: Sequence[str]) -> None:
    requested = {name for name in names if name}
    if not requested:
        return
    available = set(manager.available_llm_profile_names())
    unknown = sorted(requested - available)
    if unknown:
        raise _unprocessable(
            f"LLM Profile 不存在: {', '.join(unknown)}（可用: {', '.join(sorted(available)) or '无'}）"
        )


def _expand_group_bindings(group_bindings: Mapping[str, Any] | None) -> dict[str, Any]:
    expanded: dict[str, Any] = {}
    for group, name in (group_bindings or {}).items():
        key = str(group).strip()
        if key not in AGENT_GROUPS:
            raise _unprocessable(f"未知的能力分组: {key}（可用: {', '.join(AGENT_GROUPS)}）")
        for role_id in ROLE_REGISTRY.role_ids_in_group(key):
            expanded[role_id] = name
    return expanded


@router.get(
    "/agent/roles",
    response_model=AgentRoleListResponse,
    summary="列出全部子 Agent 角色元数据与全局默认模型绑定",
)
async def list_agent_roles(manager: ConfigDep, principal: PrincipalDep) -> AgentRoleListResponse:
    bindings = manager.get_agent_model_bindings()
    return AgentRoleListResponse(
        items=[AgentRoleView(**role.as_view()) for role in ROLE_REGISTRY],
        count=len(ROLE_REGISTRY),
        groups=[
            AgentGroupView(
                key=group,
                label=GROUP_LABELS[group],
                role_ids=ROLE_REGISTRY.role_ids_in_group(group),
            )
            for group in AGENT_GROUPS
        ],
        stages=[
            AgentStageView(
                stage=stage,
                label=STAGE_LABELS[stage],
                role_ids=[role.role_id for role in ROLE_REGISTRY.by_stage(stage)],
            )
            for stage in ALL_STAGES
        ],
        bindings=bindings,
        default_binding=bindings.get(DEFAULT_BINDING_KEY),
        profiles=manager.available_llm_profile_names(),
    )


@router.put(
    "/config/agent-models",
    response_model=AgentModelBindingsResponse,
    summary="更新全局「角色 → LLM Profile」默认映射（支持按能力分组批量设置）",
)
async def put_agent_model_bindings(
    payload: AgentModelBindingsUpdate,
    manager: ConfigDep,
    principal: PrincipalDep,
) -> AgentModelBindingsResponse:
    updates: dict[str, Any] = _expand_group_bindings(payload.group_bindings)
    for role_id, name in (payload.bindings or {}).items():
        key = str(role_id).strip()
        if key != DEFAULT_BINDING_KEY:
            _validate_role_ids([key])
        updates[key] = name
    _validate_profile_names(manager, [_clean_name(value) or "" for value in updates.values()])
    saved = manager.update_agent_model_bindings(updates, replace=payload.replace)
    items = _role_binding_views(manager)
    logger.info(
        "已更新全局角色→模型映射 %d 条（操作者 %s）", len(updates), principal.subject
    )
    return AgentModelBindingsResponse(
        bindings=saved,
        default_binding=saved.get(DEFAULT_BINDING_KEY),
        profiles=manager.available_llm_profile_names(),
        items=items,
    )


# ---------------------------------------------------------------------------
# 流水线会话 CRUD
# ---------------------------------------------------------------------------
def _progress(state: PipelineState) -> PipelineProgressView:
    stages: list[PipelineStageProgressView] = []
    for stage in ALL_STAGES:
        key = str(stage)
        stage_status = state.stage_status.get(key, "pending")
        stages.append(
            PipelineStageProgressView(
                stage=stage,
                label=STAGE_LABELS[stage],
                status=stage_status,
                active=state.current_stage == stage and stage_status in ("running", "pending"),
                entered=int(state.stage_entered_count.get(key, 0)),
                active_role=state.current_role if state.current_stage == stage else None,
                detail=_stage_detail(state, stage),
            )
        )
    return PipelineProgressView(
        stages=stages,
        current_stage=state.current_stage,
        limitations=len(state.limitations.limitations) if state.limitations else 0,
        seed_ideas=len(state.seed_ideas),
        good_ideas=len(state.good_ideas),
        eliminated_ideas=len(state.eliminated_ideas),
        best_review_score=state.best_review_score,
        agent_calls=state.total_agent_calls,
        total_agent_budget=state.budget.max_total_agent_calls,
        loop_counters=dict(state.loops),
        h_best_id=state.h_best.idea_id if state.h_best else None,
        h_best_title=state.h_best.title if state.h_best else None,
        finished_reason=state.finished_reason,
    )


def _stage_detail(state: PipelineState, stage: int) -> str:
    if stage == 1:
        limitations = len(state.limitations.limitations) if state.limitations else 0
        return f"局限 {limitations} 条 · 种子 {len(state.seed_ideas)} 个"
    if stage == 2:
        return f"编码产物 {len(state.artifacts)} 个 · 已测想法 {len(state.tested_ideas)} 个"
    if stage == 3:
        return (
            f"Good {len(state.good_ideas)} / 淘汰 {len(state.eliminated_ideas)}"
            f" · 进化轮 {state.loops.get('evolve', 0)}"
        )
    if stage == 4:
        verdict = state.ablation_verdict.verdict if state.ablation_verdict else "—"
        return f"消融判决 {verdict} · 轮次 {state.loops.get('ablation', 0)}"
    if stage == 5:
        score = state.best_review_score
        return f"审稿分 {score if score is not None else '—'} · Rebuttal 轮 {state.loops.get('peer', 0)}"
    decision = state.meta_reviews[-1].decision if state.meta_reviews else "—"
    return f"元评审 {decision} · 回跳 {state.stage6_reentries} 次"


async def _load_events(
    session: Any, row: PipelineRun, *, limit: int = 300
) -> list[PipelineEventView]:
    """取该会话的时间线事件（按 ``payload.run_id`` 过滤，时间正序）。"""
    rows = (
        (
            await session.execute(
                select(TimelineEvent)
                .where(
                    TimelineEvent.project_id == row.project_id,
                    TimelineEvent.event_type.in_(PIPELINE_EVENT_TYPES),
                )
                .order_by(TimelineEvent.created_at.asc())
                .limit(5000)
            )
        )
        .scalars()
        .all()
    )
    items: list[PipelineEventView] = []
    for event in rows:
        payload = loads_json(event.payload_json, {})
        if not isinstance(payload, Mapping) or payload.get("run_id") != row.id:
            continue
        items.append(
            PipelineEventView(
                id=event.id,
                event_type=event.event_type,
                payload=dict(payload),
                created_at=event.created_at,
            )
        )
    return items[-limit:]


async def _build_detail(
    manager: ConfigManager, session: Any, row: PipelineRun, *, events_limit: int = 300
) -> PipelineDetailResponse:
    state = load_state(row)
    overrides = _load_overrides(row)
    events = await _load_events(session, row, limit=events_limit) if events_limit else []
    return PipelineDetailResponse(
        **_row_view(row).model_dump(),
        budget=state.budget,
        stub_script=dict(state.stub_script),
        overrides=overrides,
        global_bindings=manager.get_agent_model_bindings(),
        agent_models=_role_binding_views(manager, overrides),
        state=state,
        progress=_progress(state),
        events=events,
    )


@router.post(
    "/projects/{project_id}/pipelines",
    response_model=PipelineDetailResponse,
    status_code=status.HTTP_201_CREATED,
    summary="创建 ScientistTwo 六阶段流水线会话（可覆盖角色模型 / 预算 / Stub 脚本）",
)
async def create_pipeline(
    project_id: str,
    payload: PipelineCreateRequest,
    manager: ConfigDep,
    session: DbSessionDep,
    principal: PrincipalDep,
) -> PipelineDetailResponse:
    project = await _require_project(session, project_id)
    title = payload.title.strip()
    if not title:
        raise _unprocessable("流水线标题不能为空")

    overrides: dict[str, str] = {}
    for role_id, name in (payload.agent_model_overrides or {}).items():
        key = str(role_id).strip()
        clean = _clean_name(name)
        _validate_role_ids([key])
        if clean:
            overrides[key] = clean
    _validate_profile_names(manager, list(overrides.values()))

    try:
        stub_script = validate_stub_script(payload.stub_script, ROLE_REGISTRY)
    except StubScriptError as exc:
        raise _unprocessable(str(exc)) from exc

    budget = payload.budget_config or PipelineBudgetConfig()
    run_id = new_id()
    state = PipelineState(
        run_id=run_id,
        project_id=project.id,
        title=title,
        problem_statement=(payload.problem_statement or "").strip(),
        status="pending",
        current_stage=1,
        step_mode=payload.step_mode,
        budget=budget,
        stub_script=stub_script,
    )
    row = PipelineRun(
        id=run_id,
        project_id=project.id,
        title=title,
        problem_statement=state.problem_statement,
        status="pending",
        current_stage=1,
        current_role=None,
        step_mode=payload.step_mode,
        budget_config_json=dumps_json(budget.model_dump(mode="json")),
        agent_model_overrides_json=dumps_json(overrides),
        state_json=state.model_dump_json(),
    )
    session.add(row)
    await session.flush()
    logger.info(
        "已创建流水线会话 %s（项目 %s，step_mode=%s，覆盖角色 %d 个，操作者 %s）",
        run_id,
        project.id,
        payload.step_mode,
        len(overrides),
        principal.subject,
    )
    return await _build_detail(manager, session, row, events_limit=0)


@router.get(
    "/projects/{project_id}/pipelines",
    response_model=PipelineListResponse,
    summary="项目下的流水线会话列表（按创建时间倒序）",
)
async def list_pipelines(
    project_id: str,
    session: DbSessionDep,
    principal: PrincipalDep,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> PipelineListResponse:
    await _require_project(session, project_id)
    total = (
        await session.execute(
            select(func.count())
            .select_from(PipelineRun)
            .where(PipelineRun.project_id == project_id)
        )
    ).scalar_one()
    rows = (
        (
            await session.execute(
                select(PipelineRun)
                .where(PipelineRun.project_id == project_id)
                .order_by(PipelineRun.created_at.desc())
                .limit(limit)
                .offset(offset)
            )
        )
        .scalars()
        .all()
    )
    return PipelineListResponse(
        items=[_row_view(row) for row in rows],
        total=int(total),
        limit=limit,
        offset=offset,
    )


@router.get(
    "/pipelines/{run_id}",
    response_model=PipelineDetailResponse,
    summary="流水线会话详情（当前阶段/状态 + 实时角色模型映射 + 时间线事件）",
)
async def get_pipeline(
    run_id: str,
    manager: ConfigDep,
    session: DbSessionDep,
    principal: PrincipalDep,
    events_limit: int = Query(default=300, ge=0, le=1000),
) -> PipelineDetailResponse:
    row = await _require_run(session, run_id)
    return await _build_detail(manager, session, row, events_limit=events_limit)


# ---------------------------------------------------------------------------
# 运行控制
# ---------------------------------------------------------------------------
async def _restart(
    session: Any,
    row: PipelineRun,
    hub: PipelineHub,
    *,
    step_mode: bool,
) -> None:
    """从断点（``state_json``）重新拉起后台任务（进程重启 / 任务已结束的场景）。"""
    project = await _require_project(session, row.project_id)
    state = load_state(row)
    state.step_mode = step_mode
    row.step_mode = step_mode
    row.status = "running"
    row.state_json = state.model_dump_json()
    await session.flush()
    await hub.start(state, Path(project.root_path))


@router.post(
    "/pipelines/{run_id}/start",
    response_model=PipelineView,
    summary="启动流水线（后台任务，可随时暂停/单步/取消）",
)
async def start_pipeline(
    run_id: str,
    manager: ConfigDep,
    session: DbSessionDep,
    principal: PrincipalDep,
    hub: PipelineHubDep,
) -> PipelineView:
    row = await _require_run(session, run_id)
    _assert_startable(row)
    _validate_profile_names(manager, list(_load_overrides(row).values()))
    if hub.is_running(run_id):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=f"流水线会话已在运行中: {run_id}"
        )
    await _restart(session, row, hub, step_mode=bool(row.step_mode))
    logger.info("流水线 %s 已启动（操作者 %s）", run_id, principal.subject)
    view = _row_view(row)
    view.status = "running"
    return view


@router.post(
    "/pipelines/{run_id}/pause",
    response_model=PipelineView,
    summary="请求暂停（当前在途子 Agent 会跑完，之后停在 paused）",
)
async def pause_pipeline(
    run_id: str,
    session: DbSessionDep,
    principal: PrincipalDep,
    hub: PipelineHubDep,
) -> PipelineView:
    row = await _require_run(session, run_id)
    if row.status in TERMINAL_PIPELINE_STATUSES:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=f"会话已结束（{row.status}）"
        )
    if not hub.is_running(run_id):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="会话当前没有在跑的后台任务，无需暂停"
        )
    hub.pause(run_id)
    logger.info("流水线 %s 收到暂停请求（操作者 %s）", run_id, principal.subject)
    return _row_view(row)


@router.post(
    "/pipelines/{run_id}/resume",
    response_model=PipelineView,
    summary="继续自动运行（关闭单步模式；任务已结束时从断点续跑）",
)
async def resume_pipeline(
    run_id: str,
    session: DbSessionDep,
    principal: PrincipalDep,
    hub: PipelineHubDep,
) -> PipelineView:
    row = await _require_run(session, run_id)
    _assert_startable(row)
    if hub.is_running(run_id):
        hub.resume(run_id, auto=True)
        row.step_mode = False
        await session.flush()
        logger.info("流水线 %s 恢复自动运行（操作者 %s）", run_id, principal.subject)
        view = _row_view(row)
        view.status = "running"
        return view
    await _restart(session, row, hub, step_mode=False)
    logger.info("流水线 %s 从断点续跑并切自动模式（操作者 %s）", run_id, principal.subject)
    view = _row_view(row)
    view.status = "running"
    return view


@router.post(
    "/pipelines/{run_id}/step",
    response_model=PipelineView,
    summary="单步推进一个子 Agent（仅单步调试模式有效）",
)
async def step_pipeline(
    run_id: str,
    session: DbSessionDep,
    principal: PrincipalDep,
    hub: PipelineHubDep,
) -> PipelineView:
    row = await _require_run(session, run_id)
    _assert_startable(row)
    if hub.is_running(run_id):
        hub.step(run_id)
        logger.info("流水线 %s 单步推进（操作者 %s）", run_id, principal.subject)
        view = _row_view(row)
        view.status = "running"
        return view
    await _restart(session, row, hub, step_mode=True)
    logger.info("流水线 %s 从断点以单步模式继续（操作者 %s）", run_id, principal.subject)
    view = _row_view(row)
    view.status = "running"
    return view


@router.post(
    "/pipelines/{run_id}/cancel",
    response_model=PipelineView,
    summary="取消流水线（在跑则优雅中断，未跑则直接置 cancelled）",
)
async def cancel_pipeline(
    run_id: str,
    session: DbSessionDep,
    principal: PrincipalDep,
    hub: PipelineHubDep,
) -> PipelineView:
    row = await _require_run(session, run_id)
    if row.status in TERMINAL_PIPELINE_STATUSES:
        return _row_view(row)
    if hub.is_running(run_id):
        # 在跑：交给编排器优雅中断，它会自己写 cancelled 状态与 pipeline_finished 事件，
        # 因此这里只刷新行视图，绝不用请求里的旧快照覆盖后台刚写入的状态。
        await hub.cancel(run_id)
        await session.refresh(row)
        logger.info("流水线 %s 已取消（操作者 %s）", run_id, principal.subject)
        return _row_view(row)
    state = load_state(row)
    state.status = "cancelled"
    state.finished_reason = state.finished_reason or "用户取消"
    state.current_role = None
    row.status = "cancelled"
    row.current_role = None
    row.state_json = state.model_dump_json()
    session.add(
        TimelineEvent(
            project_id=row.project_id,
            event_type=EVENT_PIPELINE_FINISHED,
            payload_json=dumps_json(
                {
                    "run_id": row.id,
                    "stage": row.current_stage,
                    "status": "cancelled",
                    "finished_reason": state.finished_reason,
                    "cancelled_by": principal.subject,
                }
            ),
        )
    )
    await session.flush()
    logger.info("流水线 %s 已取消（操作者 %s）", run_id, principal.subject)
    return _row_view(row)


# ---------------------------------------------------------------------------
# 会话内模型热切换（核心接口）
# ---------------------------------------------------------------------------
@router.patch(
    "/pipelines/{run_id}/agent-models",
    response_model=PipelineAgentModelsResponse,
    summary="会话内热切换任意角色的模型（下一次该角色被调度时立即生效）",
)
async def patch_pipeline_agent_models(
    run_id: str,
    payload: PipelineAgentModelsPatch,
    manager: ConfigDep,
    session: DbSessionDep,
    principal: PrincipalDep,
) -> PipelineAgentModelsResponse:
    row = await _require_run(session, run_id)
    overrides: dict[str, str] = _load_overrides(row)
    affected: set[str] = set()

    if payload.reset:
        affected.update(overrides)
        overrides = {}

    def _apply(role_id: str, name: Any) -> None:
        clean = _clean_name(name)
        previous = overrides.get(role_id)
        if clean is None:
            overrides.pop(role_id, None)
            if previous is not None:
                affected.add(role_id)
            return
        if previous != clean:
            affected.add(role_id)
            overrides[role_id] = clean
        else:
            overrides[role_id] = clean

    for role_id, name in _expand_group_bindings(payload.group_overrides).items():
        _apply(role_id, name)
    for role_id, name in (payload.overrides or {}).items():
        key = str(role_id).strip()
        _validate_role_ids([key])
        _apply(key, name)

    _validate_profile_names(manager, list(overrides.values()))

    row.agent_model_overrides_json = dumps_json(overrides)
    items = _role_binding_views(manager, overrides)
    effective = [
        {
            "role_id": item.role_id,
            "llm_profile_name": item.llm_profile_name,
            "model": item.model,
            "source": item.source,
        }
        for item in items
        if item.role_id in affected
    ]
    session.add(
        TimelineEvent(
            project_id=row.project_id,
            event_type=EVENT_MODEL_SWITCHED,
            payload_json=dumps_json(
                {
                    "run_id": row.id,
                    "stage": row.current_stage,
                    "current_role": row.current_role,
                    "affected_roles": sorted(affected),
                    "overrides": overrides,
                    "effective": effective,
                    "switched_by": principal.subject,
                }
            ),
        )
    )
    await session.flush()
    logger.info(
        "流水线 %s 会话内热切换模型：%d 个角色受影响（操作者 %s）",
        run_id,
        len(affected),
        principal.subject,
    )
    return PipelineAgentModelsResponse(
        run_id=run_id,
        overrides=overrides,
        affected_roles=sorted(affected),
        items=items,
    )


__all__ = [
    "PIPELINE_HUB_STATE_KEY",
    "ensure_pipeline_hub",
    "get_pipeline_hub",
    "load_state",
    "router",
]
