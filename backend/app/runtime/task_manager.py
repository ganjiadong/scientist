"""异步任务管理器：``exec`` 同步转异步、按行脱敏落盘、零 Token 休眠等待、PGID 整组清理。

一条命令的完整生命周期：

1. ``run_command()`` 在 SQLite ``exec_tasks`` 建记录（``status="running"``）并写
   ``timeline_events``；
2. 起一个**独立后台线程**消费 ``exec_start(stream=True, demux=True)`` 的
   ``(stdout, stderr)`` 帧；
3. 线程内**按行缓冲**（单行超 16KB 强制刷盘，防止 ``\\r`` 进度条把内存吃爆），
   每行先过 :meth:`LogRedactor.redact` 再追加落盘 —— 因此被拆成两个 chunk 发送的
   密钥在同一条未结束行里会先被拼回完整串再脱敏，不会漏；
4. 流结束后用 ``exec_inspect(exec_id)`` 取**精确** ``ExitCode``，更新状态
   （``succeeded`` / ``failed`` / ``killed``）并唤醒所有等待者；
5. 调用方最多等 ``wait_ms``：完成就返回退出码与输出摘要，没完成立刻返回
   ``status="running"`` + ``task_id`` + 首屏输出（Agent 不用一直挂着等）。

``wait_for_task()`` 是「零 Token 休眠」：任务终态 / 新日志匹配唤醒正则
（例如 ``CUDA out of memory|NaN``）/ 到达 ``max_wait_sec`` 三者任一满足即返回。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Mapping

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from ..core.config_manager import ConfigManager, EffectiveRunConfig
from ..core.database import Database
from ..core.models import (
    ExecTask,
    ExperimentSession,
    Project,
    TimelineEvent,
    dumps_json,
    new_id,
    utcnow,
)
from ..core.redactor import LogRedactor
from ..workspace.container_exec import ContainerExecAdapter, DockerClientProtocol, build_docker_client
from ..workspace.host_research import HostResearchAdapter
from .gpu_lease import GpuLeaseManager
from .log_streamer import file_size, read_at, tail_lines

logger = logging.getLogger("app.runtime.task_manager")

#: 终态集合
TERMINAL_STATUSES = frozenset({"succeeded", "failed", "killed", "interrupted", "timeout"})
#: 单行最大字节数（超出强制刷盘）
DEFAULT_MAX_LINE_BYTES = 16 * 1024
#: 默认同步等待上限
DEFAULT_WAIT_MS = 5000
#: 后台线程结束后等待 DB 收尾的最长时间
FINALIZE_GRACE_SEC = 5.0
#: ``run_command`` 返回给调用方的首屏输出行数
DEFAULT_TAIL_LINES = 40


class TaskNotFoundError(LookupError):
    """任务不存在。"""


class SessionNotFoundError(LookupError):
    """会话不存在（或读取失败）。"""


# ---------------------------------------------------------------------------
# 返回模型
# ---------------------------------------------------------------------------
class TaskSnapshot(BaseModel):
    """任务快照（REST + 工具返回值共用）。"""

    model_config = ConfigDict(from_attributes=True)

    task_id: str
    session_id: str
    project_id: str | None = None
    command: str = ""
    cwd: str = "/workspace"
    status: str = "pending"
    exit_code: int | None = None
    pgid: int | None = None
    log_path: str | None = None
    next_offset: int = 0
    tail: str = ""
    started_at: datetime | None = None
    finished_at: datetime | None = None

    @property
    def terminal(self) -> bool:
        return self.status in TERMINAL_STATUSES


class TaskWaitResult(BaseModel):
    """``wait_for_task`` 的返回值。"""

    task_id: str
    session_id: str
    status: str
    exit_code: int | None = None
    woke_reason: str = "completed"
    """``completed`` / ``regex`` / ``timeout``。"""
    matched: list[str] = Field(default_factory=list)
    next_offset: int = 0
    tail: str = ""
    waited_ms: int = 0


class TaskKillResult(BaseModel):
    """``kill_task`` 的返回值。"""

    task_id: str
    status: str
    exit_code: int | None = None
    pgid: int | None = None
    terminated: bool = False
    signal: str | None = None
    reason: str = ""


class ReconcileReport(BaseModel):
    """启动状态对账结果。"""

    docker_available: bool = False
    tasks_interrupted: int = 0
    tasks_checked: int = 0
    sessions_stopped: int = 0
    sessions_kept_running: int = 0
    sessions_checked: int = 0


# ---------------------------------------------------------------------------
# 内存态任务跟踪
# ---------------------------------------------------------------------------
@dataclass
class TaskRuntime:
    """一个在跑任务的进程内视图。"""

    task_id: str
    session_id: str
    project_id: str | None
    adapter: ContainerExecAdapter
    log_path: Path
    status: str = "running"
    exit_code: int | None = None
    pgid: int | None = None
    exec_id: str | None = None
    kill_requested: bool = False
    reason: str = ""
    started_monotonic: float = field(default_factory=time.monotonic)
    finished_monotonic: float | None = None
    done_event: asyncio.Event = field(default_factory=asyncio.Event)
    wake_event: asyncio.Event = field(default_factory=asyncio.Event)
    worker: "asyncio.Task[Any] | None" = None
    pgid_worker: "asyncio.Task[Any] | None" = None

    @property
    def terminal(self) -> bool:
        return self.status in TERMINAL_STATUSES

    def notify(self) -> None:
        self.wake_event.set()


# ---------------------------------------------------------------------------
# 任务管理器
# ---------------------------------------------------------------------------
class TaskManager:
    """容器命令的调度器（同步转异步 + 日志流 + 等待唤醒 + PGID 清理）。"""

    def __init__(
        self,
        *,
        database: Database,
        redactor: LogRedactor | None = None,
        adapter_provider: Callable[[str], ContainerExecAdapter | None] | None = None,
        gpu_lease: GpuLeaseManager | None = None,
        max_line_bytes: int = DEFAULT_MAX_LINE_BYTES,
        poll_interval: float = 0.25,
        pgid_wait_sec: float = 2.0,
    ) -> None:
        self.database = database
        self.redactor = redactor or LogRedactor()
        self._adapter_provider = adapter_provider or (lambda _sid: None)
        self.gpu_lease = gpu_lease
        self.max_line_bytes = max(1024, int(max_line_bytes))
        self.poll_interval = max(0.02, float(poll_interval))
        self.pgid_wait_sec = max(0.1, float(pgid_wait_sec))
        self._tasks: dict[str, TaskRuntime] = {}
        self._loop: asyncio.AbstractEventLoop | None = None

    # ------------------------------------------------------------------ 依赖
    def adapter_for(self, session_id: str) -> ContainerExecAdapter | None:
        return self._adapter_provider(session_id)

    def runtime(self, task_id: str) -> TaskRuntime | None:
        return self._tasks.get(task_id)

    def active_task_ids(self, session_id: str | None = None) -> list[str]:
        return [
            task_id
            for task_id, runtime in self._tasks.items()
            if not runtime.terminal and (session_id is None or runtime.session_id == session_id)
        ]

    # ---------------------------------------------------------------- 状态查询
    async def _load_row(self, task_id: str) -> ExecTask | None:
        async with self.database.session() as session:
            return await session.get(ExecTask, task_id)

    async def _status_of(self, task_id: str) -> tuple[str, int | None] | None:
        runtime = self._tasks.get(task_id)
        if runtime is not None and runtime.terminal:
            return runtime.status, runtime.exit_code
        row = await self._load_row(task_id)
        if row is None:
            return None if runtime is None else (runtime.status, runtime.exit_code)
        if runtime is not None and runtime.status != "running":
            return runtime.status, runtime.exit_code
        return row.status, row.exit_code

    async def get_task(self, task_id: str) -> TaskSnapshot:
        runtime = self._tasks.get(task_id)
        row = await self._load_row(task_id)
        if runtime is None and row is None:
            raise TaskNotFoundError(f"任务不存在: {task_id}")
        if runtime is not None:
            log_path = runtime.log_path
            status = runtime.status
            exit_code = runtime.exit_code
            pgid = runtime.pgid if runtime.pgid is not None else (row.pgid if row else None)
            command = row.command if row else ""
            cwd = row.cwd if row else "/workspace"
            started_at = row.started_at if row else None
            finished_at = row.finished_at if row else None
            project_id = runtime.project_id
        else:
            assert row is not None
            log_path = Path(row.log_path) if row.log_path else None
            status = row.status
            exit_code = row.exit_code
            pgid = row.pgid
            command = row.command
            cwd = row.cwd
            started_at = row.started_at
            finished_at = row.finished_at
            project_id = None
        tail = ""
        offset = 0
        if log_path is not None:
            size = file_size(log_path)
            offset = size
            start = max(0, size - 8 * 1024)
            chunk, _ = read_at(log_path, start, 8 * 1024)
            tail = tail_lines([chunk.decode("utf-8", errors="replace")], DEFAULT_TAIL_LINES)
        return TaskSnapshot(
            task_id=task_id,
            session_id=runtime.session_id if runtime else (row.session_id if row else ""),
            project_id=project_id,
            command=command,
            cwd=cwd,
            status=status,
            exit_code=exit_code,
            pgid=pgid,
            log_path=str(log_path) if log_path else None,
            next_offset=offset,
            tail=tail,
            started_at=started_at,
            finished_at=finished_at,
        )

    def get_log_path(self, task_id: str) -> Path | None:
        runtime = self._tasks.get(task_id)
        if runtime is not None:
            return runtime.log_path
        return None

    async def resolve_log_path(self, task_id: str) -> Path:
        """DB/内存两处取日志路径（WebSocket 与 REST 共用）。"""
        runtime = self._tasks.get(task_id)
        if runtime is not None:
            return runtime.log_path
        row = await self._load_row(task_id)
        if row is None or not row.log_path:
            raise TaskNotFoundError(f"任务不存在或无日志: {task_id}")
        return Path(row.log_path)

    # ------------------------------------------------------------------ 执行
    async def run_command(
        self,
        session_id: str,
        cmd: str,
        *,
        cwd: str = "/workspace",
        wait_ms: int = DEFAULT_WAIT_MS,
        env_override: Mapping[str, str] | None = None,
        shell_prefix: str | None = None,
        timeout_sec: int | None = None,
    ) -> TaskSnapshot:
        """提交命令；最多同步等待 ``wait_ms`` 毫秒。"""
        if not (cmd or "").strip():
            raise ValueError("cmd 不能为空")
        adapter = self.adapter_for(session_id)
        if adapter is None:
            raise SessionNotFoundError(f"会话不存在或未注册适配器: {session_id}")
        await adapter.ensure_running()

        self._loop = asyncio.get_running_loop()
        task_id = new_id()
        log_path = adapter.log_path(task_id)
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text("", encoding="utf-8")

        runtime = TaskRuntime(
            task_id=task_id,
            session_id=session_id,
            project_id=adapter.project_id,
            adapter=adapter,
            log_path=log_path,
        )
        self._tasks[task_id] = runtime
        await self._record_start(runtime, cmd, cwd)

        effective_timeout = timeout_sec if timeout_sec is not None else int(
            (adapter.effective.timeout_sec or 0) or 0
        )
        runtime.worker = asyncio.create_task(
            self._run(runtime, cmd, cwd, env_override, shell_prefix, effective_timeout or None),
            name=f"exec-task-{task_id}",
        )
        if wait_ms and wait_ms > 0:
            try:
                await asyncio.wait_for(
                    asyncio.shield(runtime.done_event.wait()), max(0.001, wait_ms / 1000)
                )
            except asyncio.TimeoutError:
                pass
        snapshot = await self.get_task(task_id)
        logger.info(
            "任务已提交 task=%s session=%s status=%s waited=%sms",
            task_id,
            session_id,
            snapshot.status,
            wait_ms,
        )
        return snapshot

    async def _run(
        self,
        runtime: TaskRuntime,
        cmd: str,
        cwd: str,
        env_override: Mapping[str, str] | None,
        shell_prefix: str | None,
        timeout_sec: int | None,
    ) -> None:
        adapter = runtime.adapter
        try:
            exec_id = await adapter.create_exec(
                runtime.task_id,
                cmd,
                cwd=cwd,
                shell_prefix=shell_prefix,
                env_override=env_override,
            )
        except Exception as exc:  # noqa: BLE001 - 任何失败都要落成终态
            logger.exception("创建 exec 失败 task=%s", runtime.task_id)
            await self._finalize(runtime, exit_code=None, status="failed", reason=str(exc))
            return
        runtime.exec_id = exec_id
        runtime.pgid_worker = asyncio.create_task(
            self._resolve_pgid(runtime), name=f"exec-pgid-{runtime.task_id}"
        )
        pump = asyncio.create_task(
            asyncio.to_thread(self._pump_blocking, runtime),
            name=f"exec-pump-{runtime.task_id}",
        )
        exit_code: int | None = None
        timed_out = False
        try:
            if timeout_sec:
                exit_code = await asyncio.wait_for(asyncio.shield(pump), float(timeout_sec))
            else:
                exit_code = await pump
        except asyncio.TimeoutError:
            timed_out = True
            logger.warning("任务超时（%ss），终止进程组 task=%s", timeout_sec, runtime.task_id)
            runtime.kill_requested = True
            await self._safe_kill(runtime)
            try:
                exit_code = await asyncio.wait_for(asyncio.shield(pump), FINALIZE_GRACE_SEC)
            except Exception:  # noqa: BLE001 - 收尾兜底
                exit_code = None
        except Exception as exc:  # noqa: BLE001 - 流消费异常也要落终态
            logger.exception("消费 exec 流出错 task=%s", runtime.task_id)
            await self._finalize(runtime, exit_code=None, status="failed", reason=str(exc))
            return
        if timed_out:
            status = "timeout"
        elif runtime.kill_requested:
            status = "killed"
        else:
            status = "succeeded" if (exit_code == 0) else "failed"
        await self._finalize(runtime, exit_code=exit_code, status=status)

    async def _resolve_pgid(self, runtime: TaskRuntime) -> None:
        try:
            pgid = await runtime.adapter.wait_pgid(
                runtime.task_id, timeout_sec=self.pgid_wait_sec
            )
        except Exception as exc:  # noqa: BLE001 - pgid 拿不到不致命
            logger.warning("读取 pgid 失败 task=%s: %s", runtime.task_id, exc)
            return
        if not pgid:
            return
        runtime.pgid = pgid
        await self._persist_pgid(runtime, pgid)

    def _pump_blocking(self, runtime: TaskRuntime) -> int:
        """后台线程：阻塞消费 demux 流、按行脱敏刷盘，返回精确退出码。"""
        adapter = runtime.adapter
        exec_id = runtime.exec_id or ""
        buffer = b""
        written = 0
        with runtime.log_path.open(
            "a", encoding="utf-8", errors="replace", newline="\n"
        ) as handle:
            try:
                for chunk_out, chunk_err in adapter.stream_exec(exec_id):
                    for chunk in (chunk_out, chunk_err):
                        if not chunk:
                            continue
                        buffer += chunk
                        while True:
                            index = buffer.find(b"\n")
                            if index < 0:
                                break
                            line = buffer[: index + 1]
                            buffer = buffer[index + 1 :]
                            written += self._write_line(runtime, line, handle)
                        # 超长行（\r 进度条）强制刷盘，防内存暴涨
                        while len(buffer) >= self.max_line_bytes:
                            written += self._write_line(
                                runtime, buffer[: self.max_line_bytes], handle
                            )
                            buffer = buffer[self.max_line_bytes :]
                if buffer:
                    written += self._write_line(runtime, buffer, handle)
            except Exception:  # noqa: BLE001 - 流异常不应吞掉退出码
                logger.exception("读取 exec 流出错 task=%s", runtime.task_id)
        exit_code = adapter.exec_exit_code(exec_id)
        logger.debug(
            "任务流结束 task=%s exit=%s bytes=%s", runtime.task_id, exit_code, written
        )
        return 0 if exit_code is None else int(exit_code)

    def _write_line(self, runtime: TaskRuntime, raw: bytes, handle: Any) -> int:
        """按行脱敏后落盘（跨 chunk 的完整行一定先拼好再脱敏）。"""
        text = raw.decode("utf-8", errors="replace")
        redacted = self.redactor.redact(text)
        payload = redacted.encode("utf-8", errors="replace")
        handle.write(redacted)
        handle.flush()
        if self._loop is not None:
            try:
                self._loop.call_soon_threadsafe(runtime.notify)
            except RuntimeError:  # pragma: no cover - 事件循环已关闭
                pass
        return len(payload)

    # ------------------------------------------------------------------ 终态
    async def _finalize(
        self,
        runtime: TaskRuntime,
        *,
        exit_code: int | None,
        status: str,
        reason: str = "",
    ) -> None:
        if runtime.terminal:
            return
        runtime.status = status if status in TERMINAL_STATUSES else "failed"
        runtime.exit_code = exit_code
        runtime.reason = reason
        runtime.finished_monotonic = time.monotonic()
        await self._persist_finish(runtime)
        runtime.done_event.set()
        runtime.notify()
        logger.info(
            "任务结束 task=%s status=%s exit=%s pgid=%s",
            runtime.task_id,
            runtime.status,
            exit_code,
            runtime.pgid,
        )

    async def _record_start(self, runtime: TaskRuntime, cmd: str, cwd: str) -> None:
        try:
            async with self.database.session() as session:
                session.add(
                    ExecTask(
                        id=runtime.task_id,
                        session_id=runtime.session_id,
                        command=cmd,
                        cwd=cwd or "/workspace",
                        status="running",
                        log_path=str(runtime.log_path),
                        started_at=utcnow(),
                    )
                )
                self._add_timeline(
                    session,
                    runtime.project_id,
                    runtime.session_id,
                    "exec_started",
                    {"task_id": runtime.task_id, "command": cmd, "cwd": cwd},
                )
        except Exception:  # noqa: BLE001 - 记录失败不应阻断执行
            logger.exception("写入 exec_tasks 失败 task=%s", runtime.task_id)

    async def _persist_pgid(self, runtime: TaskRuntime, pgid: int) -> None:
        try:
            async with self.database.session() as session:
                row = await session.get(ExecTask, runtime.task_id)
                if row is not None:
                    row.pgid = pgid
        except Exception:  # noqa: BLE001
            logger.warning("写入 pgid 失败 task=%s", runtime.task_id)

    async def _persist_finish(self, runtime: TaskRuntime) -> None:
        try:
            async with self.database.session() as session:
                row = await session.get(ExecTask, runtime.task_id)
                if row is not None:
                    row.status = runtime.status
                    row.exit_code = runtime.exit_code
                    row.pgid = runtime.pgid if runtime.pgid is not None else row.pgid
                    row.log_path = str(runtime.log_path)
                    row.finished_at = utcnow()
                self._add_timeline(
                    session,
                    runtime.project_id,
                    runtime.session_id,
                    "exec_finished",
                    {
                        "task_id": runtime.task_id,
                        "status": runtime.status,
                        "exit_code": runtime.exit_code,
                        "pgid": runtime.pgid,
                        "reason": runtime.reason,
                    },
                )
        except Exception:  # noqa: BLE001
            logger.exception("写入任务终态失败 task=%s", runtime.task_id)

    @staticmethod
    def _add_timeline(
        session: Any,
        project_id: str | None,
        session_id: str | None,
        event_type: str,
        payload: Mapping[str, Any],
    ) -> None:
        if not project_id:  # timeline_events.project_id 非空，缺少时跳过
            return
        session.add(
            TimelineEvent(
                project_id=project_id,
                session_id=session_id,
                event_type=event_type,
                payload_json=dumps_json(dict(payload)),
            )
        )

    # ------------------------------------------------------------------ 等待
    async def wait_for_task(
        self,
        task_id: str,
        *,
        max_wait_sec: float = 600.0,
        wake_on_regex: str | None = None,
    ) -> TaskWaitResult:
        """零 Token 休眠等待：终态 / 正则命中 / 超时三者任一满足即返回。"""
        pattern: re.Pattern[str] | None = None
        if wake_on_regex:
            try:
                pattern = re.compile(wake_on_regex)
            except re.error as exc:
                raise ValueError(f"非法的 wake_on_regex: {exc}") from exc

        runtime = self._tasks.get(task_id)
        status_pair = await self._status_of(task_id)
        if status_pair is None:
            raise TaskNotFoundError(f"任务不存在: {task_id}")
        row_for_session = runtime or await self._load_row(task_id)
        session_id = getattr(row_for_session, "session_id", "") or ""
        log_path = await self.resolve_log_path(task_id)

        started = time.monotonic()
        loop = asyncio.get_running_loop()
        deadline = loop.time() + max(0.0, float(max_wait_sec))
        cursor = file_size(log_path)
        pending = ""
        matched: list[str] = []

        while True:
            current = await self._status_of(task_id)
            if current is None:
                raise TaskNotFoundError(f"任务不存在: {task_id}")
            status, exit_code = current
            if pattern is not None:
                chunk, cursor = read_at(log_path, cursor, 64 * 1024)
                if chunk:
                    text = pending + chunk.decode("utf-8", errors="replace")
                    *lines, pending = text.split("\n")
                    for line in lines:
                        if pattern.search(line):
                            matched.append(line)
                    if matched:
                        snapshot = await self.get_task(task_id)
                        return TaskWaitResult(
                            task_id=task_id,
                            session_id=session_id,
                            status=status,
                            exit_code=exit_code,
                            woke_reason="regex",
                            matched=matched,
                            next_offset=snapshot.next_offset,
                            tail=snapshot.tail,
                            waited_ms=int((time.monotonic() - started) * 1000),
                        )
            if status in TERMINAL_STATUSES:
                snapshot = await self.get_task(task_id)
                return TaskWaitResult(
                    task_id=task_id,
                    session_id=session_id,
                    status=status,
                    exit_code=exit_code,
                    woke_reason="completed",
                    matched=matched,
                    next_offset=snapshot.next_offset,
                    tail=snapshot.tail,
                    waited_ms=int((time.monotonic() - started) * 1000),
                )
            remaining = deadline - loop.time()
            if remaining <= 0:
                snapshot = await self.get_task(task_id)
                return TaskWaitResult(
                    task_id=task_id,
                    session_id=session_id,
                    status=status,
                    exit_code=exit_code,
                    woke_reason="timeout",
                    matched=matched,
                    next_offset=snapshot.next_offset,
                    tail=snapshot.tail,
                    waited_ms=int((time.monotonic() - started) * 1000),
                )
            step = min(remaining, max(0.05, self.poll_interval))
            if runtime is not None:
                try:
                    await asyncio.wait_for(runtime.wake_event.wait(), step)
                except asyncio.TimeoutError:
                    pass
                runtime.wake_event.clear()
            else:
                await asyncio.sleep(step)

    # ------------------------------------------------------------------ 终止
    async def _safe_kill(self, runtime: TaskRuntime) -> dict[str, Any]:
        try:
            return await runtime.adapter.kill_task_pgid(
                runtime.task_id, pgid=runtime.pgid
            )
        except Exception as exc:  # noqa: BLE001 - 杀不掉也要给结果
            logger.warning("终止进程组失败 task=%s: %s", runtime.task_id, exc)
            return {"terminated": False, "reason": str(exc)}

    async def kill_task(self, task_id: str, *, grace_sec: float = 5.0) -> TaskKillResult:
        """整组终止任务（``kill -TERM -$PGID`` → 超时 ``KILL``）。"""
        row = await self._load_row(task_id)
        runtime = self._tasks.get(task_id)
        if row is None and runtime is None:
            raise TaskNotFoundError(f"任务不存在: {task_id}")
        if runtime is not None and runtime.terminal:
            return TaskKillResult(
                task_id=task_id,
                status=runtime.status,
                exit_code=runtime.exit_code,
                pgid=runtime.pgid,
                terminated=True,
                reason="already_finished",
            )
        if row is not None and row.status in TERMINAL_STATUSES:
            return TaskKillResult(
                task_id=task_id,
                status=row.status,
                exit_code=row.exit_code,
                pgid=row.pgid,
                terminated=True,
                reason="already_finished",
            )
        session_id = runtime.session_id if runtime else (row.session_id if row else "")
        adapter = self.adapter_for(session_id)
        if adapter is None:
            raise SessionNotFoundError(f"会话适配器不存在: {session_id}")
        if runtime is not None:
            runtime.kill_requested = True
        outcome = await adapter.kill_task_pgid(
            task_id,
            grace_sec=grace_sec,
            pgid=runtime.pgid if runtime else (row.pgid if row else None),
        )
        if runtime is not None:
            try:
                await asyncio.wait_for(
                    asyncio.shield(runtime.done_event.wait()), FINALIZE_GRACE_SEC
                )
            except asyncio.TimeoutError:
                await self._finalize(
                    runtime,
                    exit_code=runtime.exit_code,
                    status="killed",
                    reason="kill_grace_expired",
                )
            return TaskKillResult(
                task_id=task_id,
                status=runtime.status,
                exit_code=runtime.exit_code,
                pgid=runtime.pgid,
                terminated=bool(outcome.get("terminated")),
                signal=outcome.get("signal"),
                reason=str(outcome.get("reason") or ""),
            )
        # 重启后只剩 DB 记录：只做状态归位
        try:
            async with self.database.session() as session:
                stored = await session.get(ExecTask, task_id)
                if stored is not None:
                    stored.status = "killed"
                    stored.finished_at = utcnow()
        except Exception:  # noqa: BLE001
            logger.warning("更新 DB 任务状态失败 task=%s", task_id)
        return TaskKillResult(
            task_id=task_id,
            status="killed",
            exit_code=row.exit_code if row else None,
            pgid=outcome.get("pgid"),
            terminated=bool(outcome.get("terminated")),
            signal=outcome.get("signal"),
            reason=str(outcome.get("reason") or ""),
        )

    # ------------------------------------------------------------------ 对账
    async def reconcile_on_startup(self) -> ReconcileReport:
        """服务重启后把残留 ``running`` 状态与实际 Docker 状态对齐。"""
        report = ReconcileReport()
        async with self.database.session() as session:
            task_rows = list(
                (
                    await session.execute(
                        select(ExecTask).where(ExecTask.status.in_(("running", "pending")))
                    )
                )
                .scalars()
                .all()
            )
            session_rows = list(
                (
                    await session.execute(
                        select(ExperimentSession).where(
                            ExperimentSession.status.in_(("running", "starting"))
                        )
                    )
                )
                .scalars()
                .all()
            )
            task_snapshot = [(row.id, row.session_id) for row in task_rows]
            session_snapshot = [(row.id, row.status) for row in session_rows]

        report.tasks_checked = len(task_snapshot)
        report.sessions_checked = len(session_snapshot)

        async def _alive(session_id: str) -> tuple[bool, bool]:
            """返回 ``(docker_available, container_running)``。"""
            adapter = self.adapter_for(session_id)
            if adapter is None or adapter.client is None:
                return False, False
            try:
                available = await asyncio.to_thread(adapter.client.ping)
            except Exception:  # noqa: BLE001
                available = False
            if not available:
                return False, False
            try:
                return True, await adapter.is_running()
            except Exception:  # noqa: BLE001
                return True, False

        for task_id, session_id in task_snapshot:
            docker_available, container_running = await _alive(session_id)
            report.docker_available = report.docker_available or docker_available
            try:
                async with self.database.session() as session:
                    row = await session.get(ExecTask, task_id)
                    if row is None:
                        continue
                    row.status = "interrupted"
                    row.finished_at = utcnow()
                    logger.warning(
                        "启动对账：任务 %s 标记为 interrupted（docker=%s container_running=%s）",
                        task_id,
                        docker_available,
                        container_running,
                    )
                report.tasks_interrupted += 1
            except Exception:  # noqa: BLE001
                logger.exception("启动对账：更新任务 %s 失败", task_id)

        for session_id, _previous in session_snapshot:
            docker_available, container_running = await _alive(session_id)
            report.docker_available = report.docker_available or docker_available
            new_status = "running" if container_running else "stopped"
            try:
                async with self.database.session() as session:
                    row = await session.get(ExperimentSession, session_id)
                    if row is None or row.status in ("stopped", "failed", "deleted"):
                        continue
                    if row.status != new_status:
                        row.status = new_status
                if new_status == "running":
                    report.sessions_kept_running += 1
                else:
                    report.sessions_stopped += 1
                    if self.gpu_lease is not None:
                        self.gpu_lease.release_gpus(session_id)
            except Exception:  # noqa: BLE001
                logger.exception("启动对账：更新会话 %s 失败", session_id)
        logger.info(
            "启动对账完成：tasks_interrupted=%s sessions_stopped=%s sessions_running=%s docker=%s",
            report.tasks_interrupted,
            report.sessions_stopped,
            report.sessions_kept_running,
            report.docker_available,
        )
        return report


# ---------------------------------------------------------------------------
# 运行时枢纽：适配器注册表 + 任务管理器
# ---------------------------------------------------------------------------
class RuntimeHub:
    """进程内运行时中枢（``app.state.runtime``）。"""

    def __init__(
        self,
        *,
        database: Database,
        redactor: LogRedactor | None = None,
        config_manager: ConfigManager | None = None,
        docker_client: DockerClientProtocol | None = None,
        gpu_lease: GpuLeaseManager | None = None,
        auto_snapshot: bool = True,
    ) -> None:
        self.database = database
        self.redactor = redactor or LogRedactor()
        self.config_manager = config_manager
        self._docker_client = docker_client
        self.gpu_lease = gpu_lease or GpuLeaseManager()
        self.auto_snapshot = bool(auto_snapshot)
        self._session_adapters: dict[str, ContainerExecAdapter] = {}
        self._host_adapters: dict[str, HostResearchAdapter] = {}
        self.tasks = TaskManager(
            database=database,
            redactor=self.redactor,
            adapter_provider=self._cached_adapter,
            gpu_lease=self.gpu_lease,
        )

    # ------------------------------------------------------------------ 依赖
    @property
    def docker_client(self) -> DockerClientProtocol:
        if self._docker_client is None:
            self._docker_client = build_docker_client()
        return self._docker_client

    def set_docker_client(self, client: DockerClientProtocol) -> None:
        self._docker_client = client

    def _mount_whitelist(self) -> list[str]:
        if self.config_manager is None:
            return []
        return list(self.config_manager.current_config().mount_whitelist or [])

    def projects_dir(self) -> Path:
        from ..services.workspace import PROJECTS_DIRNAME  # 局部导入避免循环依赖

        if self.config_manager is None:  # pragma: no cover - 装配错误
            raise RuntimeError("config manager 未初始化，无法定位 projects 目录")
        return Path(self.config_manager.data_dir) / PROJECTS_DIRNAME

    # ------------------------------------------------------------------ 适配器
    def _cached_adapter(self, session_id: str) -> ContainerExecAdapter | None:
        return self._session_adapters.get(session_id)

    def register_adapter(self, adapter: ContainerExecAdapter) -> ContainerExecAdapter:
        session_id = adapter.session_id or ""
        if session_id:
            self._session_adapters[session_id] = adapter
        return adapter

    def release_adapter(self, session_id: str) -> None:
        self._session_adapters.pop(session_id, None)

    def host_adapter(self, project: Project) -> HostResearchAdapter:
        cached = self._host_adapters.get(project.id)
        if cached is not None:
            return cached
        adapter = HostResearchAdapter(
            project.root_path,
            auto_snapshot=self.auto_snapshot,
            project_id=project.id,
        )
        self._host_adapters[project.id] = adapter
        return adapter

    def build_adapter(
        self,
        session: ExperimentSession,
        project: Project,
        *,
        effective: EffectiveRunConfig | None = None,
    ) -> ContainerExecAdapter:
        """按 DB 记录重建容器适配器（重启后 / 首次加载时使用）。"""
        adapter = ContainerExecAdapter(
            project_root=project.root_path,
            exp_id=session.id,
            client=self.docker_client,
            effective=effective or effective_config_from_session(session),
            mount_whitelist=self._mount_whitelist(),
            project_id=project.id,
            session_id=session.id,
            container_id=session.container_id,
            auto_snapshot=self.auto_snapshot,
        )
        self._session_adapters[session.id] = adapter
        return adapter

    async def ensure_adapter(self, session_id: str) -> ContainerExecAdapter | None:
        """取适配器；内存没有则从 SQLite 重建（服务重启后的自愈路径）。"""
        cached = self._session_adapters.get(session_id)
        if cached is not None:
            return cached
        async with self.database.session() as session:
            row = await session.get(ExperimentSession, session_id)
            if row is None:
                return None
            project = await session.get(Project, row.project_id)
            if project is None:
                return None
            return self.build_adapter(row, project)

    # ------------------------------------------------------------------ 生命周期
    async def reconcile_on_startup(self) -> ReconcileReport:
        return await self.tasks.reconcile_on_startup()

    async def shutdown(self) -> None:
        """停机：终止所有在跑任务（不留孤儿进程组）。"""
        for task_id in self.tasks.active_task_ids():
            try:
                await self.tasks.kill_task(task_id, grace_sec=2.0)
            except Exception:  # noqa: BLE001 - 停机路径尽力而为
                logger.warning("停机终止任务失败: %s", task_id)


def effective_config_from_session(session: ExperimentSession) -> EffectiveRunConfig:
    """把 ``experiment_sessions.effective_config_json`` 还原成强类型配置。"""
    raw = session.effective_config_json or "{}"
    try:
        payload = json.loads(raw)
    except (TypeError, ValueError):
        logger.warning("会话 %s 的 effective_config_json 非法，按空配置处理", session.id)
        return EffectiveRunConfig()
    if not isinstance(payload, Mapping):
        return EffectiveRunConfig()
    try:
        return EffectiveRunConfig.model_validate(dict(payload))
    except Exception as exc:  # noqa: BLE001
        logger.warning("会话 %s 的 effective_config 校验失败: %s", session.id, exc)
        return EffectiveRunConfig()


def effective_config_to_json(effective: EffectiveRunConfig) -> str:
    return dumps_json(json.loads(effective.model_dump_json()))


__all__ = [
    "DEFAULT_MAX_LINE_BYTES",
    "DEFAULT_WAIT_MS",
    "ReconcileReport",
    "RuntimeHub",
    "SessionNotFoundError",
    "TERMINAL_STATUSES",
    "TaskKillResult",
    "TaskManager",
    "TaskNotFoundError",
    "TaskRuntime",
    "TaskSnapshot",
    "TaskWaitResult",
    "effective_config_from_session",
    "effective_config_to_json",
]
