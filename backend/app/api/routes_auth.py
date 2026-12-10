"""认证路由：登录 / 登出 / 当前主体。

``POST /api/v1/auth/login`` 是唯一免登录的写接口（仍受 IP 白名单限制），
登录成功后同时下发 ``HttpOnly`` + ``SameSite=Lax`` Cookie 与 JSON token；
口令失败按来源 IP 做 60 秒滑动窗口限速（超限返回 429）。
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, HTTPException, Request, Response, status

from ..core.security import LOGIN_RATE_LIMIT_DETAIL, get_login_rate_limiter
from .deps import AuthServiceDep, PrincipalDep
from .schemas import LoginRequest, MeResponse, SimpleMessage, TokenResponse

logger = logging.getLogger("app.api.auth")

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])


def _peer(request: Request) -> str:
    client = request.client
    return client.host if client is not None else "-"


@router.post(
    "/login",
    response_model=TokenResponse,
    summary="口令登录（scrypt 校验 + 失败限速，签发 HMAC Token + HttpOnly Cookie）",
)
async def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    auth: AuthServiceDep,
) -> TokenResponse:
    peer = _peer(request)
    limiter = get_login_rate_limiter(request)
    max_attempts = int(getattr(auth.config, "login_max_attempts_per_minute", 10) or 10)
    limited, retry_after = limiter.check(peer, max_attempts=max_attempts)
    if limited:
        logger.warning(
            "登录失败过多，已限速：peer=%s attempts>=%s window=%ss",
            peer,
            max_attempts,
            int(limiter.window_seconds),
        )
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=LOGIN_RATE_LIMIT_DETAIL,
            headers={"Retry-After": str(retry_after)},
        )

    if not auth.verify_credentials(payload.password):
        failures = limiter.register_failure(peer)
        logger.warning("登录失败：口令错误（peer=%s failures=%s）", peer, failures)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="invalid credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )

    limiter.reset(peer)
    token = auth.issue_token()
    ttl = auth.cookie_ttl_seconds()
    secure_cookie = auth.cookie_secure
    response.set_cookie(
        key=auth.cookie_name,
        value=token.token,
        max_age=ttl,
        httponly=True,
        samesite="lax",
        path="/",
        secure=secure_cookie,
    )
    logger.info(
        "登录成功：subject=%s peer=%s ttl=%ss secure_cookie=%s",
        token.claims.subject,
        peer,
        ttl,
        secure_cookie,
    )
    return TokenResponse(
        access_token=token.token,
        token_type="bearer",
        expires_in=token.claims.expires_at - token.claims.issued_at,
        expires_at=token.claims.expires_at,
        subject=token.claims.subject,
    )


@router.post("/logout", response_model=SimpleMessage, summary="登出（清除会话 Cookie）")
async def logout(
    response: Response,
    auth: AuthServiceDep,
    principal: PrincipalDep,
) -> SimpleMessage:
    response.delete_cookie(key=auth.cookie_name, path="/")
    logger.info("登出：subject=%s", principal.subject)
    return SimpleMessage(detail="logged out")


@router.get("/me", response_model=MeResponse, summary="当前登录主体信息")
async def me(principal: PrincipalDep) -> MeResponse:
    return MeResponse(
        subject=principal.subject,
        issued_at=principal.issued_at,
        expires_at=principal.expires_at,
    )
