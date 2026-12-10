"""SQLite WAL 异步引擎与会话管理。

每条新连接都会自动执行：``PRAGMA journal_mode=WAL``、``PRAGMA foreign_keys=ON``、
``PRAGMA busy_timeout=5000``，保证并发读写不互相阻塞、外键约束真正生效。
"""

from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

from fastapi import Request
from sqlalchemy import event, text
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import StaticPool

from .models import Base

logger = logging.getLogger("app.database")

WAL_PRAGMA = "PRAGMA journal_mode=WAL"
FOREIGN_KEYS_PRAGMA = "PRAGMA foreign_keys=ON"
BUSY_TIMEOUT_PRAGMA = "PRAGMA busy_timeout=5000"
STARTUP_PRAGMAS = (WAL_PRAGMA, FOREIGN_KEYS_PRAGMA, BUSY_TIMEOUT_PRAGMA)

DEFAULT_DB_FILENAME = "scientist.db"
MEMORY_TARGETS = (":memory:", "memory:", "sqlite://")


def is_memory_target(target: str | Path | None) -> bool:
    return str(target) in MEMORY_TARGETS


def build_database_url(target: str | Path) -> tuple[URL, bool]:
    """返回 ``(URL, 是否内存数据库)``。"""
    text_target = str(target)
    if text_target in MEMORY_TARGETS:
        return URL.create("sqlite+aiosqlite", database=":memory:"), True
    absolute = Path(text_target).expanduser().resolve()
    return URL.create("sqlite+aiosqlite", database=str(absolute)), False


class Database:
    """异步引擎 + ``async_sessionmaker`` 的薄封装。"""

    def __init__(
        self,
        target: str | Path,
        *,
        echo: bool = False,
        connect_timeout_pragmas: bool = True,
    ) -> None:
        self.target = target
        self.url, self.is_memory = build_database_url(target)
        engine_kwargs: dict[str, Any] = {"echo": echo, "future": True}
        if self.is_memory:
            engine_kwargs["poolclass"] = StaticPool
            engine_kwargs["connect_args"] = {"check_same_thread": False}
        self.engine: AsyncEngine = create_async_engine(self.url, **engine_kwargs)
        if connect_timeout_pragmas and not self.is_memory:
            event.listen(self.engine.sync_engine, "connect", self._apply_pragmas)
        elif connect_timeout_pragmas:
            # 内存库无法启用 WAL，但仍需要外键与 busy_timeout
            event.listen(self.engine.sync_engine, "connect", self._apply_memory_pragmas)
        self.session_factory: async_sessionmaker[AsyncSession] = async_sessionmaker(
            bind=self.engine, expire_on_commit=False, class_=AsyncSession
        )

    # ------------------------------------------------------------------ PRAGMA
    @staticmethod
    def _apply_pragmas(dbapi_connection: Any, _record: Any) -> None:
        cursor = dbapi_connection.cursor()
        try:
            for statement in STARTUP_PRAGMAS:
                cursor.execute(statement)
        finally:
            cursor.close()

    @staticmethod
    def _apply_memory_pragmas(dbapi_connection: Any, _record: Any) -> None:
        cursor = dbapi_connection.cursor()
        try:
            for statement in (FOREIGN_KEYS_PRAGMA, BUSY_TIMEOUT_PRAGMA):
                cursor.execute(statement)
        finally:
            cursor.close()

    # ------------------------------------------------------------------ 生命周期
    async def create_all(self) -> None:
        async with self.engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        logger.info("数据库表已就绪: %s", self.url)

    async def drop_all(self) -> None:
        async with self.engine.begin() as connection:
            await connection.run_sync(Base.metadata.drop_all)

    async def dispose(self) -> None:
        await self.engine.dispose()

    async def close(self) -> None:
        await self.dispose()

    @asynccontextmanager
    async def session(self) -> AsyncIterator[AsyncSession]:
        """事务性会话：正常退出自动 commit，异常自动 rollback。"""
        session = self.session_factory()
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise
        finally:
            await session.close()

    # ------------------------------------------------------------------ 诊断
    async def pragma_value(self, pragma: str) -> str | None:
        async with self.engine.connect() as connection:
            result = await connection.exec_driver_sql(f"PRAGMA {pragma}")
            value = result.scalar()
        return None if value is None else str(value)

    async def journal_mode(self) -> str:
        return (await self.pragma_value("journal_mode") or "").lower()

    async def wal_enabled(self) -> bool:
        return (await self.journal_mode()) == "wal"

    async def health(self) -> dict[str, Any]:
        try:
            mode = await self.journal_mode()
            foreign_keys = await self.pragma_value("foreign_keys")
            busy_timeout = await self.pragma_value("busy_timeout")
        except Exception as exc:  # pragma: no cover - 数据库不可用时的兜底
            logger.error("数据库健康检查失败: %s", exc)
            return {
                "ok": False,
                "journal_mode": None,
                "wal_enabled": False,
                "foreign_keys": None,
                "busy_timeout": None,
                "error": str(exc),
            }
        return {
            "ok": mode == "wal",
            "journal_mode": mode,
            "wal_enabled": mode == "wal",
            "foreign_keys": foreign_keys,
            "busy_timeout": busy_timeout,
            "target": str(self.target),
        }

    async def table_names(self) -> list[str]:
        async with self.engine.connect() as connection:
            result = await connection.execute(
                text("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            )
            return [row[0] for row in result]


def is_sqlite_file(target: str | Path) -> bool:
    path = Path(str(target))
    return path.exists() and path.is_file()


async def get_session(request: Request) -> AsyncIterator[AsyncSession]:
    """FastAPI 依赖：从 ``app.state.db`` 取会话。"""
    database: Database = request.app.state.db
    async with database.session() as session:
        yield session


def ensure_parent_dir(target: str | Path) -> Path:
    """创建 SQLite 文件所在目录（``:memory:`` 直接返回 CWD）。"""
    if is_memory_target(target):
        return Path(os.getcwd())
    path = Path(str(target)).expanduser().resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    return path.parent
