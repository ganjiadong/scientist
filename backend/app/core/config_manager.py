"""三层配置中心：强类型模型、热重载、Fernet 加密存储、脱敏与防覆盖。

三层优先级：``run_override`` > ``template`` > ``global``。
敏感字段（``LLMProfile.api_key`` / ``ContainerTemplate.secret_env`` 的值）落盘前
用 Fernet 加密（``enc:v1:`` 前缀），返回前端时统一脱敏；若前端把脱敏占位符
原样回传，保存时保留数据库里的原密文，避免"看一眼就把密钥改没了"。
"""

from __future__ import annotations

import json
import copy
import logging
import os
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

import yaml
from cryptography.fernet import Fernet, InvalidToken
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .paths import default_data_dir, is_within, repo_root, resolve_under
from .redactor import (
    LogRedactor,
    extract_proxy_credentials,
    is_redacted,
    mask_proxy_url,
    mask_secret,
)
from .security import DEFAULT_ALLOWED_CIDRS, normalize_network_strings

logger = logging.getLogger("app.config")

MASTER_KEY_FILENAME = ".master.key"
ENCRYPTED_PREFIX = "enc:v1:"
CONFIG_SUBDIR = "config"
LLM_PROFILES_FILENAME = "llm_profiles.json"
TEMPLATES_FILENAME = "templates.json"
#: 阶段4：全局「角色 → LLM Profile」默认映射（明文 JSON，不含密钥）
AGENT_BINDINGS_FILENAME = "agent_model_bindings.json"
#: 全局兜底绑定键（未单独配置的角色都落到它）
DEFAULT_BINDING_KEY = "__default__"
STORE_VERSION = 1

MOUNT_MODES = ("ro", "rw")
MOUNT_LAYERS = ("dataset", "workspace", "cache")


class ConfigError(RuntimeError):
    """配置内容非法（YAML 语法错误、结构错误等）。"""


class MountRuleViolation(ValueError):
    """挂载路径不在 ``mount_whitelist`` 覆盖范围内。"""


# ---------------------------------------------------------------------------
# Pydantic 模型
# ---------------------------------------------------------------------------
class ServerConfig(BaseModel):
    """``configs/server.yaml`` 的强类型视图（扁平化后）。"""

    model_config = ConfigDict(extra="ignore")

    host: str = "127.0.0.1"
    port: int = Field(default=8765, ge=1, le=65535)
    data_dir: Path = Field(default_factory=lambda: Path(default_data_dir()))
    allowed_cidrs: list[str] = Field(default_factory=lambda: list(DEFAULT_ALLOWED_CIDRS))
    trust_proxy_headers: bool = False
    trusted_proxies: list[str] = Field(default_factory=list)
    mount_whitelist: list[str] = Field(default_factory=list)
    password_hash: str = ""
    token_secret: str = ""
    session_ttl_hours: int = Field(default=12, ge=1, le=24 * 30)
    # 安全加固（阶段1.5）：
    cookie_secure: bool = False
    """登录 Cookie 的 ``Secure`` 属性；HTTPS 前置代理下应置为 ``true``。"""
    expose_docs: bool = False
    """是否暴露 FastAPI 的 ``/docs``、``/redoc``、``/openapi.json``（默认关闭）。"""
    login_max_attempts_per_minute: int = Field(default=10, ge=1, le=1000)
    """同一来源 IP 在 60 秒滑动窗口内允许的**登录失败**次数上限。"""

    @field_validator("allowed_cidrs", "trusted_proxies", mode="after")
    @classmethod
    def _normalize_networks(cls, value: list[str]) -> list[str]:
        return normalize_network_strings(value)

    @field_validator("password_hash", "token_secret", mode="after")
    @classmethod
    def _strip_secret(cls, value: str) -> str:
        return (value or "").strip()

    @field_validator("mount_whitelist", mode="after")
    @classmethod
    def _clean_whitelist(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for item in value:
            text = str(item).strip()
            if text and text not in cleaned:
                cleaned.append(text)
        return cleaned

    @property
    def data_path(self) -> Path:
        return Path(self.data_dir)

    @property
    def mount_whitelist_paths(self) -> list[Path]:
        return [Path(item) for item in self.mount_whitelist]

    @property
    def is_ready(self) -> bool:
        """是否已完成 ``init-config``（有口令哈希与足够强的 Token 密钥）。"""
        return bool(self.password_hash) and len(self.token_secret) >= 16


class MountRule(BaseModel):
    """一条宿主机 -> 容器挂载规则。"""

    model_config = ConfigDict(extra="forbid")

    host_path: Path
    container_path: str
    mode: str = "ro"
    layer: str = "workspace"

    @field_validator("host_path", mode="after")
    @classmethod
    def _expand(cls, value: Path) -> Path:
        return Path(str(value)).expanduser()

    @field_validator("container_path", mode="after")
    @classmethod
    def _absolute_container_path(cls, value: str) -> str:
        text = str(value).strip()
        if not text.startswith("/"):
            raise ValueError(f"container_path 必须是容器内绝对路径: {value!r}")
        return text.rstrip("/") or "/"

    @field_validator("mode", mode="after")
    @classmethod
    def _check_mode(cls, value: str) -> str:
        if value not in MOUNT_MODES:
            raise ValueError(f"mode 只能是 {MOUNT_MODES}: {value!r}")
        return value

    @field_validator("layer", mode="after")
    @classmethod
    def _check_layer(cls, value: str) -> str:
        if value not in MOUNT_LAYERS:
            raise ValueError(f"layer 只能是 {MOUNT_LAYERS}: {value!r}")
        return value


class LLMProfile(BaseModel):
    """一套 LLM 端点配置（``api_key`` 在内存中是明文，落盘加密）。"""

    model_config = ConfigDict(extra="ignore")

    name: str
    provider: str = "openai"
    base_url: str = ""
    api_key: str = ""
    model: str = ""
    http_proxy: str = ""
    timeout_sec: int = Field(default=600, ge=1)
    extra_params: dict[str, Any] = Field(default_factory=dict)

    @field_validator("name", mode="after")
    @classmethod
    def _name_required(cls, value: str) -> str:
        text = (value or "").strip()
        if not text:
            raise ValueError("LLMProfile.name 不能为空")
        return text

    @field_validator("provider", "base_url", "model", "http_proxy", "api_key", mode="after")
    @classmethod
    def _strip(cls, value: str) -> str:
        return (value or "").strip()


class ContainerTemplate(BaseModel):
    """容器模板：镜像、资源、挂载、环境变量。"""

    model_config = ConfigDict(extra="ignore")

    name: str
    image: str
    gpu_ids: list[str] = Field(default_factory=list)
    shm_size: str = "16g"
    mem_limit: str | None = None
    timeout_sec: int = Field(default=3600, ge=1)
    # 环境激活前缀：在容器内 ``bash -lc`` 之后、用户命令之前拼接的内容
    # （例如 "source /opt/conda/etc/profile.d/conda.sh && conda activate py310 && "）。
    # 它不表示外层 shell 解释器本身（解释器由阶段2 的 docker exec 固定为 bash -lc）。
    shell_prefix: str = ""
    default_cwd: str = "/workspace"
    mounts: list[MountRule] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    secret_env: dict[str, str] = Field(default_factory=dict)

    @field_validator("name", "image", mode="after")
    @classmethod
    def _required_text(cls, value: str) -> str:
        text = (value or "").strip()
        if not text:
            raise ValueError("ContainerTemplate.name / image 不能为空")
        return text

    @field_validator("gpu_ids", mode="before")
    @classmethod
    def _coerce_gpu_ids(cls, value: Any) -> list[str]:
        if value is None:
            return []
        if isinstance(value, (str, int)):
            value = [value]
        return [str(item) for item in value]

    @field_validator("env", "secret_env", mode="before")
    @classmethod
    def _coerce_env(cls, value: Any) -> dict[str, str]:
        if value is None:
            return {}
        if not isinstance(value, Mapping):
            raise ValueError("env / secret_env 必须是键值映射")
        return {str(key): "" if item is None else str(item) for key, item in value.items()}

    @field_validator("default_cwd", mode="after")
    @classmethod
    def _absolute_cwd(cls, value: str) -> str:
        text = str(value).strip() or "/workspace"
        if not text.startswith("/"):
            raise ValueError(f"default_cwd 必须是容器内绝对路径: {value!r}")
        return text

    @field_validator("mounts", mode="before")
    @classmethod
    def _coerce_mounts(cls, value: Any) -> Any:
        if value is None:
            return []
        return value


class EffectiveRunConfig(BaseModel):
    """三层合并后的最终运行配置（阶段2 直接据此拼 ``docker run/exec``）。"""

    model_config = ConfigDict(extra="forbid")

    image: str | None = None
    gpu_ids: list[str] = Field(default_factory=list)
    shm_size: str = "16g"
    mem_limit: str | None = None
    timeout_sec: int = 3600
    shell_prefix: str = ""
    default_cwd: str = "/workspace"
    mounts: list[MountRule] = Field(default_factory=list)
    env: dict[str, str] = Field(default_factory=dict)
    secret_env: dict[str, str] = Field(default_factory=dict)
    llm: LLMProfile | None = None


# ---------------------------------------------------------------------------
# 三层合并
# ---------------------------------------------------------------------------
_CONTAINER_SCALAR_KEYS = (
    "image",
    "gpu_ids",
    "shm_size",
    "mem_limit",
    "timeout_sec",
    "shell_prefix",
    "default_cwd",
)


def _layer_to_dict(layer: Any) -> dict[str, Any]:
    if layer is None:
        return {}
    if isinstance(layer, BaseModel):
        return layer.model_dump(exclude_unset=True)
    if isinstance(layer, Mapping):
        return dict(layer)
    raise TypeError(f"不支持的配置层类型: {type(layer)!r}")


def _merge_mounts(
    base: Sequence[MountRule], incoming: Any
) -> list[MountRule]:
    """按 ``container_path`` 去重覆盖，保持首次出现的顺序。"""
    merged: dict[str, MountRule] = {rule.container_path: rule for rule in base}
    if not incoming:
        return list(merged.values())
    for item in incoming:
        rule = item if isinstance(item, MountRule) else MountRule.model_validate(item)
        merged[rule.container_path] = rule
    return list(merged.values())


def merge_llm_profile(
    base: LLMProfile | None, overrides: Mapping[str, Any] | None
) -> LLMProfile | None:
    """LLM Profile 的标量覆盖（脱敏占位符不参与覆盖）。"""
    if not overrides and base is None:
        return None
    data: dict[str, Any] = base.model_dump() if base is not None else {"name": "run-override"}
    for key, value in (overrides or {}).items():
        if key not in LLMProfile.model_fields:
            continue
        if isinstance(value, str) and is_redacted(value):
            continue
        data[key] = value
    return LLMProfile.model_validate(data)


def _container_defaults() -> dict[str, Any]:
    """从 :class:`ContainerTemplate` 的字段默认值派生容器标量默认值（避免定义漂移）。"""
    template = ContainerTemplate.model_construct(name="__defaults__", image="")
    return {key: copy.deepcopy(getattr(template, key)) for key in _CONTAINER_SCALAR_KEYS}


def resolve_effective_config(
    global_cfg: Any = None,
    template_cfg: Any = None,
    run_override: Any = None,
    *,
    llm_profile: LLMProfile | None = None,
) -> EffectiveRunConfig:
    """三层配置合并。

    标量字段按 ``run_override > template_cfg > global_cfg`` 覆盖；
    ``env`` / ``secret_env`` 逐键深度合并；``mounts`` 按 ``container_path`` 去重覆盖。
    """
    scalars: dict[str, Any] = _container_defaults()
    mounts: list[MountRule] = []
    env: dict[str, str] = {}
    secret_env: dict[str, str] = {}
    llm_overrides: dict[str, Any] = {}

    for layer in (global_cfg, template_cfg, run_override):
        payload = _layer_to_dict(layer)
        for key, value in payload.items():
            if key in _CONTAINER_SCALAR_KEYS:
                if value is not None:
                    scalars[key] = value
            elif key == "mounts":
                mounts = _merge_mounts(mounts, value)
            elif key == "env":
                if value:
                    env.update({str(k): str(v) for k, v in dict(value).items()})
            elif key == "secret_env":
                if value:
                    secret_env.update({str(k): str(v) for k, v in dict(value).items()})
            elif key == "llm" and isinstance(value, Mapping):
                llm_overrides.update(value)

    return EffectiveRunConfig(
        **scalars,
        mounts=mounts,
        env=env,
        secret_env=secret_env,
        llm=merge_llm_profile(llm_profile, llm_overrides),
    )


def validate_mount_rule(rule: MountRule, whitelist: Sequence[str | Path]) -> Path:
    """校验挂载宿主机路径落在白名单根目录内（阶段2 起容器前的硬校验）。"""
    roots = [Path(item) for item in whitelist]
    if not roots:
        raise MountRuleViolation("mount_whitelist 为空，禁止任何宿主机挂载")
    for root in roots:
        if is_within(rule.host_path, root):
            return rule.host_path
    raise MountRuleViolation(
        f"host_path {rule.host_path} 不在 mount_whitelist 覆盖范围内: {[str(r) for r in roots]}"
    )


# ---------------------------------------------------------------------------
# YAML 读写
# ---------------------------------------------------------------------------
_SERVER_SECTIONS = ("security", "auth", "server")


def normalize_server_payload(raw: Mapping[str, Any]) -> dict[str, Any]:
    """把 ``security:`` / ``auth:`` 嵌套块拍平成 :class:`ServerConfig` 的字段。"""
    if not isinstance(raw, Mapping):
        raise ConfigError("server.yaml 顶层必须是映射")
    payload = dict(raw)
    for section_name in _SERVER_SECTIONS:
        section = payload.pop(section_name, None)
        if section is None:
            continue
        if not isinstance(section, Mapping):
            raise ConfigError(f"server.yaml 的 {section_name!r} 节必须是映射")
        for key, value in section.items():
            payload.setdefault(key, value)
    return {key: value for key, value in payload.items() if value is not None}


def load_yaml_mapping(path: str | Path) -> dict[str, Any]:
    file_path = Path(path)
    try:
        text = file_path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise ConfigError(f"配置文件不存在: {file_path}") from exc
    except OSError as exc:
        raise ConfigError(f"配置文件无法读取: {file_path}: {exc}") from exc
    try:
        data = yaml.safe_load(text)
    except yaml.YAMLError as exc:
        raise ConfigError(f"YAML 语法错误: {file_path}: {exc}") from exc
    if data is None:
        return {}
    if not isinstance(data, Mapping):
        raise ConfigError(f"YAML 顶层必须是映射: {file_path}")
    return dict(data)


def load_server_config(
    path: str | Path, *, base_dir: str | Path | None = None
) -> ServerConfig:
    """读取并校验 ``server.yaml``；任何异常都抛 :class:`ConfigError`。"""
    file_path = Path(path)
    payload = normalize_server_payload(load_yaml_mapping(file_path))
    try:
        config = ServerConfig(**payload)
    except Exception as exc:
        raise ConfigError(f"server.yaml 校验失败: {exc}") from exc
    base = Path(base_dir) if base_dir is not None else repo_root()
    config.data_dir = resolve_under(base, config.data_dir)
    if config.mount_whitelist:
        config.mount_whitelist = [
            str(resolve_under(base, item)) for item in config.mount_whitelist
        ]
    return config


def dump_server_config(config: ServerConfig) -> str:
    """把 :class:`ServerConfig` 序列化成带 ``security:`` / ``auth:`` 分节的 YAML。"""
    payload: dict[str, Any] = {
        "host": config.host,
        "port": config.port,
        "data_dir": str(config.data_dir),
        "security": {
            "allowed_cidrs": list(config.allowed_cidrs),
            "trust_proxy_headers": config.trust_proxy_headers,
            "trusted_proxies": list(config.trusted_proxies),
            "mount_whitelist": list(config.mount_whitelist),
        },
        "auth": {
            "password_hash": config.password_hash,
            "token_secret": config.token_secret,
            "session_ttl_hours": config.session_ttl_hours,
            "cookie_secure": config.cookie_secure,
            "expose_docs": config.expose_docs,
            "login_max_attempts_per_minute": config.login_max_attempts_per_minute,
        },
    }
    return yaml.safe_dump(payload, allow_unicode=True, sort_keys=False)


def load_profile_seed(path: str | Path) -> tuple[list[LLMProfile], list[ContainerTemplate]]:
    """读取 ``default_profiles.yaml``（``llm_profiles`` / ``templates`` 两节）。"""
    payload = load_yaml_mapping(path)
    profiles_raw = payload.get("llm_profiles") or []
    templates_raw = payload.get("templates") or []
    try:
        profiles = [LLMProfile.model_validate(item) for item in profiles_raw]
        templates = [ContainerTemplate.model_validate(item) for item in templates_raw]
    except Exception as exc:
        raise ConfigError(f"默认 profile 配置校验失败: {exc}") from exc
    return profiles, templates


# ---------------------------------------------------------------------------
# 热重载 watcher
# ---------------------------------------------------------------------------
class ServerConfigWatcher:
    """按 ``mtime`` + ``size`` 监控 ``server.yaml``，非法内容时降级保留旧配置。"""

    def __init__(
        self,
        path: str | Path,
        *,
        base_dir: str | Path | None = None,
        fallback: ServerConfig | None = None,
        load_on_init: bool = True,
    ) -> None:
        self.path = Path(path)
        self.base_dir = Path(base_dir) if base_dir is not None else repo_root()
        self._lock = threading.RLock()
        self._config = fallback or ServerConfig(data_dir=Path(self.base_dir) / "data")
        self._loaded = False
        self._reload_count = 0
        self._last_error: str | None = None
        self._good_signature: tuple[int, int] | None = None
        self._failed_signature: tuple[int, int] | None = None
        if load_on_init:
            self._try_reload(log_success=False)

    # ------------------------------------------------------------------ 状态
    @property
    def config(self) -> ServerConfig:
        return self.current()

    @property
    def loaded(self) -> bool:
        with self._lock:
            return self._loaded

    @property
    def reload_count(self) -> int:
        with self._lock:
            return self._reload_count

    @property
    def last_error(self) -> str | None:
        with self._lock:
            return self._last_error

    def _signature(self) -> tuple[int, int] | None:
        try:
            stat = self.path.stat()
        except OSError:
            return None
        return (stat.st_mtime_ns, stat.st_size)

    # ------------------------------------------------------------------ 读取
    def _try_reload(self, *, log_success: bool = True) -> ServerConfig:
        signature = self._signature()
        if signature is None:
            if self._loaded:
                logger.warning("配置文件 %s 已消失，继续沿用上一份合法配置", self.path)
            return self._config
        if signature == self._good_signature:
            return self._config
        if signature == self._failed_signature:
            return self._config
        try:
            config = load_server_config(self.path, base_dir=self.base_dir)
        except Exception as exc:
            with self._lock:
                self._failed_signature = signature
                self._last_error = str(exc)
            logger.error(
                "配置文件 %s 解析失败，继续沿用上一份合法配置（来源不变）: %s",
                self.path,
                exc,
            )
            return self._config
        with self._lock:
            self._config = config
            self._loaded = True
            self._last_error = None
            self._good_signature = signature
            self._failed_signature = None
            self._reload_count += 1
        if log_success:
            logger.info(
                "配置文件 %s 已热重载（allowed_cidrs=%d 条）",
                self.path,
                len(config.allowed_cidrs),
            )
        return config

    def current(self) -> ServerConfig:
        """返回当前生效配置；文件变化则尝试热重载（失败时静默降级）。"""
        with self._lock:
            signature = self._signature()
            if signature == self._good_signature or signature == self._failed_signature:
                return self._config
        return self._try_reload()

    def reload(self) -> ServerConfig:
        """强制重新读取（供 CLI / 测试使用），失败时抛 :class:`ConfigError`。"""
        with self._lock:
            self._failed_signature = None
        config = self._try_reload(log_success=False)
        if self._last_error:
            raise ConfigError(self._last_error)
        return config


# ---------------------------------------------------------------------------
# Fernet 主密钥与密文
# ---------------------------------------------------------------------------
class MasterKeyError(RuntimeError):
    """主密钥缺失或非法。"""


class SecretVault:
    """``{data_dir}/.master.key`` 驱动的 Fernet 加解密。"""

    def __init__(
        self,
        key_path: str | Path,
        *,
        key: bytes | None = None,
        create: bool = True,
    ) -> None:
        self._key_path = Path(key_path)
        self._key = key
        self._fernet: Fernet | None = None
        self._lock = threading.Lock()
        if self._key is None and create:
            self.ensure_key()

    @property
    def key_path(self) -> Path:
        return self._key_path

    def ensure_key(self) -> Path:
        """首次运行时生成主密钥文件（权限 ``0600``）。"""
        if self._key is not None:
            return self._key_path
        self._key_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            fd = os.open(self._key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            self._key = self._key_path.read_bytes().strip()
            return self._key_path
        try:
            os.write(fd, Fernet.generate_key())
        finally:
            os.close(fd)
        try:
            os.chmod(self._key_path, 0o600)
        except OSError:  # pragma: no cover - Windows 上 chmod 语义有限
            logger.debug("无法设置主密钥文件权限（平台限制）: %s", self._key_path)
        self._key = self._key_path.read_bytes().strip()
        logger.info("已生成 Fernet 主密钥: %s", self._key_path)
        return self._key_path

    @property
    def key(self) -> bytes:
        if self._key is None:
            raise MasterKeyError(f"主密钥未初始化: {self._key_path}")
        return self._key

    @property
    def fernet(self) -> Fernet:
        with self._lock:
            if self._fernet is None:
                try:
                    self._fernet = Fernet(self.key)
                except (ValueError, TypeError) as exc:
                    raise MasterKeyError(f"主密钥格式非法: {self._key_path}") from exc
            return self._fernet

    @staticmethod
    def is_encrypted(value: Any) -> bool:
        return isinstance(value, str) and value.startswith(ENCRYPTED_PREFIX)

    def encrypt(self, plaintext: Any) -> str:
        if plaintext is None:
            return ""
        text = str(plaintext)
        if not text:
            return ""
        if self.is_encrypted(text):  # 已是密文，避免二次加密
            return text
        return ENCRYPTED_PREFIX + self.fernet.encrypt(text.encode("utf-8")).decode("ascii")

    def decrypt(self, blob: Any) -> str:
        if blob is None:
            return ""
        text = str(blob)
        if not text:
            return ""
        if not self.is_encrypted(text):
            return text  # 手写明文配置兼容
        token = text[len(ENCRYPTED_PREFIX) :]
        try:
            return self.fernet.decrypt(token.encode("ascii")).decode("utf-8")
        except (InvalidToken, ValueError):
            logger.error("密文解密失败（主密钥被替换过？）: %s***", text[:12])
            return ""


# ---------------------------------------------------------------------------
# 配置中心
# ---------------------------------------------------------------------------
def redact_llm_profile(profile: LLMProfile) -> dict[str, Any]:
    data = profile.model_dump()
    data["api_key"] = mask_secret(profile.api_key)
    data["http_proxy"] = mask_proxy_url(profile.http_proxy)
    return data


def redact_template(template: ContainerTemplate) -> dict[str, Any]:
    data = template.model_dump(mode="json")
    data["secret_env"] = {
        key: mask_secret(value) for key, value in template.secret_env.items()
    }
    return data


#: 模型绑定来源标记（会话覆盖 / 全局默认 / 兜底 / 未绑定）
MODEL_SOURCE_SESSION_OVERRIDE = "session_override"
MODEL_SOURCE_GLOBAL_DEFAULT = "global_default"
MODEL_SOURCE_FALLBACK = "fallback"
MODEL_SOURCE_UNBOUND = "unbound"


@dataclass(frozen=True)
class ResolvedAgentModel:
    """某个子 Agent 角色在**本次调用时刻**解析出的模型绑定。"""

    role_id: str
    llm_profile_name: str | None = None
    model: str = ""
    provider: str = ""
    source: str = MODEL_SOURCE_UNBOUND
    profile: LLMProfile | None = None

    @property
    def bound(self) -> bool:
        return self.llm_profile_name is not None

    def as_view(self) -> dict[str, Any]:
        return {
            "llm_profile_name": self.llm_profile_name,
            "model": self.model,
            "provider": self.provider,
            "source": self.source,
        }


class ConfigManager:
    """三层配置中心的落盘与脱敏门面。"""

    def __init__(
        self,
        *,
        server_config: ServerConfig | None = None,
        watcher: ServerConfigWatcher | None = None,
        data_dir: str | Path | None = None,
        vault: SecretVault | None = None,
        redactor: LogRedactor | None = None,
    ) -> None:
        if server_config is None and watcher is None:
            raise ValueError("必须提供 server_config 或 watcher 之一")
        self._static_config = server_config
        self._watcher = watcher
        self._data_dir_override = Path(data_dir) if data_dir is not None else None
        self._lock = threading.RLock()
        self._redactor = redactor or LogRedactor()
        self._vault = vault or SecretVault(
            (data_dir if data_dir is not None else Path(self.current_config().data_dir))
            / MASTER_KEY_FILENAME,
            create=False,
        )

    # ------------------------------------------------------------------ 基础
    @classmethod
    def from_path(
        cls,
        path: str | Path,
        *,
        base_dir: str | Path | None = None,
        redactor: LogRedactor | None = None,
        fallback: ServerConfig | None = None,
    ) -> "ConfigManager":
        watcher = ServerConfigWatcher(path, base_dir=base_dir, fallback=fallback)
        return cls(watcher=watcher, redactor=redactor)

    def current_config(self) -> ServerConfig:
        if self._watcher is not None:
            return self._watcher.current()
        assert self._static_config is not None
        return self._static_config

    @property
    def server_config(self) -> ServerConfig:
        return self.current_config()

    @property
    def data_dir(self) -> Path:
        base = self._data_dir_override or Path(self.current_config().data_dir)
        base.mkdir(parents=True, exist_ok=True)
        return base

    @property
    def vault(self) -> SecretVault:
        """惰性初始化：首次使用时才真正生成 ``.master.key``。"""
        self._vault.ensure_key()
        return self._vault

    @property
    def redactor(self) -> LogRedactor:
        return self._redactor

    @property
    def config_store_dir(self) -> Path:
        path = self.data_dir / CONFIG_SUBDIR
        path.mkdir(parents=True, exist_ok=True)
        return path

    @property
    def watcher(self) -> ServerConfigWatcher | None:
        """底层热重载 watcher（``server_config`` 直连构造时为 ``None``）。"""
        return self._watcher

    def ensure_ready(self) -> None:
        """确保数据目录、主密钥与配置目录就位。"""
        _ = self.data_dir
        self.vault.ensure_key()
        _ = self.config_store_dir

    # -------------------------------------------------------------- 加密落盘
    def _read_store(self, filename: str) -> list[dict[str, Any]]:
        path = self.config_store_dir / filename
        if not path.exists():
            return []
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            logger.error("配置存储 %s 读取失败，按空配置处理: %s", path, exc)
            return []
        items = payload.get("items") if isinstance(payload, Mapping) else None
        if not isinstance(items, list):
            logger.error("配置存储 %s 结构非法（缺少 items 列表）", path)
            return []
        return [item for item in items if isinstance(item, Mapping)]

    def _write_store(self, filename: str, items: Sequence[Mapping[str, Any]]) -> Path:
        path = self.config_store_dir / filename
        payload = {"version": STORE_VERSION, "items": list(items)}
        text = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=False)
        tmp_path = path.with_suffix(path.suffix + ".tmp")
        tmp_path.write_text(text, encoding="utf-8")
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:  # pragma: no cover - Windows
            pass
        os.replace(tmp_path, path)
        return path

    # ------------------------------------------------------------- LLM Profile
    def load_llm_profiles(self) -> list[LLMProfile]:
        profiles: list[LLMProfile] = []
        for raw in self._read_store(LLM_PROFILES_FILENAME):
            data = dict(raw)
            data["api_key"] = self.vault.decrypt(raw.get("api_key"))
            try:
                profiles.append(LLMProfile.model_validate(data))
            except Exception as exc:
                logger.error("LLM Profile 条目非法，已跳过: %s", exc)
        return profiles

    def save_llm_profiles(self, profiles: Iterable[LLMProfile]) -> list[LLMProfile]:
        stored: list[LLMProfile] = []
        payloads: list[dict[str, Any]] = []
        for profile in profiles:
            data = profile.model_dump()
            data["api_key"] = self.vault.encrypt(profile.api_key)
            payloads.append(data)
            stored.append(profile)
        self._write_store(LLM_PROFILES_FILENAME, payloads)
        self.refresh_redactor()
        return stored

    def list_llm_profiles_view(self) -> list[dict[str, Any]]:
        return [redact_llm_profile(profile) for profile in self.load_llm_profiles()]

    def get_llm_profile(self, name: str) -> LLMProfile | None:
        for profile in self.load_llm_profiles():
            if profile.name == name:
                return profile
        return None

    def upsert_llm_profiles(self, items: Sequence[Any]) -> list[LLMProfile]:
        """整体替换 LLM Profile 集合；脱敏占位符回传时保留原密钥。"""
        existing = {profile.name: profile for profile in self.load_llm_profiles()}
        merged: list[LLMProfile] = []
        seen: set[str] = set()
        for item in items:
            profile = (
                item.model_copy(deep=True)
                if isinstance(item, LLMProfile)
                else LLMProfile.model_validate(item)
            )
            if profile.name in seen:
                raise ValueError(f"LLM Profile 名称重复: {profile.name}")
            seen.add(profile.name)
            previous = existing.get(profile.name)
            if is_redacted(profile.api_key):
                profile.api_key = previous.api_key if previous is not None else ""
                logger.info(
                    "保留 LLM Profile %s 的原 api_key（前端回传脱敏占位符）", profile.name
                )
            if is_redacted(profile.http_proxy):
                profile.http_proxy = previous.http_proxy if previous is not None else ""
                logger.info(
                    "保留 LLM Profile %s 的原 http_proxy（前端回传脱敏占位符）", profile.name
                )
            merged.append(profile)
        return self.save_llm_profiles(merged)

    def delete_llm_profile(self, name: str) -> bool:
        profiles = self.load_llm_profiles()
        remaining = [profile for profile in profiles if profile.name != name]
        if len(remaining) == len(profiles):
            return False
        self.save_llm_profiles(remaining)
        return True

    # ------------------------------------------------- 角色 → 模型默认映射（阶段4）
    def _bindings_path(self) -> Path:
        return self.config_store_dir / AGENT_BINDINGS_FILENAME

    def get_agent_model_bindings(self) -> dict[str, str]:
        """读取全局「角色 → LLM Profile 名称」映射（缺失或损坏时返回空字典）。"""
        path = self._bindings_path()
        if not path.exists():
            return {}
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            logger.error("角色模型映射 %s 读取失败，按空映射处理: %s", path, exc)
            return {}
        raw = payload.get("bindings") if isinstance(payload, Mapping) else None
        if not isinstance(raw, Mapping):
            logger.error("角色模型映射 %s 结构非法（缺少 bindings 对象）", path)
            return {}
        return {
            str(key): str(value)
            for key, value in raw.items()
            if value is not None and str(value).strip()
        }

    def save_agent_model_bindings(self, bindings: Mapping[str, Any] | None) -> dict[str, str]:
        """整体替换全局角色→模型映射（不校验角色/Profile 是否存在，由 API 层把关）。"""
        cleaned = {
            str(key): str(value).strip()
            for key, value in (bindings or {}).items()
            if value is not None and str(value).strip()
        }
        path = self._bindings_path()
        payload = {"version": STORE_VERSION, "bindings": cleaned}
        text = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)
        tmp_path = path.with_suffix(path.suffix + ".tmp")
        tmp_path.write_text(text, encoding="utf-8")
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:  # pragma: no cover - Windows
            pass
        os.replace(tmp_path, path)
        return cleaned

    def update_agent_model_bindings(
        self,
        updates: Mapping[str, Any] | None = None,
        *,
        replace: bool = False,
    ) -> dict[str, str]:
        """增量（默认）或整体替换全局角色→模型映射。

        ``updates`` 的键是 ``role_id`` 或 :data:`DEFAULT_BINDING_KEY`；值为 ``None``
        表示删除该键（回退到全局兜底）。返回更新后的完整映射。
        """
        current: dict[str, str] = {} if replace else dict(self.get_agent_model_bindings())
        for key, value in (updates or {}).items():
            name = str(key)
            if value is None or not str(value).strip():
                current.pop(name, None)
            else:
                current[name] = str(value).strip()
        return self.save_agent_model_bindings(current)

    def available_llm_profile_names(self) -> list[str]:
        return [profile.name for profile in self.load_llm_profiles()]

    def resolve_agent_model(
        self,
        role_id: str,
        run_overrides: Mapping[str, Any] | None = None,
        *,
        profiles: Sequence[LLMProfile] | None = None,
        bindings: Mapping[str, str] | None = None,
    ) -> ResolvedAgentModel:
        """实时解析某角色的模型绑定。

        优先级：``run_overrides[role_id]`` > ``global_bindings[role_id]`` >
        ``global_bindings[DEFAULT_BINDING_KEY]`` > 首个可用 Profile。
        默认每次调用都重新读盘，因此**运行中热切换对下一次调用立即生效**；
        批量解析（如 26 个角色一次性出表）可传入预加载的 ``profiles`` / ``bindings``
        避免重复读盘与解密。
        """
        overrides = {
            str(key): str(value).strip()
            for key, value in (run_overrides or {}).items()
            if value is not None and str(value).strip()
        }
        if bindings is None:
            bindings = self.get_agent_model_bindings()
        if profiles is None:
            profiles = self.load_llm_profiles()
        profile_map = {profile.name: profile for profile in profiles}

        requested: str | None = None
        source = MODEL_SOURCE_UNBOUND
        if overrides.get(role_id):
            requested, source = overrides[role_id], MODEL_SOURCE_SESSION_OVERRIDE
        elif bindings.get(role_id):
            requested, source = bindings[role_id], MODEL_SOURCE_GLOBAL_DEFAULT
        elif bindings.get(DEFAULT_BINDING_KEY):
            requested, source = bindings[DEFAULT_BINDING_KEY], MODEL_SOURCE_GLOBAL_DEFAULT

        if requested and requested in profile_map:
            profile = profile_map[requested]
            return ResolvedAgentModel(
                role_id=role_id,
                llm_profile_name=profile.name,
                model=profile.model,
                provider=profile.provider,
                source=source,
                profile=profile,
            )
        if requested:
            logger.warning(
                "角色 %s 绑定的 LLM Profile %s 不存在，回退到首个可用 Profile", role_id, requested
            )
        if profile_map:
            profile = next(iter(profile_map.values()))
            return ResolvedAgentModel(
                role_id=role_id,
                llm_profile_name=profile.name,
                model=profile.model,
                provider=profile.provider,
                source=MODEL_SOURCE_FALLBACK,
                profile=profile,
            )
        return ResolvedAgentModel(role_id=role_id, source=MODEL_SOURCE_UNBOUND)

    def resolve_llm_profile_for_role(
        self,
        role_id: str,
        run_overrides: Mapping[str, Any] | None = None,
    ) -> LLMProfile | None:
        """:meth:`resolve_agent_model` 的 Profile 视图（无可用 Profile 时返回 ``None``）。"""
        return self.resolve_agent_model(role_id, run_overrides).profile

    # --------------------------------------------------------------- Template
    def load_templates(self) -> list[ContainerTemplate]:
        templates: list[ContainerTemplate] = []
        for raw in self._read_store(TEMPLATES_FILENAME):
            data = dict(raw)
            secret_env = raw.get("secret_env") or {}
            if isinstance(secret_env, Mapping):
                data["secret_env"] = {
                    str(key): self.vault.decrypt(value) for key, value in secret_env.items()
                }
            try:
                templates.append(ContainerTemplate.model_validate(data))
            except Exception as exc:
                logger.error("容器模板条目非法，已跳过: %s", exc)
        return templates

    def save_templates(self, templates: Iterable[ContainerTemplate]) -> list[ContainerTemplate]:
        stored: list[ContainerTemplate] = []
        payloads: list[dict[str, Any]] = []
        for template in templates:
            data = template.model_dump(mode="json")
            data["secret_env"] = {
                key: self.vault.encrypt(value) for key, value in template.secret_env.items()
            }
            payloads.append(data)
            stored.append(template)
        self._write_store(TEMPLATES_FILENAME, payloads)
        self.refresh_redactor()
        return stored

    def list_templates_view(self) -> list[dict[str, Any]]:
        return [redact_template(template) for template in self.load_templates()]

    def get_template(self, name: str) -> ContainerTemplate | None:
        for template in self.load_templates():
            if template.name == name:
                return template
        return None

    def upsert_templates(self, items: Sequence[Any]) -> list[ContainerTemplate]:
        """整体替换模板集合；``secret_env`` 中的脱敏占位符保留原密文。"""
        existing = {template.name: template for template in self.load_templates()}
        merged: list[ContainerTemplate] = []
        seen: set[str] = set()
        for item in items:
            template = (
                item.model_copy(deep=True)
                if isinstance(item, ContainerTemplate)
                else ContainerTemplate.model_validate(item)
            )
            if template.name in seen:
                raise ValueError(f"容器模板名称重复: {template.name}")
            seen.add(template.name)
            previous = existing.get(template.name)
            if previous is not None:
                for key, value in template.secret_env.items():
                    if is_redacted(value):
                        template.secret_env[key] = previous.secret_env.get(key, "")
                        logger.info(
                            "保留模板 %s 的 secret_env[%s] 原值（前端回传脱敏占位符）",
                            template.name,
                            key,
                        )
            merged.append(template)
        return self.save_templates(merged)

    def delete_template(self, name: str) -> bool:
        templates = self.load_templates()
        remaining = [template for template in templates if template.name != name]
        if len(remaining) == len(templates):
            return False
        self.save_templates(remaining)
        return True

    # ------------------------------------------------------- 单条 Upsert（阶段3）
    def upsert_llm_profile(self, name: str, item: LLMProfile | Mapping[str, Any]) -> LLMProfile:
        """按名称新增或更新**单条** LLM Profile（其他条目原样保留）。

        实现等价于「读全量 → 用同名条目替换 → 整体落盘」，因此密钥加密、
        脱敏占位符防覆盖与脱敏器刷新等行为与 :meth:`upsert_llm_profiles` 完全一致
        （前端局部保存不会误删其他条目）。返回传入的条目本身；若其中 ``api_key``
        是脱敏占位符，落盘值仍是原密文，调用方应重新读取以拿到最终视图。
        """
        target = (name or "").strip()
        if not target:
            raise ValueError("LLM Profile 名称不能为空")
        profile = (
            item.model_copy(deep=True)
            if isinstance(item, LLMProfile)
            else LLMProfile.model_validate(item)
        )
        if profile.name != target:
            raise ValueError(f"LLM Profile 名称不一致: path={target!r} body={profile.name!r}")
        merged: list[LLMProfile] = []
        replaced = False
        for existing in self.load_llm_profiles():
            if existing.name == target:
                merged.append(profile)
                replaced = True
            else:
                merged.append(existing)
        if not replaced:
            merged.append(profile)
        self.upsert_llm_profiles(merged)
        return profile

    def upsert_template(
        self, name: str, item: ContainerTemplate | Mapping[str, Any]
    ) -> ContainerTemplate:
        """按名称新增或更新**单条**容器模板（其他条目原样保留，语义同整体替换）。"""
        target = (name or "").strip()
        if not target:
            raise ValueError("容器模板名称不能为空")
        template = (
            item.model_copy(deep=True)
            if isinstance(item, ContainerTemplate)
            else ContainerTemplate.model_validate(item)
        )
        if template.name != target:
            raise ValueError(f"容器模板名称不一致: path={target!r} body={template.name!r}")
        merged: list[ContainerTemplate] = []
        replaced = False
        for existing in self.load_templates():
            if existing.name == target:
                merged.append(template)
                replaced = True
            else:
                merged.append(existing)
        if not replaced:
            merged.append(template)
        self.upsert_templates(merged)
        return template

    # --------------------------------------------------------------- 脱敏刷新
    @staticmethod
    def collect_secrets(
        profiles: Iterable[LLMProfile], templates: Iterable[ContainerTemplate]
    ) -> list[str]:
        secrets: list[str] = []
        for profile in profiles:
            if profile.api_key:
                secrets.append(profile.api_key)
            secrets.extend(extract_proxy_credentials(profile.http_proxy))
        for template in templates:
            secrets.extend(value for value in template.secret_env.values() if value)
        return secrets

    def refresh_redactor(self) -> int:
        """把当前所有密钥（含代理 URL 凭据）同步给脱敏器，返回生效条数。"""
        secrets = self.collect_secrets(self.load_llm_profiles(), self.load_templates())
        count = self._redactor.refresh(secrets)
        logger.debug("脱敏器已刷新，生效敏感串 %d 条", count)
        return count

    def seed_from_yaml(self, path: str | Path, *, overwrite: bool = False) -> dict[str, int]:
        """把 ``default_profiles.yaml`` 写入加密存储（默认仅在存储为空时）。"""
        profiles, templates = load_profile_seed(path)
        outcome = {"llm_profiles": 0, "templates": 0}
        if overwrite or not self.load_llm_profiles():
            self.save_llm_profiles(profiles)
            outcome["llm_profiles"] = len(profiles)
        if overwrite or not self.load_templates():
            self.save_templates(templates)
            outcome["templates"] = len(templates)
        self.refresh_redactor()
        return outcome

    # ------------------------------------------------------------------ 辅助
    def check_template_mounts(self, template: ContainerTemplate) -> list[str]:
        """返回该模板中不在 ``mount_whitelist`` 内的 host_path（不抛异常，仅告警）。"""
        whitelist = self.current_config().mount_whitelist
        offenders: list[str] = []
        for rule in template.mounts:
            try:
                validate_mount_rule(rule, whitelist)
            except MountRuleViolation:
                offenders.append(str(rule.host_path))
        return offenders
