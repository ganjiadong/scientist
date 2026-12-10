"""模块 B 测试：三层合并、Fernet 加密落盘、脱敏视图、防覆盖、CLI 初始化。"""

from __future__ import annotations

import json
import os
import shutil
import stat
from pathlib import Path

import pytest

from backend.app.cli import CliError, init_config
from backend.app.core.config_manager import (
    ConfigError,
    ConfigManager,
    ContainerTemplate,
    LLMProfile,
    MountRule,
    MountRuleViolation,
    ServerConfig,
    load_profile_seed,
    load_server_config,
    resolve_effective_config,
    validate_mount_rule,
)
from backend.app.core.redactor import REDACTED_PLACEHOLDER
from backend.app.core.security import verify_password

from .conftest import AppBundle, authed_client

REPO_CONFIGS = Path(__file__).resolve().parents[2] / "configs"


# ---------------------------------------------------------------------------
# 三层配置合并
# ---------------------------------------------------------------------------
def test_three_layer_merge_precedence_and_deep_dict_merge() -> None:
    global_cfg = ContainerTemplate(
        name="global",
        image="base:1",
        shm_size="8g",
        timeout_sec=100,
        default_cwd="/global",
        env={"A": "global", "B": "global", "ONLY_GLOBAL": "1"},
        mounts=[
            MountRule(host_path="/data/a", container_path="/a", mode="ro", layer="dataset"),
            MountRule(host_path="/data/b", container_path="/b", mode="ro", layer="cache"),
        ],
    )
    template_cfg = ContainerTemplate(
        name="tpl",
        image="tpl:2",
        timeout_sec=200,
        env={"B": "template", "C": "template"},
        secret_env={"WANDB_API_KEY": "wandb-value-1", "HF_TOKEN": "hf-value-2"},
        mounts=[
            MountRule(host_path="/data/b2", container_path="/b", mode="rw", layer="cache"),
            MountRule(host_path="/data/c", container_path="/c", mode="ro", layer="dataset"),
        ],
    )
    run_override = {
        "image": "run:3",
        "gpu_ids": ["1"],
        "env": {"C": "run", "D": "run"},
        "secret_env": {"HF_TOKEN": "hf-value-3"},
        "mounts": [{"host_path": "/data/c2", "container_path": "/c", "mode": "rw", "layer": "dataset"}],
        "llm": {"model": "gpt-x", "api_key": "run-api-key"},
    }
    llm_base = LLMProfile(
        name="base",
        provider="openai",
        base_url="https://api.base",
        api_key="base-api-key",
        model="base-model",
        timeout_sec=30,
    )

    effective = resolve_effective_config(
        global_cfg, template_cfg, run_override, llm_profile=llm_base
    )

    # 标量：run > template > global
    assert effective.image == "run:3"
    assert effective.timeout_sec == 200
    assert effective.shm_size == "8g"
    assert effective.default_cwd == "/global"
    assert effective.gpu_ids == ["1"]

    # env / secret_env 逐键深度合并
    assert effective.env == {
        "A": "global",
        "B": "template",
        "ONLY_GLOBAL": "1",
        "C": "run",
        "D": "run",
    }
    assert effective.secret_env == {"WANDB_API_KEY": "wandb-value-1", "HF_TOKEN": "hf-value-3"}

    # mounts 按 container_path 去重覆盖，顺序按首次出现
    by_path = {mount.container_path: mount for mount in effective.mounts}
    assert list(by_path) == ["/a", "/b", "/c"]
    assert by_path["/b"].host_path == Path("/data/b2")
    assert by_path["/b"].mode == "rw"
    assert by_path["/c"].host_path == Path("/data/c2")

    # LLM profile 标量覆盖
    assert effective.llm is not None
    assert effective.llm.model == "gpt-x"
    assert effective.llm.api_key == "run-api-key"
    assert effective.llm.base_url == "https://api.base"
    assert effective.llm.provider == "openai"


def test_merge_ignores_none_and_unset_fields() -> None:
    effective = resolve_effective_config(
        {"image": "base:1", "mem_limit": None}, {"timeout_sec": 42}, None
    )
    assert effective.image == "base:1"
    assert effective.timeout_sec == 42
    assert effective.mem_limit is None
    assert effective.shm_size == "16g"  # 默认值未被覆盖


def test_resolve_without_llm_returns_none() -> None:
    effective = resolve_effective_config()
    assert effective.llm is None
    assert effective.mounts == []
    assert effective.env == {}


# ---------------------------------------------------------------------------
# 加密落盘 + 脱敏视图
# ---------------------------------------------------------------------------
def test_secrets_are_encrypted_at_rest_and_masked_in_views(
    config_manager: ConfigManager, settings
) -> None:
    api_key = "sk-live-1234567890abcdef"
    proxy = "http://proxyuser:proxypass@127.0.0.1:7890"
    wandb = "wandb-secret-value"

    config_manager.save_llm_profiles(
        [
            LLMProfile(
                name="prod",
                provider="openai",
                base_url="https://api.openai.com/v1",
                model="gpt-4o",
                api_key=api_key,
                http_proxy=proxy,
            )
        ]
    )
    config_manager.save_templates(
        [ContainerTemplate(name="t1", image="img:1", secret_env={"WANDB_API_KEY": wandb})]
    )

    llm_text = (settings.config_store_dir / "llm_profiles.json").read_text(encoding="utf-8")
    tmpl_text = (settings.config_store_dir / "templates.json").read_text(encoding="utf-8")
    assert api_key not in llm_text
    assert "enc:v1:" in llm_text
    assert wandb not in tmpl_text
    assert "enc:v1:" in tmpl_text

    # 主密钥存在且权限收紧
    assert settings.master_key_path.exists()
    if os.name == "posix":
        assert stat.S_IMODE(settings.master_key_path.stat().st_mode) == 0o600

    # 解密后可读回明文
    stored = config_manager.get_llm_profile("prod")
    assert stored is not None
    assert stored.api_key == api_key
    assert stored.http_proxy == proxy
    template = config_manager.get_template("t1")
    assert template is not None
    assert template.secret_env["WANDB_API_KEY"] == wandb

    # 视图脱敏：api_key 只留末 4 位，代理 URL 凭据被掩码
    view = config_manager.list_llm_profiles_view()[0]
    assert view["api_key"].startswith(REDACTED_PLACEHOLDER)
    assert view["api_key"].endswith(api_key[-4:])
    assert api_key not in view["api_key"]
    assert view["http_proxy"] == f"http://{REDACTED_PLACEHOLDER}@127.0.0.1:7890"
    template_view = config_manager.list_templates_view()[0]
    assert template_view["secret_env"]["WANDB_API_KEY"].startswith(REDACTED_PLACEHOLDER)


def test_redacted_placeholder_does_not_overwrite_stored_secret(
    config_manager: ConfigManager,
) -> None:
    original_key = "sk-original-abcdef123456"
    original_proxy = "http://u:origpass@10.0.0.1:8080"
    config_manager.save_llm_profiles(
        [LLMProfile(name="prod", model="m1", api_key=original_key, http_proxy=original_proxy)]
    )

    view = config_manager.list_llm_profiles_view()[0]
    view["model"] = "m2"
    view["timeout_sec"] = 120
    assert view["api_key"].startswith(REDACTED_PLACEHOLDER)

    config_manager.upsert_llm_profiles([view])

    reloaded = config_manager.get_llm_profile("prod")
    assert reloaded is not None
    assert reloaded.model == "m2"
    assert reloaded.timeout_sec == 120
    assert reloaded.api_key == original_key, "脱敏占位符绝不能覆盖原密钥"
    assert reloaded.http_proxy == original_proxy, "脱敏代理 URL 也不能覆盖原值"

    raw = (config_manager.config_store_dir / "llm_profiles.json").read_text(encoding="utf-8")
    assert original_key not in raw
    assert json.loads(raw)["items"][0]["api_key"].startswith("enc:v1:")


def test_template_secret_env_placeholder_is_preserved(config_manager: ConfigManager) -> None:
    config_manager.save_templates(
        [
            ContainerTemplate(
                name="gpu",
                image="pytorch:2.3",
                env={"MODE": "train"},
                secret_env={"WANDB_API_KEY": "wandb-original-1", "HF_TOKEN": "hf-original-2"},
            )
        ]
    )
    view = config_manager.list_templates_view()[0]
    view["env"] = {"MODE": "eval"}
    view["secret_env"]["WANDB_API_KEY"] = REDACTED_PLACEHOLDER  # 前端原样回传

    config_manager.upsert_templates([view])

    stored = config_manager.get_template("gpu")
    assert stored is not None
    assert stored.env == {"MODE": "eval"}
    assert stored.secret_env["WANDB_API_KEY"] == "wandb-original-1"
    assert stored.secret_env["HF_TOKEN"] == "hf-original-2"


def test_delete_profile_and_template(config_manager: ConfigManager) -> None:
    config_manager.save_llm_profiles([LLMProfile(name="a"), LLMProfile(name="b")])
    assert config_manager.delete_llm_profile("a") is True
    assert config_manager.delete_llm_profile("a") is False
    assert [profile.name for profile in config_manager.load_llm_profiles()] == ["b"]

    config_manager.save_templates([ContainerTemplate(name="t", image="i:1")])
    assert config_manager.delete_template("t") is True
    assert config_manager.delete_template("t") is False


def test_duplicate_names_are_rejected(config_manager: ConfigManager) -> None:
    with pytest.raises(ValueError):
        config_manager.upsert_llm_profiles([LLMProfile(name="dup"), LLMProfile(name="dup")])
    with pytest.raises(ValueError):
        config_manager.upsert_templates(
            [ContainerTemplate(name="dup", image="i:1"), ContainerTemplate(name="dup", image="i:2")]
        )


# ---------------------------------------------------------------------------
# 配置 API（真实 HTTP）
# ---------------------------------------------------------------------------
async def test_config_api_requires_auth_and_round_trips_redacted_view(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as anonymous:
        assert (await anonymous.get("/api/v1/config/llm-profiles")).status_code == 401
        assert (await anonymous.get("/api/v1/config/templates")).status_code == 401

    api_key = "sk-api-1234567890"
    async with await authed_client(app_bundle) as client:
        put = await client.put(
            "/api/v1/config/llm-profiles",
            json={
                "items": [
                    {
                        "name": "api-profile",
                        "provider": "openai",
                        "base_url": "https://api.openai.com/v1",
                        "model": "gpt-4o",
                        "api_key": api_key,
                        "http_proxy": "http://u:p4ssw0rd@127.0.0.1:7890",
                        "timeout_sec": 30,
                        "extra_params": {"temperature": 0},
                    }
                ]
            },
        )
        assert put.status_code == 200, put.text
        body = put.json()
        assert body["count"] == 1
        item = body["items"][0]
        assert item["api_key"].startswith(REDACTED_PLACEHOLDER)
        assert api_key not in item["api_key"]
        assert item["http_proxy"] == f"http://{REDACTED_PLACEHOLDER}@127.0.0.1:7890"

        # 回传脱敏视图 + 修改非密钥字段
        item["model"] = "gpt-4o-mini"
        put2 = await client.put("/api/v1/config/llm-profiles", json={"items": [item]})
        assert put2.status_code == 200
        assert put2.json()["items"][0]["model"] == "gpt-4o-mini"

        listed = await client.get("/api/v1/config/llm-profiles")
        assert listed.json()["count"] == 1
        assert listed.json()["items"][0]["model"] == "gpt-4o-mini"

        stored = app_bundle.manager.get_llm_profile("api-profile")
        assert stored is not None
        assert stored.api_key == api_key
        assert stored.http_proxy == "http://u:p4ssw0rd@127.0.0.1:7890"

        deleted = await client.delete("/api/v1/config/llm-profiles", params={"name": "api-profile"})
        assert deleted.status_code == 200
        assert (await client.get("/api/v1/config/llm-profiles")).json()["count"] == 0
        assert (
            await client.delete("/api/v1/config/llm-profiles", params={"name": "api-profile"})
        ).status_code == 404


async def test_template_api_round_trip(app_bundle: AppBundle) -> None:
    template_payload = {
        "items": [
            {
                "name": "pytorch",
                "image": "pytorch/pytorch:2.3.0-cuda12.1",
                "gpu_ids": ["0", "1"],
                "shm_size": "16g",
                "mem_limit": "64g",
                "timeout_sec": 7200,
                "shell_prefix": "source /opt/conda/etc/profile.d/conda.sh && conda activate py310 && ",
                "default_cwd": "/workspace",
                "mounts": [
                    {
                        "host_path": str(app_bundle.settings.projects_dir),
                        "container_path": "/workspace",
                        "mode": "rw",
                        "layer": "workspace",
                    }
                ],
                "env": {"PYTHONUNBUFFERED": "1"},
                "secret_env": {"HF_TOKEN": "hf-secret-123456"},
            }
        ]
    }
    async with await authed_client(app_bundle) as client:
        put = await client.put("/api/v1/config/templates", json=template_payload)
        assert put.status_code == 200, put.text
        item = put.json()["items"][0]
        assert item["secret_env"]["HF_TOKEN"].startswith(REDACTED_PLACEHOLDER)
        assert item["mounts"][0]["container_path"] == "/workspace"
        # shell_prefix 原样存取（环境激活前缀语义）
        assert item["shell_prefix"].startswith("source /opt/conda/")

        item["shm_size"] = "32g"
        put2 = await client.put("/api/v1/config/templates", json={"items": [item]})
        assert put2.status_code == 200
        assert put2.json()["items"][0]["shm_size"] == "32g"

        stored = app_bundle.manager.get_template("pytorch")
        assert stored is not None
        assert stored.secret_env["HF_TOKEN"] == "hf-secret-123456"

        assert (
            await client.delete("/api/v1/config/templates", params={"name": "pytorch"})
        ).status_code == 200


async def test_config_api_rejects_invalid_payload(app_bundle: AppBundle) -> None:
    async with await authed_client(app_bundle) as client:
        # 非法 CIDR 不在配置中心范围，但非法 mount container_path 会被拒绝
        bad_mount = await client.put(
            "/api/v1/config/templates",
            json={"items": [{"name": "x", "image": "i:1", "mounts": [{"host_path": "/tmp", "container_path": "relative/path"}]}]},
        )
        assert bad_mount.status_code == 422

        duplicate = await client.put(
            "/api/v1/config/llm-profiles",
            json={"items": [{"name": "d"}, {"name": "d"}]},
        )
        assert duplicate.status_code == 400
async def test_template_api_rejects_mount_outside_whitelist(app_bundle: AppBundle) -> None:
    """``mount_whitelist`` 非空时，越界 ``host_path`` 必须直接 422，且不得落盘。"""
    allowed_root = app_bundle.settings.projects_dir
    inside = str(allowed_root / "proj-1" / "dataset")
    outside = str(app_bundle.settings.base_dir / "outside-root" / "dataset")

    def payload(host_path: str, name: str) -> dict:
        return {
            "items": [
                {
                    "name": name,
                    "image": "pytorch/pytorch:2.3.0",
                    "mounts": [
                        {
                            "host_path": host_path,
                            "container_path": "/datasets",
                            "mode": "ro",
                            "layer": "dataset",
                        }
                    ],
                }
            ]
        }

    async with await authed_client(app_bundle) as client:
        allowed = await client.put("/api/v1/config/templates", json=payload(inside, "inside-only"))
        assert allowed.status_code == 200, allowed.text

        rejected = await client.put("/api/v1/config/templates", json=payload(outside, "outside-data"))
        assert rejected.status_code == 422, rejected.text
        detail = rejected.json()["detail"]
        assert "mount_whitelist" in detail["message"]
        assert str(allowed_root) in detail["allowed_roots"]
        assert detail["violations"][0]["host_path"] == outside
        assert detail["violations"][0]["template"] == "outside-data"
        assert "outside-root" in rejected.text

        # 拒绝发生在写盘之前：存储里仍是上一份合法模板
        listed = await client.get("/api/v1/config/templates")
        assert [item["name"] for item in listed.json()["items"]] == ["inside-only"]




# ---------------------------------------------------------------------------
# 挂载白名单校验
# ---------------------------------------------------------------------------
def test_validate_mount_rule_against_whitelist(tmp_path: Path) -> None:
    projects_root = tmp_path / "projects"
    projects_root.mkdir()
    inside = MountRule(
        host_path=str(projects_root / "p1" / "research"), container_path="/workspace", mode="rw"
    )
    assert validate_mount_rule(inside, [str(projects_root)]) == inside.host_path

    outside = MountRule(host_path="/etc/passwd", container_path="/etc/passwd")
    with pytest.raises(MountRuleViolation):
        validate_mount_rule(outside, [str(projects_root)])
    with pytest.raises(MountRuleViolation):
        validate_mount_rule(outside, [])


def test_server_config_validates_networks_and_ranges() -> None:
    config = ServerConfig(allowed_cidrs=["127.0.0.1", "10.0.0.0/8", "127.0.0.1/32"])
    assert config.allowed_cidrs == ["127.0.0.1/32", "10.0.0.0/8"]
    assert config.session_ttl_hours == 12
    with pytest.raises(Exception):
        ServerConfig(port=99999)
    with pytest.raises(Exception):
        ServerConfig(allowed_cidrs=["999.1.1.1"])


def test_container_template_defaults() -> None:
    template = ContainerTemplate(name="t", image="i:1")
    assert template.shm_size == "16g"
    assert template.default_cwd == "/workspace"
    # shell_prefix 是"环境激活前缀"，不再表示外层 shell 解释器，默认应为空串
    assert template.shell_prefix == ""
    assert template.gpu_ids == []


def test_shell_prefix_default_empty_and_three_layer_merge() -> None:
    """shell_prefix：默认空串，遵循 run > template > global 覆盖，且拼接语义不变。"""
    example_prefix = "source /opt/conda/etc/profile.d/conda.sh && conda activate py310 && "

    # 默认（三层都不设置）→ 空串，未设置也不应被默认值污染
    assert resolve_effective_config().shell_prefix == ""
    assert resolve_effective_config(ContainerTemplate(name="g", image="i:1")).shell_prefix == ""

    global_cfg = ContainerTemplate(name="g", image="i:1", shell_prefix="echo global && ")
    template_cfg = ContainerTemplate(name="t", image="i:2", shell_prefix=example_prefix)

    # template 覆盖 global
    assert resolve_effective_config(global_cfg, template_cfg).shell_prefix == example_prefix
    # run_override 覆盖 template
    assert (
        resolve_effective_config(global_cfg, template_cfg, {"shell_prefix": "true && "}).shell_prefix
        == "true && "
    )
    # 只有 global 时用 global
    assert resolve_effective_config(global_cfg).shell_prefix == "echo global && "
    # 显式置空（run 层传空串）应恢复"无前缀"
    assert resolve_effective_config(global_cfg, template_cfg, {"shell_prefix": ""}).shell_prefix == ""

# ---------------------------------------------------------------------------
# CLI init-config
# ---------------------------------------------------------------------------
def test_init_config_creates_loadable_config_and_seeds_profiles(tmp_path: Path) -> None:
    configs_dir = tmp_path / "configs"
    configs_dir.mkdir()
    for name in ("server.yaml.example", "default_profiles.yaml.example"):
        shutil.copyfile(REPO_CONFIGS / name, configs_dir / name)

    outcome = init_config(
        config_path=configs_dir / "server.yaml",
        data_dir=tmp_path / "data",
        base_dir=tmp_path,
        password="cli-pass-123",
        allowed_cidrs=["192.168.10.0/24"],
        port=9000,
    )

    config = load_server_config(outcome["config_path"], base_dir=tmp_path)
    assert config.host == "127.0.0.1"
    assert config.port == 9000
    assert verify_password("cli-pass-123", config.password_hash) is True
    assert verify_password("wrong", config.password_hash) is False
    assert len(config.token_secret) >= 16
    assert "127.0.0.1/32" in config.allowed_cidrs
    assert "::1/128" in config.allowed_cidrs
    assert "192.168.10.0/24" in config.allowed_cidrs
    assert config.mount_whitelist == [str(tmp_path / "data" / "projects")]
    assert config.is_ready is True

    master_key = Path(str(outcome["master_key"]))
    assert master_key.exists()
    if os.name == "posix":
        assert stat.S_IMODE(master_key.stat().st_mode) == 0o600

    seeded = outcome["seeded"]
    assert seeded == {"llm_profiles": 2, "templates": 2}  # 来自示例 YAML

    manager = ConfigManager(server_config=config, data_dir=tmp_path / "data")
    profiles = {profile.name: profile for profile in manager.load_llm_profiles()}
    assert set(profiles) == {"gpt-4o", "claude-sonnet"}
    assert profiles["claude-sonnet"].http_proxy.endswith("@127.0.0.1:7890")
    templates = {template.name: template for template in manager.load_templates()}
    assert set(templates) == {"pytorch-cu121", "cpu-debug"}
    assert templates["pytorch-cu121"].shm_size == "16g"
    assert [mount.container_path for mount in templates["pytorch-cu121"].mounts] == [
        "/datasets",
        "/cache",
    ]

    # 已存在时必须拒绝覆盖，--force 才允许
    with pytest.raises(CliError):
        init_config(
            config_path=configs_dir / "server.yaml",
            data_dir=tmp_path / "data",
            base_dir=tmp_path,
            password="another-pass",
        )
    forced = init_config(
        config_path=configs_dir / "server.yaml",
        data_dir=tmp_path / "data",
        base_dir=tmp_path,
        password="another-pass",
        force=True,
    )
    assert forced["config_path"] == str(configs_dir / "server.yaml")
    reloaded = load_server_config(configs_dir / "server.yaml", base_dir=tmp_path)
    assert verify_password("another-pass", reloaded.password_hash) is True


def test_load_server_config_rejects_broken_yaml(tmp_path: Path) -> None:
    path = tmp_path / "server.yaml"
    path.write_text("security: [unclosed\n", encoding="utf-8")
    with pytest.raises(ConfigError):
        load_server_config(path, base_dir=tmp_path)

    path.write_text("- just\n- a\n- list\n", encoding="utf-8")
    with pytest.raises(ConfigError):
        load_server_config(path, base_dir=tmp_path)

    with pytest.raises(ConfigError):
        load_server_config(tmp_path / "not-exists.yaml", base_dir=tmp_path)


def test_example_profile_yaml_is_valid() -> None:
    profiles, templates = load_profile_seed(REPO_CONFIGS / "default_profiles.yaml.example")
    assert len(profiles) == 2
    assert len(templates) == 2
    assert templates[0].secret_env.keys() == {"WANDB_API_KEY", "HF_TOKEN"}
