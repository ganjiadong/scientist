"""API 依赖：配置中心、数据库会话、鉴权主体的统一入口。"""

from __future__ import annotations

from typing import Annotated

from fastapi import Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.config_manager import ConfigManager
from ..core.database import Database, get_session
from ..core.security import AuthService, TokenClaims, get_auth_service, require_principal


def get_config_manager(request: Request) -> ConfigManager:
    manager = getattr(request.app.state, "config_manager", None)
    if manager is None:  # pragma: no cover - 装配错误
        raise RuntimeError("config manager 未初始化")
    return manager


def get_database(request: Request) -> Database:
    database = getattr(request.app.state, "db", None)
    if database is None:  # pragma: no cover - 装配错误
        raise RuntimeError("database 未初始化")
    return database


ConfigDep = Annotated[ConfigManager, Depends(get_config_manager)]
DatabaseDep = Annotated[Database, Depends(get_database)]
DbSessionDep = Annotated[AsyncSession, Depends(get_session)]
AuthServiceDep = Annotated[AuthService, Depends(get_auth_service)]
PrincipalDep = Annotated[TokenClaims, Depends(require_principal)]

__all__ = [
    "AuthServiceDep",
    "ConfigDep",
    "DatabaseDep",
    "DbSessionDep",
    "PrincipalDep",
    "get_config_manager",
    "get_database",
]
