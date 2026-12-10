"""测试夹具：真实临时目录 + 真实 SQLite + 真实 ASGI 调用（不 mock 核心逻辑）。"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator

import httpx
import pytest
import pytest_asyncio

from backend.app.core.config_manager import (
    ConfigManager,
    ServerConfig,
    ServerConfigWatcher,
    dump_server_config,
)
from backend.app.core.redactor import LogRedactor
from backend.app.core.security import hash_password
from backend.app.main import create_app

TEST_PASSWORD = "correct-horse-battery-9"
WRONG_PASSWORD = "wrong-password-000"
TOKEN_SECRET = "unit-test-token-secret-0123456789abcdef"
ALLOWED_IP = "127.0.0.1"
BLOCKED_IP = "10.1.2.3"


@dataclass
class TestSettings:
    """一套隔离的 server.yaml + data_dir（每个测试独立）。"""

    base_dir: Path
    config_path: Path
    data_dir: Path
    password: str = TEST_PASSWORD
    bump: int = field(default=0)  # 递增 utime，确保热重载一定能观察到 mtime 变化

    @property
    def db_path(self) -> Path:
        return self.data_dir / "scientist.db"

    @property
    def projects_dir(self) -> Path:
        return self.data_dir / "projects"

    @property
    def config_store_dir(self) -> Path:
        return self.data_dir / "config"

    @property
    def master_key_path(self) -> Path:
        return self.data_dir / ".master.key"

    def build_config(self, **overrides: Any) -> ServerConfig:
        payload: dict[str, Any] = {
            "host": "127.0.0.1",
            "port": 8765,
            "data_dir": self.data_dir,
            "allowed_cidrs": [ALLOWED_IP],
            "trust_proxy_headers": False,
            "trusted_proxies": [ALLOWED_IP],
            "mount_whitelist": [str(self.projects_dir)],
            "password_hash": hash_password(self.password),
            "token_secret": TOKEN_SECRET,
            "session_ttl_hours": 12,
        }
        payload.update(overrides)
        return ServerConfig(**payload)

    def _touch(self) -> None:
        self.bump += 1
        stat = self.config_path.stat()
        offset = self.bump * 10**9
        os.utime(self.config_path, ns=(stat.st_atime_ns + offset, stat.st_mtime_ns + offset))

    def write_config(self, *, bump: bool = True, **overrides: Any) -> Path:
        config = self.build_config(**overrides)
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        self.config_path.write_text(dump_server_config(config), encoding="utf-8")
        if bump:
            self._touch()
        return self.config_path

    def write_raw(self, text: str, *, bump: bool = True) -> Path:
        self.config_path.parent.mkdir(parents=True, exist_ok=True)
        self.config_path.write_text(text, encoding="utf-8")
        if bump:
            self._touch()
        return self.config_path


@pytest.fixture
def settings(tmp_path: Path) -> TestSettings:
    base = tmp_path / "repo"
    base.mkdir()
    result = TestSettings(
        base_dir=base, config_path=base / "configs" / "server.yaml", data_dir=base / "data"
    )
    result.data_dir.mkdir(parents=True, exist_ok=True)
    result.write_config(bump=False)
    return result


@pytest.fixture
def config_manager(settings: TestSettings) -> ConfigManager:
    watcher = ServerConfigWatcher(settings.config_path, base_dir=settings.base_dir)
    return ConfigManager(watcher=watcher, data_dir=settings.data_dir, redactor=LogRedactor())


@dataclass
class AppBundle:
    """运行中的 FastAPI 实例（lifespan 已启动）。"""

    app: Any
    settings: TestSettings

    @property
    def manager(self) -> ConfigManager:
        return self.app.state.config_manager

    @property
    def db(self) -> Any:
        return self.app.state.db

    @property
    def redactor(self) -> LogRedactor:
        return self.app.state.redactor

    def client(
        self,
        *,
        ip: str = ALLOWED_IP,
        headers: dict[str, str] | None = None,
        cookies: dict[str, str] | None = None,
    ) -> httpx.AsyncClient:
        transport = httpx.ASGITransport(app=self.app, client=(ip, 51234))
        return httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers=headers or {},
            cookies=cookies or {},
        )


@pytest_asyncio.fixture
async def app_bundle(settings: TestSettings) -> AsyncIterator[AppBundle]:
    app = create_app(
        config_path=settings.config_path,
        base_dir=settings.base_dir,
        data_dir=settings.data_dir,
        db_path=settings.db_path,
        # 显式指向不存在的产物目录：默认单测不受是否已构建前端影响（阶段3 单端口 SPA）
        frontend_dist=settings.base_dir / "no-frontend-dist",
    )
    async with app.router.lifespan_context(app):
        yield AppBundle(app=app, settings=settings)


async def login(
    client: httpx.AsyncClient, password: str = TEST_PASSWORD
) -> httpx.Response:
    return await client.post("/api/v1/auth/login", json={"password": password})


async def login_token(client: httpx.AsyncClient, password: str = TEST_PASSWORD) -> str:
    response = await login(client, password)
    assert response.status_code == 200, response.text
    return response.json()["access_token"]


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def authed_client(bundle: AppBundle, *, ip: str = ALLOWED_IP) -> httpx.AsyncClient:
    """返回带 Bearer Token 的**未开启**客户端（登录在临时客户端里完成）。"""
    async with bundle.client(ip=ip) as login_client:
        token = await login_token(login_client)
    return bundle.client(ip=ip, headers=bearer(token))
