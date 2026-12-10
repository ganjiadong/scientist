"""阶段2 REST API：实验会话生命周期 / 双工作区文件工具 / 命令执行 / 任务控制。

所有接口都在 ``/api/v1`` 下，因此天然受阶段1 的
``IPWhitelistMiddleware``（非白名单 403）与 ``AuthGateMiddleware``（未登录 401）
保护；本模块只负责业务语义与错误码映射，并按需写 ``timeline_events``。

错误码约定（与工具契约一致，便于阶段3 的 Agent 直接消费）：

* ``400`` 路径非法 / 参数语义错误；
* ``403`` 工作区策略拒绝（例如宿主机调研区不允许 Shell）；
* ``404`` 会话/任务/文件不存在；
* ``409`` 补丁歧义或全局冲突（GPU 占用、模板缺失但可重试的场景也走 409/422）；
* ``422`` 二进制文件、超大文件、挂载白名单拒绝。
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import contextmanager
from typing import Annotated, Any, Iterator

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy import func, select

from ..core.config_manager import MountRuleViolation, resolve_effective_config
from ..core.models import (
    ExecTask,
    ExperimentSession,
    Project,
    Proposal,
    TimelineEvent,
    dumps_json,
    new_id,
)
from ..core.security import TokenClaims
from ..runtime.gpu_lease import GpuConflictError, GpuLeaseManager
from ..runtime.log_streamer import read_log_window
from ..runtime.task_manager import (
    RuntimeHub,
    SessionNotFoundError,
    TaskKillResult,
    TaskNotFoundError,
    TaskSnapshot,
    TaskWaitResult,
    effective_config_to_json,
)
from ..services.workspace import (
    EXPERIMENTS_DIRNAME,
    InvalidExperimentId,
    plan_experiment_dirs,
)
from ..workspace.base import (
    ApplyPatchResult,
    BinaryFileError,
    CommandRejectedError,
    FileTooLargeError,
    FindResult,
    GitSnapshotError,
    GrepResult,
    PatchAmbiguousError,
    PatchConflictError,
    PathNotAllowedError,
    RollbackResult,
    ViewFileResult,
    WorkspaceError,
    WorkspaceFileNotFoundError,
)
from .deps import ConfigDep, DbSessionDep, PrincipalDep
from .schemas import (
    ExecRequest,
    ExecTaskListResponse,
    ExecTaskView,
    FileFindRequest,
    FileGrepRequest,
    FilePatchRequest,
    FileRollbackRequest,
    FileViewRequest,
    SessionCreateRequest,
    SessionDetailResponse,
    SessionListResponse,
    SessionStopRequest,
    SessionStopResponse,
    SessionView,
    TaskLogsResponse,
    TaskWaitRequest,
)

logger = logging.getLogger("app.api.sessions")

router = APIRouter(prefix="/api/v1", tags=["sessions"])

RUNTIME_STATE_KEY = "runtime"
DEFAULT_STOP_TIMEOUT_SEC = 10


# ---------------------------------------------------------------------------
# 依赖：进程内运行时枢纽（惰性构建，兼容不跑 lifespan 的测试）
# ---------------------------------------------------------------------------
def ensure_runtime(app: Any) -> RuntimeHub:
    """取（必要时惰性创建）``app.state.runtime``；HTTP 与 WebSocket 共用。"""
    hub = getattr(app.state, RUNTIME_STATE_KEY, None)
    if isinstance(hub, RuntimeHub):
        return hub
    database = getattr(app.state, "db", None)
    if database is None:  # pragma: no cover - 装配错误
        raise HTTPException(status_code=500, detail="runtime unavailable: database not initialised")
    hub = RuntimeHub(
        database=database,
        redactor=getattr(app.state, "redactor", None),
        config_manager=getattr(app.state, "config_manager", None),
        gpu_lease=getattr(app.state, "gpu_lease", None) or GpuLeaseManager(),
    )
    app.state.runtime = hub
    logger.info("已惰性初始化 RuntimeHub")
    return hub


def get_runtime(request: Request) -> RuntimeHub:
    """FastAPI 依赖入口（HTTP 侧）。"""
    return ensure_runtime(request.app)

RuntimeDep = Annotated[RuntimeHub, Depends(get_runtime)]


# ---------------------------------------------------------------------------
# 错误码映射
# ---------------------------------------------------------------------------
@contextmanager
def map_workspace_errors() -> Iterator[None]:
    """把工作区异常统一映射成 HTTP 状态码（保持 detail 可读）。"""
    try:
        yield
    except CommandRejectedError as exc:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(exc)) from exc
    except PathNotAllowedError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except WorkspaceFileNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except PatchAmbiguousError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"message": str(exc), "candidate_lines": exc.candidate_lines},
        ) from exc
    except PatchConflictError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "message": str(exc),
                "context": exc.context,
                "nearby_line": exc.nearby_line,
            },
        ) from exc
    except GitSnapshotError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except (BinaryFileError, FileTooLargeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(exc)
        ) from exc
    except WorkspaceError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


#: 时间线里保存的 unified diff 上限（超出截断并标记，避免撑爆 SQLite 行）
MAX_TIMELINE_DIFF_CHARS = 64 * 1024


def _record_file_event(
    db_session: Any,
    *,
    project_id: str,
    session_id: str | None,
    event_type: str,
    payload: dict[str, Any],
) -> None:
    """把文件变更/回滚写入 ``timeline_events``（供前端 Diff 卡片与快照回滚）。"""
    data = dict(payload)
    diff = data.get("diff")
    if isinstance(diff, str) and len(diff) > MAX_TIMELINE_DIFF_CHARS:
        data["diff"] = diff[:MAX_TIMELINE_DIFF_CHARS]
        data["diff_truncated"] = True
    db_session.add(
        TimelineEvent(
            project_id=project_id,
            session_id=session_id,
            event_type=event_type,
            payload_json=dumps_json(data),
        )
    )


async def _load_project(session: Any, project_id: str) -> Project:
    project = await session.get(Project, project_id)
    if project is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"项目不存在: {project_id}"
        )
    return project


async def _load_experiment(session: Any, session_id: str) -> ExperimentSession:
    experiment = await session.get(ExperimentSession, session_id)
    if experiment is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"实验会话不存在: {session_id}"
        )
    return experiment


def _session_detail(
    experiment: ExperimentSession, *, workspace: dict[str, Any] | None = None, gpu_ids: list[str] | None = None
) -> SessionDetailResponse:
    from ..runtime.task_manager import effective_config_from_session

    effective = effective_config_from_session(experiment)
    base = SessionView.model_validate(experiment).model_dump()
    return SessionDetailResponse(
        **base,
        effective_config=effective.model_dump(mode="json"),
        workspace=workspace or {},
        gpu_ids=list(gpu_ids if gpu_ids is not None else effective.gpu_ids),
        allow_shell=True,
    )


# ---------------------------------------------------------------------------
# 会话生命周期
# ---------------------------------------------------------------------------
@router.post(
    "/projects/{project_id}/sessions",
    response_model=SessionDetailResponse,
    status_code=status.HTTP_201_CREATED,
    summary="创建实验会话并启动方案A 容器",
)
async def create_session(
    project_id: str,
    payload: SessionCreateRequest,
    manager: ConfigDep,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> SessionDetailResponse:
    project = await _load_project(db_session, project_id)

    template_name = (payload.template or project.default_template or "").strip() or None
    template = None
    if template_name:
        template = manager.get_template(template_name)
        if template is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail=f"容器模板不存在: {template_name}"
            )

    run_override: dict[str, Any] = dict(payload.run_override or {})
    if payload.image:
        run_override["image"] = payload.image
    if payload.gpu_ids:
        run_override["gpu_ids"] = list(payload.gpu_ids)
    if payload.shell_prefix is not None:
        run_override["shell_prefix"] = payload.shell_prefix
    if payload.env:
        merged_env = {str(k): str(v) for k, v in dict(run_override.get("env") or {}).items()}
        merged_env.update({str(k): str(v) for k, v in payload.env.items()})
        run_override["env"] = merged_env

    try:
        effective = resolve_effective_config(None, template, run_override or None)
    except Exception as exc:  # noqa: BLE001 - 覆盖配置结构非法
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=f"运行配置非法: {exc}"
        ) from exc
    if not (effective.image or "").strip():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="缺少 image：请指定可用的容器模板或提供 run_override.image",
        )

    if payload.source_proposal_id:
        proposal = await db_session.get(Proposal, payload.source_proposal_id)
        if proposal is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"提案不存在: {payload.source_proposal_id}",
            )
    if payload.parent_exp_id:
        await _load_experiment(db_session, payload.parent_exp_id)

    exp_id = new_id()
    try:
        planned = plan_experiment_dirs(project.root_path, exp_id)
    except InvalidExperimentId as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    requested_gpus = list(payload.gpu_ids or effective.gpu_ids)
    try:
        lease = hub.gpu_lease.acquire_gpus(exp_id, requested_gpus)
    except GpuConflictError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"message": str(exc), "conflicts": exc.conflicts},
        ) from exc

    experiment = ExperimentSession(
        id=exp_id,
        project_id=project.id,
        source_proposal_id=payload.source_proposal_id,
        parent_exp_id=payload.parent_exp_id,
        status="starting",
        effective_config_json=effective_config_to_json(effective),
        workspace_path=str(planned.workspace),
    )
    db_session.add(experiment)
    db_session.add(
        TimelineEvent(
            project_id=project.id,
            session_id=exp_id,
            event_type="session_created",
            payload_json=dumps_json(
                {
                    "exp_id": exp_id,
                    "template": template_name,
                    "image": effective.image,
                    "gpu_ids": list(lease.gpu_ids),
                    "source_proposal_id": payload.source_proposal_id,
                    "parent_exp_id": payload.parent_exp_id,
                    "created_by": principal.subject,
                }
            ),
        )
    )
    await db_session.flush()

    adapter = hub.build_adapter(experiment, project, effective=effective)
    try:
        container_id = await adapter.create_session_container()
    except MountRuleViolation as exc:
        hub.gpu_lease.release_gpus(exp_id)
        hub.release_adapter(exp_id)
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"挂载白名单校验失败: {exc}",
        ) from exc
    except Exception as exc:  # noqa: BLE001 - Docker 侧任何失败都要回滚 GPU 与目录占用
        hub.gpu_lease.release_gpus(exp_id)
        hub.release_adapter(exp_id)
        logger.exception("创建实验容器失败 exp_id=%s", exp_id)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY, detail=f"创建实验容器失败: {exc}"
        ) from exc

    experiment.container_id = container_id
    experiment.status = "running"
    experiment.workspace_path = str(adapter.dirs.workspace)
    db_session.add(
        TimelineEvent(
            project_id=project.id,
            session_id=exp_id,
            event_type="session_started",
            payload_json=dumps_json(
                {
                    "exp_id": exp_id,
                    "container_id": container_id,
                    "workspace": str(adapter.dirs.workspace),
                    "logs": str(adapter.dirs.logs),
                }
            ),
        )
    )
    logger.info("已创建实验会话 %s（容器 %s）", exp_id, container_id)
    return _session_detail(experiment, workspace=adapter.dirs.as_view(), gpu_ids=list(lease.gpu_ids))


@router.get(
    "/projects/{project_id}/sessions",
    response_model=SessionListResponse,
    summary="项目下的实验会话列表",
)
async def list_sessions(
    project_id: str,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> SessionListResponse:
    await _load_project(db_session, project_id)
    total = (
        await db_session.execute(
            select(func.count())
            .select_from(ExperimentSession)
            .where(ExperimentSession.project_id == project_id)
        )
    ).scalar_one()
    rows = (
        (
            await db_session.execute(
                select(ExperimentSession)
                .where(ExperimentSession.project_id == project_id)
                .order_by(ExperimentSession.created_at.desc())
                .limit(limit)
                .offset(offset)
            )
        )
        .scalars()
        .all()
    )
    return SessionListResponse(
        items=[SessionView.model_validate(row) for row in rows],
        total=int(total),
        limit=limit,
        offset=offset,
    )


@router.get(
    "/sessions/{session_id}", response_model=SessionDetailResponse, summary="实验会话详情"
)
async def get_session(
    session_id: str,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> SessionDetailResponse:
    experiment = await _load_experiment(db_session, session_id)
    workspace: dict[str, Any] = {}
    try:
        workspace = plan_experiment_dirs(
            await _project_root(db_session, experiment.project_id), experiment.id
        ).as_view()
    except InvalidExperimentId:  # pragma: no cover - DB 中的 id 已校验
        workspace = {}
    adapter = hub._cached_adapter(session_id)  # noqa: SLF001 - 只读自省
    if adapter is not None:
        workspace = adapter.dirs.as_view()
    lease = hub.gpu_lease.lease_for(session_id)
    return _session_detail(
        experiment, workspace=workspace, gpu_ids=list(lease.gpu_ids) if lease else []
    )


async def _project_root(db_session: Any, project_id: str) -> str:
    project = await db_session.get(Project, project_id)
    return project.root_path if project is not None else ""


@router.post(
    "/sessions/{session_id}/stop", response_model=SessionStopResponse, summary="停止实验容器"
)
async def stop_session(
    session_id: str,
    payload: SessionStopRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> SessionStopResponse:
    experiment = await _load_experiment(db_session, session_id)
    adapter = await hub.ensure_adapter(session_id)
    if adapter is not None:
        with map_workspace_errors():
            await adapter.stop_container(timeout_sec=payload.timeout_sec)
            if payload.remove_container:
                await adapter.remove_container(force=True, remove_volumes=False)
    released = hub.gpu_lease.release_gpus(session_id)
    experiment.status = "stopped"
    if payload.remove_container:
        experiment.container_id = None
    db_session.add(
        TimelineEvent(
            project_id=experiment.project_id,
            session_id=session_id,
            event_type="session_stopped",
            payload_json=dumps_json(
                {
                    "exp_id": session_id,
                    "container_id": experiment.container_id,
                    "released_gpus": released,
                    "remove_container": payload.remove_container,
                    "stopped_by": principal.subject,
                }
            ),
        )
    )
    logger.info("实验会话 %s 已停止（释放 GPU: %s）", session_id, released)
    return SessionStopResponse(
        session_id=session_id,
        status="stopped",
        container_id=experiment.container_id,
        released_gpus=released,
        workspace_kept=payload.keep_workspace,
    )


@router.delete(
    "/sessions/{session_id}", response_model=SessionStopResponse, summary="清理实验容器（保留工作区与日志）"
)
async def delete_session(
    session_id: str,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> SessionStopResponse:
    experiment = await _load_experiment(db_session, session_id)
    adapter = await hub.ensure_adapter(session_id)
    container_id = experiment.container_id
    if adapter is not None:
        with map_workspace_errors():
            await adapter.stop_container(timeout_sec=DEFAULT_STOP_TIMEOUT_SEC)
            await adapter.remove_container(force=True, remove_volumes=False)
    released = hub.gpu_lease.release_gpus(session_id)
    hub.release_adapter(session_id)
    experiment.status = "stopped"
    experiment.container_id = None
    db_session.add(
        TimelineEvent(
            project_id=experiment.project_id,
            session_id=session_id,
            event_type="session_deleted",
            payload_json=dumps_json(
                {
                    "exp_id": session_id,
                    "container_id": container_id,
                    "released_gpus": released,
                    "deleted_by": principal.subject,
                    "workspace_kept": True,
                }
            ),
        )
    )
    return SessionStopResponse(
        session_id=session_id,
        status="stopped",
        container_id=None,
        released_gpus=released,
        workspace_kept=True,
    )


# ---------------------------------------------------------------------------
# 文件工具（容器实验区）
# ---------------------------------------------------------------------------
async def _session_adapter(hub: RuntimeHub, session_id: str):
    adapter = await hub.ensure_adapter(session_id)
    if adapter is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"实验会话不存在: {session_id}"
        )
    return adapter


@router.post(
    "/sessions/{session_id}/files/view", response_model=ViewFileResult, summary="查看容器工作区文件"
)
async def session_view_file(
    session_id: str,
    payload: FileViewRequest,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> ViewFileResult:
    adapter = await _session_adapter(hub, session_id)
    with map_workspace_errors():
        return await adapter.view_file(payload.rel_path, payload.start_line, payload.end_line)


@router.post(
    "/sessions/{session_id}/files/patch",
    response_model=ApplyPatchResult,
    summary="补丁式写入容器工作区文件（唯一命中才允许改）",
)
async def session_apply_patch(
    session_id: str,
    payload: FilePatchRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> ApplyPatchResult:
    experiment = await _load_experiment(db_session, session_id)
    adapter = await _session_adapter(hub, session_id)
    with map_workspace_errors():
        result = await adapter.apply_patch(
            payload.rel_path,
            payload.search_block,
            payload.replace_block,
            create_if_missing=payload.create_if_missing,
        )
    _record_file_event(
        db_session,
        project_id=experiment.project_id,
        session_id=session_id,
        event_type="file_patched",
        payload={
            "scope": "container",
            "path": result.path,
            "created": result.created,
            "diff": result.diff,
            "lines_before": result.lines_before,
            "lines_after": result.lines_after,
            "commit_sha": result.commit_sha,
            "snapshot_skipped_reason": result.snapshot_skipped_reason,
            "patched_by": principal.subject,
        },
    )
    return result


@router.post(
    "/sessions/{session_id}/files/grep", response_model=GrepResult, summary="容器工作区正则搜索"
)
async def session_grep(
    session_id: str,
    payload: FileGrepRequest,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> GrepResult:
    adapter = await _session_adapter(hub, session_id)
    with map_workspace_errors():
        return await adapter.grep_search(payload.pattern, payload.rel_dir, payload.max_results)


@router.post(
    "/sessions/{session_id}/files/find", response_model=FindResult, summary="容器工作区文件列举"
)
async def session_find(
    session_id: str,
    payload: FileFindRequest,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> FindResult:
    adapter = await _session_adapter(hub, session_id)
    with map_workspace_errors():
        return await adapter.find_files(payload.glob_pattern, payload.rel_dir, payload.max_results)


@router.post(
    "/sessions/{session_id}/files/rollback",
    response_model=RollbackResult,
    summary="回滚容器工作区到某个快照 commit",
)
async def session_rollback(
    session_id: str,
    payload: FileRollbackRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> RollbackResult:
    experiment = await _load_experiment(db_session, session_id)
    adapter = await _session_adapter(hub, session_id)
    with map_workspace_errors():
        result = await adapter.rollback_to_commit(
            payload.commit_sha, remove_untracked=payload.remove_untracked
        )
    _record_file_event(
        db_session,
        project_id=experiment.project_id,
        session_id=session_id,
        event_type="file_rolled_back",
        payload={
            "scope": "container",
            "requested_sha": payload.commit_sha,
            "commit_sha": result.commit_sha,
            "head_sha": result.head_sha,
            "removed_untracked": result.removed_untracked,
            "rolled_back_by": principal.subject,
        },
    )
    return result


# ---------------------------------------------------------------------------
# 文件工具（宿主机调研区）
# ---------------------------------------------------------------------------
async def _research_adapter(hub: RuntimeHub, db_session: Any, project_id: str):
    project = await _load_project(db_session, project_id)
    return hub.host_adapter(project)


@router.post(
    "/projects/{project_id}/research/files/view",
    response_model=ViewFileResult,
    summary="查看宿主机调研区文件",
)
async def research_view_file(
    project_id: str,
    payload: FileViewRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> ViewFileResult:
    adapter = await _research_adapter(hub, db_session, project_id)
    with map_workspace_errors():
        return await adapter.view_file(payload.rel_path, payload.start_line, payload.end_line)


@router.post(
    "/projects/{project_id}/research/files/patch",
    response_model=ApplyPatchResult,
    summary="补丁式写入宿主机调研区文件",
)
async def research_apply_patch(
    project_id: str,
    payload: FilePatchRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> ApplyPatchResult:
    adapter = await _research_adapter(hub, db_session, project_id)
    with map_workspace_errors():
        result = await adapter.apply_patch(
            payload.rel_path,
            payload.search_block,
            payload.replace_block,
            create_if_missing=payload.create_if_missing,
        )
    _record_file_event(
        db_session,
        project_id=project_id,
        session_id=None,
        event_type="file_patched",
        payload={
            "scope": "host_research",
            "path": result.path,
            "created": result.created,
            "diff": result.diff,
            "lines_before": result.lines_before,
            "lines_after": result.lines_after,
            "commit_sha": result.commit_sha,
            "snapshot_skipped_reason": result.snapshot_skipped_reason,
            "patched_by": principal.subject,
        },
    )
    return result


@router.post(
    "/projects/{project_id}/research/files/grep",
    response_model=GrepResult,
    summary="宿主机调研区正则搜索",
)
async def research_grep(
    project_id: str,
    payload: FileGrepRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> GrepResult:
    adapter = await _research_adapter(hub, db_session, project_id)
    with map_workspace_errors():
        return await adapter.grep_search(payload.pattern, payload.rel_dir, payload.max_results)


@router.post(
    "/projects/{project_id}/research/files/find",
    response_model=FindResult,
    summary="宿主机调研区文件列举",
)
async def research_find(
    project_id: str,
    payload: FileFindRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> FindResult:
    adapter = await _research_adapter(hub, db_session, project_id)
    with map_workspace_errors():
        return await adapter.find_files(payload.glob_pattern, payload.rel_dir, payload.max_results)


@router.post(
    "/projects/{project_id}/research/files/rollback",
    response_model=RollbackResult,
    summary="回滚宿主机调研区到某个快照 commit",
)
async def research_rollback(
    project_id: str,
    payload: FileRollbackRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> RollbackResult:
    adapter = await _research_adapter(hub, db_session, project_id)
    with map_workspace_errors():
        result = await adapter.rollback_to_commit(
            payload.commit_sha, remove_untracked=payload.remove_untracked
        )
    _record_file_event(
        db_session,
        project_id=project_id,
        session_id=None,
        event_type="file_rolled_back",
        payload={
            "scope": "host_research",
            "requested_sha": payload.commit_sha,
            "commit_sha": result.commit_sha,
            "head_sha": result.head_sha,
            "removed_untracked": result.removed_untracked,
            "rolled_back_by": principal.subject,
        },
    )
    return result


@router.post(
    "/projects/{project_id}/research/exec",
    summary="宿主机调研区拒绝 Shell（恒 403）",
    include_in_schema=True,
)
async def research_exec(
    project_id: str,
    payload: ExecRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> dict[str, Any]:
    """显式暴露拒绝语义：调研区禁止任意 Shell（阶段2 安全硬约束）。"""
    adapter = await _research_adapter(hub, db_session, project_id)
    with map_workspace_errors():
        await adapter.run_command(payload.cmd)
    raise HTTPException(status_code=500, detail="unreachable")  # pragma: no cover


# ---------------------------------------------------------------------------
# 命令执行与任务
# ---------------------------------------------------------------------------
@router.post(
    "/sessions/{session_id}/exec",
    response_model=TaskSnapshot,
    summary="在容器内执行命令（wait_ms 内完成则同步返回）",
)
async def session_exec(
    session_id: str,
    payload: ExecRequest,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> TaskSnapshot:
    await _load_experiment(db_session, session_id)
    _ = await _session_adapter(hub, session_id)  # 未注册适配器时直接 404
    try:
        return await hub.tasks.run_command(
            session_id,
            payload.cmd,
            cwd=payload.cwd,
            wait_ms=payload.wait_ms,
            env_override=payload.env_override,
            shell_prefix=payload.shell_prefix,
            timeout_sec=payload.timeout_sec,
        )
    except SessionNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except WorkspaceError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get(
    "/sessions/{session_id}/tasks",
    response_model=ExecTaskListResponse,
    summary="指定实验会话下的全部 exec_task（最新在前，供前端切换历史/当前任务日志）",
)
async def list_session_tasks(
    session_id: str,
    db_session: DbSessionDep,
    principal: PrincipalDep,
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> ExecTaskListResponse:
    await _load_experiment(db_session, session_id)
    total = (
        await db_session.execute(
            select(func.count())
            .select_from(ExecTask)
            .where(ExecTask.session_id == session_id)
        )
    ).scalar_one()
    rows = (
        (
            await db_session.execute(
                select(ExecTask)
                .where(ExecTask.session_id == session_id)
                .order_by(ExecTask.created_at.desc(), ExecTask.id.desc())
                .limit(limit)
                .offset(offset)
            )
        )
        .scalars()
        .all()
    )
    return ExecTaskListResponse(
        items=[ExecTaskView.model_validate(row) for row in rows],
        total=int(total),
        limit=limit,
        offset=offset,
    )


@router.get("/tasks/{task_id}", response_model=TaskSnapshot, summary="任务详情")
async def get_task(
    task_id: str,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> TaskSnapshot:
    try:
        return await hub.tasks.get_task(task_id)
    except TaskNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post(
    "/tasks/{task_id}/wait",
    response_model=TaskWaitResult,
    summary="零 Token 休眠等待任务（终态 / 正则命中 / 超时）",
)
async def wait_task(
    task_id: str,
    payload: TaskWaitRequest,
    principal: PrincipalDep,
    hub: RuntimeDep,
) -> TaskWaitResult:
    try:
        return await hub.tasks.wait_for_task(
            task_id,
            max_wait_sec=payload.max_wait_sec,
            wake_on_regex=payload.wake_on_regex,
        )
    except TaskNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/tasks/{task_id}/kill", response_model=TaskKillResult, summary="整组终止任务")
async def kill_task(
    task_id: str,
    principal: PrincipalDep,
    hub: RuntimeDep,
    grace_sec: float = Query(default=5.0, ge=0, le=120),
) -> TaskKillResult:
    try:
        return await hub.tasks.kill_task(task_id, grace_sec=grace_sec)
    except TaskNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except SessionNotFoundError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get(
    "/tasks/{task_id}/logs", response_model=TaskLogsResponse, summary="按偏移量读取任务日志"
)
async def get_task_logs(
    task_id: str,
    principal: PrincipalDep,
    hub: RuntimeDep,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=65536, ge=1, le=1024 * 1024),
) -> TaskLogsResponse:
    try:
        snapshot = await hub.tasks.get_task(task_id)
        log_path = await hub.tasks.resolve_log_path(task_id)
    except TaskNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    window = await asyncio.to_thread(
        read_log_window, log_path, offset=offset, limit=limit
    )
    return TaskLogsResponse(
        task_id=task_id,
        status=snapshot.status,
        exit_code=snapshot.exit_code,
        log_path=str(log_path),
        data=str(window["data"]),
        offset=int(window["offset"]),
        next_offset=int(window["next_offset"]),
        eof=bool(window["eof"]),
        size=int(window["size"]),
    )


@router.get("/gpu-leases", summary="GPU 租约与显存探测快照")
async def gpu_leases(principal: PrincipalDep, hub: RuntimeDep) -> dict[str, Any]:
    return await asyncio.to_thread(hub.gpu_lease.snapshot)


__all__ = [
    "EXPERIMENTS_DIRNAME",
    "RUNTIME_STATE_KEY",
    "TokenClaims",
    "get_runtime",
    "map_workspace_errors",
    "router",
]
