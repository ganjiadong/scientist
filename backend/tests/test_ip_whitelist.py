"""模块 A 测试：IP 白名单中间件（放行 / 403 / 伪造 Header / 热重载 / 非法 YAML 降级）。"""

from __future__ import annotations

import logging

import pytest

from backend.app.core.config_manager import ServerConfigWatcher
from backend.app.core.security import (
    SecurityPolicy,
    ip_in_networks,
    normalize_network_string,
    normalize_network_strings,
    parse_networks,
    resolve_client_ip,
)

from .conftest import ALLOWED_IP, BLOCKED_IP, AppBundle


# ---------------------------------------------------------------------------
# 纯函数层
# ---------------------------------------------------------------------------
def test_normalize_network_string_supports_single_ip_and_cidr() -> None:
    assert normalize_network_string("10.0.0.5") == "10.0.0.5/32"
    assert normalize_network_string("10.0.0.0/8") == "10.0.0.0/8"
    assert normalize_network_string("::1") == "::1/128"
    assert normalize_network_string("192.168.1.7/24") == "192.168.1.0/24"
    with pytest.raises(ValueError):
        normalize_network_string("not-an-ip")


def test_normalize_network_strings_dedupes() -> None:
    assert normalize_network_strings(["127.0.0.1", "127.0.0.1/32"]) == ["127.0.0.1/32"]


def test_ip_in_networks_handles_ipv4_mapped_ipv6() -> None:
    networks = parse_networks(["127.0.0.1/32"])
    assert ip_in_networks("127.0.0.1", networks) is True
    assert ip_in_networks("::ffff:127.0.0.1", networks) is True
    assert ip_in_networks("10.0.0.1", networks) is False
    assert ip_in_networks("garbage", networks) is False


def test_resolve_client_ip_ignores_forwarded_for_when_proxy_untrusted() -> None:
    policy = SecurityPolicy.build(
        allowed_cidrs=["127.0.0.1/32"], trust_proxy_headers=True, trusted_proxies=["127.0.0.1/32"]
    )
    # 直连来源不在 trusted_proxies 内 → XFF 被丢弃
    assert (
        resolve_client_ip(peer_host="10.1.2.3", forwarded_for="127.0.0.1", policy=policy)
        == "10.1.2.3"
    )
    # 直连来源合法但未开启 trust_proxy_headers → 同样只用直连地址
    no_trust = SecurityPolicy.build(allowed_cidrs=["127.0.0.1/32"])
    assert (
        resolve_client_ip(peer_host="10.1.2.3", forwarded_for="127.0.0.1", policy=no_trust)
        == "10.1.2.3"
    )


def test_resolve_client_ip_uses_forwarded_for_for_trusted_proxy() -> None:
    policy = SecurityPolicy.build(
        allowed_cidrs=["127.0.0.1/32"], trust_proxy_headers=True, trusted_proxies=["127.0.0.1/32"]
    )
    assert (
        resolve_client_ip(peer_host="127.0.0.1", forwarded_for="8.8.8.8, 127.0.0.1", policy=policy)
        == "8.8.8.8"
    )
    # 非法 XFF → 拒绝（返回 None 视为不可信）
    assert resolve_client_ip(peer_host="127.0.0.1", forwarded_for="771.1.1.1", policy=policy) is None


# ---------------------------------------------------------------------------
# 中间件层（真实 HTTP 调用）
# ---------------------------------------------------------------------------
async def test_whitelisted_source_can_reach_health(app_bundle: AppBundle) -> None:
    async with app_bundle.client(ip=ALLOWED_IP) as client:
        response = await client.get("/api/v1/health")
    assert response.status_code == 200
    payload = response.json()
    assert payload["status"] == "ok"
    assert payload["sqlite_wal_enabled"] is True
    assert payload["config_loaded"] is True
    assert payload["allowed_cidrs_count"] == 1


async def test_non_whitelisted_source_gets_403(app_bundle: AppBundle) -> None:
    async with app_bundle.client(ip=BLOCKED_IP) as client:
        health = await client.get("/api/v1/health")
        login_response = await client.post("/api/v1/auth/login", json={"password": "x"})
        projects = await client.get("/api/v1/projects")
    assert health.status_code == 403
    assert health.json()["detail"].startswith("forbidden")
    # 免鉴权接口同样先被白名单拦截
    assert login_response.status_code == 403
    assert projects.status_code == 403


async def test_forged_forwarded_for_cannot_bypass_whitelist(app_bundle: AppBundle) -> None:
    # 默认 trust_proxy_headers=false：伪造 XFF 完全无效
    async with app_bundle.client(ip=BLOCKED_IP, headers={"X-Forwarded-For": ALLOWED_IP}) as client:
        response = await client.get("/api/v1/health")
    assert response.status_code == 403


async def test_forwarded_for_trusted_only_for_declared_proxies(app_bundle: AppBundle) -> None:
    # 打开 trust_proxy_headers，但只有 127.0.0.1 是可信代理
    app_bundle.settings.write_config(trust_proxy_headers=True, trusted_proxies=[ALLOWED_IP])
    async with app_bundle.client(ip=BLOCKED_IP, headers={"X-Forwarded-For": ALLOWED_IP}) as client:
        forged = await client.get("/api/v1/health")
    assert forged.status_code == 403

    # 可信代理转发真实客户端：XFF 生效
    async with app_bundle.client(ip=ALLOWED_IP, headers={"X-Forwarded-For": "192.168.5.5"}) as client:
        via_proxy = await client.get("/api/v1/health")
    assert via_proxy.status_code == 403  # 192.168.5.5 不在白名单

    async with app_bundle.client(ip=ALLOWED_IP, headers={"X-Forwarded-For": "127.0.0.1"}) as client:
        via_proxy_allowed = await client.get("/api/v1/health")
    assert via_proxy_allowed.status_code == 200


async def test_config_change_hot_reloads_whitelist(app_bundle: AppBundle) -> None:
    async with app_bundle.client(ip="10.9.9.9") as client:
        assert (await client.get("/api/v1/health")).status_code == 403

    app_bundle.settings.write_config(allowed_cidrs=[ALLOWED_IP, "10.9.9.0/24"])

    async with app_bundle.client(ip="10.9.9.9") as client:
        reloaded = await client.get("/api/v1/health")
    assert reloaded.status_code == 200
    assert reloaded.json()["allowed_cidrs_count"] == 2

    # 收紧白名单同样即时生效
    app_bundle.settings.write_config(allowed_cidrs=[ALLOWED_IP])
    async with app_bundle.client(ip="10.9.9.9") as client:
        assert (await client.get("/api/v1/health")).status_code == 403


async def test_invalid_yaml_keeps_previous_whitelist(
    app_bundle: AppBundle, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.ERROR, logger="app.config")

    # 先确认当前白名单生效
    async with app_bundle.client(ip=ALLOWED_IP) as client:
        assert (await client.get("/api/v1/health")).status_code == 200

    # 写入语法错误的 YAML
    app_bundle.settings.write_raw("security: [unclosed\n  allowed_cidrs: :::\n")

    async with app_bundle.client(ip=ALLOWED_IP) as client:
        allowed_still = await client.get("/api/v1/health")
    async with app_bundle.client(ip=BLOCKED_IP) as client:
        blocked_still = await client.get("/api/v1/health")

    assert allowed_still.status_code == 200, "非法 YAML 不应打挂服务，旧白名单必须继续生效"
    assert blocked_still.status_code == 403, "旧白名单必须继续生效（未变成全部放行）"
    assert allowed_still.json()["config_loaded"] is True

    errors = [record for record in caplog.records if record.levelno >= logging.ERROR]
    assert any("解析失败" in record.getMessage() for record in errors), caplog.text

    # 改回合法配置后自动恢复
    app_bundle.settings.write_config(allowed_cidrs=[ALLOWED_IP, "10.9.9.0/24"])
    async with app_bundle.client(ip="10.9.9.9") as client:
        assert (await client.get("/api/v1/health")).status_code == 200
    assert app_bundle.manager.watcher is not None
    assert app_bundle.manager.watcher.last_error is None


def test_watcher_keeps_last_good_config_on_broken_yaml(settings) -> None:
    watcher = ServerConfigWatcher(settings.config_path, base_dir=settings.base_dir)
    assert watcher.loaded is True
    good_cidrs = list(watcher.current().allowed_cidrs)

    settings.write_raw("this: is: not: valid: yaml\n\t- broken")
    assert list(watcher.current().allowed_cidrs) == good_cidrs
    assert watcher.loaded is True
    assert watcher.last_error is not None
    # 非法网段属于"校验失败"，同样降级保留旧配置
    settings.write_raw("security:\n  allowed_cidrs:\n    - 300.1.1.1\n")
    assert list(watcher.current().allowed_cidrs) == good_cidrs


def test_watcher_missing_file_falls_back_to_defaults(tmp_path) -> None:
    watcher = ServerConfigWatcher(tmp_path / "configs" / "missing.yaml", base_dir=tmp_path)
    assert watcher.loaded is False
    assert "127.0.0.1/32" in watcher.current().allowed_cidrs
    assert "::1/128" in watcher.current().allowed_cidrs
