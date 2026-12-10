"""测试用 Fake Docker 客户端（实现 ``DockerClientProtocol``，无需真实 Daemon）。

只模拟方案A 真正用到的那部分语义：

* 容器状态机 ``created → running → exited``；
* ``exec_create/exec_start/exec_inspect`` 三段式，外加「流被阻塞直到 release」的能力，
  用来构造「同步等待超时转后台」「进程组终止」「日志续传」等场景；
* ``kill -s 0/TERM/KILL -$PGID`` 三类探测/信号命令的退出码，让 PGID 终止流程无需真容器。
"""

from __future__ import annotations

import re
import threading
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping, Sequence
#: ``kill -s 0 -$PGID`` 的默认退出码：1 = 进程组已不存在（视为已退出）
DEFAULT_PGID_ALIVE_EXIT = 1


@dataclass
class StreamPlan:
    """一条 exec 的输出剧本。"""

    stdout_chunks: list[bytes] = field(default_factory=list)
    stderr_chunks: list[bytes] = field(default_factory=list)
    late_chunks: list[bytes] = field(default_factory=list)
    """阻塞解除后才会推送的尾部输出（用来模拟长跑命令）。"""
    exit_code: int = 0
    block: bool = False
    """``True`` 时流会挂起直到 :meth:`FakeDockerClient.release_streams`。"""


class FakeDockerClient:
    """满足 :class:`~backend.app.workspace.container_exec.DockerClientProtocol` 的假实现。"""

    def __init__(self) -> None:
        self.created: list[dict[str, Any]] = []
        self.started: list[str] = []
        self.stopped: list[tuple[str, int]] = []
        self.removed: list[tuple[str, bool, bool]] = []
        self.containers: dict[str, str] = {}
        self.execs: list[dict[str, Any]] = []
        self.signals: list[str] = []
        self.ping_result = True
        self.pgid_alive_exit = DEFAULT_PGID_ALIVE_EXIT
        #: 容器内「只读文件」内容（跨卷 head -c 读取时返回它）
        self.files: dict[str, bytes] = {}
        self._frames: dict[str, list[tuple[bytes | None, bytes | None]]] = {}
        self._late: dict[str, list[tuple[bytes | None, bytes | None]]] = {}
        self._exit: dict[str, int] = {}
        self._gates: dict[str, threading.Event] = {}
        self._plans: list[StreamPlan] = []
        self._counter = 0
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ 协议
    def ping(self) -> bool:
        return self.ping_result

    def create_container(self, **kwargs: Any) -> str:
        with self._lock:
            self._counter += 1
            container_id = f"fake-container-{self._counter}"
            self.created.append({"id": container_id, **kwargs})
            self.containers[container_id] = "created"
            return container_id

    def start_container(self, container_id: str) -> None:
        self.containers[container_id] = "running"
        self.started.append(container_id)

    def stop_container(self, container_id: str, *, timeout: int = 10) -> None:
        self.containers[container_id] = "exited"
        self.stopped.append((container_id, timeout))
        self.release_streams()

    def remove_container(
        self, container_id: str, *, force: bool = False, volumes: bool = False
    ) -> None:
        self.containers.pop(container_id, None)
        self.removed.append((container_id, force, volumes))
        self.release_streams()

    def container_status(self, container_id: str) -> str | None:
        return self.containers.get(container_id)

    def exec_create(
        self,
        container_id: str,
        command: Sequence[str],
        *,
        workdir: str | None = None,
        environment: Mapping[str, str] | None = None,
    ) -> str:
        with self._lock:
            self._counter += 1
            exec_id = f"fake-exec-{self._counter}"
            argv = list(command)
            joined = " ".join(argv)
            self.execs.append(
                {
                    "id": exec_id,
                    "container": container_id,
                    "command": argv,
                    "workdir": workdir,
                    "environment": dict(environment or {}),
                }
            )
            self._frames.setdefault(exec_id, [])
            if "kill -s 0 -" in joined:
                self.signals.append("0")
                self._exit[exec_id] = self.pgid_alive_exit
            elif "kill -s TERM -" in joined:
                self.signals.append("TERM")
                self._exit[exec_id] = 0
                self.release_streams()
            elif "kill -s KILL -" in joined:
                self.signals.append("KILL")
                self._exit[exec_id] = 0
                # KILL 之后进程组必然消失：后续 kill -s 0 探测一律报告已退出
                self.pgid_alive_exit = 1
                self.release_streams()
            elif "head -c" in joined:
                # 跨卷只读读取：head -c N '$PATH' → 返回预置的容器内文件内容
                self._frames[exec_id] = [(self._head_output(joined), None)]
                self._exit[exec_id] = 0
            elif "setsid" in joined and self._plans:
                plan = self._plans.pop(0)
                self._frames[exec_id] = [(chunk, None) for chunk in plan.stdout_chunks]
                self._frames[exec_id].extend((None, chunk) for chunk in plan.stderr_chunks)
                self._exit[exec_id] = plan.exit_code
                if plan.block:
                    gate = threading.Event()
                    self._gates[exec_id] = gate
                    self._late[exec_id] = [(chunk, None) for chunk in plan.late_chunks]
            else:
                self._exit[exec_id] = 0
            return exec_id

    def exec_start(
        self, exec_id: str, *, stream: bool = True, demux: bool = True
    ) -> Iterable[tuple[bytes | None, bytes | None]]:
        frames = list(self._frames.get(exec_id, []))
        late = list(self._late.get(exec_id, []))
        gate = self._gates.get(exec_id)

        def generator() -> Iterable[tuple[bytes | None, bytes | None]]:
            for frame in frames:
                yield frame
            if gate is not None:
                gate.wait(timeout=30)
                for frame in late:
                    yield frame

        return generator()

    def exec_inspect(self, exec_id: str) -> Mapping[str, Any]:
        return {"ExitCode": self._exit.get(exec_id, 0), "Running": False}

    def _head_output(self, command: str) -> bytes:
        """解析 ``head -c N 'path'`` 并从 :attr:`files` 取内容（模拟跨卷只读读取）。"""
        match = re.search(r"head -c (\d+) (.+)$", command)
        if match is None:
            return b""
        quota = int(match.group(1))
        path = match.group(2).strip().strip("'\"")
        return (self.files.get(path, b""))[:quota]

    # ------------------------------------------------------------------ 测试辅助
    def plan_stream(
        self,
        *,
        stdout_chunks: Iterable[bytes] = (),
        stderr_chunks: Iterable[bytes] = (),
        late_chunks: Iterable[bytes] = (),
        exit_code: int = 0,
        block: bool = False,
    ) -> StreamPlan:
        """预置下一条任务 exec 的输出剧本（先进先出）。"""
        plan = StreamPlan(
            stdout_chunks=list(stdout_chunks),
            stderr_chunks=list(stderr_chunks),
            late_chunks=list(late_chunks),
            exit_code=exit_code,
            block=block,
        )
        self._plans.append(plan)
        return plan

    def release_streams(self) -> None:
        """解除所有被阻塞的流（模拟进程被终止/命令跑完）。"""
        for gate in list(self._gates.values()):
            gate.set()

    @property
    def pending_plans(self) -> int:
        return len(self._plans)

    def task_execs(self) -> list[dict[str, Any]]:
        """返回所有带 ``setsid`` 的任务 exec（排除 kill/head 之类的内部 exec）。"""
        return [record for record in self.execs if "setsid" in " ".join(record["command"])]

    def last_exec(self) -> dict[str, Any]:
        return self.execs[-1]

    def container_record(self, container_id: str) -> dict[str, Any]:
        for record in self.created:
            if record["id"] == container_id:
                return record
        raise KeyError(container_id)


__all__ = ["DEFAULT_PGID_ALIVE_EXIT", "FakeDockerClient", "StreamPlan"]
