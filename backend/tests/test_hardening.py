"""阶段1.5 安全加固测试：登录失败限速、Docs 开关、Cookie Secure。"""

from __future__ import annotations

import httpx
import pytest

from backend.app.core.security import LoginRateLimiter
from backend.app.main import create_app

from .conftest import ALLOWED_IP, TEST_PASSWORD, WRONG_PASSWORD, AppBundle, login


def _client(app, ip: str = ALLOWED_IP) -> httpx.AsyncClient:
    transport = httpx.ASGITransport(app=app, client=(ip, 51234))
    return httpx.AsyncClient(transport=transport, base_url="http://testserver")


# ---------------------------------------------------------------------------
# 限速器本身（假时钟，验证滑动窗口语义）
# ---------------------------------------------------------------------------
def test_login_rate_limiter_sliding_window() -> None:
    now = [1000.0]
    limiter = LoginRateLimiter(window_seconds=60, clock=lambda: now[0])

    assert limiter.check("1.2.3.4", max_attempts=3) == (False, 0)
    for expected in (1, 2, 3):
        assert limiter.register_failure("1.2.3.4") == expected
    assert limiter.attempts("1.2.3.4") == 3

    limited, retry_after = limiter.check("1.2.3.4", max_attempts=3)
    assert limited is True
    assert 1 <= retry_after <= 61

    # 其他来源互不影响
    assert limiter.check("5.6.7.8", max_attempts=3) == (False, 0)

    # 窗口滑过 60s 后自动解除
    now[0] += 61
    assert limiter.check("1.2.3.4", max_attempts=3) == (False, 0)
    assert limiter.attempts("1.2.3.4") == 0


def test_login_rate_limiter_reset_and_clear() -> None:
    limiter = LoginRateLimiter(clock=lambda: 0.0)
    limiter.register_failure("ip")
    limiter.register_failure("ip")
    assert limiter.attempts("ip") == 2
    limiter.reset("ip")
    assert limiter.attempts("ip") == 0
    limiter.register_failure("ip")
    limiter.clear()
    assert limiter.attempts("ip") == 0


# ---------------------------------------------------------------------------
# 通过 HTTP 触发限速
# ---------------------------------------------------------------------------
async def test_login_failures_return_429_after_threshold(app_bundle: AppBundle) -> None:
    app_bundle.settings.write_config(login_max_attempts_per_minute=3)

    async with app_bundle.client() as client:
        for _ in range(3):
            assert (await login(client, WRONG_PASSWORD)).status_code == 401

        limited = await login(client, WRONG_PASSWORD)
        assert limited.status_code == 429
        assert limited.json()["detail"].startswith("too many failed login attempts")
        assert int(limited.headers["retry-after"]) >= 1

        # 超限窗口内，即使口令正确也被拒绝（防止暴力猜解绕过）
        assert (await login(client)).status_code == 429


async def test_successful_login_resets_failure_counter(app_bundle: AppBundle) -> None:
    app_bundle.settings.write_config(login_max_attempts_per_minute=3)
    limiter: LoginRateLimiter = app_bundle.app.state.login_rate_limiter

    async with app_bundle.client() as client:
        assert (await login(client, WRONG_PASSWORD)).status_code == 401
        assert (await login(client, WRONG_PASSWORD)).status_code == 401
        assert limiter.attempts(ALLOWED_IP) == 2

        assert (await login(client, TEST_PASSWORD)).status_code == 200
        assert limiter.attempts(ALLOWED_IP) == 0, "登录成功必须清空该 IP 的失败计数"

        assert (await login(client, WRONG_PASSWORD)).status_code == 401
        assert limiter.attempts(ALLOWED_IP) == 1


# ---------------------------------------------------------------------------
# Docs / OpenAPI 开关
# ---------------------------------------------------------------------------
async def test_docs_disabled_by_default(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as client:
        assert (await client.get("/docs")).status_code == 404
        assert (await client.get("/redoc")).status_code == 404
        assert (await client.get("/openapi.json")).status_code == 404
        # 业务接口不受影响
        assert (await client.get("/api/v1/health")).status_code == 200


async def test_docs_enabled_when_expose_docs_true(settings) -> None:
    settings.write_config(expose_docs=True)
    app = create_app(
        config_path=settings.config_path,
        base_dir=settings.base_dir,
        data_dir=settings.data_dir,
        db_path=settings.db_path,
        frontend_dist=settings.base_dir / "no-frontend-dist",
    )
    async with app.router.lifespan_context(app):
        async with _client(app) as client:
            assert (await client.get("/docs")).status_code == 200
            assert (await client.get("/redoc")).status_code == 200
            openapi = await client.get("/openapi.json")
            assert openapi.status_code == 200
            assert "/api/v1/health" in openapi.json()["paths"]


# ---------------------------------------------------------------------------
# Cookie Secure
# ---------------------------------------------------------------------------
async def test_cookie_is_not_secure_by_default(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as client:
        response = await login(client)
    assert response.status_code == 200
    assert "; secure" not in response.headers["set-cookie"].lower()


async def test_cookie_secure_flag_follows_config(app_bundle: AppBundle) -> None:
    app_bundle.settings.write_config(cookie_secure=True)

    async with app_bundle.client() as client:
        response = await login(client)

    assert response.status_code == 200
    set_cookie = response.headers["set-cookie"].lower()
    assert "; secure" in set_cookie
    assert "httponly" in set_cookie
    assert "samesite=lax" in set_cookie


def test_server_config_security_defaults() -> None:
    from backend.app.core.config_manager import ServerConfig

    config = ServerConfig()
    assert config.cookie_secure is False
    assert config.expose_docs is False
    assert config.login_max_attempts_per_minute == 10
    with pytest.raises(Exception):
        ServerConfig(login_max_attempts_per_minute=0)
