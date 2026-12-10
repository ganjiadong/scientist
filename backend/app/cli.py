"""引导 CLI：``init-config``（生成 server.yaml / 主密钥 / 种子配置）与 ``hash-password``。

用法::

    python -m backend.app.cli init-config
    python -m backend.app.cli init-config --password 'your-pass' --data-dir ./data
    python -m backend.app.cli hash-password
    python -m backend.app.cli hash-password --password 'your-pass'
"""

from __future__ import annotations

import argparse
import getpass
import os
import secrets
import shutil
import sys
from pathlib import Path
from typing import Sequence

from .core.config_manager import ConfigManager, ServerConfig, dump_server_config
from .core.paths import configs_dir, repo_root, server_config_path
from .core.security import DEFAULT_ALLOWED_CIDRS, hash_password

PASSWORD_ENV_VAR = "SCIENTIST_PASSWORD"
DEFAULT_PROFILES_FILENAME = "default_profiles.yaml"
DEFAULT_PROFILES_EXAMPLE = "default_profiles.yaml.example"


class CliError(RuntimeError):
    """可预期的 CLI 使用错误（打印后以非 0 退出）。"""


def read_password(
    password: str | None,
    *,
    confirm: bool = True,
    prompt: str = "设置登录口令: ",
) -> str:
    """获取口令：命令行参数 > 环境变量 > 交互式输入。"""
    if password:
        return password
    env_password = os.environ.get(PASSWORD_ENV_VAR)
    if env_password:
        return env_password
    if not sys.stdin.isatty():
        raise CliError(
            f"非交互环境需要提供 --password 或设置 {PASSWORD_ENV_VAR} 环境变量"
        )
    first = getpass.getpass(prompt)
    if not first:
        raise CliError("口令不能为空")
    if confirm:
        second = getpass.getpass("再次输入以确认: ")
        if first != second:
            raise CliError("两次输入的口令不一致")
    return first


def _ensure_profiles_seed(configs_dir_path: Path) -> Path | None:
    """确保存在 ``default_profiles.yaml``：没有则从 ``.example`` 复制一份。"""
    target = configs_dir_path / DEFAULT_PROFILES_FILENAME
    if target.exists():
        return target
    example = configs_dir_path / DEFAULT_PROFILES_EXAMPLE
    if example.exists():
        shutil.copyfile(example, target)
        try:
            os.chmod(target, 0o600)
        except OSError:  # pragma: no cover - Windows
            pass
        return target
    return None


def build_server_config(
    *,
    host: str,
    port: int,
    data_dir: Path,
    allowed_cidrs: Sequence[str] | None,
    password: str,
    session_ttl_hours: int,
    mount_whitelist: Sequence[str] | None = None,
    trusted_proxies: Sequence[str] | None = ("127.0.0.1/32",),
) -> ServerConfig:
    cidrs: list[str] = list(allowed_cidrs or DEFAULT_ALLOWED_CIDRS)
    for required in DEFAULT_ALLOWED_CIDRS:
        if required not in cidrs:
            cidrs.append(required)
    return ServerConfig(
        host=host,
        port=port,
        data_dir=data_dir,
        allowed_cidrs=cidrs,
        trust_proxy_headers=False,
        trusted_proxies=list(trusted_proxies or []),
        mount_whitelist=list(mount_whitelist or [str(data_dir / "projects")]),
        password_hash=hash_password(password),
        token_secret=secrets.token_urlsafe(48),
        session_ttl_hours=session_ttl_hours,
    )


def init_config(
    *,
    config_path: str | Path | None = None,
    data_dir: str | Path | None = None,
    base_dir: str | Path | None = None,
    host: str = "127.0.0.1",
    port: int = 8765,
    allowed_cidrs: Sequence[str] | None = None,
    password: str | None = None,
    session_ttl_hours: int = 12,
    force: bool = False,
    seed_profiles: bool = True,
) -> dict[str, object]:
    """生成 ``server.yaml``、Fernet 主密钥，并把默认 profile 写入加密存储。"""
    root = Path(base_dir) if base_dir is not None else repo_root()
    target_config = Path(config_path) if config_path is not None else server_config_path()
    if not target_config.is_absolute():
        target_config = (root / target_config).resolve()

    if target_config.exists() and not force:
        raise CliError(
            f"配置文件已存在：{target_config}（如需覆盖请加 --force）"
        )

    resolved_data_dir = (
        Path(data_dir).expanduser().resolve()
        if data_dir is not None
        else (root / "data").resolve()
    )
    resolved_password = read_password(password)
    config = build_server_config(
        host=host,
        port=port,
        data_dir=resolved_data_dir,
        allowed_cidrs=allowed_cidrs,
        password=resolved_password,
        session_ttl_hours=session_ttl_hours,
    )

    target_config.parent.mkdir(parents=True, exist_ok=True)
    target_config.write_text(dump_server_config(config), encoding="utf-8")
    try:
        os.chmod(target_config, 0o600)
    except OSError:  # pragma: no cover - Windows
        pass

    manager = ConfigManager(server_config=config, data_dir=resolved_data_dir)
    manager.ensure_ready()

    seeded: dict[str, int] = {"llm_profiles": 0, "templates": 0}
    profiles_source: Path | None = None
    if seed_profiles:
        profiles_source = _ensure_profiles_seed(
            target_config.parent
            if target_config.parent.name == "configs"
            else configs_dir()
        )
        if profiles_source is not None:
            seeded = manager.seed_from_yaml(profiles_source)

    return {
        "config_path": str(target_config),
        "data_dir": str(resolved_data_dir),
        "master_key": str(manager.vault.key_path),
        "config_store": str(manager.config_store_dir),
        "profiles_source": str(profiles_source) if profiles_source else None,
        "seeded": seeded,
        "host": config.host,
        "port": config.port,
        "allowed_cidrs": list(config.allowed_cidrs),
    }


def hash_password_command(password: str | None = None) -> str:
    resolved = read_password(password, prompt="输入要哈希的口令: ")
    return hash_password(resolved)


# ---------------------------------------------------------------------------
# argparse
# ---------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="scientist-two",
        description="科研自动实验 Agent 平台 — 阶段1 引导工具",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    init_parser = subparsers.add_parser(
        "init-config", help="生成 configs/server.yaml、主密钥与默认 profile 加密存储"
    )
    init_parser.add_argument("--config", dest="config_path", default=None, help="server.yaml 输出路径")
    init_parser.add_argument("--data-dir", dest="data_dir", default=None, help="数据目录（默认 <repo>/data）")
    init_parser.add_argument("--base-dir", dest="base_dir", default=None, help="相对路径基准目录")
    init_parser.add_argument("--host", default="127.0.0.1", help="监听地址")
    init_parser.add_argument("--port", type=int, default=8765, help="监听端口")
    init_parser.add_argument(
        "--allowed-cidr",
        dest="allowed_cidrs",
        action="append",
        default=None,
        help="额外允许的来源 IP/CIDR，可重复（127.0.0.1/32 与 ::1/128 始终包含）",
    )
    init_parser.add_argument("--password", default=None, help="登录口令（省略则交互输入）")
    init_parser.add_argument(
        "--session-ttl-hours", type=int, default=12, help="Token 有效期（小时，默认 12）"
    )
    init_parser.add_argument("--force", action="store_true", help="覆盖已存在的 server.yaml")
    init_parser.add_argument(
        "--no-seed-profiles",
        dest="seed_profiles",
        action="store_false",
        help="不写默认 LLM Profile / 容器模板",
    )

    hash_parser = subparsers.add_parser("hash-password", help="生成 scrypt 口令哈希")
    hash_parser.add_argument("--password", default=None, help="口令（省略则交互输入）")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "init-config":
            outcome = init_config(
                config_path=args.config_path,
                data_dir=args.data_dir,
                base_dir=args.base_dir,
                host=args.host,
                port=args.port,
                allowed_cidrs=args.allowed_cidrs,
                password=args.password,
                session_ttl_hours=args.session_ttl_hours,
                force=args.force,
                seed_profiles=args.seed_profiles,
            )
            _print_init_summary(outcome)
            return 0
        if args.command == "hash-password":
            print(hash_password_command(args.password))
            return 0
    except CliError as exc:
        print(f"[错误] {exc}", file=sys.stderr)
        return 2
    except Exception as exc:  # pragma: no cover - 兜底
        print(f"[失败] {exc}", file=sys.stderr)
        return 1
    parser.print_help()
    return 2


def _print_init_summary(outcome: dict[str, object]) -> None:
    seeded = outcome.get("seeded") or {}
    print("初始化完成：")
    print(f"  server.yaml      : {outcome['config_path']}  (权限 0600)")
    print(f"  data_dir         : {outcome['data_dir']}")
    print(f"  Fernet 主密钥    : {outcome['master_key']}  (权限 0600)")
    print(f"  加密配置存储     : {outcome['config_store']}")
    if outcome.get("profiles_source"):
        print(
            f"  默认 profile 来源: {outcome['profiles_source']} "
            f"(llm={seeded.get('llm_profiles', 0)}, templates={seeded.get('templates', 0)})"
        )
    print(f"  监听             : {outcome['host']}:{outcome['port']}")
    print(f"  白名单           : {', '.join(outcome['allowed_cidrs'])}")  # type: ignore[arg-type]
    print()
    print("下一步：")
    print("  uvicorn backend.app.main:app --host 127.0.0.1 --port 8765")
    print("  curl http://127.0.0.1:8765/api/v1/health")


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
