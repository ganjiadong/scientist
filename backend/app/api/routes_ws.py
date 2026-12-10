"""实时日志 WebSocket 端点（偏移量续传）+ 显式鉴权与 IP 白名单加固。

**CRITICAL**：Starlette 的 ``BaseHTTPMiddleware`` **不会拦截 WebSocket**。
阶段1 的两个网关都是纯 ASGI 中间件（``scope["type"] in ("http", "websocket")``
才处理），白名单能拦住 WS；但 ``AuthGateMiddleware`` 只处理 ``http``，
**不会**鉴权 WebSocket。因此本端点自己再做一遍：

1. IP 白名单二次强制（即使日后中间件顺序被改动，也不会放过非白名单来源）；
2. Cookie / Bearer Header / ``?token=`` 三种方式取 Token 并校验签名与过期；
3. 拒绝时用业务关闭码：``4403``（来源不允许）/ ``4401``（未认证或 Token 无效）
   / ``4404``（任务不存在），便于前端区分处理。

协议（详见 :mod:`backend.app.runtime.log_streamer`）::

    WS /api/v1/tasks/{task_id}/logs/ws?offset=0&tail_bytes=204800
    → {"type":"log","data":"...","offset":0,"next_offset":123}
    → {"type":"eof","status":"succeeded","exit_code":0,"next_offset":4096}

``offset`` 未传或为负 → 从 ``EOF - tail_bytes`` 开始回看；显式给 ``offset``
则严格从该字节偏移推送，前端断线后带 ``next_offset`` 重连即可零丢失零重复。
"""

from __future__ import annotations

import asyncio
import logging
from typing import Any

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from starlette.datastructures import Headers

from ..core.security import (
    FORWARDED_FOR_HEADER,
    AuthService,
    SecurityPolicy,
    SecurityPolicyCache,
    TokenClaims,
    TokenError,
    resolve_client_ip,
)
from ..runtime.log_streamer import (
    DEFAULT_TAIL_BYTES,
    LogStreamer,
    TaskLogState,
)
from ..runtime.task_manager import RuntimeHub, TaskNotFoundError
from .routes_sessions import ensure_runtime

logger = logging.getLogger("app.api.ws")

router = APIRouter(tags=["logs"])

#: 业务关闭码（4000-4999 为应用私有区）
WS_CLOSE_UNAUTHORIZED = 4401
WS_CLOSE_FORBIDDEN = 4403
WS_CLOSE_NOT_FOUND = 4404
#: 单次 WS 最长推送时长（防止僵尸连接占满 worker）
DEFAULT_MAX_DURATION_SEC = 3600.0
#: ``tail_bytes`` 上限
MAX_TAIL_BYTES = 5 * 1024 * 1024
#: 服务端主动刷新任务状态的最小间隔
STATE_REFRESH_INTERVAL = 0.2


# ---------------------------------------------------------------------------
# 安全校验：IP 白名单 + 鉴权（WS 专用，与 HTTP 中间件同源策略）
# ---------------------------------------------------------------------------
def _policy_for(app: Any) -> SecurityPolicy:
    policy_cache: SecurityPolicyCache | None = getattr(app.state, "policy_cache", None)
    cache = policy_cache or SecurityPolicyCache()
    manager = getattr(app.state, "config_manager", None)
    if manager is None:  # pragma: no cover - 装配错误，退化为当前快照
        return cache.current
    try:
        return cache.policy_for(manager.current_config())
    except Exception:  # noqa: BLE001 - 配置异常时沿用上一份白名单
        logger.exception("读取服务配置失败，WS 沿用上一份白名单")
        return cache.current


def evaluate_ip(app: Any, websocket: WebSocket) -> tuple[bool, str | None, str | None]:
    """返回 ``(是否放行, 直连 IP, 生效 IP)``，逻辑与 HTTP 网关完全一致。"""
    policy = _policy_for(app)
    client = websocket.client
    peer_host = client.host if client else None
    forwarded_for = Headers(scope=websocket.scope).get(FORWARDED_FOR_HEADER)
    effective_ip = resolve_client_ip(
        peer_host=peer_host, forwarded_for=forwarded_for, policy=policy
    )
    if effective_ip is None:
        return False, peer_host, None
    return policy.allows(effective_ip), peer_host, effective_ip


def extract_ws_token(websocket: WebSocket, service: AuthService, query_token: str | None) -> str | None:
    """按 ``Authorization: Bearer`` → ``Cookie`` → ``?token=`` 的顺序取 Token。"""
    if query_token:
        return query_token.strip() or None
    authorization = websocket.headers.get("authorization")
    if authorization and authorization.lower().startswith("bearer "):
        candidate = authorization[7:].strip()
        if candidate:
            return candidate
    cookie_value = websocket.cookies.get(service.cookie_name)
    return cookie_value or None


def authenticate_ws(
    app: Any, websocket: WebSocket, query_token: str | None
) -> TokenClaims | None:
    """WS 鉴权：校验签名与过期，失败返回 ``None``（调用方关闭连接）。"""
    service: AuthService | None = getattr(app.state, "auth_service", None)
    if service is None:  # pragma: no cover - 装配错误
        logger.error("auth_service 未初始化，拒绝 WS 连接")
        return None
    token = extract_ws_token(websocket, service, query_token)
    if not token:
        return None
    try:
        return service.verify_token(token)
    except TokenError as exc:
        logger.info("拒绝日志 WS：Token 校验失败（%s）", exc)
        return None


# ---------------------------------------------------------------------------
# WebSocket 端点
# ---------------------------------------------------------------------------
@router.websocket("/api/v1/tasks/{task_id}/logs/ws")
async def task_logs_ws(
    websocket: WebSocket,
    task_id: str,
    offset: int | None = Query(
        default=None,
        description="起始字节偏移；未传或 <0 时按 tail_bytes 回看文件末尾",
    ),
    tail_bytes: int = Query(default=DEFAULT_TAIL_BYTES, ge=0, le=MAX_TAIL_BYTES),
    token: str | None = Query(
        default=None,
        description="浏览器无法设置 Header 时用查询参数传 Bearer Token（仅建议 wss 下使用）",
    ),
    max_duration_sec: float = Query(default=DEFAULT_MAX_DURATION_SEC, ge=1, le=86400),
) -> None:
    app = websocket.app

    # 1) IP 白名单（显式二次强制：WS 连接不走 AuthGateMiddleware，也不信任任何顺序假设）
    allowed, peer_host, effective_ip = evaluate_ip(app, websocket)
    if not allowed:
        logger.warning(
            "拒绝非白名单来源的日志 WS: task=%s peer=%s effective=%s",
            task_id,
            peer_host,
            effective_ip,
        )
        await websocket.close(code=WS_CLOSE_FORBIDDEN)
        return

    # 2) 鉴权（Cookie / Bearer / ?token=），WS 必须显式校验
    principal = authenticate_ws(app, websocket, token)
    if principal is None:
        logger.info("拒绝未认证的日志 WS: task=%s peer=%s", task_id, effective_ip)
        await websocket.close(code=WS_CLOSE_UNAUTHORIZED)
        return

    hub: RuntimeHub = ensure_runtime(app)
    try:
        snapshot = await hub.tasks.get_task(task_id)
        log_path = await hub.tasks.resolve_log_path(task_id)
    except TaskNotFoundError:
        logger.info("日志 WS 目标任务不存在: %s", task_id)
        await websocket.close(code=WS_CLOSE_NOT_FOUND)
        return

    await websocket.accept()
    state_box: dict[str, Any] = {
        "status": snapshot.status,
        "exit_code": snapshot.exit_code,
    }
    stop = asyncio.Event()

    async def _refresh_state() -> None:
        while not stop.is_set():
            try:
                latest = await hub.tasks.get_task(task_id)
                state_box["status"] = latest.status
                state_box["exit_code"] = latest.exit_code
            except TaskNotFoundError:  # pragma: no cover - 会话被删除
                state_box["status"] = "interrupted"
            except Exception:  # noqa: BLE001 - 刷新失败保留上次状态
                logger.debug("刷新任务状态失败: %s", task_id)
            await asyncio.sleep(STATE_REFRESH_INTERVAL)

    async def _watch_disconnect() -> None:
        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    stop.set()
                    return
        except Exception:  # noqa: BLE001 - 连接已断/已关闭
            stop.set()

    def _state() -> TaskLogState:
        return TaskLogState(
            status=str(state_box.get("status") or "running"),
            exit_code=state_box.get("exit_code"),
        )

    refresher = asyncio.create_task(_refresh_state(), name=f"ws-state-{task_id}")
    watcher = asyncio.create_task(_watch_disconnect(), name=f"ws-watch-{task_id}")
    streamer = LogStreamer(log_path, tail_bytes=tail_bytes)
    sent_eof = False
    try:
        async for frame in streamer.stream(
            offset,
            _state,
            max_duration_sec=max_duration_sec,
            should_stop=stop.is_set,
        ):
            if stop.is_set():
                break
            await websocket.send_json(frame)
            if frame.get("type") == "eof":
                sent_eof = True
                break
    except WebSocketDisconnect:
        logger.info("日志 WS 客户端断开: task=%s", task_id)
    except RuntimeError:  # pragma: no cover - 发送到已关闭连接
        logger.info("日志 WS 连接已关闭: task=%s", task_id)
    finally:
        stop.set()
        for task in (refresher, watcher):
            task.cancel()
        try:
            await websocket.close()
        except RuntimeError:  # pragma: no cover - 已关闭
            pass
        logger.debug(
            "日志 WS 结束: task=%s offset=%s eof=%s principal=%s",
            task_id,
            offset,
            sent_eof,
            principal.subject,
        )


__all__ = [
    "DEFAULT_MAX_DURATION_SEC",
    "MAX_TAIL_BYTES",
    "WS_CLOSE_FORBIDDEN",
    "WS_CLOSE_NOT_FOUND",
    "WS_CLOSE_UNAUTHORIZED",
    "authenticate_ws",
    "evaluate_ip",
    "extract_ws_token",
    "router",
]
