"""方案A 容器适配器 + GPU 租约 + 会话 API 的单元测试（Fake Docker，无需 Daemon）。"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any, Sequence

import pytest

from backend.app.core.config_manager import (
    ContainerTemplate,
    EffectiveRunConfig,
    MountRule,
    MountRuleViolation,
)
from backend.app.runtime.gpu_lease import GpuConflictError, GpuInfo, GpuLeaseManager
from backend.app.workspace.base import PathNotAllowedError
from backend.app.workspace.container_exec import (
    DEFAULT_CONTAINER_ENV,
    KEEPALIVE_COMMAND,
    PGID_DIR_IN_CONTAINER,
    ContainerExecAdapter,
    DockerClientProtocol,
    DockerSdkClient,
    build_docker_client,
    default_container_user,
    escape_single_quotes,
    join_shell_prefix,
)
from backend.tests.conftest import authed_client
from backend.tests.fake_docker import FakeDockerClient

EXP_ID = "exp-0001"


# ---------------------------------------------------------------------------
# 夹具
# ---------------------------------------------------------------------------
@pytest.fixture()
def project_root(tmp_path: Path) -> Path:
    root = tmp_path / "projects" / "p1"
    root.mkdir(parents=True)
    return root


@pytest.fixture()
def dataset_dir(tmp_path: Path) -> Path:
    path = tmp_path / "datasets" / "imagenet"
    path.mkdir(parents=True)
    return path


@pytest.fixture()
def fake_client() -> FakeDockerClient:
    return FakeDockerClient()


def make_adapter(
    project_root: Path,
    fake_client: FakeDockerClient,
    *,
    effective: EffectiveRunConfig | None = None,
    whitelist: Sequence[str | Path] = (),
    container_id: str | None = None,
) -> ContainerExecAdapter:
    return ContainerExecAdapter(
        project_root=project_root,
        exp_id=EXP_ID,
        client=fake_client,
        effective=effective or EffectiveRunConfig(image="python:3.11"),
        mount_whitelist=whitelist,
        project_id="p1",
        session_id="session-1",
        container_id=container_id,
    )


# ---------------------------------------------------------------------------
# 三层挂载组装与白名单
# ---------------------------------------------------------------------------
def test_plan_volumes_builds_three_layers(
    project_root: Path, fake_client: FakeDockerClient, dataset_dir: Path, tmp_path: Path
) -> None:
    cache_dir = tmp_path / "cache" / "hf"
    cache_dir.mkdir(parents=True)
    effective = EffectiveRunConfig(
        image="python:3.11",
        mounts=[
            MountRule(
                host_path=dataset_dir, container_path="/data/imagenet", mode="rw", layer="dataset"
            ),
            MountRule(host_path=cache_dir, container_path="/cache/hf", mode="rw", layer="cache"),
        ],
    )
    adapter = make_adapter(
        project_root,
        fake_client,
        effective=effective,
        whitelist=[str(dataset_dir.parent), str(cache_dir.parent)],
    )
    volumes = adapter.plan_volumes()

    # 只读数据卷：即使模板写 rw 也强制 ro
    assert volumes[str(dataset_dir)] == {"bind": "/data/imagenet", "mode": "ro"}
    # 缓存卷保持 rw
    assert volumes[str(cache_dir)] == {"bind": "/cache/hf", "mode": "rw"}
    # 工作区卷 + Agent 元数据卷
    assert volumes[str(adapter.dirs.workspace)] == {"bind": "/workspace", "mode": "rw"}
    assert volumes[str(adapter.dirs.meta)] == {"bind": PGID_DIR_IN_CONTAINER, "mode": "rw"}
    assert len(volumes) == 4


def test_plan_volumes_rejects_mount_outside_whitelist(
    project_root: Path, fake_client: FakeDockerClient, dataset_dir: Path
) -> None:
    effective = EffectiveRunConfig(
        image="python:3.11",
        mounts=[
            MountRule(host_path=dataset_dir, container_path="/data", mode="ro", layer="dataset")
        ],
    )
    adapter = make_adapter(
        project_root, fake_client, effective=effective, whitelist=[str(project_root)]
    )
    with pytest.raises(MountRuleViolation) as excinfo:
        adapter.plan_volumes()
    assert "白名单" in str(excinfo.value)


def test_plan_volumes_rejects_mount_shadowing_workspace(
    project_root: Path, fake_client: FakeDockerClient, dataset_dir: Path
) -> None:
    effective = EffectiveRunConfig(
        image="python:3.11",
        mounts=[
            MountRule(host_path=dataset_dir, container_path="/workspace/data", mode="rw")
        ],
    )
    adapter = make_adapter(
        project_root, fake_client, effective=effective, whitelist=[str(dataset_dir.parent)]
    )
    with pytest.raises(MountRuleViolation):
        adapter.plan_volumes()


# ---------------------------------------------------------------------------
# 容器创建参数
# ---------------------------------------------------------------------------
async def test_create_container_injects_env_labels_and_keepalive(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    effective = EffectiveRunConfig(
        image="pytorch/pytorch:2.3.0-cuda12.1-cudnn8-runtime",
        env={"MY_VAR": "1"},
        secret_env={"HF_TOKEN": "hf-super-secret"},
        shm_size="8g",
        mem_limit="32g",
        gpu_ids=["0"],
    )
    adapter = make_adapter(project_root, fake_client, effective=effective)
    container_id = await adapter.create_session_container()

    record = fake_client.container_record(container_id)
    assert record["command"] == list(KEEPALIVE_COMMAND)
    assert record["init"] is True
    assert record["working_dir"] == "/workspace"
    assert record["tty"] is False
    assert record["shm_size"] == "8g"
    assert record["mem_limit"] == "32g"
    assert record["gpu_ids"] == ["0"]
    # 平台兼容：Windows 开发机不注入 user，POSIX 注入 uid:gid
    assert record["user"] == default_container_user()
    if os.name != "posix":
        assert record["user"] is None

    env = record["environment"]
    assert env["PYTHONUNBUFFERED"] == "1"
    assert env["HOME"] == "/workspace/.home"
    assert env["XDG_CACHE_HOME"] == "/workspace/.cache"
    assert env["TERM"] == "xterm-256color"
    assert env["MY_VAR"] == "1"
    assert env["HF_TOKEN"] == "hf-super-secret"
    assert DEFAULT_CONTAINER_ENV["HOME"] == "/workspace/.home"

    assert record["labels"]["managed_by"] == "exp-agent"
    assert record["labels"]["project_id"] == "p1"
    assert record["labels"]["exp_id"] == EXP_ID
    # 容器建好即启动，工作区 HOME/.cache 目录就位
    assert fake_client.started == [container_id]
    assert (adapter.dirs.workspace / ".home").is_dir()
    assert (adapter.dirs.workspace / ".cache").is_dir()


async def test_create_container_requires_image(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    adapter = make_adapter(project_root, fake_client, effective=EffectiveRunConfig())
    with pytest.raises(Exception) as excinfo:
        await adapter.create_session_container()
    assert "image" in str(excinfo.value)


async def test_container_lifecycle_stop_and_remove(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    adapter = make_adapter(project_root, fake_client)
    container_id = await adapter.create_session_container()
    assert await adapter.container_status() == "running"
    await adapter.ensure_running()

    await adapter.stop_container(timeout_sec=3)
    assert fake_client.stopped == [(container_id, 3)]
    assert await adapter.is_running() is False
    with pytest.raises(Exception):
        await adapter.ensure_running()

    await adapter.remove_container(force=True, remove_volumes=False)
    assert fake_client.removed == [(container_id, True, False)]
    assert adapter.container_id is None
    # 宿主机工作区默认保留
    assert adapter.dirs.workspace.is_dir()


# ---------------------------------------------------------------------------
# shell_prefix + setsid 命令拼装
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("cmd", "prefix", "expected"),
    [
        ("python train.py", "", "python train.py"),
        ("python train.py", None, "python train.py"),
        (
            "python train.py",
            "source /opt/conda/etc/profile.d/conda.sh && conda activate py310",
            "source /opt/conda/etc/profile.d/conda.sh && conda activate py310 && python train.py",
        ),
        ("ls", "cd /opt &&", "cd /opt && ls"),
        ("ls", "cd /opt ;", "cd /opt ; ls"),
        ("ls", "echo ready && ", "echo ready && ls"),
        ("", "conda activate py310", "conda activate py310"),
    ],
)
def test_join_shell_prefix(cmd: str, prefix: str | None, expected: str) -> None:
    assert join_shell_prefix(cmd, prefix) == expected


def test_build_wrapped_command_structure(project_root: Path) -> None:
    adapter = make_adapter(project_root, FakeDockerClient())
    argv = adapter.build_wrapped_command("task-1", "echo hi")
    assert argv[0] == "bash"
    assert argv[1] == "-lc"
    assert argv[2] == (
        "setsid bash -lc 'echo $$ > /workspace/.agent_meta/task-1.pgid; echo hi'"
    )

    with_prefix = adapter.build_wrapped_command(
        "task-2", "python x.py", "conda activate py310"
    )
    assert with_prefix[2] == (
        "setsid bash -lc 'echo $$ > /workspace/.agent_meta/task-2.pgid; "
        "conda activate py310 && python x.py'"
    )


def test_build_wrapped_command_escapes_single_quotes(project_root: Path) -> None:
    adapter = make_adapter(project_root, FakeDockerClient())
    argv = adapter.build_wrapped_command("task-3", "python -c 'print(1)'")
    inner = argv[2]
    assert inner.startswith("setsid bash -lc '")
    assert inner.endswith("'")
    # 内层单引号必须转义成 '\''，否则会提前闭合外层引号
    assert "'\\''" in inner

    with pytest.raises(Exception):
        adapter.build_wrapped_command("bad task id; rm -rf /", "echo hi")


def test_escape_single_quotes() -> None:
    assert escape_single_quotes("it's") == "it'\\''s"
    assert escape_single_quotes("plain") == "plain"


# ---------------------------------------------------------------------------
# 平台兼容 / 协议自检
# ---------------------------------------------------------------------------
def test_default_container_user_is_platform_aware() -> None:
    value = default_container_user()
    if os.name == "posix":
        assert value == f"{os.getuid()}:{os.getgid()}"
    else:
        assert value is None


def test_fake_client_satisfies_protocol(fake_client: FakeDockerClient) -> None:
    assert isinstance(fake_client, DockerClientProtocol)
    sdk = build_docker_client()
    assert isinstance(sdk, DockerSdkClient)


# ---------------------------------------------------------------------------
# 路径翻译与跨卷降级
# ---------------------------------------------------------------------------
async def test_workspace_paths_use_host_file_engine(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    adapter = make_adapter(project_root, fake_client)
    await adapter.create_session_container()

    created = await adapter.apply_patch(
        "/workspace/train.py", "", "print('hi')\n", create_if_missing=True
    )
    assert created.created is True
    assert (adapter.dirs.workspace / "train.py").exists()

    viewed = await adapter.view_file("/workspace/train.py")
    assert "print('hi')" in viewed.content
    # 纯宿主机操作，不产生任何 docker exec
    assert fake_client.execs == []


async def test_cross_volume_read_is_readonly(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    adapter = make_adapter(project_root, fake_client)
    await adapter.create_session_container()
    container_path = "/opt/conda/lib/python3.11/site-packages/x.py"
    fake_client.files[container_path] = b"print('inside conda')\n"
    length = len(fake_client.files[container_path])

    viewed = await adapter.view_file(container_path)
    assert "inside conda" in viewed.content
    assert viewed.path.startswith("/opt/conda/")
    assert viewed.size_bytes == length
    exec_record = fake_client.last_exec()
    assert "head -c" in " ".join(exec_record["command"])

    # 跨卷只读：禁止写入/搜索
    with pytest.raises(PathNotAllowedError):
        await adapter.apply_patch("/opt/conda/x.py", "a", "b")
    with pytest.raises(PathNotAllowedError):
        await adapter.grep_search("x", "/opt/conda")
    with pytest.raises(PathNotAllowedError):
        await adapter.find_files("*", "/opt/conda")


async def test_agent_meta_is_not_exposed(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    adapter = make_adapter(project_root, fake_client)
    with pytest.raises(PathNotAllowedError):
        await adapter.view_file("/workspace/.agent_meta/session.pgid")


# ---------------------------------------------------------------------------
# pgid 文件与整组终止
# ---------------------------------------------------------------------------
async def test_kill_task_pgid_flow(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    adapter = make_adapter(project_root, fake_client)
    await adapter.create_session_container()
    pgid_file = adapter.pgid_path("task-9")
    pgid_file.write_text("4242\n", encoding="utf-8")
    assert adapter.read_pgid("task-9") == 4242

    # 进程组已不存在 → 直接判定 terminated
    outcome = await adapter.kill_task_pgid("task-9", grace_sec=0.2)
    assert outcome["pgid"] == 4242
    assert outcome["terminated"] is True
    assert outcome["reason"] == "already_exited"
    assert fake_client.signals == ["0"]


async def test_kill_task_pgid_escalates_to_sigkill(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    adapter = make_adapter(project_root, fake_client)
    await adapter.create_session_container()
    adapter.pgid_path("task-10").write_text("5150\n", encoding="utf-8")
    fake_client.pgid_alive_exit = 0  # 永远「还活着」→ 必然升级到 KILL

    outcome = await adapter.kill_task_pgid("task-10", grace_sec=0.15, poll_interval=0.02)
    assert "TERM" in fake_client.signals
    assert "KILL" in fake_client.signals
    assert outcome["pgid"] == 5150
    assert outcome["signal"] == "KILL"
    assert outcome["terminated"] is True


async def test_kill_task_without_pgid_file(
    project_root: Path, fake_client: FakeDockerClient
) -> None:
    adapter = make_adapter(project_root, fake_client)
    await adapter.create_session_container()
    outcome = await adapter.kill_task_pgid("task-missing", grace_sec=0.1)
    assert outcome["pgid"] is None
    assert outcome["terminated"] is False
    assert outcome["reason"] == "pgid_not_found"


# ---------------------------------------------------------------------------
# GPU 租约
# ---------------------------------------------------------------------------
def test_gpu_lease_conflict_and_release() -> None:
    manager = GpuLeaseManager(probe=lambda: [GpuInfo("0"), GpuInfo("1")])
    lease = manager.acquire_gpus("session-a", ["0"])
    assert lease.gpu_ids == ["0"]
    assert manager.holder("0") == "session-a"

    with pytest.raises(GpuConflictError) as excinfo:
        manager.acquire_gpus("session-b", ["0", "1"])
    assert "GPU 0" in str(excinfo.value)
    assert excinfo.value.conflicts == {"0": "session-a"}
    # 冲突时不会登记 session-b 的任何卡
    assert manager.holder("1") is None

    released = manager.release_gpus("session-a")
    assert released == ["0"]
    assert manager.holder("0") is None
    assert manager.acquire_gpus("session-b", ["0"]).gpu_ids == ["0"]


def test_gpu_lease_normalizes_all_and_csv() -> None:
    manager = GpuLeaseManager(probe=lambda: [GpuInfo("0"), GpuInfo("1")])
    assert manager.normalize(["all"]) == ["0", "1"]
    assert manager.normalize(["0,1", "1"]) == ["0", "1"]
    assert manager.normalize(None) == []
    # 无 nvidia-smi 时 "all" 退化成单个 token，仍然可占卡互斥
    blind = GpuLeaseManager(probe=lambda: [])
    assert blind.normalize(["all"]) == ["all"]


def test_gpu_lease_snapshot_without_nvidia_smi() -> None:
    manager = GpuLeaseManager(probe=lambda: [])
    manager.acquire_gpus("s1", ["0"])
    snapshot = manager.snapshot()
    assert snapshot["owners"] == {"0": "s1"}
    assert snapshot["device_count"] == 0
    assert snapshot["devices"] == []


# ---------------------------------------------------------------------------
# 会话 API（Fake Docker 注入）
# ---------------------------------------------------------------------------
async def test_session_api_creates_container_and_runs_command(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    hub = app_bundle.app.state.runtime
    hub.set_docker_client(fake)

    manager = app_bundle.manager
    manager.save_templates(
        [ContainerTemplate(name="py311", image="python:3.11", timeout_sec=120)]
    )

    client = await authed_client(app_bundle)
    async with client:
        project_response = await client.post(
            "/api/v1/projects", json={"name": "容器实验项目", "description": ""}
        )
        assert project_response.status_code == 201, project_response.text
        project_id = project_response.json()["id"]

        create_response = await client.post(
            f"/api/v1/projects/{project_id}/sessions",
            json={"template": "py311", "gpu_ids": []},
        )
        assert create_response.status_code == 201, create_response.text
        session = create_response.json()
        session_id = session["id"]
        assert session["status"] == "running"
        assert session["container_id"] == "fake-container-1"
        # workspace 是目录布局字典（exp_id / root / workspace / logs / meta）
        layout = session["workspace"]
        assert layout["exp_id"] == session_id
        assert Path(layout["workspace"]).name == "workspace"

        detail = await client.get(f"/api/v1/sessions/{session_id}")
        assert detail.status_code == 200
        assert detail.json()["effective_config"]["image"] == "python:3.11"

        # 文件工具：写入 + 读取
        patch = await client.post(
            f"/api/v1/sessions/{session_id}/files/patch",
            json={
                "rel_path": "src/hello.py",
                "search_block": "",
                "replace_block": "print('hello')\n",
                "create_if_missing": True,
            },
        )
        assert patch.status_code == 200, patch.text
        assert patch.json()["created"] is True

        view = await client.post(
            f"/api/v1/sessions/{session_id}/files/view",
            json={"rel_path": "src/hello.py"},
        )
        assert view.status_code == 200
        assert "print('hello')" in view.json()["content"]

        find = await client.post(
            f"/api/v1/sessions/{session_id}/files/find",
            json={"glob_pattern": "*.py"},
        )
        assert [entry["path"] for entry in find.json()["entries"]] == ["src/hello.py"]

        # 执行命令：Fake 立即返回输出
        fake.plan_stream(stdout_chunks=[b"hello from container\n"])
        exec_response = await client.post(
            f"/api/v1/sessions/{session_id}/exec",
            json={"cmd": "echo hello from container", "wait_ms": 5000},
        )
        assert exec_response.status_code == 200, exec_response.text
        task = exec_response.json()
        assert task["status"] == "succeeded"
        assert task["exit_code"] == 0
        assert "hello from container" in task["tail"]

        task_id = task["task_id"]
        logs = await client.get(f"/api/v1/tasks/{task_id}/logs?offset=0")
        assert logs.status_code == 200
        assert "hello from container" in logs.json()["data"]

        wait = await client.post(f"/api/v1/tasks/{task_id}/wait", json={"max_wait_sec": 1})
        assert wait.status_code == 200
        assert wait.json()["woke_reason"] == "completed"

        # 调研区禁止 Shell → 403
        blocked = await client.post(
            f"/api/v1/projects/{project_id}/research/exec", json={"cmd": "ls"}
        )
        assert blocked.status_code == 403
        assert "not allow arbitrary shell execution" in blocked.text

        stop = await client.post(f"/api/v1/sessions/{session_id}/stop", json={})
        assert stop.status_code == 200
        assert stop.json()["status"] == "stopped"
        assert fake.stopped


async def test_session_api_gpu_conflict_returns_409(app_bundle: Any) -> None:
    fake = FakeDockerClient()
    hub = app_bundle.app.state.runtime
    hub.set_docker_client(fake)
    app_bundle.manager.save_templates(
        [ContainerTemplate(name="gpu", image="python:3.11", gpu_ids=["0"])]
    )
    hub.gpu_lease.acquire_gpus("other-session", ["0"])

    client = await authed_client(app_bundle)
    async with client:
        project_id = (
            await client.post("/api/v1/projects", json={"name": "显存项目"})
        ).json()["id"]
        response = await client.post(
            f"/api/v1/projects/{project_id}/sessions", json={"template": "gpu"}
        )
        assert response.status_code == 409
        assert "GPU 占用冲突" in response.text
        assert fake.created == []


# ---------------------------------------------------------------------------
# 真实 Docker 端到端（默认 `-m "not docker"` 跳过，Linux 服务器上 `pytest -m docker`）
# ---------------------------------------------------------------------------
DOCKER_TEST_IMAGE = "python:3.11-slim"


def _require_docker_client() -> Any:
    client = build_docker_client()
    if not client.ping():
        pytest.skip("Docker daemon 不可用，跳过真实容器集成测试")
    return client


@pytest.mark.docker
async def test_real_docker_container_exec_roundtrip(tmp_path: Path) -> None:
    client = _require_docker_client()
    project_root = tmp_path / "projects" / "p1"
    project_root.mkdir(parents=True)
    adapter = ContainerExecAdapter(
        project_root=project_root,
        exp_id="exp-docker-e2e",
        client=client,
        effective=EffectiveRunConfig(image=DOCKER_TEST_IMAGE),
        mount_whitelist=[str(project_root)],
        project_id="p-docker",
        session_id="s-docker",
    )
    await adapter.create_session_container()
    try:
        assert await adapter.container_status() == "running"
        exec_id = await adapter.create_exec("task-docker-1", "echo hello-real && pwd")
        frames = await asyncio.to_thread(lambda: list(adapter.stream_exec(exec_id)))
        stdout = b"".join(chunk for chunk, _ in frames if chunk)
        assert b"hello-real" in stdout
        assert b"/workspace" in stdout
        pgid = await adapter.wait_pgid("task-docker-1", timeout_sec=10)
        assert pgid, "容器内应写入 pgid 文件"
        # 宿主机侧能直接看到容器写入工作区的文件
        await adapter.apply_patch("hello.txt", "", "from-host\n", create_if_missing=True)
        code, out, _err = await asyncio.to_thread(
            adapter._run_once_sync, ["bash", "-lc", "cat /workspace/hello.txt"]  # noqa: SLF001
        )
        assert code == 0
        assert b"from-host" in out
    finally:
        await adapter.stop_container(timeout_sec=5)
        await adapter.remove_container(force=True, remove_volumes=False)


@pytest.mark.docker
async def test_real_docker_kill_process_group(tmp_path: Path) -> None:
    client = _require_docker_client()
    project_root = tmp_path / "projects" / "p2"
    project_root.mkdir(parents=True)
    adapter = ContainerExecAdapter(
        project_root=project_root,
        exp_id="exp-docker-kill",
        client=client,
        effective=EffectiveRunConfig(image=DOCKER_TEST_IMAGE),
        mount_whitelist=[str(project_root)],
        project_id="p-docker",
        session_id="s-docker-kill",
    )
    await adapter.create_session_container()
    try:
        exec_id = await adapter.create_exec("task-docker-2", "sleep 300")
        # docker exec 只有被 exec_start 消费才真正开跑，先在后台线程里取流
        consumer = asyncio.create_task(
            asyncio.to_thread(lambda: list(adapter.stream_exec(exec_id)))
        )
        pgid = await adapter.wait_pgid("task-docker-2", timeout_sec=10)
        assert pgid
        outcome = await adapter.kill_task_pgid("task-docker-2", grace_sec=5.0)
        assert outcome["pgid"] == pgid
        assert outcome["terminated"] is True
        assert outcome["signal"] in {"TERM", "KILL", None}
        # 进程组被整组终止后，取流的线程应当自然结束
        await asyncio.wait_for(consumer, timeout=30)
        # 进程组已被整组终止：再探测应当是「不存在」
        alive = await asyncio.to_thread(adapter._pgid_alive_sync, pgid)  # noqa: SLF001
        assert alive is False
        # 被信号杀死的进程组，docker 报告的 ExitCode 依 libc/docker 版本而异
        # （可能是 143/137/0/None）；业务语义上的「killed」由 TaskManager 的
        # kill_requested 标记决定，这里只要求拿到一个确定的结果。
        code = adapter.exec_exit_code(exec_id)
        assert code is None or isinstance(code, int)
    finally:
        await adapter.stop_container(timeout_sec=5)
        await adapter.remove_container(force=True, remove_volumes=False)
