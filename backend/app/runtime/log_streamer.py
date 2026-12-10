"""基于字节偏移量的日志增量读取与 WebSocket 推送协议（阶段2）。

协议约定（前端按此重连续传，零丢失零重复）：

* 请求 ``/api/v1/tasks/{task_id}/logs/ws?offset=0&tail_bytes=204800``；
* ``offset < 0`` 或**未传** ``offset`` → 从 ``EOF - tail_bytes`` 处开始（回看最后 N 字节）；
* 显式传 ``offset >= 0`` → 严格从该字节偏移顺序推到 EOF，再持续监听新增字节；
* 每帧 ``{"type": "log", "data": "...", "offset": start_byte, "next_offset": end_byte}``；
* 任务终态且已读到 EOF → ``{"type": "eof", "status": ..., "exit_code": ..., "next_offset": ...}``
  然后正常关闭；前端把 ``next_offset`` 存下来，重连时原样带回即可续传。

偏移量语义是**已脱敏落盘文件**的字节偏移，因此重连不会重复也不会漏行；
切分点尽量对齐换行，避免把多字节 UTF-8 字符劈成两半。
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import AsyncIterator, Callable, Mapping, Sequence

logger = logging.getLogger("app.runtime.log_streamer")

#: 未显式给 offset 时回看的字节数（200KB，够看清 traceback 尾巴）
DEFAULT_TAIL_BYTES = 200 * 1024
#: 单帧最多推送的字节数
DEFAULT_CHUNK_BYTES = 64 * 1024
#: 无新数据时的轮询间隔（秒）
DEFAULT_POLL_INTERVAL = 0.1
#: 终态集合：读到 EOF 后即可推 eof 并关闭
TERMINAL_STATUSES = frozenset({"succeeded", "failed", "killed", "interrupted", "timeout"})

LOG_FRAME = "log"
EOF_FRAME = "eof"
HEARTBEAT_FRAME = "heartbeat"


@dataclass(frozen=True)
class TaskLogState:
    """推 ``eof`` 帧所需的终态信息。"""

    status: str
    exit_code: int | None = None

    @property
    def terminal(self) -> bool:
        return self.status in TERMINAL_STATUSES

    @classmethod
    def coerce(cls, payload: "TaskLogState | Mapping[str, object] | str") -> "TaskLogState":
        if isinstance(payload, cls):
            return payload
        if isinstance(payload, str):
            return cls(status=payload)
        status = str(payload.get("status") or "running")
        raw_code = payload.get("exit_code")
        try:
            exit_code = None if raw_code is None else int(raw_code)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            exit_code = None
        return cls(status=status, exit_code=exit_code)


def file_size(path: str | Path) -> int:
    try:
        return Path(path).stat().st_size
    except OSError:
        return 0


def normalize_offset(size: int, offset: int | None, tail_bytes: int = DEFAULT_TAIL_BYTES) -> int:
    """把请求里的 offset 归一成合法起始字节位置。"""
    if offset is None or offset < 0:
        tail = max(0, int(tail_bytes or 0))
        return max(0, int(size) - tail)
    return min(int(offset), max(0, int(size)))


def read_at(path: str | Path, start: int, max_bytes: int = DEFAULT_CHUNK_BYTES) -> tuple[bytes, int]:
    """从 ``start`` 字节读到最多 ``max_bytes``，返回 ``(数据, next_offset)``。"""
    position = max(0, int(start))
    quota = max(1, int(max_bytes))
    try:
        with Path(path).open("rb") as handle:
            handle.seek(position)
            data = handle.read(quota)
    except FileNotFoundError:
        return b"", position
    except OSError as exc:  # pragma: no cover - 磁盘异常
        logger.warning("读取日志文件失败 %s: %s", path, exc)
        return b"", position
    return data, position + len(data)


def read_log_window(
    path: str | Path, *, offset: int = 0, limit: int = DEFAULT_CHUNK_BYTES
) -> dict[str, object]:
    """REST ``GET /tasks/{id}/logs`` 用：一次性读取窗口。"""
    size = file_size(path)
    start = normalize_offset(size, offset if offset is not None else 0, 0)
    data, next_offset = read_at(path, start, limit)
    return {
        "data": data.decode("utf-8", errors="replace"),
        "offset": start,
        "next_offset": next_offset,
        "eof": next_offset >= size,
        "size": size,
    }


class LogStreamer:
    """按偏移量持续推送某个任务日志文件的增量。"""

    def __init__(
        self,
        path: str | Path,
        *,
        tail_bytes: int = DEFAULT_TAIL_BYTES,
        chunk_bytes: int = DEFAULT_CHUNK_BYTES,
        poll_interval: float = DEFAULT_POLL_INTERVAL,
        empty_heartbeat_sec: float | None = 20.0,
    ) -> None:
        self.path = Path(path)
        self.tail_bytes = max(0, int(tail_bytes))
        self.chunk_bytes = max(1, int(chunk_bytes))
        self.poll_interval = max(0.01, float(poll_interval))
        self.empty_heartbeat_sec = empty_heartbeat_sec

    # ------------------------------------------------------------------ 帧
    async def stream(
        self,
        offset: int | None,
        state_provider: Callable[[], "TaskLogState | Mapping[str, object] | str"],
        *,
        max_duration_sec: float | None = None,
        should_stop: Callable[[], bool] | None = None,
    ) -> AsyncIterator[dict[str, object]]:
        """异步产出 log/eof 帧（调用方负责写进 WebSocket）。

        ``should_stop`` 每轮轮询都会检查一次，用于在客户端断开时**及时**结束
        空闲中的流（否则长时间没有新日志时协程会一直挂着）。
        """
        size = file_size(self.path)
        position = normalize_offset(size, offset, self.tail_bytes)
        loop = asyncio.get_running_loop()
        deadline = None if max_duration_sec is None else loop.time() + max_duration_sec
        last_emit = loop.time()

        while True:
            if should_stop is not None and should_stop():
                return
            data, next_offset = read_at(self.path, position, self.chunk_bytes)
            if data:
                payload, next_offset = self._align(data, next_offset)
                if payload:
                    yield {
                        "type": LOG_FRAME,
                        "data": payload.decode("utf-8", errors="replace"),
                        "offset": position,
                        "next_offset": next_offset,
                    }
                    position = next_offset
                    last_emit = loop.time()
                    continue
            raw_state = state_provider() if callable(state_provider) else state_provider
            state = TaskLogState.coerce(raw_state)
            if state.terminal:
                # 终态：再确认一次真的读到了 EOF（防止收尾行还在落盘）
                tail, tail_offset = read_at(self.path, position, self.chunk_bytes)
                if tail:
                    payload, tail_offset = self._align(tail, tail_offset)
                    if payload:
                        yield {
                            "type": LOG_FRAME,
                            "data": payload.decode("utf-8", errors="replace"),
                            "offset": position,
                            "next_offset": tail_offset,
                        }
                        position = tail_offset
                        continue
                yield {
                    "type": EOF_FRAME,
                    "status": state.status,
                    "exit_code": state.exit_code,
                    "next_offset": position,
                }
                return
            if (
                self.empty_heartbeat_sec
                and (loop.time() - last_emit) >= self.empty_heartbeat_sec
            ):
                yield {
                    "type": HEARTBEAT_FRAME,
                    "status": state.status,
                    "offset": position,
                    "next_offset": position,
                }
                last_emit = loop.time()
            if deadline is not None and loop.time() >= deadline:
                logger.info("日志流达到最大时长 %.1fs，主动结束: %s", max_duration_sec, self.path)
                yield {
                    "type": EOF_FRAME,
                    "status": state.status,
                    "exit_code": state.exit_code,
                    "next_offset": position,
                    "reason": "max_duration_reached",
                }
                return
            await asyncio.sleep(self.poll_interval)

    # ------------------------------------------------------------------ 内部
    def _align(self, data: bytes, next_offset: int) -> tuple[bytes, int]:
        """尽量把切分点对齐到换行，避免多字节字符被劈开。"""
        if len(data) < 2:
            return data, next_offset
        if data.endswith(b"\n"):
            return data, next_offset
        size = file_size(self.path)
        if next_offset >= size:
            return data, next_offset
        cut = data.rfind(b"\n")
        if cut <= 0:
            return data, next_offset
        keep = cut + 1
        if keep < len(data) // 2:  # 回退太多不划算，直接推
            return data, next_offset
        return data[:keep], next_offset - (len(data) - keep)


def tail_lines(texts: Sequence[str], limit: int = 40) -> str:
    """把已落盘日志的尾部拼成摘要（``run_command`` 首屏输出用）。"""
    lines: list[str] = []
    for text in texts:
        lines.extend(text.splitlines())
    return "\n".join(lines[-max(1, int(limit)) :])


__all__ = [
    "DEFAULT_CHUNK_BYTES",
    "DEFAULT_POLL_INTERVAL",
    "DEFAULT_TAIL_BYTES",
    "EOF_FRAME",
    "HEARTBEAT_FRAME",
    "LOG_FRAME",
    "LogStreamer",
    "TERMINAL_STATUSES",
    "TaskLogState",
    "file_size",
    "normalize_offset",
    "read_at",
    "read_log_window",
    "tail_lines",
]
