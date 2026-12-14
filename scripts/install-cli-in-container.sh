#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# 在项目容器内安装外部 Agent CLI（codex / claude / 自定义）
#
# 用法：
#   ./scripts/install-cli-in-container.sh <container_name> [codex|claude|all]
#
# 例：
#   ./scripts/install-cli-in-container.sh pf_proj_1 codex
#   ./scripts/install-cli-in-container.sh pf_proj_1 all
#
# 说明：
# - 容器名可在控制台「项目容器」状态条上看到，或 `docker ps --format '{{.Names}}'`；
# - 脚本只在容器内执行 `npm install -g`，**不修改宿主机** ~/.codex / ~/.claude；
# - 容器内已配置的代理（HTTP_PROXY / HTTPS_PROXY / NO_PROXY）会原样透传；
# - 安装完成后自动跑 `<cli> --version` 验证，并打印 UI 里「探测容器 CLI」应看到的结果；
# - 需要容器内有 node / npm（官方 python 镜像默认没有 → 脚本会提示先装 Node）。
# ---------------------------------------------------------------------------
set -euo pipefail

DOCKER_BIN="${PAPER_FACTORY_DOCKER_BIN:-docker}"

usage() {
  cat <<'EOF'
用法: ./scripts/install-cli-in-container.sh <container_name> [codex|claude|all]

  container_name  项目 1:1 容器名（docker ps 可见）
  codex           安装 @openai/codex
  claude          安装 @anthropic-ai/claude-code
  all             两个都装（默认）

可选环境变量：
  PAPER_FACTORY_DOCKER_BIN  自定义 docker 可执行文件（默认 docker）
  NPM_REGISTRY              国内加速：https://registry.npmmirror.com
EOF
}

if [[ $# -lt 1 || "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 1
fi

CONTAINER="$1"
TARGET="${2:-all}"

case "$TARGET" in
  codex | claude | all) ;;
  *)
    echo "未知目标：$TARGET（允许 codex / claude / all）" >&2
    exit 2
    ;;
esac

if ! command -v "$DOCKER_BIN" >/dev/null 2>&1; then
  echo "找不到 docker（$DOCKER_BIN）：请安装 Docker，或用 PAPER_FACTORY_DOCKER_BIN 指定路径" >&2
  exit 3
fi

if ! "$DOCKER_BIN" inspect -f '{{.State.Running}}' "$CONTAINER" >/dev/null 2>&1; then
  echo "容器 $CONTAINER 不存在：请先在控制台启动项目容器" >&2
  exit 4
fi

if [[ "$("$DOCKER_BIN" inspect -f '{{.State.Running}}' "$CONTAINER")" != "true" ]]; then
  echo "容器 $CONTAINER 未在运行：请先在控制台「启动」该项目的 1:1 容器" >&2
  exit 5
fi

# 代理与 registry 透传（只作用于本次 exec，不写进容器全局环境）
ENV_ARGS=()
for name in HTTP_PROXY HTTPS_PROXY http_proxy https_proxy NO_PROXY no_proxy; do
  if [[ -n "${!name:-}" ]]; then
    ENV_ARGS+=(-e "$name=${!name}")
  fi
done
if [[ -n "${NPM_REGISTRY:-}" ]]; then
  ENV_ARGS+=(-e "NPM_CONFIG_REGISTRY=$NPM_REGISTRY")
fi

echo "==> 检查容器 $CONTAINER 内的 node / npm"
if ! "$DOCKER_BIN" exec ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} "$CONTAINER" sh -lc 'command -v node && command -v npm'; then
  cat >&2 <<'EOF'
容器内没有 node / npm：外部 CLI 用 npm 分发，必须先装 Node。
任选其一：
  1) 换带 Node 的镜像（推荐）：控制台 → 项目 → 编辑容器配置 → 镜像改成 node:20-slim 或 your-image-with-node；
  2) 在容器内装 Node：
     docker exec -i <container> sh -lc 'apt-get update && apt-get install -y curl && curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && apt-get install -y nodejs'
     （Debian/Ubuntu 镜像；Alpine 用 apk add --no-cache nodejs npm）
EOF
  exit 6
fi

install_one() {
  local label="$1"
  local pkg="$2"
  local bin="$3"
  echo "==> 安装 $label（$pkg）"
  if ! "$DOCKER_BIN" exec -i ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} "$CONTAINER" sh -lc "npm install -g $pkg"; then
    echo "安装 $label 失败：请检查容器内网络 / 代理 / registry" >&2
    return 1
  fi
  echo "==> 验证 $bin --version"
  if "$DOCKER_BIN" exec -i ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} "$CONTAINER" sh -lc "command -v $bin && ($bin --version 2>&1 | head -n 1)"; then
    echo "✅ $label 已就绪"
  else
    echo "⚠️  $pkg 安装成功但 $bin 不在 PATH：检查 npm 全局 bin 目录（npm prefix -g）" >&2
    return 1
  fi
}

FAILED=0
if [[ "$TARGET" == "codex" || "$TARGET" == "all" ]]; then
  install_one "Codex CLI" "@openai/codex" "codex" || FAILED=1
fi
if [[ "$TARGET" == "claude" || "$TARGET" == "all" ]]; then
  install_one "Claude Code CLI" "@anthropic-ai/claude-code" "claude" || FAILED=1
fi

echo
if [[ "$FAILED" -ne 0 ]]; then
  echo "有组件安装失败：修好网络/镜像后可重复执行本脚本（幂等）。" >&2
  exit 7
fi

cat <<EOF
全部完成。回到控制台：
  「Agent 流程」页 → 项目容器状态条 → 点「探测容器 CLI」，应看到 codex ✓ / claude ✓。
之后即可把角色的 Runner 执行位置切成「项目容器内」（in_container）。
EOF
