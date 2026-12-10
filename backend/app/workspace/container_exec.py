"""方案A 容器执行器：``docker exec`` 直操宿主机挂载卷。

核心设计：
1. **依赖注入**：所有 Docker 调用都经 :class:`DockerClientProtocol`，
   生产实现是 :class:`DockerSdkClient`（docker-py，惰性导入），
   单测注入 Fake 客户端即可，无需真实 Docker Daemon。
2. **零阻塞**：每一个阻塞调用（create/start/exec/inspect/stop/remove）
   都包在 ``asyncio.to_thread()`` 里，绝不占用 FastAPI 事件循环。
3. **三层挂载**：只读数据卷（``layer="dataset"`` 强制 ``:ro``）+ 工作区卷
   （``experiments/{exp_id}/workspace -> /workspace:rw``）+ 可选缓存卷；
   所有**自定义挂载**强制过 :func:`validate_mount_rule` 白名单硬拦截。
4. **路径翻译**：``/workspace/...`` 由 :class:`FileEngine` 在宿主机直接操作；
   ``/workspace`` 之外的路径（例如容器内 ``/opt/conda`` 里的源码）降级为
   **只读** ``docker exec`` 读取。
5. **进程组**：入口固定为 ``["sleep", "infinity"]``，每条命令用
   ``setsid bash -lc '...'`` 包一层并把 ``$$`` 写进
   ``/workspace/.agent_meta/{task_id}.pgid``，于是杀任务就是
   ``kill -s TERM -$PGID``（整组），不会漏掉 fork 出来的子进程。

平台兼容：``os.getuid()`` / ``os.getgid()`` 只在 POSIX 生效，
Windows 开发机自动跳过 ``user=`` 注入（单测不会 ``AttributeError``）。
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
import shlex
import time
from pathlib import Path
from typing import Any, Iterable, Iterator, Mapping, Protocol, Sequence, runtime_checkable

from ..core.config_manager import EffectiveRunConfig, MountRuleViolation, validate_mount_rule
from ..services.workspace import (
    EXPERIMENT_META_DIRNAME,
    EXPERIMENT_WORKSPACE_DIRNAME,
    ExperimentWorkspaceDirs,
    ensure_experiment_dirs,
)
from .base import (
    ADAPTER_CONTAINER,
    AGENT_META_SUBDIR,
    AdapterInfo,
    ApplyPatchResult,
    CommandResult,
    FindResult,
    GrepResult,
    PathNotAllowedError,
    RollbackResult,
    ViewFileResult,
    WORKSPACE_MOUNT,
    WorkspaceAdapter,
    WorkspaceError,
)
from .file_engine import FileEngine, looks_like_absolute, to_relative_path

logger = logging.getLogger("app.workspace.container_exec")

#: 容器保活入口：容器只负责活着，具体命令一律走 ``docker exec``
KEEPALIVE_COMMAND: tuple[str, ...] = ("sleep", "infinity")
#: 统一 Labels（便于运维按项目/实验过滤与清理）
MANAGED_BY_LABEL = {"managed_by": "exp-agent"}
#: 强制注入的基础环境变量（Agent 可继续用 env/secret_env 覆盖）
DEFAULT_CONTAINER_ENV: dict[str, str] = {
    "PYTHONUNBUFFERED": "1",
    "HOME": f"{WORKSPACE_MOUNT}/.home",
    "XDG_CACHE_HOME": f"{WORKSPACE_MOUNT}/.cache",
    "TERM": "xterm-256color",
}
#: 容器内 pgid 文件目录（与宿主机 ``experiments/{exp_id}/.agent_meta`` 同源挂载）
PGID_DIR_IN_CONTAINER = f"{WORKSPACE_MOUNT}/{AGENT_META_SUBDIR}"
#: 跨卷只读读取的单次字节上限
DEFAULT_CROSS_VOLUME_MAX_BYTES = 256 * 1024
#: ``docker exec`` 默认工作目录
DEFAULT_WORKDIR = WORKSPACE_MOUNT

_TASK_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
_CONTAINER_NAME_PATTERN = re.compile(r"[^A-Za-z0-9_.-]+")
_SHELL_CHAIN_TOKENS = ("&&", "||", ";", "|", "&")


# ---------------------------------------------------------------------------
# 平台兼容工具
# ---------------------------------------------------------------------------
def default_container_user() -> str | None:
    """POSIX 平台返回 ``"uid:gid"`` 让容器内文件归属与宿主机一致；Windows 返回 ``None``。"""
    if os.name != "posix":  # Windows / 其他平台没有 uid/gid 语义
        return None
    getuid = getattr(os, "getuid", None)
    getgid = getattr(os, "getgid", None)
    if getuid is None or getgid is None:  # pragma: no cover - 极端平台
        return None
    try:
        return f"{getuid()}:{getgid()}"
    except OSError:  # pragma: no cover - 少见
        return None


def join_shell_prefix(cmd: str, shell_prefix: str | None) -> str:
    """把模板的 ``shell_prefix`` 与用户命令安全拼接。

    规则（单测覆盖）：
    * ``shell_prefix`` 为空 → 原样返回 ``cmd``；
    * 以 ``&&`` / ``||`` / ``;`` / ``|`` / ``&`` 结尾 → 只补一个空格；
    * 以空白结尾 → 直接拼接；
    * 其它情况 → 补 `` && `` 再拼接（例如 ``conda activate py310`` + ``python x.py``）。
    """
    command = "" if cmd is None else str(cmd)
    prefix = ("" if shell_prefix is None else str(shell_prefix)).strip()
    if not prefix:
        return command
    if not command.strip():
        return prefix
    if prefix.endswith(_SHELL_CHAIN_TOKENS):
        return f"{prefix} {command}"
    raw_prefix = str(shell_prefix or "")
    if raw_prefix and raw_prefix[-1].isspace():
        return f"{prefix} {command}"
    return f"{prefix} && {command}"


def escape_single_quotes(text: str) -> str:
    """把文本转义成可安全放进 ``bash -lc '...'`` 单引号内的形式。"""
    return str(text).replace("'", "'\\''")


def sanitize_container_name(raw: str) -> str:
    cleaned = _CONTAINER_NAME_PATTERN.sub("-", str(raw or "")).strip("-.")
    return cleaned or "exp-agent"


# ---------------------------------------------------------------------------
# Docker 客户端协议（依赖注入点）
# ---------------------------------------------------------------------------
@runtime_checkable
class DockerClientProtocol(Protocol):
    """方案A 需要的**全部** Docker 能力（docker-py 的最小投影）。"""

    def ping(self) -> bool:
        """Daemon 是否可用。"""

    def create_container(
        self,
        *,
        name: str,
        image: str,
        command: Sequence[str],
        labels: Mapping[str, str] | None = None,
        environment: Mapping[str, str] | None = None,
        volumes: Mapping[str, Mapping[str, str]] | None = None,
        working_dir: str | None = None,
        user: str | None = None,
        init: bool = True,
        shm_size: str | None = None,
        mem_limit: str | None = None,
        gpu_ids: Sequence[str] = (),
        detach: bool = True,
        tty: bool = False,
    ) -> str:
        """创建容器并返回容器 ID（不启动）。"""

    def start_container(self, container_id: str) -> None:
        """启动容器。"""

    def stop_container(self, container_id: str, *, timeout: int = 10) -> None:
        """停止容器（幂等：容器已停止不报错）。"""

    def remove_container(
        self, container_id: str, *, force: bool = False, volumes: bool = False
    ) -> None:
        """删除容器（``volumes=False`` 时不删宿主机绑定目录）。"""

    def container_status(self, container_id: str) -> str | None:
        """返回 ``running`` / ``exited`` / ...；容器不存在返回 ``None``。"""

    def exec_create(
        self,
        container_id: str,
        command: Sequence[str],
        *,
        workdir: str | None = None,
        environment: Mapping[str, str] | None = None,
    ) -> str:
        """创建 exec 并返回 exec_id。"""

    def exec_start(
        self, exec_id: str, *, stream: bool = True, demux: bool = True
    ) -> Iterable[tuple[bytes | None, bytes | None]]:
        """启动 exec；``stream+demux`` 时逐帧 yield ``(stdout, stderr)`` 字节。"""

    def exec_inspect(self, exec_id: str) -> Mapping[str, Any]:
        """查询 exec 状态（含精确 ``ExitCode``）。"""


class DockerSdkClient:
    """docker-py 实现（``import docker`` 惰性执行，未安装时给出可读错误）。"""

    def __init__(self, client: Any = None) -> None:
        self._client = client

    # ------------------------------------------------------------------ 内部
    @property
    def client(self) -> Any:
        if self._client is None:
            try:
                import docker  # noqa: PLC0415 - 惰性导入，便于无 docker 环境跑单测
            except ImportError as exc:  # pragma: no cover - 环境缺失
                raise WorkspaceError(
                    "未安装 docker SDK，无法启动容器（pip install 'docker>=7.0'）"
                ) from exc
            self._client = docker.from_env()
        return self._client

    @staticmethod
    def _device_requests(gpu_ids: Sequence[str]) -> list[Any]:
        try:
            from docker.types import DeviceRequest  # noqa: PLC0415
        except ImportError:  # pragma: no cover - 环境缺失
            return []
        ids = [str(item) for item in gpu_ids if str(item).strip()]
        if not ids:
            return []
        if any(item.lower() == "all" for item in ids):
            return [DeviceRequest(count=-1, capabilities=[["gpu"]])]
        return [DeviceRequest(device_ids=ids, capabilities=[["gpu"]])]

    # ------------------------------------------------------------------ 协议
    def ping(self) -> bool:
        try:
            return bool(self.client.ping())
        except Exception as exc:  # noqa: BLE001 - daemon 不可用/证书异常都算不可用
            logger.warning("Docker daemon 不可用: %s", exc)
            return False

    def create_container(
        self,
        *,
        name: str,
        image: str,
        command: Sequence[str],
        labels: Mapping[str, str] | None = None,
        environment: Mapping[str, str] | None = None,
        volumes: Mapping[str, Mapping[str, str]] | None = None,
        working_dir: str | None = None,
        user: str | None = None,
        init: bool = True,
        shm_size: str | None = None,
        mem_limit: str | None = None,
        gpu_ids: Sequence[str] = (),
        detach: bool = True,
        tty: bool = False,
    ) -> str:
        kwargs: dict[str, Any] = {
            "image": image,
            "command": list(command),
            "name": name,
            "labels": dict(labels or {}),
            "environment": dict(environment or {}),
            "volumes": {str(key): dict(value) for key, value in (volumes or {}).items()},
            "working_dir": working_dir,
            "init": bool(init),
            "detach": bool(detach),
            "tty": bool(tty),
            "stdin_open": False,
        }
        if user:
            kwargs["user"] = user
        if shm_size:
            kwargs["shm_size"] = shm_size
        if mem_limit:
            kwargs["mem_limit"] = mem_limit
        device_requests = self._device_requests(gpu_ids)
        if device_requests:
            kwargs["device_requests"] = device_requests
        container = self.client.containers.create(**kwargs)
        return str(container.id)

    def start_container(self, container_id: str) -> None:
        self.client.containers.get(container_id).start()

    def stop_container(self, container_id: str, *, timeout: int = 10) -> None:
        self.client.containers.get(container_id).stop(timeout=timeout)

    def remove_container(
        self, container_id: str, *, force: bool = False, volumes: bool = False
    ) -> None:
        self.client.containers.get(container_id).remove(force=force, v=volumes)

    def container_status(self, container_id: str) -> str | None:
        try:
            container = self.client.containers.get(container_id)
        except Exception:  # noqa: BLE001 - NotFound 等一律视为不存在
            return None
        try:
            container.reload()
        except Exception:  # noqa: BLE001 - 竞态删除
            pass
        status = getattr(container, "status", None)
        return str(status) if status else None

    def exec_create(
        self,
        container_id: str,
        command: Sequence[str],
        *,
        workdir: str | None = None,
        environment: Mapping[str, str] | None = None,
    ) -> str:
        created = self.client.api.exec_create(
            container_id,
            list(command),
            workdir=workdir,
            environment=dict(environment or {}) or None,
        )
        exec_id = created.get("Id") if isinstance(created, Mapping) else created
        if not exec_id:
            raise WorkspaceError(f"exec_create 未返回 exec id: {created!r}")
        return str(exec_id)

    def exec_start(
        self, exec_id: str, *, stream: bool = True, demux: bool = True
    ) -> Iterable[tuple[bytes | None, bytes | None]]:
        return self.client.api.exec_start(exec_id, stream=stream, demux=demux)

    def exec_inspect(self, exec_id: str) -> Mapping[str, Any]:
        return self.client.api.exec_inspect(exec_id) or {}


def build_docker_client(client: Any = None) -> DockerClientProtocol:
    """构造生产用 Docker 客户端；测试可注入任意满足协议的 Fake 实现。"""
    return DockerSdkClient(client)


# ---------------------------------------------------------------------------
# 容器适配器
# ---------------------------------------------------------------------------
class ContainerExecAdapter(WorkspaceAdapter):
    """一个实验会话 = 一个容器 + 一个宿主机工作区目录。"""

    kind = ADAPTER_CONTAINER

    def __init__(
        self,
        *,
        project_root: str | Path,
        exp_id: str,
        client: DockerClientProtocol | None = None,
        effective: EffectiveRunConfig | None = None,
        mount_whitelist: Sequence[str | Path] = (),
        project_id: str | None = None,
        session_id: str | None = None,
        container_id: str | None = None,
        auto_snapshot: bool = True,
        extra_env: Mapping[str, str] | None = None,
        gpu_ids: Sequence[str] = (),
    ) -> None:
        self.dirs: ExperimentWorkspaceDirs = ensure_experiment_dirs(project_root, exp_id)
        super().__init__(self.dirs.workspace, auto_snapshot=auto_snapshot)
        self.exp_id = self.dirs.exp_id
        self.project_root = Path(project_root)
        self.project_id = project_id
        self.session_id = session_id
        self.container_id = container_id
        self.client = client
        self.effective = effective or EffectiveRunConfig()
        self.mount_whitelist = tuple(mount_whitelist)
        self.extra_env = dict(extra_env or {})
        self.gpu_ids = [str(item) for item in gpu_ids]
        self.engine = FileEngine(self.dirs.workspace, auto_snapshot=auto_snapshot)
        self.default_workdir = DEFAULT_WORKDIR
        #: 最近一次 ``create_session_container`` 实际使用的环境变量（便于自省/测试）
        self.last_container_env: dict[str, str] = {}
        self.last_volumes: dict[str, dict[str, str]] = {}
        self.last_labels: dict[str, str] = {}

    # ------------------------------------------------------------------ 元信息
    def allow_shell(self) -> bool:
        return True

    async def info(self) -> AdapterInfo:
        return AdapterInfo(
            kind=self.kind,
            root=str(self.root),
            allow_shell=True,
            session_id=self.session_id,
            extra={
                "exp_id": self.exp_id,
                "project_id": self.project_id,
                "container_id": self.container_id,
                "workspace_mount": WORKSPACE_MOUNT,
                "logs_dir": str(self.dirs.logs),
                "meta_dir": str(self.dirs.meta),
                "image": self.effective.image,
            },
        )

    @property
    def container_env(self) -> dict[str, str]:
        """实测容器环境变量：默认值 → 三层 ``env`` → 额外覆盖。"""
        env = dict(DEFAULT_CONTAINER_ENV)
        env.update({str(k): str(v) for k, v in self.effective.env.items()})
        env.update({str(k): str(v) for k, v in self.effective.secret_env.items()})
        env.update(self.extra_env)
        return env

    def pgid_path(self, task_id: str) -> Path:
        """宿主机上某任务的 pgid 文件路径（容器内是同一份文件）。"""
        if not _TASK_ID_PATTERN.match(str(task_id or "")):
            raise WorkspaceError(f"非法的 task_id: {task_id!r}")
        self.dirs.meta.mkdir(parents=True, exist_ok=True)
        return self.dirs.meta / f"{task_id}.pgid"

    def log_path(self, task_id: str) -> Path:
        if not _TASK_ID_PATTERN.match(str(task_id or "")):
            raise WorkspaceError(f"非法的 task_id: {task_id!r}")
        self.dirs.logs.mkdir(parents=True, exist_ok=True)
        return self.dirs.logs / f"{task_id}.log"

    def container_name(self) -> str:
        return sanitize_container_name(f"exp-agent-{self.exp_id}")

    # ------------------------------------------------------------------ 创建
    def plan_volumes(self) -> dict[str, dict[str, str]]:
        """组装三层挂载（纯函数，便于单测直接断言，不触 Docker）。"""
        volumes: dict[str, dict[str, str]] = {}
        for rule in self.effective.mounts:
            try:
                validate_mount_rule(rule, self.mount_whitelist)
            except MountRuleViolation as exc:
                raise MountRuleViolation(
                    f"自定义挂载 {rule.host_path} -> {rule.container_path} 被白名单拒绝: {exc}"
                ) from exc
            target = rule.container_path.rstrip("/") or "/"
            if target == WORKSPACE_MOUNT or target.startswith(WORKSPACE_MOUNT + "/"):
                raise MountRuleViolation(
                    f"自定义挂载不允许覆盖工作区挂载点 {WORKSPACE_MOUNT}: {rule.container_path}"
                )
            if target == "/":
                raise MountRuleViolation("禁止把宿主机目录挂载到容器根 /")
            mode = "ro" if rule.layer == "dataset" else rule.mode
            volumes[str(Path(rule.host_path))] = {"bind": target, "mode": mode}

        # 工作区卷（唯一可写根）+ Agent 元数据卷（pgid 等内部文件互通）
        volumes[str(self.dirs.workspace)] = {"bind": WORKSPACE_MOUNT, "mode": "rw"}
        volumes[str(self.dirs.meta)] = {
            "bind": PGID_DIR_IN_CONTAINER,
            "mode": "rw",
        }
        return volumes

    def _create_container_sync(self) -> str:
        if self.client is None:  # pragma: no cover - 装配错误
            raise WorkspaceError("未注入 DockerClientProtocol，无法创建容器")
        image = (self.effective.image or "").strip()
        if not image:
            raise WorkspaceError("容器模板/覆盖配置缺少 image，拒绝创建容器")

        volumes = self.plan_volumes()
        env = self.container_env
        labels = {
            **MANAGED_BY_LABEL,
            "project_id": str(self.project_id or ""),
            "exp_id": self.exp_id,
        }
        self.last_volumes = volumes
        self.last_container_env = env
        self.last_labels = labels

        container_id = self.client.create_container(
            name=self.container_name(),
            image=image,
            command=list(KEEPALIVE_COMMAND),
            labels=labels,
            environment=env,
            volumes=volumes,
            working_dir=WORKSPACE_MOUNT,
            user=default_container_user(),
            init=True,
            shm_size=(self.effective.shm_size or None),
            mem_limit=(self.effective.mem_limit or None),
            gpu_ids=self.gpu_ids or list(self.effective.gpu_ids),
            detach=True,
            tty=False,
        )
        self.container_id = container_id
        # 工作区里的 HOME/.cache 需要先就位（容器内 user 非 root 时也要可写）
        for sub in (".home", ".cache"):
            (self.dirs.workspace / sub).mkdir(parents=True, exist_ok=True)
        self.client.start_container(container_id)
        logger.info(
            "已启动实验容器 exp_id=%s container=%s image=%s volumes=%d",
            self.exp_id,
            container_id,
            image,
            len(volumes),
        )
        return container_id

    async def create_session_container(self) -> str:
        """创建并启动会话容器（阻塞调用全部丢到线程池）。"""
        return await asyncio.to_thread(self._create_container_sync)

    # ------------------------------------------------------------------ 状态
    def _status_sync(self) -> str | None:
        if self.client is None or not self.container_id:
            return None
        return self.client.container_status(self.container_id)

    async def container_status(self) -> str | None:
        return await asyncio.to_thread(self._status_sync)

    async def is_running(self) -> bool:
        return (await self.container_status()) == "running"

    async def ensure_running(self) -> None:
        status = await self.container_status()
        if status != "running":
            raise WorkspaceError(
                f"实验会话容器未在运行（status={status!r}, container_id={self.container_id!r}）"
            )

    async def stop_container(self, *, timeout_sec: int = 10) -> None:
        if self.client is None or not self.container_id:
            return
        container_id = self.container_id
        await asyncio.to_thread(
            self.client.stop_container, container_id, timeout=int(timeout_sec)
        )
        logger.info("已停止实验容器 exp_id=%s container=%s", self.exp_id, container_id)

    async def remove_container(
        self, *, force: bool = True, remove_volumes: bool = False
    ) -> None:
        """删除容器；默认保留宿主机 ``workspace/`` 与 ``logs/``。"""
        if self.client is None or not self.container_id:
            return
        container_id = self.container_id
        await asyncio.to_thread(
            self.client.remove_container,
            container_id,
            force=force,
            volumes=remove_volumes,
        )
        logger.info("已删除实验容器 exp_id=%s container=%s", self.exp_id, container_id)
        self.container_id = None

    # ------------------------------------------------------------------ 命令
    def build_wrapped_command(
        self, task_id: str, cmd: str, shell_prefix: str | None = None
    ) -> list[str]:
        """生成带 PGID 落盘与 ``setsid`` 的包装命令。

        产物形如::

            ["bash", "-lc",
             "setsid bash -lc 'echo $$ > /workspace/.agent_meta/{task_id}.pgid; PREFIX && CMD'"]

        其中单引号按 ``'\\''`` 转义，``shell_prefix`` 与 ``cmd`` 的连接规则见
        :func:`join_shell_prefix`。
        """
        if not _TASK_ID_PATTERN.match(str(task_id or "")):
            raise WorkspaceError(f"非法的 task_id: {task_id!r}")
        prefix = self.effective.shell_prefix if shell_prefix is None else shell_prefix
        full_command = join_shell_prefix(cmd, prefix)
        inner = (
            f"echo $$ > {PGID_DIR_IN_CONTAINER}/{task_id}.pgid; {full_command}"
        )
        return ["bash", "-lc", f"setsid bash -lc '{escape_single_quotes(inner)}'"]

    def _exec_create_sync(
        self,
        command: Sequence[str],
        *,
        workdir: str | None,
        environment: Mapping[str, str] | None,
    ) -> str:
        if self.client is None or not self.container_id:  # pragma: no cover
            raise WorkspaceError("容器未就绪，无法 exec")
        return self.client.exec_create(
            self.container_id,
            list(command),
            workdir=workdir or self.default_workdir,
            environment=environment,
        )

    async def create_exec(
        self,
        task_id: str,
        cmd: str,
        *,
        cwd: str | None = None,
        shell_prefix: str | None = None,
        env_override: Mapping[str, str] | None = None,
    ) -> str:
        """创建一条流式 exec（返回 exec_id），命令体自带 PGID 落盘。"""
        argv = self.build_wrapped_command(task_id, cmd, shell_prefix)
        env = {str(k): str(v) for k, v in (env_override or {}).items()} or None
        return await asyncio.to_thread(
            self._exec_create_sync,
            argv,
            workdir=cwd or self.effective.default_cwd or DEFAULT_WORKDIR,
            environment=env,
        )

    def stream_exec(
        self, exec_id: str
    ) -> Iterator[tuple[bytes | None, bytes | None]]:
        """阻塞式取流（必须在后台线程里消费）。"""
        if self.client is None:  # pragma: no cover
            raise WorkspaceError("容器未就绪，无法取流")
        frames = self.client.exec_start(exec_id, stream=True, demux=True)
        if frames is None:  # pragma: no cover - 某些实现返回 None
            return iter(())
        return iter(frames)

    def inspect_exec(self, exec_id: str) -> Mapping[str, Any]:
        if self.client is None:  # pragma: no cover
            return {}
        return self.client.exec_inspect(exec_id) or {}

    def exec_exit_code(self, exec_id: str) -> int | None:
        info = self.inspect_exec(exec_id)
        try:
            code = info.get("ExitCode")
        except AttributeError:  # pragma: no cover - 非 Mapping
            return None
        if code is None:
            return None
        try:
            return int(code)
        except (TypeError, ValueError):  # pragma: no cover
            return None

    def _run_once_sync(
        self,
        command: Sequence[str],
        *,
        workdir: str | None = None,
        environment: Mapping[str, str] | None = None,
    ) -> tuple[int, bytes, bytes]:
        exec_id = self._exec_create_sync(
            command, workdir=workdir, environment=environment
        )
        out = bytearray()
        err = bytearray()
        for chunk_out, chunk_err in self.stream_exec(exec_id):
            if chunk_out:
                out.extend(chunk_out)
            if chunk_err:
                err.extend(chunk_err)
        code = self.exec_exit_code(exec_id)
        return (0 if code is None else code, bytes(out), bytes(err))

    async def run_command(
        self, cmd: str, *, cwd: str | None = None, timeout_sec: int | None = None
    ) -> CommandResult:
        """一次性非流式执行（内部/诊断用；业务流式命令请走 TaskManager）。"""
        started = time.monotonic()
        argv = ["bash", "-lc", cmd]
        try:
            code, out, err = await asyncio.wait_for(
                asyncio.to_thread(
                    self._run_once_sync,
                    argv,
                    workdir=cwd or self.default_workdir,
                    environment=None,
                ),
                timeout=timeout_sec,
            )
        except asyncio.TimeoutError as exc:
            raise WorkspaceError(f"命令执行超时（{timeout_sec}s）: {cmd}") from exc
        return CommandResult(
            command=cmd,
            exit_code=code,
            stdout=out.decode("utf-8", errors="replace"),
            stderr=err.decode("utf-8", errors="replace"),
            duration_ms=int((time.monotonic() - started) * 1000),
        )

    # ------------------------------------------------------------------ PGID
    def read_pgid(self, task_id: str) -> int | None:
        """从宿主机侧读取容器写入的 pgid（不存在或内容非法返回 ``None``）。"""
        path = self.pgid_path(task_id)
        try:
            text = path.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        try:
            value = int(text.splitlines()[0])
        except (ValueError, IndexError):
            return None
        return value if value > 0 else None

    async def wait_pgid(self, task_id: str, *, timeout_sec: float = 5.0) -> int | None:
        """轮询等待 pgid 落盘（容器内 ``echo $$`` 是异步发生的）。"""
        deadline = time.monotonic() + max(0.1, timeout_sec)

        def _poll() -> int | None:
            while time.monotonic() < deadline:
                value = self.read_pgid(task_id)
                if value is not None:
                    return value
                time.sleep(0.05)
            return None

        return await asyncio.to_thread(_poll)

    def _signal_sync(self, pgid: int, signal_name: str) -> int:
        argv = ["bash", "-lc", f"kill -s {signal_name} -{int(pgid)} 2>/dev/null"]
        code, _out, _err = self._run_once_sync(argv, workdir=self.default_workdir)
        return code

    def _pgid_alive_sync(self, pgid: int) -> bool:
        return self._signal_sync(pgid, "0") == 0

    async def kill_task_pgid(
        self,
        task_id: str,
        *,
        grace_sec: float = 5.0,
        pgid: int | None = None,
        poll_interval: float = 0.2,
    ) -> dict[str, Any]:
        """整组终止：``kill -TERM -$PGID`` → 超时后 ``kill -KILL -$PGID``。"""
        resolved = pgid if pgid is not None else await self.wait_pgid(task_id, timeout_sec=2.0)
        if resolved is None:
            return {
                "pgid": None,
                "terminated": False,
                "signal": None,
                "reason": "pgid_not_found",
            }
        if not await asyncio.to_thread(self._pgid_alive_sync, resolved):
            return {
                "pgid": resolved,
                "terminated": True,
                "signal": None,
                "reason": "already_exited",
            }
        await asyncio.to_thread(self._signal_sync, resolved, "TERM")
        deadline = time.monotonic() + max(0.0, grace_sec)
        while time.monotonic() < deadline:
            if not await asyncio.to_thread(self._pgid_alive_sync, resolved):
                return {
                    "pgid": resolved,
                    "terminated": True,
                    "signal": "TERM",
                    "reason": "terminated_by_sigterm",
                }
            await asyncio.sleep(max(0.01, poll_interval))
        await asyncio.to_thread(self._signal_sync, resolved, "KILL")
        still_alive = await asyncio.to_thread(self._pgid_alive_sync, resolved)
        return {
            "pgid": resolved,
            "terminated": not still_alive,
            "signal": "KILL",
            "reason": "terminated_by_sigkill" if not still_alive else "signal_failed",
        }

    # ------------------------------------------------------------------ 文件
    def _is_meta_path(self, rel_path: str) -> bool:
        return to_relative_path(rel_path).split("/")[0] == AGENT_META_SUBDIR

    @staticmethod
    def _is_outside_workspace(rel_path: str) -> bool:
        """``/workspace`` 之外的容器绝对路径 → 只能降级为只读 exec 读取。"""
        raw = (rel_path or "").strip().replace("\\", "/")
        if not looks_like_absolute(raw):
            return False
        return not (raw == WORKSPACE_MOUNT or raw.startswith(WORKSPACE_MOUNT + "/"))

    def _reject_meta(self, rel_path: str) -> None:
        if self._is_meta_path(rel_path):
            raise PathNotAllowedError(
                f"{AGENT_META_SUBDIR} 是 Agent 内部元数据目录，不通过文件工具暴露: {rel_path}"
            )

    def _read_container_file_sync(
        self, container_path: str, *, max_bytes: int = DEFAULT_CROSS_VOLUME_MAX_BYTES
    ) -> tuple[str, bool, int]:
        if "\x00" in container_path:
            raise PathNotAllowedError("路径包含 NUL 字节，拒绝访问")
        if not container_path.startswith("/"):
            raise PathNotAllowedError(f"容器路径必须是绝对路径: {container_path!r}")
        quota = max(1, int(max_bytes))
        argv = ["bash", "-lc", f"head -c {quota + 1} {shlex.quote(container_path)}"]
        code, out, err = self._run_once_sync(argv, workdir=self.default_workdir)
        if code != 0:
            message = err.decode("utf-8", errors="replace").strip() or "读取失败"
            raise WorkspaceError(f"跨卷只读读取失败（{container_path}）: {message}")
        if b"\x00" in out[:8192]:
            raise WorkspaceError(f"跨卷读取目标是二进制文件，拒绝: {container_path}")
        truncated = len(out) > quota
        return (out[:quota].decode("utf-8", errors="replace"), truncated, code)

    async def view_file(
        self, rel_path: str, start_line: int = 1, end_line: int = 200
    ) -> ViewFileResult:
        self._reject_meta(rel_path)
        if not self._is_outside_workspace(rel_path):
            return await asyncio.to_thread(self.engine.view_file, rel_path, start_line, end_line)
        # 跨卷降级：只读 docker exec
        text, byte_truncated, _code = await asyncio.to_thread(
            self._read_container_file_sync, rel_path
        )
        lines = text.splitlines()
        total = len(lines)
        start = max(1, int(start_line or 1))
        end = int(end_line or 200)
        if end < start:
            raise WorkspaceError(f"end_line({end}) 不能小于 start_line({start})")
        end = min(end, total)
        window = lines[start - 1 : end] if total and end >= start else []
        return ViewFileResult(
            path=rel_path,
            start_line=start,
            end_line=end if window else start - 1,
            total_lines=total,
            truncated=bool(byte_truncated or (total and end < total)),
            size_bytes=len(text.encode("utf-8")),
            content="\n".join(
                f"{number:>6}\t{line}" for number, line in enumerate(window, start=start)
            ),
        )

    async def apply_patch(
        self,
        rel_path: str,
        search_block: str,
        replace_block: str,
        *,
        create_if_missing: bool = False,
    ) -> ApplyPatchResult:
        self._reject_meta(rel_path)
        if self._is_outside_workspace(rel_path):
            raise PathNotAllowedError(
                f"只允许修改 {WORKSPACE_MOUNT} 内的文件（跨卷路径只读）: {rel_path}"
            )
        return await asyncio.to_thread(
            self.engine.apply_patch,
            rel_path,
            search_block,
            replace_block,
            create_if_missing=create_if_missing,
        )

    async def grep_search(
        self, pattern: str, rel_dir: str = ".", max_results: int = 50
    ) -> GrepResult:
        if self._is_outside_workspace(rel_dir):
            raise PathNotAllowedError(
                f"grep 只支持 {WORKSPACE_MOUNT} 内路径（跨卷路径只读且不可遍历）: {rel_dir}"
            )
        return await asyncio.to_thread(self.engine.grep_search, pattern, rel_dir, max_results)

    async def find_files(
        self, glob_pattern: str = "*", rel_dir: str = ".", max_results: int = 200
    ) -> FindResult:
        if self._is_outside_workspace(rel_dir):
            raise PathNotAllowedError(
                f"find 只支持 {WORKSPACE_MOUNT} 内路径: {rel_dir}"
            )
        return await asyncio.to_thread(self.engine.find_files, glob_pattern, rel_dir, max_results)

    async def rollback_to_commit(
        self, commit_sha: str, *, remove_untracked: bool = True
    ) -> RollbackResult:
        return await asyncio.to_thread(
            self.engine.rollback_to_commit, commit_sha, remove_untracked=remove_untracked
        )


__all__ = [
    "DEFAULT_CONTAINER_ENV",
    "DEFAULT_CROSS_VOLUME_MAX_BYTES",
    "DEFAULT_WORKDIR",
    "DockerClientProtocol",
    "DockerSdkClient",
    "ContainerExecAdapter",
    "EXPERIMENT_META_DIRNAME",
    "EXPERIMENT_WORKSPACE_DIRNAME",
    "KEEPALIVE_COMMAND",
    "MANAGED_BY_LABEL",
    "PGID_DIR_IN_CONTAINER",
    "default_container_user",
    "escape_single_quotes",
    "join_shell_prefix",
    "sanitize_container_name",
]
