"""模块 D/E 测试：SQLite WAL、外键、5 张表结构、项目创建与双工作区目录树、路径穿越防护。"""

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from backend.app.core.database import Database
from backend.app.core.models import (
    ExecTask,
    ExperimentSession,
    Project,
    Proposal,
    TimelineEvent,
    dumps_json,
)
from backend.app.core.paths import PathEscapesRootError, ensure_within, is_within, realpath
from backend.app.services.workspace import (
    EXPERIMENT_SUBDIRS,
    REQUIRED_PROJECT_DIRS,
    InvalidExperimentId,
    InvalidProjectId,
    create_project_workspace,
    ensure_experiment_dirs,
    existing_directories,
    existing_experiment_dirs,
    plan_experiment_dirs,
    plan_project_workspace,
    validate_experiment_id,
    validate_project_id,
)

from .conftest import AppBundle, authed_client

EXPECTED_TABLES = {
    "projects",
    "proposals",
    "experiment_sessions",
    "exec_tasks",
    "timeline_events",
}
EXPECTED_RESEARCH_DIRS = {"papers", "notes", "proposals", "reports"}


# ---------------------------------------------------------------------------
# 数据库：WAL / PRAGMA / 表结构 / 外键
# ---------------------------------------------------------------------------
async def test_sqlite_wal_pragmas_and_tables(tmp_path: Path) -> None:
    database = Database(tmp_path / "wal.db")
    await database.create_all()
    try:
        assert await database.journal_mode() == "wal"
        assert await database.wal_enabled() is True
        assert await database.pragma_value("foreign_keys") == "1"
        assert await database.pragma_value("busy_timeout") == "5000"

        tables = set(await database.table_names())
        assert EXPECTED_TABLES <= tables

        health = await database.health()
        assert health["wal_enabled"] is True
        assert health["ok"] is True
    finally:
        await database.dispose()


async def test_foreign_keys_are_enforced(tmp_path: Path) -> None:
    database = Database(tmp_path / "fk.db")
    await database.create_all()
    try:
        with pytest.raises(IntegrityError):
            async with database.session() as session:
                session.add(Proposal(project_id="missing-project", title="orphan"))
    finally:
        await database.dispose()


async def test_cascade_delete_removes_children(tmp_path: Path) -> None:
    database = Database(tmp_path / "cascade.db")
    await database.create_all()
    try:
        async with database.session() as session:
            project = Project(id="p1", name="p1", root_path=str(tmp_path / "p1"))
            session.add(project)
            session.add(Proposal(project_id="p1", title="t"))
            session.add(ExperimentSession(project_id="p1", effective_config_json=dumps_json({})))
            await session.flush()
            session.add(
                ExecTask(
                    session_id=(await session.execute(select(ExperimentSession.id))).scalar_one(),
                    command="python train.py",
                )
            )
            await session.flush()

        async with database.session() as session:
            project = await session.get(Project, "p1")
            await session.delete(project)

        async with database.session() as session:
            for model in (Proposal, ExperimentSession, ExecTask):
                remaining = (
                    await session.execute(select(func.count()).select_from(model))
                ).scalar_one()
                assert remaining == 0, model.__name__
    finally:
        await database.dispose()


# ---------------------------------------------------------------------------
# 工作区目录树与路径穿越防护
# ---------------------------------------------------------------------------
def test_workspace_creates_full_directory_tree(tmp_path: Path) -> None:
    projects_dir = tmp_path / "projects"
    projects_dir.mkdir()
    workspace = create_project_workspace(projects_dir, "proj_01-AB")

    assert workspace.root == (projects_dir / "proj_01-AB").resolve()
    assert (workspace.root / "research").is_dir()
    assert (workspace.root / "experiments").is_dir()
    for rel in REQUIRED_PROJECT_DIRS:
        assert (workspace.root / rel).is_dir(), rel
    assert {p.name for p in (workspace.root / "research").iterdir()} == EXPECTED_RESEARCH_DIRS
    # 项目级不再平铺 experiments/runs|logs，实验目录按需由 ensure_experiment_dirs 创建
    assert list((workspace.root / "experiments").iterdir()) == []
    assert workspace.relative_directories() == list(REQUIRED_PROJECT_DIRS)
    assert existing_directories(projects_dir, "proj_01-AB") == list(REQUIRED_PROJECT_DIRS)

    # 幂等
    again = create_project_workspace(projects_dir, "proj_01-AB")
    assert again.root == workspace.root


@pytest.mark.parametrize(
    "bad_id",
    ["../evil", "..", "a/b", "a\\b", "", " ", "x" * 65, "proj;rm -rf", "/abs/path"],
)
def test_workspace_rejects_path_traversal(tmp_path: Path, bad_id: str) -> None:
    projects_dir = tmp_path / "projects"
    projects_dir.mkdir()
    with pytest.raises(InvalidProjectId):
        plan_project_workspace(projects_dir, bad_id)
    with pytest.raises(InvalidProjectId):
        validate_project_id(bad_id)


def test_ensure_within_blocks_escape(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()

    with pytest.raises(PathEscapesRootError):
        ensure_within(outside / "file.txt", root)
    assert is_within(root / "sub" / "file.txt", root) is True
    assert is_within(outside, root) is False
    assert ensure_within(root / "sub", root).name == "sub"


def test_ensure_experiment_dirs_creates_self_contained_layout(tmp_path: Path) -> None:
    projects_dir = tmp_path / "projects"
    projects_dir.mkdir()
    project = create_project_workspace(projects_dir, "proj-exp")

    dirs = ensure_experiment_dirs(project.root, "exp_20241201-01")

    assert dirs.exp_id == "exp_20241201-01"
    assert dirs.root == (project.root / "experiments" / "exp_20241201-01").resolve()
    for path in (dirs.workspace, dirs.logs, dirs.meta):
        assert path.is_dir(), path
    assert dirs.meta.name == ".agent_meta"
    assert dirs.relative_directories() == ["workspace", "logs", ".agent_meta"]
    assert existing_experiment_dirs(project.root, "exp_20241201-01") == list(EXPERIMENT_SUBDIRS)

    # 幂等，且不污染兄弟实验目录
    again = ensure_experiment_dirs(project.root, "exp_20241201-01")
    assert again.root == dirs.root
    ensure_experiment_dirs(project.root, "exp_2")
    assert sorted(p.name for p in (project.root / "experiments").iterdir()) == sorted(
        ["exp_20241201-01", "exp_2"]
    )

@pytest.mark.parametrize(
    "bad_exp_id",
    ["../escape", "..", "a/b", "a\\b", "", " ", "x" * 65, "exp;rm -rf", "/abs/exp"],
)
def test_ensure_experiment_dirs_rejects_invalid_exp_id(tmp_path: Path, bad_exp_id: str) -> None:
    projects_dir = tmp_path / "projects"
    projects_dir.mkdir()
    project = create_project_workspace(projects_dir, "proj-exp")

    with pytest.raises(InvalidExperimentId):
        ensure_experiment_dirs(project.root, bad_exp_id)
    with pytest.raises(InvalidExperimentId):
        plan_experiment_dirs(project.root, bad_exp_id)
    with pytest.raises(InvalidExperimentId):
        validate_experiment_id(bad_exp_id)

    # 非法请求不得在磁盘上留下任何实验目录
    assert list((project.root / "experiments").iterdir()) == []


# ---------------------------------------------------------------------------
# 项目 API（真实 HTTP + 真实落盘）
# ---------------------------------------------------------------------------
async def test_create_project_generates_dual_workspace(app_bundle: AppBundle) -> None:
    async with await authed_client(app_bundle) as client:
        created = await client.post(
            "/api/v1/projects",
            json={
                "name": "Alpha",
                "description": "第一个项目",
                "default_template": "cpu-debug",
                "default_llm_profile": "gpt-4o",
            },
        )
        assert created.status_code == 201, created.text
        body = created.json()
        project_id = body["id"]
        root = Path(body["root_path"])

        assert root.is_dir()
        assert realpath(root.parent) == realpath(app_bundle.settings.projects_dir)
        assert root.name == project_id
        assert body["root_path"] == str(root)
        assert body["description"] == "第一个项目"
        assert body["default_template"] == "cpu-debug"

        # 双工作区目录树：research/{papers,notes,proposals,reports} + experiments/{runs,logs}
        for rel in REQUIRED_PROJECT_DIRS:
            assert (root / rel).is_dir(), rel
        assert {p.name for p in (root / "research").iterdir()} == EXPECTED_RESEARCH_DIRS
        assert list((root / "experiments").iterdir()) == []  # 实验目录按需创建，不再平铺
        assert set(body["workspace"]["directories"]) == set(REQUIRED_PROJECT_DIRS)

        # 时间线事件已落库
        async with app_bundle.db.session() as session:
            events = (
                (
                    await session.execute(
                        select(TimelineEvent).where(TimelineEvent.project_id == project_id)
                    )
                )
                .scalars()
                .all()
            )
        assert len(events) == 1
        assert events[0].event_type == "project_created"

        # 列表与详情
        listed = await client.get("/api/v1/projects")
        assert listed.status_code == 200
        assert listed.json()["total"] == 1
        assert listed.json()["items"][0]["id"] == project_id
        assert listed.json()["items"][0]["created_at"].endswith("Z")

        detail = await client.get(f"/api/v1/projects/{project_id}")
        assert detail.status_code == 200
        assert set(detail.json()["workspace"]["directories"]) == set(REQUIRED_PROJECT_DIRS)

        missing = await client.get("/api/v1/projects/not-a-real-id")
        assert missing.status_code == 404

        # 重名冲突：409 且磁盘不得残留新目录
        before = sorted(p.name for p in app_bundle.settings.projects_dir.iterdir())
        duplicate = await client.post("/api/v1/projects", json={"name": "Alpha"})
        assert duplicate.status_code == 409
        after = sorted(p.name for p in app_bundle.settings.projects_dir.iterdir())
        assert after == before == [project_id]

        # 空名字被拒
        blank = await client.post("/api/v1/projects", json={"name": "   "})
        assert blank.status_code == 422


async def test_duplicate_project_name_leaves_no_directory(app_bundle: AppBundle) -> None:
    """重名 409：先 flush 校验唯一约束、后建目录 → 磁盘不得出现任何新目录。"""
    async with await authed_client(app_bundle) as client:
        first = await client.post("/api/v1/projects", json={"name": "Unique"})
        assert first.status_code == 201, first.text
        before = sorted(p.name for p in app_bundle.settings.projects_dir.iterdir())
        assert before == [first.json()["id"]]

        second = await client.post("/api/v1/projects", json={"name": "Unique"})
        assert second.status_code == 409
        assert "已存在" in second.json()["detail"]

        after = sorted(p.name for p in app_bundle.settings.projects_dir.iterdir())
        assert after == before, "重名失败请求不得在磁盘上留下空目录"

        # 数据库同样只有一条记录（失败的 flush 已回滚）
        async with app_bundle.db.session() as session:
            total = (
                await session.execute(select(func.count()).select_from(Project))
            ).scalar_one()
        assert total == 1


async def test_project_endpoints_require_auth_and_whitelist(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as anonymous:
        assert (await anonymous.get("/api/v1/projects")).status_code == 401
        assert (await anonymous.post("/api/v1/projects", json={"name": "x"})).status_code == 401

    from .conftest import BLOCKED_IP

    async with app_bundle.client(ip=BLOCKED_IP) as blocked:
        assert (await blocked.get("/api/v1/projects")).status_code == 403


async def test_project_list_pagination(app_bundle: AppBundle) -> None:
    async with await authed_client(app_bundle) as client:
        for index in range(3):
            response = await client.post("/api/v1/projects", json={"name": f"p{index}"})
            assert response.status_code == 201
        page = await client.get("/api/v1/projects", params={"limit": 2, "offset": 1})
        assert page.status_code == 200
        payload = page.json()
        assert payload["total"] == 3
        assert payload["limit"] == 2
        assert payload["offset"] == 1
        assert len(payload["items"]) == 2
