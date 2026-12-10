"""安全网关：IP 白名单中间件 + 登录鉴权。

分三块：
1. 网络工具：CIDR 规范化、来源 IP 解析（含 X-Forwarded-For 信任链）。
2. :class:`IPWhitelistMiddleware`：非白名单来源一律 403。
3. 口令（``hashlib.scrypt`` + ``secrets.compare_digest``）与 HMAC-SHA256 Token，
   :class:`AuthGateMiddleware` 保证 ``/api/v1/*`` 除少量豁免路径外必须鉴权。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import secrets
import threading
import time
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable, Protocol, Sequence

from fastapi import HTTPException, Request, status
from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

logger = logging.getLogger("app.security")

DEFAULT_ALLOWED_CIDRS: tuple[str, ...] = ("127.0.0.1/32", "::1/128")
DEFAULT_COOKIE_NAME = "scs_session"
FORWARDED_FOR_HEADER = "x-forwarded-for"
FORBIDDEN_DETAIL = "forbidden: source address not allowed"
UNAUTHENTICATED_DETAIL = "not authenticated"
INVALID_TOKEN_DETAIL = "invalid or expired token"
#: 非白名单来源的 **WebSocket** 关闭码（4000-4999 为应用私有区；HTTP 侧仍返回 403）
WS_FORBIDDEN_CLOSE_CODE = 4403

IPNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network
IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address


# ---------------------------------------------------------------------------
# 网络工具
# ---------------------------------------------------------------------------
def normalize_network_string(raw: str) -> str:
    """把 ``"10.0.0.5"`` / ``"10.0.0.0/8"`` 规范成可比较的网段字符串。"""
    text = str(raw).strip()
    if not text:
        raise ValueError("empty network entry")
    try:
        if "/" in text:
            return str(ipaddress.ip_network(text, strict=False))
        address = ipaddress.ip_address(text)
    except ValueError as exc:
        raise ValueError(f"invalid IP/CIDR entry: {raw!r}") from exc
    return f"{address}/{address.max_prefixlen}"


def normalize_network_strings(values: Sequence[Any] | None) -> list[str]:
    """规范化并去重（保持输入顺序）；条目非法时抛 ``ValueError``。"""
    result: list[str] = []
    for value in values or ():
        normalized = normalize_network_string(value)
        if normalized not in result:
            result.append(normalized)
    return result


def parse_ip(raw: Any) -> IPAddress | None:
    """解析单个 IP（``::ffff:127.0.0.1`` 会折叠为 IPv4），失败返回 ``None``。"""
    if raw is None:
        return None
    try:
        address = ipaddress.ip_address(str(raw).strip())
    except ValueError:
        return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def parse_networks(values: Sequence[Any] | None) -> tuple[IPNetwork, ...]:
    """宽松解析网段列表：非法条目记 WARNING 后跳过，绝不让整个白名单失效。"""
    networks: list[IPNetwork] = []
    for value in values or ():
        try:
            networks.append(ipaddress.ip_network(normalize_network_string(value), strict=False))
        except ValueError:
            logger.warning("忽略非法的网段条目: %r", value)
    return tuple(networks)


def ip_in_networks(raw_ip: Any, networks: Sequence[IPNetwork]) -> bool:
    address = parse_ip(raw_ip)
    if address is None:
        return False
    return any(address.version == network.version and address in network for network in networks)


@dataclass(frozen=True)
class SecurityPolicy:
    """一份冻结的白名单快照，热重载时整体替换。"""

    allowed_cidrs: tuple[str, ...] = DEFAULT_ALLOWED_CIDRS
    allowed_networks: tuple[IPNetwork, ...] = ()
    trust_proxy_headers: bool = False
    trusted_proxies: tuple[str, ...] = ()
    trusted_networks: tuple[IPNetwork, ...] = ()

    @classmethod
    def build(
        cls,
        *,
        allowed_cidrs: Sequence[Any] | None = None,
        trust_proxy_headers: bool = False,
        trusted_proxies: Sequence[Any] | None = None,
    ) -> "SecurityPolicy":
        cidrs = tuple(str(item) for item in (allowed_cidrs or DEFAULT_ALLOWED_CIDRS))
        proxies = tuple(str(item) for item in (trusted_proxies or ()))
        return cls(
            allowed_cidrs=cidrs,
            allowed_networks=parse_networks(cidrs),
            trust_proxy_headers=bool(trust_proxy_headers),
            trusted_proxies=proxies,
            trusted_networks=parse_networks(proxies),
        )

    @classmethod
    def from_config(cls, config: Any) -> "SecurityPolicy":
        return cls.build(
            allowed_cidrs=getattr(config, "allowed_cidrs", DEFAULT_ALLOWED_CIDRS),
            trust_proxy_headers=getattr(config, "trust_proxy_headers", False),
            trusted_proxies=getattr(config, "trusted_proxies", ()),
        )

    def allows(self, raw_ip: Any) -> bool:
        return ip_in_networks(raw_ip, self.allowed_networks)


def first_forwarded_host(forwarded_for: Any) -> str | None:
    """取 ``X-Forwarded-For`` 最左一跳（真实客户端）。"""
    if not forwarded_for:
        return None
    for chunk in str(forwarded_for).split(","):
        candidate = chunk.strip()
        if candidate:
            return candidate
    return None


class SecurityPolicyCache:
    """把配置对象映射成 ``SecurityPolicy``，key 不变则复用，避免每请求重复解析。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._key: tuple[Any, ...] | None = None
        self._policy = SecurityPolicy.build(allowed_cidrs=DEFAULT_ALLOWED_CIDRS)
        self.build_count = 0

    @staticmethod
    def _make_key(config: Any) -> tuple[Any, ...]:
        return (
            tuple(getattr(config, "allowed_cidrs", DEFAULT_ALLOWED_CIDRS) or ()),
            bool(getattr(config, "trust_proxy_headers", False)),
            tuple(getattr(config, "trusted_proxies", ()) or ()),
        )

    def policy_for(self, config: Any) -> SecurityPolicy:
        key = self._make_key(config)
        with self._lock:
            if self._key == key:
                return self._policy
            policy = SecurityPolicy.from_config(config)
            self._key = key
            self._policy = policy
            self.build_count += 1
            return policy

    @property
    def current(self) -> SecurityPolicy:
        with self._lock:
            return self._policy


def resolve_client_ip(
    *,
    peer_host: str | None,
    forwarded_for: str | None,
    policy: SecurityPolicy,
) -> str | None:
    """决定用于鉴权的来源 IP。

    默认只信任 TCP 直连地址；仅当 ``trust_proxy_headers`` 打开 **且** 直连来源
    本身落在 ``trusted_proxies`` 内时才读取 ``X-Forwarded-For``，
    否则伪造 Header 无法绕过白名单。
    """
    if not peer_host:
        return None
    if not policy.trust_proxy_headers or not policy.trusted_networks:
        return peer_host
    if not ip_in_networks(peer_host, policy.trusted_networks):
        if forwarded_for:
            logger.warning(
                "直连来源 %s 不在 trusted_proxies 内，忽略 X-Forwarded-For=%r",
                peer_host,
                forwarded_for,
            )
        return peer_host
    hop = first_forwarded_host(forwarded_for)
    if hop is None:
        return peer_host
    if parse_ip(hop) is None:
        logger.warning("X-Forwarded-For 含非法地址 %r，拒绝该请求", hop)
        return None
    return hop


class IPWhitelistMiddleware:
    """纯 ASGI 中间件：白名单外的来源统一 403。"""

    def __init__(
        self,
        app: ASGIApp,
        config_provider: Callable[[], Any],
        *,
        policy_cache: SecurityPolicyCache | None = None,
    ) -> None:
        self.app = app
        self._config_provider = config_provider
        self.policy_cache = policy_cache or SecurityPolicyCache()

    def _peer_host(self, scope: Scope) -> str | None:
        client = scope.get("client")
        if not client:
            return None
        return client[0] if isinstance(client, (tuple, list)) else None

    def evaluate(self, scope: Scope) -> tuple[bool, str | None, str | None]:
        """返回 ``(是否放行, 直连 IP, 生效 IP)``。"""
        try:
            config = self._config_provider()
        except Exception:  # pragma: no cover - 配置层异常不应打挂请求
            logger.exception("读取服务配置失败，沿用上一份白名单")
            policy = self.policy_cache.current
        else:
            policy = self.policy_cache.policy_for(config)
        peer_host = self._peer_host(scope)
        forwarded_for = Headers(scope=scope).get(FORWARDED_FOR_HEADER)
        effective_ip = resolve_client_ip(
            peer_host=peer_host, forwarded_for=forwarded_for, policy=policy
        )
        if effective_ip is None:
            return False, peer_host, None
        return policy.allows(effective_ip), peer_host, effective_ip

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        allowed, peer_host, effective_ip = self.evaluate(scope)
        if allowed:
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        logger.warning(
            "拒绝非白名单来源: path=%s peer=%s effective=%s",
            path,
            peer_host,
            effective_ip,
        )
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": WS_FORBIDDEN_CLOSE_CODE})
            return
        response = JSONResponse({"detail": FORBIDDEN_DETAIL}, status_code=403)
        await response(scope, receive, send)


# ---------------------------------------------------------------------------
# 口令（scrypt）
# ---------------------------------------------------------------------------
SCRYPT_SCHEME = "scrypt"
SCRYPT_N = 2**14
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_DKLEN = 32
SCRYPT_SALT_BYTES = 16


class PasswordHashError(ValueError):
    """口令哈希格式非法。"""


def _b64encode(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def _b64decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.b64decode(text + padding, validate=False)


def hash_password(
    password: str,
    *,
    n: int = SCRYPT_N,
    r: int = SCRYPT_R,
    p: int = SCRYPT_P,
    dklen: int = SCRYPT_DKLEN,
    salt: bytes | None = None,
) -> str:
    """生成 ``scrypt$n$r$p$salt_b64$hash_b64``。"""
    if not password:
        raise PasswordHashError("password must not be empty")
    salt_bytes = salt if salt is not None else secrets.token_bytes(SCRYPT_SALT_BYTES)
    derived = hashlib.scrypt(
        password.encode("utf-8"), salt=salt_bytes, n=n, r=r, p=p, dklen=dklen
    )
    return f"{SCRYPT_SCHEME}${n}${r}${p}${_b64encode(salt_bytes)}${_b64encode(derived)}"


def verify_password(password: str, stored_hash: str | None) -> bool:
    """常量时间校验口令；哈希损坏时返回 ``False`` 而不是抛异常。"""
    if not password or not stored_hash:
        return False
    parts = str(stored_hash).strip().split("$")
    if len(parts) != 6:
        logger.warning("password_hash 格式非法（期望 6 段，实际 %d 段）", len(parts))
        return False
    scheme, n_text, r_text, p_text, salt_text, digest_text = parts
    if scheme != SCRYPT_SCHEME:
        logger.warning("不支持的 password_hash 方案: %r", scheme)
        return False
    try:
        n, r, p = int(n_text), int(r_text), int(p_text)
        salt = _b64decode(salt_text)
        expected = _b64decode(digest_text)
    except (ValueError, TypeError):
        logger.warning("password_hash 参数无法解析")
        return False
    if not salt or not expected:
        return False
    try:
        candidate = hashlib.scrypt(
            password.encode("utf-8"), salt=salt, n=n, r=r, p=p, dklen=len(expected)
        )
    except (ValueError, MemoryError):
        logger.warning("scrypt 参数越界，口令校验失败")
        return False
    return secrets.compare_digest(candidate, expected)


# ---------------------------------------------------------------------------
# Token（HMAC-SHA256）
# ---------------------------------------------------------------------------
TOKEN_VERSION = "v1"
DEFAULT_SUBJECT = "admin"
MIN_TOKEN_SECRET_LENGTH = 16


class TokenError(Exception):
    """Token 缺失、签名错误、过期或格式非法。"""


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64url_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


@dataclass(frozen=True)
class TokenClaims:
    subject: str
    issued_at: int
    expires_at: int
    version: str = TOKEN_VERSION

    def to_payload(self) -> dict[str, Any]:
        return {
            "sub": self.subject,
            "iat": self.issued_at,
            "exp": self.expires_at,
            "ver": self.version,
        }


@dataclass(frozen=True)
class AuthToken:
    token: str
    claims: TokenClaims

    @property
    def expires_in(self) -> int:
        return max(0, self.claims.expires_at - int(time.time()))


def sign_token(secret: bytes, claims: TokenClaims) -> str:
    payload = json.dumps(claims.to_payload(), separators=(",", ":"), sort_keys=True).encode()
    signing_input = f"{TOKEN_VERSION}.{_b64url_encode(payload)}"
    signature = hmac.new(secret, signing_input.encode("ascii"), hashlib.sha256).digest()
    return f"{signing_input}.{_b64url_encode(signature)}"


def verify_signed_token(secret: bytes, token: str, *, now: float | None = None) -> TokenClaims:
    if not token or not isinstance(token, str):
        raise TokenError("empty token")
    parts = token.strip().split(".")
    if len(parts) != 3:
        raise TokenError("malformed token")
    version, payload_text, signature_text = parts
    if version != TOKEN_VERSION:
        raise TokenError(f"unsupported token version: {version!r}")
    try:
        provided_signature = _b64url_decode(signature_text)
    except Exception as exc:
        raise TokenError("malformed signature encoding") from exc
    expected_signature = hmac.new(
        secret, f"{version}.{payload_text}".encode("ascii"), hashlib.sha256
    ).digest()
    if not secrets.compare_digest(provided_signature, expected_signature):
        raise TokenError("signature mismatch")
    try:
        payload = json.loads(_b64url_decode(payload_text))
    except Exception as exc:
        raise TokenError("malformed payload") from exc
    if not isinstance(payload, dict):
        raise TokenError("malformed payload")
    try:
        claims = TokenClaims(
            subject=str(payload["sub"]),
            issued_at=int(payload["iat"]),
            expires_at=int(payload["exp"]),
            version=str(payload.get("ver", TOKEN_VERSION)),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise TokenError("missing claim") from exc
    reference = int(now if now is not None else time.time())
    if claims.expires_at <= reference:
        raise TokenError("token expired")
    return claims


class ServerConfigLike(Protocol):
    """安全层需要的配置字段（避免与 config_manager 循环依赖）。"""

    allowed_cidrs: Sequence[str]
    trust_proxy_headers: bool
    trusted_proxies: Sequence[str]
    password_hash: str
    token_secret: str
    session_ttl_hours: int
    cookie_secure: bool
    expose_docs: bool
    login_max_attempts_per_minute: int


class AuthService:
    """口令校验 + Token 签发/校验；配置通过 provider 读取，天然支持热重载。"""

    def __init__(
        self,
        config_provider: Callable[[], ServerConfigLike],
        *,
        cookie_name: str = DEFAULT_COOKIE_NAME,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._config_provider = config_provider
        self.cookie_name = cookie_name
        self._clock = clock
        self._ephemeral_secret: bytes | None = None
        self._warned_ephemeral = False
        self._warned_missing_hash = False
        self._lock = threading.Lock()

    # ------------------------------------------------------------- 配置访问
    @property
    def config(self) -> ServerConfigLike:
        return self._config_provider()

    def token_ttl_seconds(self) -> int:
        hours = int(getattr(self.config, "session_ttl_hours", 12) or 12)
        return max(1, hours) * 3600

    def _secret(self) -> bytes:
        raw = (getattr(self.config, "token_secret", "") or "").strip()
        if len(raw) >= MIN_TOKEN_SECRET_LENGTH:
            return raw.encode("utf-8")
        with self._lock:
            if self._ephemeral_secret is None:
                self._ephemeral_secret = secrets.token_bytes(32)
            if not self._warned_ephemeral:
                self._warned_ephemeral = True
                logger.warning(
                    "server.yaml 未配置足够长度的 token_secret，已启用进程内临时密钥；"
                    "重启后所有 Token 失效，请运行 init-config 生成"
                )
            return self._ephemeral_secret

    # ------------------------------------------------------------- 口令
    def verify_credentials(self, password: str) -> bool:
        stored = getattr(self.config, "password_hash", "") or ""
        if not stored:
            with self._lock:
                if not self._warned_missing_hash:
                    self._warned_missing_hash = True
                    logger.warning("server.yaml 未配置 password_hash，所有登录都会失败")
            return False
        return verify_password(password, stored)

    # ------------------------------------------------------------- Token
    def issue_token(self, subject: str = DEFAULT_SUBJECT) -> AuthToken:
        now = int(self._clock())
        claims = TokenClaims(
            subject=subject, issued_at=now, expires_at=now + self.token_ttl_seconds()
        )
        return AuthToken(token=sign_token(self._secret(), claims), claims=claims)

    def verify_token(self, token: str | None) -> TokenClaims:
        if not token:
            raise TokenError("empty token")
        return verify_signed_token(self._secret(), token, now=self._clock())

    def cookie_ttl_seconds(self) -> int:
        return self.token_ttl_seconds()

    @property
    def cookie_secure(self) -> bool:
        """登录 Cookie 是否加 ``Secure``（由 ``auth.cookie_secure`` 控制）。"""
        return bool(getattr(self.config, "cookie_secure", False))

    def authenticate(self, password: str) -> AuthToken:
        if not self.verify_credentials(password):
            raise TokenError("invalid credentials")
        return self.issue_token()


# ---------------------------------------------------------------------------
# 登录失败限速（内存滑动窗口）
# ---------------------------------------------------------------------------
LOGIN_RATE_LIMIT_DETAIL = "too many failed login attempts, retry later"
DEFAULT_LOGIN_MAX_ATTEMPTS = 10
LOGIN_RATE_WINDOW_SECONDS = 60.0


class LoginRateLimiter:
    """按来源 IP 统计**登录失败**次数的 60 秒滑动窗口限速器。

    只统计失败，登录成功会清空该 IP 的计数，因此正常使用不会被误伤。
    实现为进程内字典：单实例部署足够，多副本部署需换成 Redis 等共享存储。
    """

    def __init__(
        self,
        *,
        window_seconds: float = LOGIN_RATE_WINDOW_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._window = float(window_seconds)
        self._clock = clock
        self._lock = threading.Lock()
        self._failures: dict[str, deque[float]] = {}

    def _bucket(self, key: str, now: float) -> deque[float]:
        bucket = self._failures.get(key)
        if bucket is None:
            bucket = deque()
            self._failures[key] = bucket
        boundary = now - self._window
        while bucket and bucket[0] <= boundary:
            bucket.popleft()
        return bucket

    def attempts(self, key: str) -> int:
        """当前窗口内该 key 的失败次数。"""
        with self._lock:
            bucket = self._bucket(key, self._clock())
            count = len(bucket)
            if not count:
                self._failures.pop(key, None)
            return count

    def check(self, key: str, *, max_attempts: int | None = None) -> tuple[bool, int]:
        """返回 ``(是否已超限, 建议的 Retry-After 秒数)``。"""
        limit = DEFAULT_LOGIN_MAX_ATTEMPTS if max_attempts is None else int(max_attempts)
        limit = max(1, limit)
        with self._lock:
            now = self._clock()
            bucket = self._bucket(key, now)
            if len(bucket) < limit:
                if not bucket:
                    self._failures.pop(key, None)
                return False, 0
            retry_after = int(self._window - (now - bucket[0])) + 1
            return True, max(1, retry_after)

    def register_failure(self, key: str) -> int:
        """记录一次失败，返回窗口内累计失败次数。"""
        with self._lock:
            bucket = self._bucket(key, self._clock())
            bucket.append(self._clock())
            return len(bucket)

    def reset(self, key: str) -> None:
        """清空该 key 的失败计数（登录成功时调用）。"""
        with self._lock:
            self._failures.pop(key, None)

    def clear(self) -> None:
        with self._lock:
            self._failures.clear()

    @property
    def window_seconds(self) -> float:
        return self._window


def get_login_rate_limiter(request: Request) -> "LoginRateLimiter":
    """从 ``app.state`` 取全局限速器（缺失时就地创建一个，绝不 500）。"""
    limiter = getattr(request.app.state, "login_rate_limiter", None)
    if isinstance(limiter, LoginRateLimiter):
        return limiter
    limiter = LoginRateLimiter()
    request.app.state.login_rate_limiter = limiter
    return limiter


# ---------------------------------------------------------------------------
# 鉴权中间件 + FastAPI 依赖
# ---------------------------------------------------------------------------
class AuthGateMiddleware:
    """``/api/v1/*`` 默认全部要求鉴权，豁免表里的路径除外。"""

    PROTECTED_PREFIX = "/api/v1"
    DEFAULT_EXEMPT_PATHS = frozenset({"/api/v1/health", "/api/v1/auth/login"})

    def __init__(
        self,
        app: ASGIApp,
        auth_service: AuthService,
        *,
        exempt_paths: frozenset[str] | set[str] | None = None,
    ) -> None:
        self.app = app
        self.auth_service = auth_service
        self.exempt_paths = frozenset(exempt_paths or self.DEFAULT_EXEMPT_PATHS)

    def is_protected(self, path: str) -> bool:
        normalized = path.rstrip("/") or "/"
        if not normalized.startswith(self.PROTECTED_PREFIX):
            return False
        return normalized not in self.exempt_paths

    @staticmethod
    def _extract_token(auth_service: AuthService, headers: Headers, cookies: dict[str, str]) -> str | None:
        authorization = headers.get("authorization")
        if authorization and authorization.lower().startswith("bearer "):
            candidate = authorization[7:].strip()
            if candidate:
                return candidate
        cookie_value = cookies.get(auth_service.cookie_name)
        return cookie_value or None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not self.is_protected(scope.get("path", "")):
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        cookie_header = headers.get("cookie", "")
        cookies = _parse_cookie_header(cookie_header)
        token = self._extract_token(self.auth_service, headers, cookies)
        if not token:
            await JSONResponse({"detail": UNAUTHENTICATED_DETAIL}, status_code=401)(
                scope, receive, send
            )
            return
        try:
            claims = self.auth_service.verify_token(token)
        except TokenError as exc:
            logger.info("拒绝无效 Token: %s", exc)
            await JSONResponse({"detail": INVALID_TOKEN_DETAIL}, status_code=401)(
                scope, receive, send
            )
            return
        scope.setdefault("state", {})["principal"] = claims
        await self.app(scope, receive, send)


def _parse_cookie_header(header: str) -> dict[str, str]:
    cookies: dict[str, str] = {}
    for chunk in (header or "").split(";"):
        if "=" not in chunk:
            continue
        name, _, value = chunk.partition("=")
        name = name.strip()
        if name:
            cookies[name] = value.strip()
    return cookies


def get_auth_service(request: Request) -> AuthService:
    service = getattr(request.app.state, "auth_service", None)
    if service is None:  # pragma: no cover - 装配错误
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="auth service unavailable"
        )
    return service


def extract_token(request: Request, auth_service: AuthService) -> str | None:
    authorization = request.headers.get("authorization")
    if authorization and authorization.lower().startswith("bearer "):
        candidate = authorization[7:].strip()
        if candidate:
            return candidate
    cookie_value = request.cookies.get(auth_service.cookie_name)
    return cookie_value or None


async def require_principal(request: Request) -> TokenClaims:
    """受保护路由的依赖：返回当前登录主体，未认证抛 401。"""
    principal = getattr(request.state, "principal", None)
    if isinstance(principal, TokenClaims):
        return principal
    auth_service = get_auth_service(request)
    token = extract_token(request, auth_service)
    try:
        claims = auth_service.verify_token(token)
    except TokenError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=UNAUTHENTICATED_DETAIL if not token else INVALID_TOKEN_DETAIL,
            headers={"WWW-Authenticate": "Bearer"},
        ) from None
    request.state.principal = claims
    return claims
