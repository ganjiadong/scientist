"""异步任务管理器与偏移量日志 WebSocket 的测试（Fake Docker + 真实 ASGI 调用）。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from sqlalchemy import select
from starlette.websockets import WebSocket

from backend.app.api.routes_ws import evaluate_ip
from backend.app.core.models import ExecTask, ExperimentSession, TimelineEvent, new_id
from backend.app.core.redactor import REDACTED_PLACEHOLDER
from backend.app.runtime.log_streamer import LogStreamer, TaskLogState, normalize_offset
from backend.app.runtime.task_manager import TaskNotFoundError
from backend.tests.conftest import ALLOWED_IP, BLOCKED_IP, authed_client
from backend.tests.fake_docker import FakeDockerClient

SECRET = "sk-live-super-secret-key"


# ---------------------------------------------------------------------------
# ASGI WebSocket 驱动器：不依赖真实网络端口，直接喂 scope/messages
# ---------------------------------------------------------------------------
class ASGIWebSocketHarness:
    """直接以 ASGI 协议驱动应用，捕获全部 send 消息。"""

    def __init__(
        self,
        *,
        path: str,
        query: str = "",
        ip: str = ALLOWED_IP,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.sent: list[dict[str, Any]] = []
        self._inbox: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._inbox.put_nowait({"type": "websocket.connect"})
        raw_headers = [
            (key.lower().encode("latin-1"), value.encode("latin-1"))
            for key, value in (headers or {}).items()
        ]
        self.scope: dict[str, Any] = {
            "type": "websocket",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "scheme": "ws",
            "path": path,
            "raw_path": path.encode("latin-1"),
            "query_string": query.encode("latin-1"),
            "root_path": "",
            "headers": raw_headers,
            "client": (ip, 51234),
            "server": ("testserver", 80),
            "subprotocols": [],
        }

    async def receive(self) -> dict[str, Any]:
        return await self._inbox.get()

    async def send(self, message: dict[str, Any]) -> None:
        self.sent.append(message)

    def push_disconnect(self, code: int = 1000) -> None:
        self._inbox.put_nowait({"type": "websocket.disconnect", "code": code})

    # ------------------------------------------------------------------ 断言辅助
    @property
    def accepted(self) -> bool:
        return any(message["type"] == "websocket.accept" for message in self.sent)

    @property
    def frames(self) -> list[dict[str, Any]]:
        # Starlette 的 ``send_json`` 发送的是 {"type": "websocket.send", "text": ...}
        return [
            json.loads(message["text"])
            for message in self.sent
            if isinstance(message.get("text"), str)
        ]

    @property
    def log_frames(self) -> list[dict[str, Any]]:
        return [frame for frame in self.frames if frame["type"] == "log"]

    @property
    def eof_frame(self) -> dict[str, Any] | None:
        for frame in self.frames:
            if frame["type"] == "eof":
                return frame
        return None

    @property
    def close_code(self) -> int | None:
        for message in reversed(self.sent):
            if message["type"] == "websocket.close":
                return message.get("code")
        return None

    def text(self) -> str:
        return "".join(frame["data"] for frame in self.log_frames)

    def next_offset(self) -> int:
        log_frames = self.log_frames
        if log_frames:
            return int(log_frames[-1]["next_offset"])
        eof = self.eof_frame
        return int(eof["next_offset"]) if eof else 0

    async def run(self, app: Any, *, timeout: float = 20.0) -> None:
        await asyncio.wait_for(app(self.scope, self.receive, self.send), timeout)


# ---------------------------------------------------------------------------
# 会话/任务夹具
# ---------------------------------------------------------------------------
class SessionFixture:
    def __init__(self, client: httpx.AsyncClient, project_id: str, session_id: str) -> None:
        self.client = client
        self.project_id = project_id
        self.session_id = session_id


async def _setup_session(app_bundle: Any, fake: FakeDockerClient, *, name: str) -> SessionFixture:
    hub = app_bundle.app.state.runtime
    hub.set_docker_client(fake)
    manager = app_bundle.manager
    if manager.get_template("py311") is None:
        from backend.app.core.config_manager import ContainerTemplate

        manager.save_templates(
            [ContainerTemplate(name="py311", image="python:3.11", timeout_sec=120)]
        )
    client = await authed_client(app_bundle)
    project_response = await client.post("/api/v1/projects", json={"name": name})
    assert project_response.status_code == 201, project_response.text
    project_id = project_response.json()["id"]
    session_response = await client.post(
        f"/api/v1/projects/{project_id}/sessions", json={"template": "py311"}
    )
    assert session_response.status_code == 201, session_response.text
    return SessionFixture(client, project_id, session_response.json()["id"])


async def _wait_until(predicate: Any, *, timeout: float = 10.0, interval: float = 0.02) -> None:
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        if predicate():
            return
        await asyncio.sleep(interval)
    raise AssertionError("等待条件超时")


# ---------------------------------------------------------------------------
# 同步转异步
# ---------------------------------------------------------------------------
async def test_run_command_returns_synchronously_when_fast(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="快速同步项目")
    hub = app_bundle.app.state.runtime
    fake.plan_stream(stdout_chunks=[b"done in 1s\n"])

    snapshot = await hub.tasks.run_command(
        fixture.session_id, "python quick.py", wait_ms=5000
    )
    await fixture.client.aclose()
    assert snapshot.status == "succeeded"
    assert snapshot.exit_code == 0
    assert "done in 1s" in snapshot.tail
    assert snapshot.log_path is not None
    assert Path(snapshot.log_path).read_text(encoding="utf-8") == "done in 1s\n"
    # 命令被 setsid + pgid 落盘包装
    assert "setsid" in " ".join(fake.task_execs()[0]["command"])


async def test_run_command_timeout_returns_running_then_completes(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="超时转后台项目")
    hub = app_bundle.app.state.runtime
    fake.plan_stream(stdout_chunks=[b"epoch 1\n"], late_chunks=[b"epoch 2\n"], block=True)

    snapshot = await hub.tasks.run_command(fixture.session_id, "python long.py", wait_ms=300)
    assert snapshot.status == "running"
    assert snapshot.exit_code is None
    task_id = snapshot.task_id

    fake.release_streams()
    result = await hub.tasks.wait_for_task(task_id, max_wait_sec=10)
    await fixture.client.aclose()
    assert result.woke_reason == "completed"
    assert result.status == "succeeded"
    assert "epoch 2" in Path(snapshot.log_path).read_text(encoding="utf-8")


async def test_task_not_found(app_bundle: Any) -> None:
    await _setup_session(app_bundle, FakeDockerClient(), name="找不到任务项目")
    hub = app_bundle.app.state.runtime
    with pytest.raises(TaskNotFoundError):
        await hub.tasks.get_task(str(new_id()))


# ---------------------------------------------------------------------------
# 按行脱敏（跨 chunk 拆分也要完整脱敏）
# ---------------------------------------------------------------------------
async def test_redaction_handles_secret_split_across_chunks(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="脱敏项目")
    hub = app_bundle.app.state.runtime
    hub.redactor.refresh([SECRET])
    hub.tasks.redactor.refresh([SECRET])

    # 密钥被拆成两个 chunk 发送，且同一条未结束行里
    fake.plan_stream(
        stdout_chunks=[b"export HF_TOKEN=sk-live-super-", b"secret-key\n", b"done\n"]
    )
    snapshot = await hub.tasks.run_command(fixture.session_id, "env", wait_ms=5000)
    await fixture.client.aclose()

    text = Path(snapshot.log_path).read_text(encoding="utf-8")
    assert SECRET not in text
    assert REDACTED_PLACEHOLDER in text
    assert "done" in text


async def test_redaction_keeps_progress_bar_without_memory_blowup(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="进度条项目")
    hub = app_bundle.app.state.runtime
    hub.tasks.max_line_bytes = 1024
    huge = b"\r" + b"progress-" * 500  # 单行远超 1KB 且没有换行
    fake.plan_stream(stdout_chunks=[huge, b"\nfinished\n"])

    snapshot = await hub.tasks.run_command(fixture.session_id, "train", wait_ms=5000)
    await fixture.client.aclose()
    text = Path(snapshot.log_path).read_text(encoding="utf-8")
    assert "progress-" in text
    assert text.rstrip().endswith("finished")


# ---------------------------------------------------------------------------
# wait_for_task
# ---------------------------------------------------------------------------
async def test_wait_for_task_wakes_on_regex(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="正则唤醒项目")
    hub = app_bundle.app.state.runtime
    fake.plan_stream(
        stdout_chunks=[b"epoch 1 loss=2.5\n"],
        late_chunks=[b"RuntimeError: CUDA out of memory\n"],
        block=True,
    )
    snapshot = await hub.tasks.run_command(fixture.session_id, "python train.py", wait_ms=200)
    assert snapshot.status == "running"

    async def release_later() -> None:
        await asyncio.sleep(0.2)
        fake.release_streams()

    releaser = asyncio.create_task(release_later())
    result = await hub.tasks.wait_for_task(
        snapshot.task_id,
        max_wait_sec=10,
        wake_on_regex="CUDA out of memory|NaN",
    )
    await releaser
    await hub.tasks.wait_for_task(snapshot.task_id, max_wait_sec=10)
    await fixture.client.aclose()

    assert result.woke_reason == "regex"
    assert any("CUDA out of memory" in line for line in result.matched)
    assert result.waited_ms < 10000


async def test_wait_for_task_times_out(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="等待超时项目")
    hub = app_bundle.app.state.runtime
    fake.plan_stream(stdout_chunks=[b"still running\n"], block=True)
    snapshot = await hub.tasks.run_command(fixture.session_id, "sleep 999", wait_ms=100)

    result = await hub.tasks.wait_for_task(snapshot.task_id, max_wait_sec=0.4)
    assert result.woke_reason == "timeout"
    assert result.status == "running"

    fake.release_streams()
    await hub.tasks.wait_for_task(snapshot.task_id, max_wait_sec=10)
    await fixture.client.aclose()


async def test_wait_for_task_rejects_bad_regex(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="坏正则项目")
    hub = app_bundle.app.state.runtime
    fake.plan_stream(stdout_chunks=[b"x\n"])
    snapshot = await hub.tasks.run_command(fixture.session_id, "echo x", wait_ms=2000)
    with pytest.raises(ValueError):
        await hub.tasks.wait_for_task(snapshot.task_id, wake_on_regex="([unclosed")
    await fixture.client.aclose()


# ---------------------------------------------------------------------------
# PGID 整组终止
# ---------------------------------------------------------------------------
async def test_kill_task_marks_killed_and_signals_pgid(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fake.pgid_alive_exit = 0  # 先假装进程组还活着，逼出 TERM/KILL 流程
    fixture = await _setup_session(app_bundle, fake, name="终止项目")
    hub = app_bundle.app.state.runtime
    adapter = await hub.ensure_adapter(fixture.session_id)
    assert adapter is not None

    async def fake_wait_pgid(task_id: str, *, timeout_sec: float = 5.0) -> int:
        adapter.pgid_path(task_id).write_text("4242\n", encoding="utf-8")
        return 4242

    adapter.wait_pgid = fake_wait_pgid  # type: ignore[method-assign]
    fake.plan_stream(stdout_chunks=[b"working\n"], block=True)
    snapshot = await hub.tasks.run_command(fixture.session_id, "python slow.py", wait_ms=200)
    assert snapshot.status == "running"

    result = await hub.tasks.kill_task(snapshot.task_id, grace_sec=0.2)
    await fixture.client.aclose()

    assert result.status == "killed"
    assert result.pgid == 4242
    assert "TERM" in fake.signals
    # 数据库也落到终态
    async with app_bundle.db.session() as db:
        row = await db.get(ExecTask, snapshot.task_id)
        assert row is not None
        assert row.status == "killed"
        assert row.finished_at is not None


# ---------------------------------------------------------------------------
# WebSocket：偏移量续传（断线重连零丢失零重复）
# ---------------------------------------------------------------------------
async def test_ws_offset_resume_has_no_gap_or_duplicate(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="日志续传项目")
    hub = app_bundle.app.state.runtime
    token = app_bundle.app.state.auth_service.issue_token().token

    fake.plan_stream(stdout_chunks=[b"line-1\n"], late_chunks=[b"line-2\n"], block=True)
    snapshot = await hub.tasks.run_command(fixture.session_id, "python log.py", wait_ms=200)
    task_id = snapshot.task_id

    # 第一段连接：从 offset=0 读，读到 line-1 后主动断开
    first = ASGIWebSocketHarness(
        path=f"/api/v1/tasks/{task_id}/logs/ws",
        query="offset=0",
        headers={"authorization": f"Bearer {token}"},
    )
    first_task = asyncio.create_task(first.run(app_bundle.app))
    await _wait_until(lambda: bool(first.log_frames))
    first.push_disconnect()
    await asyncio.wait_for(first_task, timeout=15)

    data_first = first.text()
    resume_offset = first.next_offset()
    assert data_first == "line-1\n"
    assert resume_offset == len("line-1\n")
    assert first.eof_frame is None

    # 任务继续产出并被终止
    fake.release_streams()
    await hub.tasks.wait_for_task(task_id, max_wait_sec=10)

    # 第二段连接：带 next_offset 续传，只应收到 line-2 + eof
    second = ASGIWebSocketHarness(
        path=f"/api/v1/tasks/{task_id}/logs/ws",
        query=f"offset={resume_offset}",
        headers={"authorization": f"Bearer {token}"},
    )
    await second.run(app_bundle.app)
    await fixture.client.aclose()

    assert second.eof_frame is not None
    assert second.eof_frame["status"] == "succeeded"
    assert second.eof_frame["exit_code"] == 0
    assert second.text() == "line-2\n"
    assert data_first + second.text() == "line-1\nline-2\n"
    # 严格递增的偏移量，没有重复也没有缺口
    assert second.log_frames[0]["offset"] == resume_offset


async def test_ws_without_offset_tails_from_end(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="尾部回看项目")
    hub = app_bundle.app.state.runtime
    token = app_bundle.app.state.auth_service.issue_token().token

    body = "".join(f"line-{index:03d}\n" for index in range(1, 101))
    fake.plan_stream(stdout_chunks=[body.encode()])
    snapshot = await hub.tasks.run_command(fixture.session_id, "cat log", wait_ms=5000)
    assert snapshot.status == "succeeded"

    harness = ASGIWebSocketHarness(
        path=f"/api/v1/tasks/{snapshot.task_id}/logs/ws",
        query="tail_bytes=30",
        headers={"authorization": f"Bearer {token}"},
    )
    await harness.run(app_bundle.app)
    await fixture.client.aclose()

    assert harness.accepted is True
    assert harness.eof_frame is not None
    # 只回看最后 30 字节，且对齐到行边界
    assert len(harness.text()) <= 30
    assert harness.text().endswith("line-100\n")
    assert normalize_offset(len(body), None, 30) == len(body) - 30
    # 显式 offset 优先于 tail_bytes
    assert normalize_offset(len(body), 12, 30) == 12


async def test_ws_cookie_auth_and_query_token(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="Cookie鉴权项目")
    hub = app_bundle.app.state.runtime
    token = app_bundle.app.state.auth_service.issue_token().token
    fake.plan_stream(stdout_chunks=[b"cookie-ok\n"])
    snapshot = await hub.tasks.run_command(fixture.session_id, "echo cookie", wait_ms=5000)

    via_cookie = ASGIWebSocketHarness(
        path=f"/api/v1/tasks/{snapshot.task_id}/logs/ws",
        query="offset=0",
        headers={"cookie": f"scs_session={token}"},
    )
    await via_cookie.run(app_bundle.app)
    assert via_cookie.accepted is True
    assert via_cookie.text() == "cookie-ok\n"

    via_query = ASGIWebSocketHarness(
        path=f"/api/v1/tasks/{snapshot.task_id}/logs/ws",
        query=f"offset=0&token={token}",
    )
    await via_query.run(app_bundle.app)
    await fixture.client.aclose()
    assert via_query.accepted is True
    assert via_query.text() == "cookie-ok\n"


# ---------------------------------------------------------------------------
# WebSocket 安全：IP 白名单 + 鉴权
# ---------------------------------------------------------------------------
async def test_ws_rejects_non_whitelisted_ip(app_bundle: Any) -> None:
    token = app_bundle.app.state.auth_service.issue_token().token
    harness = ASGIWebSocketHarness(
        path="/api/v1/tasks/whatever/logs/ws",
        query="offset=0",
        ip=BLOCKED_IP,
        headers={"authorization": f"Bearer {token}"},
    )
    await harness.run(app_bundle.app)
    assert harness.accepted is False
    assert harness.close_code == 4403
    assert harness.frames == []


async def test_ws_rejects_missing_token(app_bundle: Any) -> None:
    harness = ASGIWebSocketHarness(path="/api/v1/tasks/whatever/logs/ws", query="offset=0")
    await harness.run(app_bundle.app)
    assert harness.accepted is False
    assert harness.close_code == 4401


async def test_ws_rejects_invalid_token(app_bundle: Any) -> None:
    harness = ASGIWebSocketHarness(
        path="/api/v1/tasks/whatever/logs/ws",
        query="offset=0",
        headers={"authorization": "Bearer not-a-real-token"},
    )
    await harness.run(app_bundle.app)
    assert harness.accepted is False
    assert harness.close_code == 4401


async def test_ws_unknown_task_closes_4404(app_bundle: Any) -> None:
    token = app_bundle.app.state.auth_service.issue_token().token
    harness = ASGIWebSocketHarness(
        path=f"/api/v1/tasks/{new_id()}/logs/ws",
        query="offset=0",
        headers={"authorization": f"Bearer {token}"},
    )
    await harness.run(app_bundle.app)
    assert harness.accepted is False
    assert harness.close_code == 4404


async def test_evaluate_ip_is_enforced_inside_endpoint(app_bundle: Any) -> None:
    """纵深防御：即使中间件被绕过，端点内的白名单判断依然会拒绝。"""
    blocked = ASGIWebSocketHarness(path="/api/v1/tasks/x/logs/ws", ip=BLOCKED_IP)
    websocket = WebSocket(blocked.scope, blocked.receive, blocked.send)
    allowed, peer, effective = evaluate_ip(app_bundle.app, websocket)
    assert allowed is False
    assert peer == BLOCKED_IP
    assert effective == BLOCKED_IP

    ok = ASGIWebSocketHarness(path="/api/v1/tasks/x/logs/ws", ip=ALLOWED_IP)
    websocket_ok = WebSocket(ok.scope, ok.receive, ok.sent.append)  # type: ignore[arg-type]
    allowed_ok, _, effective_ok = evaluate_ip(app_bundle.app, websocket_ok)
    assert allowed_ok is True
    assert effective_ok == ALLOWED_IP


async def test_ws_frames_are_redacted(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="WS 脱敏项目")
    hub = app_bundle.app.state.runtime
    hub.redactor.refresh([SECRET])
    hub.tasks.redactor.refresh([SECRET])
    token = app_bundle.app.state.auth_service.issue_token().token

    fake.plan_stream(stdout_chunks=[f"key={SECRET}\n".encode()])
    snapshot = await hub.tasks.run_command(fixture.session_id, "env", wait_ms=5000)

    harness = ASGIWebSocketHarness(
        path=f"/api/v1/tasks/{snapshot.task_id}/logs/ws",
        query="offset=0",
        headers={"authorization": f"Bearer {token}"},
    )
    await harness.run(app_bundle.app)
    await fixture.client.aclose()
    assert SECRET not in harness.text()
    assert REDACTED_PLACEHOLDER in harness.text()


# ---------------------------------------------------------------------------
# 启动状态对账
# ---------------------------------------------------------------------------
async def test_reconcile_on_startup_marks_interrupted_and_stopped(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="对账项目")
    hub = app_bundle.app.state.runtime

    task_id = new_id()
    async with app_bundle.db.session() as db:
        db.add(
            ExecTask(
                id=task_id,
                session_id=fixture.session_id,
                command="python gone.py",
                cwd="/workspace",
                status="running",
                log_path=str(Path(fixture.project_id) / "gone.log"),
            )
        )
        session_row = await db.get(ExperimentSession, fixture.session_id)
        assert session_row is not None
        session_row.status = "running"

    report = await hub.tasks.reconcile_on_startup()
    await fixture.client.aclose()

    assert report.docker_available is True
    assert report.tasks_interrupted == 1
    # 容器仍然 running（Fake 里是 running）→ 会话保留 running，不误杀
    assert report.sessions_kept_running >= 1

    async with app_bundle.db.session() as db:
        row = await db.get(ExecTask, task_id)
        assert row is not None
        assert row.status == "interrupted"
        assert row.finished_at is not None


async def test_reconcile_marks_session_stopped_when_container_missing(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="容器消失项目")
    hub = app_bundle.app.state.runtime
    # 模拟容器被外部删除
    fake.containers.clear()

    report = await hub.tasks.reconcile_on_startup()
    await fixture.client.aclose()

    assert report.sessions_stopped >= 1
    async with app_bundle.db.session() as session:
        row = await session.get(ExperimentSession, fixture.session_id)
        assert row is not None
        assert row.status == "stopped"


# ---------------------------------------------------------------------------
# 纯单元：日志流工具
# ---------------------------------------------------------------------------
async def test_log_streamer_emits_eof_for_terminal_task(tmp_path: Path) -> None:
    log_file = tmp_path / "task.log"
    log_file.write_text("alpha\nbeta\n", encoding="utf-8", newline="\n")
    streamer = LogStreamer(log_file, poll_interval=0.01)

    frames = [
        frame
        async for frame in streamer.stream(
            0, TaskLogState(status="succeeded", exit_code=0)
        )
    ]
    assert frames[0]["type"] == "log"
    assert frames[0]["offset"] == 0
    assert frames[0]["next_offset"] == log_file.stat().st_size
    assert frames[-1]["type"] == "eof"
    assert frames[-1]["exit_code"] == 0


async def test_log_streamer_should_stop_breaks_idle_wait(tmp_path: Path) -> None:
    log_file = tmp_path / "task.log"
    log_file.write_text("alpha\n", encoding="utf-8")
    streamer = LogStreamer(log_file, poll_interval=0.01)
    flag = {"stop": False}

    async def flip() -> None:
        await asyncio.sleep(0.05)
        flag["stop"] = True

    flipper = asyncio.create_task(flip())
    frames = [
        frame
        async for frame in streamer.stream(
            1,
            TaskLogState(status="running"),
            should_stop=lambda: flag["stop"],
        )
    ]
    await flipper
    assert frames[0]["type"] == "log"
    assert all(frame["type"] != "eof" for frame in frames)


async def test_task_events_are_recorded_in_timeline(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    fixture = await _setup_session(app_bundle, fake, name="时间线项目")
    hub = app_bundle.app.state.runtime
    fake.plan_stream(stdout_chunks=[b"ok\n"])
    snapshot = await hub.tasks.run_command(fixture.session_id, "echo ok", wait_ms=5000)
    await fixture.client.aclose()

    async with app_bundle.db.session() as db:
        events = (
            (
                await db.execute(
                    select(TimelineEvent).where(TimelineEvent.session_id == fixture.session_id)
                )
            )
            .scalars()
            .all()
        )
    names = {event.event_type for event in events}
    assert {"session_created", "session_started", "exec_started", "exec_finished"} <= names
    assert snapshot.status == "succeeded"
