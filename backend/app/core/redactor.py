"""日志与上下文敏感信息脱敏器。

设计要点：
* 只有长度 ``>= 6`` 的敏感串才参与替换，避免把 ``1``、``true``、``ro`` 之类的
  短值全局替换掉，把日志搅成噪音。
* 支持从代理 URL 中提取 ``user:pass`` 片段一起注册。
* 支持动态刷新：配置中心每次加载配置后调用 :meth:`LogRedactor.refresh`，
  旧密钥立即失效，不会残留在后续日志里。
"""

from __future__ import annotations

import logging
import threading
from typing import Any, Iterable, Mapping
from urllib.parse import urlsplit, urlunsplit

REDACTED_PLACEHOLDER = "***REDACTED***"
MIN_SECRET_LENGTH = 6
MASK_KEEP_TAIL = 4

logger = logging.getLogger("app.redactor")


def is_redacted(value: Any) -> bool:
    """判断一个值是否是前端回传的脱敏占位符。"""
    return isinstance(value, str) and REDACTED_PLACEHOLDER in value


def mask_secret(value: Any, *, keep_tail: int = MASK_KEEP_TAIL) -> str:
    """生成落盘/返回前端用的脱敏视图。

    长度足够时保留末 4 位便于人工核对是哪把密钥，但占位符前缀保证
    :func:`is_redacted` 能识别出来，从而在写回时保留原值。
    """
    if value is None:
        return ""
    text = str(value)
    if not text:
        return ""
    if is_redacted(text):
        return text
    if keep_tail > 0 and len(text) >= 8:
        return f"{REDACTED_PLACEHOLDER}{text[-keep_tail:]}"
    return REDACTED_PLACEHOLDER


def mask_proxy_url(url: Any) -> str:
    """把代理 URL 里的 ``user:pass`` 替换为脱敏占位符（无凭据时原样返回）。"""
    if not url or not isinstance(url, str):
        return url or ""
    text = url.strip()
    if "://" not in text or "@" not in text:
        return text
    try:
        parts = urlsplit(text)
    except ValueError:
        return text
    if not parts.username and not parts.password:
        return text
    host = parts.hostname or ""
    netloc = f"{host}:{parts.port}" if parts.port else host
    return urlunsplit(
        (parts.scheme, f"{REDACTED_PLACEHOLDER}@{netloc}", parts.path, parts.query, parts.fragment)
    )


def extract_proxy_credentials(url: Any) -> list[str]:
    """从 ``scheme://user:pass@host:port`` 中提取需要脱敏的片段。"""
    if not url or not isinstance(url, str):
        return []
    text = url.strip()
    if "@" not in text:
        return []
    if "//" not in text:
        text = f"//{text}"
    try:
        parts = urlsplit(text)
        username = parts.username or ""
        password = parts.password or ""
    except ValueError:
        return []
    found: list[str] = []
    if password:
        found.append(password)
    if username and password:
        found.append(f"{username}:{password}")
    if username and not password:
        found.append(username)
    return found


class LogRedactor:
    """可变、线程安全的敏感串替换器。"""

    def __init__(
        self,
        *,
        min_length: int = MIN_SECRET_LENGTH,
        placeholder: str = REDACTED_PLACEHOLDER,
    ) -> None:
        self._min_length = min_length
        self._placeholder = placeholder
        self._secrets: tuple[str, ...] = ()
        self._lock = threading.RLock()

    # ------------------------------------------------------------------ 注册
    @property
    def secrets(self) -> tuple[str, ...]:
        with self._lock:
            return self._secrets

    @property
    def min_length(self) -> int:
        return self._min_length

    def add_secret(self, secret: Any) -> bool:
        """注册单个敏感串；返回是否真的纳入了替换集合。"""
        if secret is None:
            return False
        text = str(secret)
        if len(text) < self._min_length:
            return False
        if self._placeholder in text:
            return False
        with self._lock:
            if text in self._secrets:
                return False
            self._secrets = tuple(sorted({*self._secrets, text}, key=len, reverse=True))
            return True

    def register_proxy_url(self, url: Any) -> list[str]:
        """注册代理 URL 中的凭据片段，返回实际纳入集合的片段。"""
        accepted: list[str] = []
        for candidate in extract_proxy_credentials(url):
            if self.add_secret(candidate):
                accepted.append(candidate)
        return accepted

    def refresh(self, secrets: Iterable[Any] = ()) -> int:
        """重建替换集合（旧密钥立刻失效），返回生效的敏感串数量。"""
        resolved: set[str] = set()
        for secret in secrets:
            if secret is None:
                continue
            text = str(secret)
            if len(text) < self._min_length or self._placeholder in text:
                continue
            resolved.add(text)
        with self._lock:
            self._secrets = tuple(sorted(resolved, key=len, reverse=True))
            return len(self._secrets)

    def clear(self) -> None:
        with self._lock:
            self._secrets = ()

    # ------------------------------------------------------------------ 替换
    def redact(self, text: Any) -> str:
        if text is None:
            return ""
        result = str(text)
        secrets_tuple = self.secrets
        if not secrets_tuple or not result:
            return result
        for secret in secrets_tuple:
            if secret in result:
                result = result.replace(secret, self._placeholder)
        return result

    def redact_obj(self, value: Any) -> Any:
        """递归脱敏 dict / list / tuple / str。"""
        if isinstance(value, str):
            return self.redact(value)
        if isinstance(value, Mapping):
            return {key: self.redact_obj(item) for key, item in value.items()}
        if isinstance(value, (list, tuple, set)):
            redacted = [self.redact_obj(item) for item in value]
            if isinstance(value, tuple):
                return tuple(redacted)
            if isinstance(value, set):
                return set(redacted)
            return redacted
        return value

    def redact_mapping(self, mapping: Mapping[str, Any]) -> dict[str, Any]:
        return {str(key): self.redact_obj(value) for key, value in mapping.items()}


class RedactionFilter(logging.Filter):
    """logging 过滤器：把脱敏规则接到日志管线上（阶段2 的日志流会复用）。"""

    def __init__(self, redactor: LogRedactor, name: str = "") -> None:
        super().__init__(name=name)
        self._redactor = redactor

    def filter(self, record: logging.LogRecord) -> bool:  # noqa: A003 - logging API
        try:
            message = record.getMessage()
        except Exception:  # pragma: no cover - 畸形 record 不阻断日志
            return True
        record.msg = self._redactor.redact(message)
        record.args = ()
        return True
