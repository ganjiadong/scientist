"""FastAPI 应用装配：安全网关 → 配置中心 → 数据库 → 路由。

中间件顺序（Starlette 后加入者在外层）：
``IPWhitelistMiddleware`` → ``AuthGateMiddleware`` → 路由。
即：非白名单来源先吃 403，白名单内的未认证请求才会吃 401。
"""

from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from .agent.orchestrator import PipelineHub
from .api import (
    routes_auth,
    routes_config,
    routes_pipelines,
    routes_projects,
    routes_sessions,
    routes_ws,
)
from .api.schemas import HealthResponse
from .core.config_manager import ConfigManager, ServerConfigWatcher
from .core.database import DEFAULT_DB_FILENAME, Database, ensure_parent_dir
from .core.paths import is_within, repo_root, server_config_path
from .core.redactor import LogRedactor
from .core.security import (
    DEFAULT_COOKIE_NAME,
    AuthGateMiddleware,
    AuthService,
    IPWhitelistMiddleware,
    LoginRateLimiter,
    SecurityPolicyCache,
)
from .runtime.task_manager import RuntimeHub


APP_NAME = "ScientistTwo Research Agent Platform"
APP_VERSION = "0.1.0"
#: 前端构建产物目录可用环境变量覆盖（默认 ``{repo_root}/frontend/dist``）
FRONTEND_DIST_ENV_VAR = "SCIENTIST_FRONTEND_DIST"
#: SPA Fallback **绝不**吞掉这些前缀：不存在的 ``/api/v1/...`` 必须返回真实 404 JSON
SPA_EXCLUDED_PREFIXES: tuple[str, ...] = ("/api", "/docs", "/redoc", "/openapi.json")

logger = logging.getLogger("app.main")


def _config_loaded(manager: ConfigManager) -> bool:
    watcher = manager.watcher
    return bool(watcher.loaded) if watcher is not None else True


def resolve_frontend_dist(candidate: str | Path | None = None) -> Path | None:
    """解析前端产物目录；``index.html`` 不存在时返回 ``None``（退化为纯 API 服务）。"""
    if candidate is not None:
        path = Path(candidate)
    else:
        override = os.environ.get(FRONTEND_DIST_ENV_VAR)
        path = Path(override) if override else repo_root() / "frontend" / "dist"
    try:
        resolved = path.expanduser().resolve()
    except OSError:  # pragma: no cover - 极端路径错误
        return None
    return resolved if (resolved / "index.html").is_file() else None

def create_app(
    *,
    config_path: str | Path | None = None,
    base_dir: str | Path | None = None,
    data_dir: str | Path | None = None,
    db_path: str | Path | None = None,
    config_manager: ConfigManager | None = None,
    database: Database | None = None,
    redactor: LogRedactor | None = None,
    frontend_dist: str | Path | None = None,
) -> FastAPI:
    """构建应用（支持注入配置中心/数据库/前端产物目录，便于测试）。"""
    redactor = redactor or LogRedactor()
    if config_manager is None:
        resolved_config = Path(config_path) if config_path is not None else server_config_path()
        watcher = ServerConfigWatcher(resolved_config, base_dir=base_dir)
        config_manager = ConfigManager(watcher=watcher, data_dir=data_dir, redactor=redactor)
    redactor = config_manager.redactor

    config = config_manager.current_config()
    resolved_data_dir = Path(data_dir) if data_dir is not None else Path(config.data_dir)
    resolved_db_path = Path(db_path) if db_path is not None else resolved_data_dir / DEFAULT_DB_FILENAME
    if database is None:
        database = Database(resolved_db_path)

    auth_service = AuthService(
        config_provider=config_manager.current_config, cookie_name=DEFAULT_COOKIE_NAME
    )
    policy_cache = SecurityPolicyCache()
    login_rate_limiter = LoginRateLimiter()
    expose_docs = bool(config.expose_docs)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        db: Database = app.state.db
        ensure_parent_dir(db.target)
        await db.create_all()
        manager: ConfigManager = app.state.config_manager
        try:
            manager.ensure_ready()
            manager.refresh_redactor()
        except Exception:  # pragma: no cover - 初始化失败不应阻止服务启动
            logger.exception("配置中心初始化失败（主密钥/配置目录）")
        # 阶段2：挂载运行时枢纽（适配器注册表 + 任务管理器 + GPU 租约）
        hub = RuntimeHub(
            database=db,
            redactor=manager.redactor,
            config_manager=manager,
        )
        app.state.runtime = hub
        try:
            report = await hub.reconcile_on_startup()
            logger.info("启动状态对账：%s", report.model_dump())
        except Exception:  # pragma: no cover - 对账失败不应阻止服务启动
            logger.exception("启动状态对账失败（残留 running 状态可能不准确）")
        # 阶段4：挂载流水线运行时池（ScientistTwo 6 阶段状态机 + 可脚本化 Stub）
        app.state.pipelines = PipelineHub(database=db, config_manager=manager)
        logger.info("流水线运行时池已就绪（子 Agent 默认全部为可脚本化 Stub）")
        logger.info(
            "%s v%s 就绪：data_dir=%s db=%s",
            APP_NAME,
            APP_VERSION,
            manager.data_dir,
            db.target,
        )
        try:
            yield
        finally:
            try:
                await app.state.pipelines.shutdown()
            except Exception:  # pragma: no cover - 停机路径尽力而为
                logger.exception("停机清理在跑流水线失败")
            try:
                await hub.shutdown()
            except Exception:  # pragma: no cover - 停机路径尽力而为
                logger.exception("停机清理在跑任务失败")
            await db.dispose()
            logger.info("数据库连接已释放")

    app = FastAPI(
        title=APP_NAME,
        version=APP_VERSION,
        description="阶段2：共用文件引擎 / 方案A 容器执行器 / 异步任务管理 / 偏移量日志流",
        lifespan=lifespan,
        # 文档与 OpenAPI 默认关闭（server.yaml 的 auth.expose_docs 控制，改动需重启）
        docs_url="/docs" if expose_docs else None,
        redoc_url="/redoc" if expose_docs else None,
        openapi_url="/openapi.json" if expose_docs else None,
    )
    app.state.config_manager = config_manager
    app.state.db = database
    app.state.auth_service = auth_service
    app.state.redactor = redactor
    app.state.policy_cache = policy_cache
    app.state.login_rate_limiter = login_rate_limiter
    app.state.expose_docs = expose_docs

    # 先加鉴权、后加白名单 → 白名单位于最外层
    app.add_middleware(AuthGateMiddleware, auth_service=auth_service)
    app.add_middleware(
        IPWhitelistMiddleware,
        config_provider=config_manager.current_config,
        policy_cache=policy_cache,
    )

    app.include_router(routes_auth.router)
    app.include_router(routes_config.router)
    app.include_router(routes_projects.router)

    app.include_router(routes_sessions.router)
    app.include_router(routes_pipelines.router)
    app.include_router(routes_ws.router)

    @app.get("/api/v1/health", response_model=HealthResponse, tags=["system"])
    async def health(request: Request) -> HealthResponse:
        """健康检查（免登录，但仍受 IP 白名单限制）。"""
        db: Database = request.app.state.db
        snapshot: dict[str, Any] = await db.health()
        manager: ConfigManager = request.app.state.config_manager
        policy = request.app.state.policy_cache.current
        return HealthResponse(
            status="ok" if snapshot.get("wal_enabled") else "degraded",
            sqlite_wal_enabled=bool(snapshot.get("wal_enabled")),
            allowed_cidrs_count=len(policy.allowed_cidrs),
            config_loaded=_config_loaded(manager),
            journal_mode=snapshot.get("journal_mode"),
            database=str(db.target),
            version=APP_VERSION,
        )

    # ------------------------------------------------------------------
    # 阶段3：单端口 SPA 托管（前端产物存在时才挂载，不影响纯 API 部署与测试）
    # ------------------------------------------------------------------
    spa_dir = resolve_frontend_dist(frontend_dist)
    app.state.frontend_dist = str(spa_dir) if spa_dir is not None else None

    if spa_dir is None:

        @app.get("/", include_in_schema=False)
        async def root() -> dict[str, str]:
            return {
                "name": APP_NAME,
                "version": APP_VERSION,
                "docs": "/docs" if expose_docs else "disabled",
                "health": "/api/v1/health",
            }

    else:
        assets_dir = spa_dir / "assets"
        if assets_dir.is_dir():
            app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")
        index_file = spa_dir / "index.html"

        @app.get("/", include_in_schema=False)
        async def spa_root() -> FileResponse:
            return FileResponse(index_file, media_type="text/html")

        @app.get("/{full_path:path}", include_in_schema=False)
        async def spa_fallback(full_path: str) -> FileResponse:
            """SPA Fallback：命中真实静态文件则直出，否则回 ``index.html``。

            **硬约束**：``/api``、``/docs``、``/redoc``、``/openapi.json`` 前缀一律
            不参与 Fallback，未匹配到路由的 ``/api/v1/...`` 必须返回真实的 404 JSON，
            绝不能被 ``index.html`` 吞掉（否则前端会把 404 当成成功响应解析）。
            """
            path = "/" + (full_path or "").lstrip("/")
            for prefix in SPA_EXCLUDED_PREFIXES:
                if path == prefix or path.startswith(prefix + "/"):
                    raise HTTPException(status_code=404, detail=f"Not Found: {path}")
            if full_path:
                candidate = (spa_dir / full_path).resolve()
                if candidate.is_file() and is_within(candidate, spa_dir):
                    return FileResponse(candidate)
            return FileResponse(index_file, media_type="text/html")

        logger.info("已挂载前端产物：%s", spa_dir)

    return app


app = create_app()


def run() -> None:  # pragma: no cover - 开发期直接运行
    import uvicorn

    config = ServerConfigWatcher(server_config_path()).current()
    uvicorn.run("backend.app.main:app", host=config.host, port=config.port, log_level="info")


if __name__ == "__main__":  # pragma: no cover
    run()
