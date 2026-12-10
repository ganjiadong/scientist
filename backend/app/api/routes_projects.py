"""项目路由：列表 / 创建（自动生成宿主机双工作区）/ 详情。"""

from __future__ import annotations

import logging
import shutil
from typing import Any

from fastapi import APIRouter, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from ..core.models import Proposal, Project, TimelineEvent, dumps_json, loads_json, new_id
from ..services.workspace import (
    PROJECTS_DIRNAME,
    InvalidProjectId,
    create_project_workspace,
    existing_directories,
    plan_project_workspace,
)
from .deps import ConfigDep, DbSessionDep, PrincipalDep
from .schemas import (
    ProposalCreateRequest,
    ProposalListResponse,
    ProposalUpdateRequest,
    ProposalView,
    ProjectCreateRequest,
    ProjectDetailResponse,
    ProjectListResponse,
    ProjectView,
    ProjectWorkspaceView,
    TimelineEventView,
    TimelineListResponse,
)

logger = logging.getLogger("app.api.projects")

router = APIRouter(prefix="/api/v1/projects", tags=["projects"])


def _workspace_view(manager: ConfigDep, project_id: str, *, required_only: bool = False) -> ProjectWorkspaceView:
    projects_dir = manager.data_dir / PROJECTS_DIRNAME
    workspace = plan_project_workspace(projects_dir, project_id)
    view = workspace.as_view()
    if required_only:
        view["directories"] = existing_directories(projects_dir, project_id)
    return ProjectWorkspaceView(**view)


@router.get("", response_model=ProjectListResponse, summary="项目列表（按创建时间倒序）")
async def list_projects(
    manager: ConfigDep,
    session: DbSessionDep,
    principal: PrincipalDep,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> ProjectListResponse:
    total = (await session.execute(select(func.count()).select_from(Project))).scalar_one()
    rows = (
        (
            await session.execute(
                select(Project).order_by(Project.created_at.desc()).limit(limit).offset(offset)
            )
        )
        .scalars()
        .all()
    )
    return ProjectListResponse(
        items=[ProjectView.model_validate(row) for row in rows],
        total=int(total),
        limit=limit,
        offset=offset,
    )


@router.post(
    "",
    response_model=ProjectDetailResponse,
    status_code=status.HTTP_201_CREATED,
    summary="创建项目并在 {data_dir}/projects/{id}/ 下生成工作区目录树",
)
async def create_project(
    payload: ProjectCreateRequest,
    manager: ConfigDep,
    session: DbSessionDep,
    principal: PrincipalDep,
) -> ProjectDetailResponse:
    name = payload.name.strip()
    if not name:
        raise HTTPException(
            status_code=422, detail="项目名称不能为空"
        )

    project_id = new_id()
    projects_dir = manager.data_dir / PROJECTS_DIRNAME

    # 1) 先只"算"出目录布局（不落盘），用于写入 DB 的 root_path
    try:
        planned = plan_project_workspace(projects_dir, project_id)
    except InvalidProjectId as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    # 2) 先入库并 flush：唯一约束（重名）在这里失败，此时磁盘还没有任何目录
    project = Project(
        id=project_id,
        name=name,
        description=payload.description or "",
        default_template=payload.default_template,
        default_llm_profile=payload.default_llm_profile,
        root_path=str(planned.root),
    )
    session.add(project)
    session.add(
        TimelineEvent(
            project_id=project_id,
            event_type="project_created",
            payload_json=dumps_json(
                {
                    "name": name,
                    "root_path": str(planned.root),
                    "directories": planned.relative_directories(),
                    "created_by": principal.subject,
                }
            ),
        )
    )
    try:
        await session.flush()
    except IntegrityError as exc:
        await session.rollback()
        # 兜底：若历史残留/并发创建留下了空目录，也不让本次失败请求留下新目录
        logger.warning("项目名重复，拒绝创建: %s (%s)", name, project_id)
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail=f"项目名称已存在: {name}"
        ) from exc

    # 3) DB 已确认唯一，再建目录；建目录失败则回滚事务并补偿删除
    try:
        workspace = create_project_workspace(projects_dir, project_id)
    except InvalidProjectId as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except OSError as exc:
        logger.exception("创建工作区目录失败，回滚项目记录: %s", exc)
        shutil.rmtree(planned.root, ignore_errors=True)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"创建工作区目录失败: {exc}",
        ) from exc

    logger.info("已创建项目 %s (%s) 于 %s", name, project_id, workspace.root)
    detail = ProjectView.model_validate(project).model_dump()
    return ProjectDetailResponse(**detail, workspace=ProjectWorkspaceView(**workspace.as_view()))


@router.get("/{project_id}", response_model=ProjectDetailResponse, summary="项目详情（含工作区目录）")
async def get_project(
    project_id: str,
    manager: ConfigDep,
    session: DbSessionDep,
    principal: PrincipalDep,
) -> ProjectDetailResponse:
    project = await session.get(Project, project_id)
    if project is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"项目不存在: {project_id}"
        )
    try:
        workspace_view = _workspace_view(manager, project.id, required_only=True)
    except InvalidProjectId as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    detail = ProjectView.model_validate(project).model_dump()
    return ProjectDetailResponse(**detail, workspace=workspace_view)


# ---------------------------------------------------------------------------
# 阶段3：IR 时间线（时间线事件流水）
# ---------------------------------------------------------------------------
async def _require_project(session: Any, project_id: str) -> Project:
    project = await session.get(Project, project_id)
    if project is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"项目不存在: {project_id}"
        )
    return project


@router.get(
    "/{project_id}/timeline",
    response_model=TimelineListResponse,
    summary="项目时间线（payload 已解析为对象，可按 session_id 过滤）",
)
async def list_timeline(
    project_id: str,
    session: DbSessionDep,
    principal: PrincipalDep,
    session_id: str | None = Query(default=None, max_length=36),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> TimelineListResponse:
    await _require_project(session, project_id)
    conditions = [TimelineEvent.project_id == project_id]
    if session_id:
        conditions.append(TimelineEvent.session_id == session_id)

    total = (
        await session.execute(select(func.count()).select_from(TimelineEvent).where(*conditions))
    ).scalar_one()
    rows = (
        (
            await session.execute(
                select(TimelineEvent)
                .where(*conditions)
                # 最新在前：前端按需 reverse 成时间正序展示
                .order_by(TimelineEvent.created_at.desc(), TimelineEvent.id.desc())
                .limit(limit)
                .offset(offset)
            )
        )
        .scalars()
        .all()
    )
    items = [
        TimelineEventView(
            id=row.id,
            project_id=row.project_id,
            session_id=row.session_id,
            event_type=row.event_type,
            payload=_payload_of(row),
            created_at=row.created_at,
        )
        for row in rows
    ]
    return TimelineListResponse(items=items, total=int(total), limit=limit, offset=offset)


def _payload_of(row: TimelineEvent) -> dict[str, Any]:
    parsed = loads_json(row.payload_json)
    if isinstance(parsed, dict):
        return parsed
    return {"value": parsed}


# ---------------------------------------------------------------------------
# 阶段3：方案节点（Proposals）
# ---------------------------------------------------------------------------
@router.get(
    "/{project_id}/proposals",
    response_model=ProposalListResponse,
    summary="项目下的研究方案列表（按创建时间正序）",
)
async def list_proposals(
    project_id: str,
    session: DbSessionDep,
    principal: PrincipalDep,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> ProposalListResponse:
    await _require_project(session, project_id)
    total = (
        await session.execute(
            select(func.count())
            .select_from(Proposal)
            .where(Proposal.project_id == project_id)
        )
    ).scalar_one()
    rows = (
        (
            await session.execute(
                select(Proposal)
                .where(Proposal.project_id == project_id)
                .order_by(Proposal.created_at.asc(), Proposal.id.asc())
                .limit(limit)
                .offset(offset)
            )
        )
        .scalars()
        .all()
    )
    return ProposalListResponse(
        items=[ProposalView.model_validate(row) for row in rows],
        total=int(total),
        limit=limit,
        offset=offset,
    )


@router.post(
    "/{project_id}/proposals",
    response_model=ProposalView,
    status_code=status.HTTP_201_CREATED,
    summary="新建研究方案节点（title / doc_path / status）",
)
async def create_proposal(
    project_id: str,
    payload: ProposalCreateRequest,
    session: DbSessionDep,
    principal: PrincipalDep,
) -> ProposalView:
    project = await _require_project(session, project_id)
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="方案标题不能为空")
    proposal = Proposal(
        id=new_id(),
        project_id=project.id,
        title=title,
        doc_path=(payload.doc_path or "").strip(),
        status=(payload.status or "draft").strip() or "draft",
    )
    session.add(proposal)
    session.add(
        TimelineEvent(
            project_id=project.id,
            event_type="proposal_created",
            payload_json=dumps_json(
                {
                    "proposal_id": proposal.id,
                    "title": title,
                    "doc_path": proposal.doc_path,
                    "status": proposal.status,
                    "created_by": principal.subject,
                }
            ),
        )
    )
    await session.flush()
    logger.info("已创建方案 %s（项目 %s）", proposal.id, project.id)
    return ProposalView.model_validate(proposal)


@router.patch(
    "/{project_id}/proposals/{proposal_id}",
    response_model=ProposalView,
    summary="更新方案节点（局部更新 title / doc_path / status）",
)
async def update_proposal(
    project_id: str,
    proposal_id: str,
    payload: ProposalUpdateRequest,
    session: DbSessionDep,
    principal: PrincipalDep,
) -> ProposalView:
    proposal = await session.get(Proposal, proposal_id)
    if proposal is None or proposal.project_id != project_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail=f"方案不存在: {proposal_id}"
        )
    changed: dict[str, Any] = {}
    if payload.title is not None:
        title = payload.title.strip()
        if not title:
            raise HTTPException(status_code=422, detail="方案标题不能为空")
        proposal.title = title
        changed["title"] = title
    if payload.doc_path is not None:
        proposal.doc_path = payload.doc_path.strip()
        changed["doc_path"] = proposal.doc_path
    if payload.status is not None:
        status_text = payload.status.strip()
        if not status_text:
            raise HTTPException(status_code=422, detail="方案状态不能为空")
        proposal.status = status_text
        changed["status"] = status_text
    if changed:
        session.add(
            TimelineEvent(
                project_id=project_id,
                event_type="proposal_updated",
                payload_json=dumps_json(
                    {
                        "proposal_id": proposal.id,
                        "changes": changed,
                        "updated_by": principal.subject,
                    }
                ),
            )
        )
    await session.flush()
    return ProposalView.model_validate(proposal)
