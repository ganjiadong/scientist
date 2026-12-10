"""运行时层：异步任务管理、偏移量日志流、GPU 租约（阶段2）。"""

from __future__ import annotations

from .gpu_lease import GpuConflictError, GpuInfo, GpuLease, GpuLeaseManager, probe_gpus
from .log_streamer import (
    DEFAULT_CHUNK_BYTES,
    DEFAULT_TAIL_BYTES,
    EOF_FRAME,
    LOG_FRAME,
    LogStreamer,
    TaskLogState,
    file_size,
    normalize_offset,
    read_at,
    read_log_window,
)
from .task_manager import (
    ReconcileReport,
    RuntimeHub,
    SessionNotFoundError,
    TaskKillResult,
    TaskManager,
    TaskNotFoundError,
    TaskRuntime,
    TaskSnapshot,
    TaskWaitResult,
    effective_config_from_session,
    effective_config_to_json,
)

__all__ = [
    "DEFAULT_CHUNK_BYTES",
    "DEFAULT_TAIL_BYTES",
    "EOF_FRAME",
    "GpuConflictError",
    "GpuInfo",
    "GpuLease",
    "GpuLeaseManager",
    "LOG_FRAME",
    "LogStreamer",
    "ReconcileReport",
    "RuntimeHub",
    "SessionNotFoundError",
    "TaskKillResult",
    "TaskLogState",
    "TaskManager",
    "TaskNotFoundError",
    "TaskRuntime",
    "TaskSnapshot",
    "TaskWaitResult",
    "effective_config_from_session",
    "effective_config_to_json",
    "file_size",
    "normalize_offset",
    "probe_gpus",
    "read_at",
    "read_log_window",
]
