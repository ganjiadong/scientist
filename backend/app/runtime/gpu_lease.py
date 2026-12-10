"""轻量 GPU 显存探测与内存态占卡锁（防同卡并发冲突）。

两个职责：
1. :func:`probe_gpus`：解析 ``nvidia-smi`` 的显存占用（无 GPU / 无命令时返回空列表，
   优雅降级，绝不抛异常）。
2. :class:`GpuLeaseManager`：进程内「谁占了哪张卡」的租约表。并发会话申请同一张卡
   时直接抛出 :class:`GpuConflictError`（**不**强杀已有任务），由上层决定排队还是换卡。

多副本部署时这本表需要换成 Redis 等共享存储（阶段2 单实例足够，已在文档标注）。
"""

from __future__ import annotations

import logging
import re
import shutil
import subprocess
import threading
from dataclasses import dataclass, field
from typing import Callable, Iterable, Sequence

logger = logging.getLogger("app.runtime.gpu_lease")

#: ``nvidia-smi`` 查询语句：索引 / 名称 / 总显存 / 已用显存
NVIDIA_SMI_ARGS: tuple[str, ...] = (
    "--query-gpu=index,name,memory.total,memory.used",
    "--format=csv,noheader,nounits",
)
GPU_PROBE_TIMEOUT_SEC = 5.0
ALL_GPUS_TOKEN = "all"
_GPU_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{0,32}$")


class GpuConflictError(RuntimeError):
    """申请的 GPU 已被其它会话占用。"""

    def __init__(
        self,
        message: str,
        *,
        requested: Sequence[str] | None = None,
        conflicts: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.requested = list(requested or [])
        self.conflicts = dict(conflicts or {})


@dataclass(frozen=True)
class GpuInfo:
    """单张 GPU 的探测快照。"""

    index: str
    name: str = ""
    memory_total_mb: int | None = None
    memory_used_mb: int | None = None

    @property
    def free_mb(self) -> int | None:
        if self.memory_total_mb is None or self.memory_used_mb is None:
            return None
        return max(0, self.memory_total_mb - self.memory_used_mb)

    def as_dict(self) -> dict[str, object]:
        return {
            "index": self.index,
            "name": self.name,
            "memory_total_mb": self.memory_total_mb,
            "memory_used_mb": self.memory_used_mb,
            "memory_free_mb": self.free_mb,
        }


@dataclass
class GpuLease:
    """一次占卡记录。"""

    session_id: str
    gpu_ids: list[str] = field(default_factory=list)

    def as_dict(self) -> dict[str, object]:
        return {"session_id": self.session_id, "gpu_ids": list(self.gpu_ids)}


# ---------------------------------------------------------------------------
# 探测
# ---------------------------------------------------------------------------
def _parse_smi_line(line: str) -> GpuInfo | None:
    parts = [chunk.strip() for chunk in line.split(",")]
    if not parts or not parts[0]:
        return None
    index = parts[0]
    name = parts[1] if len(parts) > 1 else ""
    total = _to_int(parts[2]) if len(parts) > 2 else None
    used = _to_int(parts[3]) if len(parts) > 3 else None
    return GpuInfo(index=index, name=name, memory_total_mb=total, memory_used_mb=used)


def _to_int(raw: str) -> int | None:
    try:
        return int(float(str(raw).strip()))
    except (TypeError, ValueError):
        return None


def probe_gpus(*, binary: str | None = None, timeout: float = GPU_PROBE_TIMEOUT_SEC) -> list[GpuInfo]:
    """探测 GPU 显存占用；任何失败都返回空列表（优雅降级）。"""
    executable = binary or shutil.which("nvidia-smi")
    if not executable:
        logger.debug("未找到 nvidia-smi，GPU 探测降级为空列表")
        return []
    try:
        completed = subprocess.run(  # noqa: S603 - 参数固定，无 shell
            [executable, *NVIDIA_SMI_ARGS],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        logger.warning("nvidia-smi 调用失败，GPU 探测降级为空列表: %s", exc)
        return []
    if completed.returncode != 0:
        logger.warning(
            "nvidia-smi 返回 %s，GPU 探测降级为空列表: %s",
            completed.returncode,
            (completed.stderr or "").strip(),
        )
        return []
    infos: list[GpuInfo] = []
    for line in (completed.stdout or "").splitlines():
        info = _parse_smi_line(line)
        if info is not None:
            infos.append(info)
    return infos


# ---------------------------------------------------------------------------
# 租约表
# ---------------------------------------------------------------------------
class GpuLeaseManager:
    """内存态 GPU 租约表（线程安全）。"""

    def __init__(
        self,
        *,
        probe: Callable[..., list[GpuInfo]] | None = None,
        enabled: bool = True,
    ) -> None:
        self._probe = probe or probe_gpus
        self.enabled = bool(enabled)
        self._lock = threading.RLock()
        self._leases: dict[str, GpuLease] = {}
        self._owners: dict[str, str] = {}

    # ------------------------------------------------------------------ 探测
    def probe(self) -> list[GpuInfo]:
        try:
            return list(self._probe())
        except Exception as exc:  # noqa: BLE001 - 探测失败不影响调度
            logger.warning("GPU 探测异常，降级为空列表: %s", exc)
            return []

    def visible_gpu_ids(self) -> list[str]:
        return [info.index for info in self.probe()]

    # ------------------------------------------------------------------ 归一化
    def normalize(self, requested: Iterable[object] | None) -> list[str]:
        """把 ``["0"]`` / ``["all"]`` / ``"0,1"`` 统一成去重的 GPU id 列表。"""
        candidates: list[str] = []
        for item in requested or ():
            if item is None:
                continue
            for chunk in str(item).replace(";", ",").split(","):
                text = chunk.strip()
                if text:
                    candidates.append(text)
        if not candidates:
            return []
        if any(text.lower() == ALL_GPUS_TOKEN for text in candidates):
            visible = self.visible_gpu_ids()
            return visible or [ALL_GPUS_TOKEN]
        unique: list[str] = []
        for text in candidates:
            if not _GPU_ID_PATTERN.match(text):
                raise ValueError(f"非法的 GPU id: {text!r}")
            if text not in unique:
                unique.append(text)
        return unique

    # ------------------------------------------------------------------ 租约
    def acquire_gpus(
        self, session_id: str, requested_gpu_ids: Iterable[object] | None
    ) -> GpuLease:
        """占卡；冲突时抛 :class:`GpuConflictError`（绝不抢占别人已占的卡）。"""
        gpu_ids = self.normalize(requested_gpu_ids)
        lease = GpuLease(session_id=session_id, gpu_ids=gpu_ids)
        if not gpu_ids:
            return lease
        with self._lock:
            conflicts = {
                gpu: owner
                for gpu in gpu_ids
                for owner in (self._owners.get(gpu),)
                if owner is not None and owner != session_id
            }
            if conflicts:
                detail = "、".join(f"GPU {gpu} 已被会话 {owner}" for gpu, owner in conflicts.items())
                raise GpuConflictError(
                    f"GPU 占用冲突：{detail}；拒绝会话 {session_id} 抢占（不会强杀已有任务）",
                    requested=gpu_ids,
                    conflicts=conflicts,
                )
            for gpu in gpu_ids:
                self._owners[gpu] = session_id
            self._leases[session_id] = lease
            return GpuLease(session_id=session_id, gpu_ids=list(gpu_ids))

    def release_gpus(self, session_id: str) -> list[str]:
        """释放该会话占用的全部卡，返回被释放的 GPU id 列表。"""
        with self._lock:
            lease = self._leases.pop(session_id, None)
            released: list[str] = []
            for gpu, owner in list(self._owners.items()):
                if owner == session_id:
                    del self._owners[gpu]
                    released.append(gpu)
            if lease is None:
                return released
            return released or list(lease.gpu_ids)

    # ------------------------------------------------------------------ 查询
    def holder(self, gpu_id: str) -> str | None:
        with self._lock:
            return self._owners.get(gpu_id)

    def owners(self) -> dict[str, str]:
        with self._lock:
            return dict(self._owners)

    def lease_for(self, session_id: str) -> GpuLease | None:
        with self._lock:
            lease = self._leases.get(session_id)
            return GpuLease(session_id=lease.session_id, gpu_ids=list(lease.gpu_ids)) if lease else None

    def snapshot(self) -> dict[str, object]:
        with self._lock:
            owners = dict(self._owners)
            leases = {key: list(value.gpu_ids) for key, value in self._leases.items()}
        gpus = self.probe()
        return {
            "enabled": self.enabled,
            "owners": owners,
            "leases": leases,
            "devices": [info.as_dict() for info in gpus],
            "device_count": len(gpus),
        }

    def clear(self) -> None:
        with self._lock:
            self._leases.clear()
            self._owners.clear()


__all__ = [
    "ALL_GPUS_TOKEN",
    "GpuConflictError",
    "GpuInfo",
    "GpuLease",
    "GpuLeaseManager",
    "NVIDIA_SMI_ARGS",
    "probe_gpus",
]
