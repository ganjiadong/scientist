"""阶段3（Web 控制台）后端补齐部分的测试。

覆盖：

1. 单条配置 Upsert：``PUT /api/v1/config/llm-profiles/{name}`` 与
   ``PUT /api/v1/config/templates/{name}``（含 ``***REDACTED***`` 防覆盖与
   挂载白名单 ``422`` 硬拦截，且不影响其他条目）；
2. ``GET /projects/{id}/timeline``、``/projects/{id}/proposals``（POST/PATCH）、
   ``GET /sessions/{id}/tasks``；
3. 单端口 SPA 托管：``/`` 返回 ``index.html``，而 ``/api/v1/*`` 的未匹配请求
   必须是真实 ``404 JSON``，绝不能被 SPA Fallback 吞掉。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx

from backend.app.core.config_manager import ContainerTemplate
from backend.app.core.models import new_id
from backend.app.core.redactor import REDACTED_PLACEHOLDER
from backend.app.main import create_app
from backend.tests.conftest import ALLOWED_IP, authed_client, login
from backend.tests.fake_docker import FakeDockerClient

#: 脱敏占位符前缀（``mask_secret`` 会保留尾部 4 字符，例如 ``***REDACTED***real``）
REDACTED = REDACTED_PLACEHOLDER
SPA_MARKER = "SPA_MARKER_PHASE3"


# ---------------------------------------------------------------------------
# 辅助
# ---------------------------------------------------------------------------
def _client(app: Any, *, ip: str = ALLOWED_IP) -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=app, client=(ip, 51234))
    return httpx.AsyncClient(transport=transport, base_url="http://testserver")


async def _prepare_template(app_bundle: Any) -> None:
    manager = app_bundle.manager
    if manager.get_template("py311") is None:
        manager.save_templates(
            [ContainerTemplate(name="py311", image="python:3.11", timeout_sec=120)]
        )


async def _create_project_session(
    app_bundle: Any, fake: FakeDockerClient, *, name: str
) -> tuple[httpx.AsyncClient, str, str]:
    """用 Fake Docker 建一个真实会话（不依赖 Docker daemon）。"""
    app_bundle.app.state.runtime.set_docker_client(fake)
    await _prepare_template(app_bundle)
    client = await authed_client(app_bundle)
    project_response = await client.post("/api/v1/projects", json={"name": name})
    assert project_response.status_code == 201, project_response.text
    project_id = project_response.json()["id"]
    session_response = await client.post(
        f"/api/v1/projects/{project_id}/sessions", json={"template": "py311"}
    )
    assert session_response.status_code == 201, session_response.text
    return client, project_id, session_response.json()["id"]


# ---------------------------------------------------------------------------
# 1. 单条 LLM Profile Upsert
# ---------------------------------------------------------------------------
async def test_put_single_llm_profile_creates_and_partially_updates(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    base = {
        "provider": "openai",
        "base_url": "https://api.example.com/v1",
        "model": "gpt-4o",
        "http_proxy": "",
        "timeout_sec": 600,
    }
    first = await client.put(
        "/api/v1/config/llm-profiles/alpha", json={**base, "api_key": "sk-alpha-real"}
    )
    assert first.status_code == 200, first.text
    assert first.json()["name"] == "alpha"
    masked_alpha = first.json()["api_key"]
    assert masked_alpha.startswith(REDACTED)  # 响应始终脱敏（保留尾部 4 字符）
    assert "sk-alpha-real" not in masked_alpha

    second = await client.put(
        "/api/v1/config/llm-profiles/beta", json={**base, "api_key": "sk-beta-real"}
    )
    assert second.status_code == 200, second.text

    # 局部更新 alpha：只改 model，api_key 原样回传脱敏占位符
    updated = await client.put(
        "/api/v1/config/llm-profiles/alpha",
        json={"model": "gpt-4.1", "api_key": masked_alpha},
    )
    assert updated.status_code == 200, updated.text
    body = updated.json()
    assert body["model"] == "gpt-4.1"
    assert body["base_url"] == base["base_url"]  # 未传字段沿用现有值
    assert body["api_key"].startswith(REDACTED)

    manager = app_bundle.manager
    assert manager.get_llm_profile("alpha").api_key == "sk-alpha-real"  # 密钥未被覆盖
    assert manager.get_llm_profile("beta").api_key == "sk-beta-real"  # 其他条目未受影响

    listing = (await client.get("/api/v1/config/llm-profiles")).json()
    assert {item["name"] for item in listing["items"]} == {"alpha", "beta"}

    # 路径与请求体名称冲突 → 400
    mismatch = await client.put(
        "/api/v1/config/llm-profiles/alpha", json={"name": "gamma", "model": "x"}
    )
    assert mismatch.status_code == 400
    await client.aclose()


# ---------------------------------------------------------------------------
# 2. 单条容器模板 Upsert（挂载白名单 422 硬拦截）
# ---------------------------------------------------------------------------
async def test_put_single_template_mount_whitelist_returns_422(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    allowed_root = str(app_bundle.settings.projects_dir)
    created = await client.put(
        "/api/v1/config/templates/gpu-box",
        json={
            "image": "pytorch/pytorch:2.3.0",
            "gpu_ids": ["0"],
            "shm_size": "32g",
            "timeout_sec": 7200,
            "mounts": [
                {
                    "host_path": allowed_root,
                    "container_path": "/datasets",
                    "mode": "ro",
                    "layer": "dataset",
                }
            ],
        },
    )
    assert created.status_code == 200, created.text
    assert created.json()["image"] == "pytorch/pytorch:2.3.0"

    outside = str(app_bundle.settings.base_dir / "outside-mount")
    rejected = await client.put(
        "/api/v1/config/templates/gpu-box",
        json={
            "mounts": [
                {
                    "host_path": outside,
                    "container_path": "/escape",
                    "mode": "rw",
                    "layer": "workspace",
                }
            ]
        },
    )
    assert rejected.status_code == 422, rejected.text
    detail = rejected.json()["detail"]
    assert detail["message"]
    assert detail["allowed_roots"]
    assert len(detail["violations"]) == 1
    violation = detail["violations"][0]
    assert violation["template"] == "gpu-box"
    assert violation["container_path"] == "/escape"
    assert violation["host_path"]

    # 被拒绝的写入不能污染已保存的模板
    assert app_bundle.manager.get_template("gpu-box").mounts[0].container_path == "/datasets"
    await client.aclose()


async def test_put_single_template_keeps_secret_env_placeholder(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    first = await client.put(
        "/api/v1/config/templates/secret-box",
        json={
            "image": "python:3.11",
            "env": {"PYTHONUNBUFFERED": "1"},
            "secret_env": {"HF_TOKEN": "hf-real-token"},
        },
    )
    assert first.status_code == 200, first.text
    masked_token = first.json()["secret_env"]["HF_TOKEN"]
    assert masked_token.startswith(REDACTED)
    assert "hf-real-token" not in masked_token

    again = await client.put(
        "/api/v1/config/templates/secret-box",
        json={"secret_env": {"HF_TOKEN": masked_token}, "timeout_sec": 2400},
    )
    assert again.status_code == 200, again.text
    assert again.json()["secret_env"]["HF_TOKEN"].startswith(REDACTED)

    saved = app_bundle.manager.get_template("secret-box")
    assert saved is not None
    assert saved.secret_env["HF_TOKEN"] == "hf-real-token"  # 占位符没有把密钥改没
    assert saved.timeout_sec == 2400
    assert saved.env["PYTHONUNBUFFERED"] == "1"  # 未传字段沿用现有值
    await client.aclose()


# ---------------------------------------------------------------------------
# 3. 时间线 / 方案 / 会话任务列表
# ---------------------------------------------------------------------------
async def test_timeline_parses_payload_and_filters_by_session(app_bundle: Any) -> None:
    client, project_id, session_id = await _create_project_session(
        app_bundle, FakeDockerClient(), name="时间线项目"
    )
    proposal = await client.post(
        f"/api/v1/projects/{project_id}/proposals",
        json={"title": "方案A", "doc_path": "research/proposals/a.md"},
    )
    assert proposal.status_code == 201, proposal.text

    response = await client.get(f"/api/v1/projects/{project_id}/timeline")
    assert response.status_code == 200, response.text
    body = response.json()
    types = [item["event_type"] for item in body["items"]]
    assert "project_created" in types
    assert "proposal_created" in types
    assert body["total"] >= 3
    assert body["limit"] == 100 and body["offset"] == 0

    created = next(item for item in body["items"] if item["event_type"] == "project_created")
    assert isinstance(created["payload"], dict) is True
    assert created["payload"]["name"] == "时间线项目"
    assert created["created_at"].endswith("Z") or "+00:00" in created["created_at"]

    # session_id 过滤：只拿到该会话的事件
    filtered = await client.get(
        f"/api/v1/projects/{project_id}/timeline",
        params={"session_id": session_id},
    )
    assert filtered.status_code == 200
    filtered_items = filtered.json()["items"]
    assert filtered_items
    assert {item["session_id"] for item in filtered_items} == {session_id}
    assert {item["event_type"] for item in filtered_items} >= {"session_created", "session_started"}

    # 未知项目 → 404（不是 SPA 的 index.html）
    missing = await client.get(f"/api/v1/projects/{new_id()}/timeline")
    assert missing.status_code == 404
    assert "detail" in missing.json()
    await client.aclose()


async def test_proposals_crud_and_timeline_events(app_bundle: Any) -> None:
    client = await authed_client(app_bundle)
    project_id = (
        await client.post("/api/v1/projects", json={"name": "方案项目"})
    ).json()["id"]

    created = await client.post(
        f"/api/v1/projects/{project_id}/proposals",
        json={"title": "验证 MoE 路由假设", "doc_path": "research/proposals/moe.md"},
    )
    assert created.status_code == 201, created.text
    proposal = created.json()
    assert proposal["status"] == "draft"
    assert proposal["doc_path"] == "research/proposals/moe.md"

    listing = await client.get(f"/api/v1/projects/{project_id}/proposals")
    assert listing.status_code == 200
    assert listing.json()["total"] == 1
    assert listing.json()["items"][0]["id"] == proposal["id"]

    patched = await client.patch(
        f"/api/v1/projects/{project_id}/proposals/{proposal['id']}",
        json={"status": "approved", "title": "MoE 路由假设（已批准）"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["status"] == "approved"
    assert patched.json()["title"] == "MoE 路由假设（已批准）"
    assert patched.json()["doc_path"] == "research/proposals/moe.md"  # 未传字段不变

    assert (
        await client.patch(
            f"/api/v1/projects/{project_id}/proposals/{new_id()}", json={"status": "x"}
        )
    ).status_code == 404

    timeline = (await client.get(f"/api/v1/projects/{project_id}/timeline")).json()
    events = {item["event_type"] for item in timeline["items"]}
    assert {"proposal_created", "proposal_updated"} <= events
    await client.aclose()


async def test_session_tasks_list_returns_every_exec_task(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    client, project_id, session_id = await _create_project_session(
        app_bundle, fake, name="任务列表项目"
    )
    hub = app_bundle.app.state.runtime

    fake.plan_stream(stdout_chunks=[b"one\n"])
    first = await hub.tasks.run_command(session_id, "echo one", wait_ms=5000)
    fake.plan_stream(stdout_chunks=[b"two\n"])
    second = await hub.tasks.run_command(session_id, "echo two", wait_ms=5000)
    assert first.task_id != second.task_id

    response = await client.get(f"/api/v1/sessions/{session_id}/tasks")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["total"] == 2
    assert {item["id"] for item in body["items"]} == {first.task_id, second.task_id}
    assert all(item["session_id"] == session_id for item in body["items"])
    assert {item["command"] for item in body["items"]} == {"echo one", "echo two"}
    assert all(item["log_path"] for item in body["items"])

    # 分页
    paged = (await client.get(f"/api/v1/sessions/{session_id}/tasks", params={"limit": 1})).json()
    assert len(paged["items"]) == 1 and paged["total"] == 2

    assert (await client.get(f"/api/v1/sessions/{new_id()}/tasks")).status_code == 404
    await client.aclose()


# ---------------------------------------------------------------------------
# 4. 单端口 SPA 托管：/ 是前端，/api 的 404 绝不能被吞
# ---------------------------------------------------------------------------
async def test_spa_fallback_serves_index_without_swallowing_api_404(settings: Any) -> None:
    dist = settings.base_dir / "frontend" / "dist"
    (dist / "assets").mkdir(parents=True, exist_ok=True)
    (dist / "index.html").write_text(
        f"<!doctype html><html><body><div id=\"root\">{SPA_MARKER}</div></body></html>",
        encoding="utf-8",
    )
    (dist / "assets" / "app.js").write_text("console.log('spa');\n", encoding="utf-8")

    app = create_app(
        config_path=settings.config_path,
        base_dir=settings.base_dir,
        data_dir=settings.data_dir,
        db_path=settings.db_path,
        frontend_dist=dist,
    )
    async with app.router.lifespan_context(app):
        async with _client(app) as client:
            root = await client.get("/")
            assert root.status_code == 200
            assert "text/html" in root.headers["content-type"]
            assert SPA_MARKER in root.text

            asset = await client.get("/assets/app.js")
            assert asset.status_code == 200
            assert "log('spa')" in asset.text

            # 前端路由（深链刷新）回落到 index.html
            deep_link = await client.get("/workbench/abc123")
            assert deep_link.status_code == 200
            assert SPA_MARKER in deep_link.text

            # 未登录时 /api/v1/* 仍先吃 401（JSON），不会是 HTML
            unauth = await client.get("/api/v1/not-exist")
            assert unauth.status_code == 401
            assert "application/json" in unauth.headers["content-type"]
            assert SPA_MARKER not in unauth.text

            assert (await login(client)).status_code == 200

            # 已登录的未匹配 API → 真实 404 JSON（核心防坑点）
            missing = await client.get("/api/v1/not-exist")
            assert missing.status_code == 404
            assert "application/json" in missing.headers["content-type"]
            assert "detail" in missing.json()
            assert SPA_MARKER not in missing.text

            # /api 前缀（不含 v1）同样不被吞
            bare_api = await client.get("/api")
            assert bare_api.status_code in (404, 405)
            assert "text/html" not in bare_api.headers["content-type"]

            # 文档前缀也排除（expose_docs 默认关闭 → 404 JSON）
            docs = await client.get("/docs")
            assert docs.status_code == 404
            assert "text/html" not in docs.headers["content-type"]

            # 正常 API 不受影响
            health = await client.get("/api/v1/health")
            assert health.status_code == 200
            assert health.json()["status"] == "ok"

    # 产物不存在时退化为纯 API 服务（旧的 JSON 根路由）
    api_only = create_app(
        config_path=settings.config_path,
        base_dir=settings.base_dir,
        data_dir=settings.data_dir,
        db_path=settings.db_path,
        frontend_dist=settings.base_dir / "missing-dist",
    )
    async with api_only.router.lifespan_context(api_only):
        async with _client(api_only) as client:
            root_json = await client.get("/")
            assert root_json.status_code == 200
            assert root_json.json()["health"] == "/api/v1/health"
            assert api_only.state.frontend_dist is None


async def test_spa_dist_detection_uses_index_html(settings: Any) -> None:
    """``resolve_frontend_dist`` 只在 ``index.html`` 存在时启用 SPA。"""
    from backend.app.main import resolve_frontend_dist

    empty = settings.base_dir / "empty-dist"
    empty.mkdir()
    assert resolve_frontend_dist(empty) is None
    (empty / "index.html").write_text("<html></html>", encoding="utf-8")
    resolved = resolve_frontend_dist(empty)
    assert isinstance(resolved, Path)
    assert resolved == empty.resolve()
