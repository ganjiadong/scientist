"""模块 A（认证部分）测试：401、正确/错误口令、Cookie 与 Bearer Token、过期与篡改。"""

from __future__ import annotations

import time

import pytest

from backend.app.core.security import (
    DEFAULT_COOKIE_NAME,
    TokenClaims,
    hash_password,
    sign_token,
    verify_password,
    verify_signed_token,
    TokenError,
)

from .conftest import (
    TEST_PASSWORD,
    TOKEN_SECRET,
    WRONG_PASSWORD,
    AppBundle,
    bearer,
    login,
    login_token,
)

PROTECTED_PATHS = (
    "/api/v1/projects",
    "/api/v1/config/llm-profiles",
    "/api/v1/config/templates",
    "/api/v1/auth/me",
)


# ---------------------------------------------------------------------------
# 口令哈希（标准库 scrypt）
# ---------------------------------------------------------------------------
def test_password_hash_roundtrip_uses_scrypt() -> None:
    stored = hash_password("s3cret-pass")
    assert stored.startswith("scrypt$16384$8$1$")
    assert stored.count("$") == 5
    assert verify_password("s3cret-pass", stored) is True
    assert verify_password("wrong-pass", stored) is False
    assert verify_password("s3cret-pass", None) is False
    assert verify_password("", stored) is False


def test_password_hash_rejects_malformed_stored_value() -> None:
    assert verify_password("pw", "garbage") is False
    assert verify_password("pw", "md5$1$2$3$abc$def") is False
    assert verify_password("pw", "scrypt$x$8$1$abc$def") is False


def test_token_signature_and_expiry() -> None:
    secret = TOKEN_SECRET.encode()
    now = int(time.time())
    claims = TokenClaims(subject="admin", issued_at=now, expires_at=now + 60)
    token = sign_token(secret, claims)
    assert verify_signed_token(secret, token, now=now).subject == "admin"
    with pytest.raises(TokenError):
        verify_signed_token(secret, token, now=now + 120)  # 过期
    with pytest.raises(TokenError):
        verify_signed_token(b"other-secret-0123456789abcdef", token, now=now)  # 签名不符
    with pytest.raises(TokenError):
        verify_signed_token(secret, "v1.abc", now=now)  # 结构非法


# ---------------------------------------------------------------------------
# 鉴权流程（真实 HTTP）
# ---------------------------------------------------------------------------
async def test_protected_endpoints_require_authentication(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as client:
        for path in PROTECTED_PATHS:
            response = await client.get(path)
            assert response.status_code == 401, path
            assert response.json()["detail"] == "not authenticated"
        logout = await client.post("/api/v1/auth/logout")
    assert logout.status_code == 401


async def test_login_success_sets_httponly_cookie_and_returns_token(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as client:
        response = await login(client)
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["token_type"] == "bearer"
        assert body["subject"] == "admin"
        assert body["expires_in"] == 12 * 3600
        assert body["expires_at"] - body["expires_in"] >= int(time.time()) - 5

        set_cookie = response.headers.get("set-cookie", "")
        assert set_cookie.startswith(f"{DEFAULT_COOKIE_NAME}=")
        lowered = set_cookie.lower()
        assert "httponly" in lowered
        assert "samesite=lax" in lowered
        assert "path=/" in lowered

        # 仅靠 Cookie 即可访问受保护接口
        me = await client.get("/api/v1/auth/me")
        assert me.status_code == 200
        assert me.json() == {
            "authenticated": True,
            "subject": "admin",
            "issued_at": body["expires_at"] - body["expires_in"],
            "expires_at": body["expires_at"],
        }


async def test_wrong_password_is_rejected_without_cookie(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as client:
        response = await login(client, WRONG_PASSWORD)
    assert response.status_code == 401
    assert response.json()["detail"] == "invalid credentials"
    assert DEFAULT_COOKIE_NAME not in response.headers.get("set-cookie", "")


async def test_empty_password_payload_is_rejected(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as client:
        response = await client.post("/api/v1/auth/login", json={"password": ""})
    assert response.status_code == 422


async def test_bearer_token_works_without_cookie(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as cookie_client:
        token = await login_token(cookie_client)

    async with app_bundle.client(headers=bearer(token)) as fresh_client:
        response = await fresh_client.get("/api/v1/projects")
    assert response.status_code == 200
    assert response.json()["total"] == 0


async def test_cookie_authenticates_without_bearer(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as login_client:
        token = await login_token(login_client)

    async with app_bundle.client(cookies={DEFAULT_COOKIE_NAME: token}) as cookie_only:
        response = await cookie_only.get("/api/v1/config/llm-profiles")
    assert response.status_code == 200
    assert response.json()["count"] == 0


async def test_logout_clears_cookie(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as client:
        token = await login_token(client)
        assert (await client.get("/api/v1/auth/me")).status_code == 200
        logout = await client.post("/api/v1/auth/logout", headers=bearer(token))
        assert logout.status_code == 200
        assert logout.json()["detail"] == "logged out"
        set_cookie = logout.headers.get("set-cookie", "").lower()
        assert DEFAULT_COOKIE_NAME in set_cookie
        assert "max-age=0" in set_cookie or "expires=thu, 01 jan 1970" in set_cookie
        after = await client.get("/api/v1/auth/me")
    assert after.status_code == 401


async def test_expired_and_tampered_tokens_are_rejected(app_bundle: AppBundle) -> None:
    now = int(time.time())
    expired = sign_token(
        TOKEN_SECRET.encode(),
        TokenClaims(subject="admin", issued_at=now - 7200, expires_at=now - 60),
    )
    async with app_bundle.client(headers=bearer(expired)) as client:
        expired_response = await client.get("/api/v1/projects")
    assert expired_response.status_code == 401
    assert expired_response.json()["detail"] == "invalid or expired token"

    async with app_bundle.client() as client:
        token = await login_token(client)
    tampered = token[:-4] + ("aaaa" if not token.endswith("aaaa") else "bbbb")
    async with app_bundle.client(headers=bearer(tampered)) as client:
        tampered_response = await client.get("/api/v1/projects")
    assert tampered_response.status_code == 401


async def test_password_change_takes_effect_after_hot_reload(app_bundle: AppBundle) -> None:
    async with app_bundle.client() as client:
        assert (await login(client, TEST_PASSWORD)).status_code == 200

    app_bundle.settings.password = "rotated-password-42"
    app_bundle.settings.write_config()

    async with app_bundle.client() as client:
        old_password = await login(client, TEST_PASSWORD)
        new_password = await login(client, "rotated-password-42")
    assert old_password.status_code == 401
    assert new_password.status_code == 200
