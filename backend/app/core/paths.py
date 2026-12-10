"""仓库路径解析与路径穿越防护。

阶段1 的所有组件（配置、主密钥、SQLite、项目工作区）都通过本模块定位路径，
避免各处硬编码相对路径导致 CWD 变化时行为漂移。
"""

from __future__ import annotations

import os
from pathlib import Path

HOME_ENV_VAR = "SCIENTIST_HOME"
SERVER_CONFIG_ENV_VAR = "SCIENTIST_SERVER_CONFIG"


class PathEscapesRootError(ValueError):
    """目标路径落在允许的根目录之外（疑似路径穿越）。"""


def repo_root() -> Path:
    """仓库根目录：可用 ``SCIENTIST_HOME`` 覆盖，默认按本文件位置回推。"""
    override = os.environ.get(HOME_ENV_VAR)
    if override:
        return Path(override).expanduser().resolve()
    return Path(__file__).resolve().parents[3]


def configs_dir() -> Path:
    return repo_root() / "configs"


def server_config_path() -> Path:
    """``server.yaml`` 路径：可用 ``SCIENTIST_SERVER_CONFIG`` 覆盖。"""
    override = os.environ.get(SERVER_CONFIG_ENV_VAR)
    if override:
        return Path(override).expanduser().resolve()
    return configs_dir() / "server.yaml"


def default_data_dir() -> Path:
    return repo_root() / "data"


def resolve_under(base: str | Path, candidate: str | Path) -> Path:
    """把 ``candidate`` 解析为绝对路径；相对路径以 ``base`` 为基准。"""
    path = Path(candidate).expanduser()
    if not path.is_absolute():
        path = Path(base) / path
    return path.resolve()


def realpath(path: str | Path) -> str:
    return os.path.realpath(os.fspath(path))


def is_within(path: str | Path, root: str | Path) -> bool:
    """``realpath`` 之后判断 ``path`` 是否等于或位于 ``root`` 之下。"""
    target = os.path.normcase(realpath(path))
    base = os.path.normcase(realpath(root)).rstrip(os.sep)
    if not base:  # 文件系统根目录
        return True
    return target == base or target.startswith(base + os.sep)


def ensure_within(path: str | Path, root: str | Path, *, label: str = "path") -> Path:
    """校验通过后返回规范化（realpath）路径，否则抛 :class:`PathEscapesRootError`。"""
    if not is_within(path, root):
        raise PathEscapesRootError(
            f"{label} escapes allowed root: {os.fspath(path)!r} not under {os.fspath(root)!r}"
        )
    return Path(realpath(path))
