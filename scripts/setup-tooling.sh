#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# 宿主机统一 CLI 工具链一键准备（Phase 1 · CLI-Only 执行引擎）
#
# 目标：宿主机只维护**一份** CLI 工具链（便携版 Node 运行时 + 默认 claude wrapper，
#       可选 codex / dsh），所有项目 1:1 容器启动时自动**只读**挂载到 /opt/pf-tools:ro 并追加到 PATH，
#       因此任意官方 Python / PyTorch / CUDA 镜像都**不需要**预装 Node / npm。
#
# 用法：
#   ./scripts/setup-tooling.sh                   # 默认只装 claude（便携版 Node + @anthropic-ai/claude-code）
#   ./scripts/setup-tooling.sh claude            # 只装 @anthropic-ai/claude-code
#   ./scripts/setup-tooling.sh codex             # 按需增量安装 @openai/codex
#   ./scripts/setup-tooling.sh dsh               # 按需链接/拷贝本机已有的 dsh
#   ./scripts/setup-tooling.sh all               # 全装（claude + codex + dsh）
#   ./scripts/setup-tooling.sh --use-host-node   # 复用宿主机 node（不下载便携版）
#
# 目录布局（<TOOLING_DIR> = $PAPER_FACTORY_TOOLING_DIR 或 <仓库根>/.tooling）：
#   .tooling/
#     ├── node/           便携版 Node.js（bin/node、bin/npm；--use-host-node 时为指向宿主 node 的软链）
#     ├── npm-global/     npm --prefix 安装的 @anthropic-ai/claude-code（按需再装 @openai/codex）
#     └── bin/            自包含 wrapper（claude / codex / dsh）→ 容器内 /opt/pf-tools/bin
#
# 可选环境变量：
#   PAPER_FACTORY_TOOLING_DIR  工具链目录（默认 <仓库根>/.tooling）
#   NPM_REGISTRY               npm 源（如 https://registry.npmmirror.com）
#   HTTP_PROXY / HTTPS_PROXY / NO_PROXY  下载与 npm 安装的代理（只作用于本脚本）
#   NODE_VERSION               便携版 Node 版本（默认 v20.18.1 LTS）
#   DSH_SOURCE                 本机已有的 dsh/deepseek 可执行文件（绝对路径）；不设时按 PATH 查找
#
# 安装完成后自动 `--version` 验收；随后**重建/重启项目容器**即可全项目共享同一份 CLI。
# 说明：脚本只写 <TOOLING_DIR>，**不修改**宿主机 ~/.codex / ~/.claude / ~/.dsh。
# ---------------------------------------------------------------------------
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

TOOLING_DIR="${PAPER_FACTORY_TOOLING_DIR:-${REPO_ROOT}/.tooling}"
if [[ "${TOOLING_DIR}" != /* ]]; then
  TOOLING_DIR="${REPO_ROOT}/${TOOLING_DIR}"
fi
NODE_DIR="${TOOLING_DIR}/node"
NPM_PREFIX="${TOOLING_DIR}/npm-global"
BIN_DIR="${TOOLING_DIR}/bin"
NODE_VERSION="${NODE_VERSION:-v20.18.1}"
CONTAINER_MOUNT="/opt/pf-tools"

USE_HOST_NODE=0
TARGETS=()

usage() {
  cat <<'EOF'
用法: ./scripts/setup-tooling.sh [--use-host-node] [claude|codex|dsh|all]

  （无参数）       默认只装 claude（便携版 Node + @anthropic-ai/claude-code）
  claude           安装 @anthropic-ai/claude-code（默认引擎）
  codex            按需安装 @openai/codex
  dsh              按需链接/拷贝本机已有的 dsh（DSH = DeepSeek Harness CLI）
  all              三个都准备（claude + codex + dsh）

可选环境变量：
  PAPER_FACTORY_TOOLING_DIR  工具链目录（默认 <仓库根>/.tooling）
  NPM_REGISTRY               npm 源（如 https://registry.npmmirror.com）
  HTTP_PROXY / HTTPS_PROXY   下载与 npm 安装的代理（只作用于本脚本）
  NODE_VERSION               便携版 Node 版本（默认 v20.18.1 LTS）
  DSH_SOURCE                 本机已有的 dsh 路径（默认从 PATH 查找）
EOF
}

for arg in "$@"; do
  case "${arg}" in
    -h|--help) usage; exit 0 ;;
    --use-host-node) USE_HOST_NODE=1 ;;
    codex|claude|dsh) TARGETS+=("${arg}") ;;
    all) TARGETS=(codex claude dsh) ;;
    *)
      echo "[setup-tooling] 未知参数: ${arg}" >&2
      usage >&2
      exit 2
      ;;
  esac
done
if [[ ${#TARGETS[@]} -eq 0 ]]; then
  TARGETS=(claude)
fi

log() { printf '[setup-tooling] %s\n' "$*"; }
fail() { printf '[setup-tooling] 错误: %s\n' "$*" >&2; exit 1; }

has_target() {
  local needle="$1"
  for item in "${TARGETS[@]}"; do
    [[ "${item}" == "${needle}" ]] && return 0
  done
  return 1
}

log "仓库根目录: ${REPO_ROOT}"
log "工具链目录: ${TOOLING_DIR}"
log "目标组件  : ${TARGETS[*]}"

mkdir -p "${NODE_DIR}" "${NPM_PREFIX}" "${BIN_DIR}"

# ---------------------------------------------------------------------------
# 1) 便携版 Node.js（或 --use-host-node 复用宿主 node）
# ---------------------------------------------------------------------------
if [[ "${USE_HOST_NODE}" -eq 1 ]]; then
  HOST_NODE="$(command -v node || true)"
  [[ -n "${HOST_NODE}" ]] || fail "宿主机没有 node：请先安装 Node.js，或去掉 --use-host-node 让脚本下载便携版"
  mkdir -p "${NODE_DIR}/bin"
  # 必须**拷贝真实二进制**：软链指向宿主绝对路径，容器内只读挂载 <TOOLING_DIR> 后必然断链
  # （宿主机 `/usr/bin/node` 在容器里通常不存在，或指向另一份 node）。
  HOST_NODE="$(readlink -f "${HOST_NODE}" 2>/dev/null || echo "${HOST_NODE}")"
  cp -fL "${HOST_NODE}" "${NODE_DIR}/bin/node"
  chmod +x "${NODE_DIR}/bin/node"
  HOST_NPM="$(command -v npm || true)"
  if [[ -n "${HOST_NPM}" ]]; then
    HOST_NPM="$(readlink -f "${HOST_NPM}" 2>/dev/null || echo "${HOST_NPM}")"
    cp -fL "${HOST_NPM}" "${NODE_DIR}/bin/npm"
    chmod +x "${NODE_DIR}/bin/npm"
  fi
  log "复用宿主机 node（已拷贝真实二进制）: ${HOST_NODE}${HOST_NPM:+（npm: ${HOST_NPM}）}"
  log "⚠️  --use-host-node 拷的是宿主机那份 node 二进制：若宿主机与容器镜像的 glibc 差异较大"
  log "    （例如宿主 Ubuntu 24.04 / 容器 CentOS 7 或 Alpine/musl），容器内可能报 GLIBC_x.y not found。"
  log "    这种情况请去掉 --use-host-node 重新运行，改用便携版 Node（官方构建，兼容面更宽）。"
elif [[ -x "${NODE_DIR}/bin/node" ]]; then
  log "便携版 Node 已存在: $("${NODE_DIR}/bin/node" --version 2>/dev/null || echo unknown)"
else
  case "$(uname -s)" in
    Linux) NODE_OS="linux" ;;
    Darwin) NODE_OS="darwin" ;;
    *) fail "当前系统 $(uname -s) 不支持便携版 Node 下载；请用 --use-host-node 复用宿主 node" ;;
  esac
  case "$(uname -m)" in
    x86_64|amd64) NODE_ARCH="x64" ;;
    aarch64|arm64) NODE_ARCH="arm64" ;;
    *) fail "不支持的架构 $(uname -m)（便携版只提供 linux-x64 / linux-arm64 / darwin-*）" ;;
  esac
  ARCHIVE="node-${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}.tar.gz"
  URL="https://nodejs.org/dist/${NODE_VERSION}/${ARCHIVE}"
  if [[ "${NPM_REGISTRY:-}" == *npmmirror* ]]; then
    URL="https://npmmirror.com/mirrors/node/${NODE_VERSION}/${ARCHIVE}"
  fi
  if [[ -n "${HTTPS_PROXY:-}${HTTP_PROXY:-}" ]]; then
    log "使用代理: ${HTTPS_PROXY:-${HTTP_PROXY}}"
  fi
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "${TMP_DIR:-}"' EXIT
  log "下载便携版 Node: ${URL}"
  curl -fsSL -o "${TMP_DIR}/${ARCHIVE}" "${URL}" \
    || fail "下载失败（可 NPM_REGISTRY=https://registry.npmmirror.com 换镜像，或用 --use-host-node）"
  log "解压到 ${NODE_DIR}"
  tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "${TMP_DIR}"
  rm -rf "${NODE_DIR:?}"/*
  cp -a "${TMP_DIR}/node-${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}/." "${NODE_DIR}/"
  log "便携版 Node 就绪: $("${NODE_DIR}/bin/node" --version)"
fi

NODE_BIN="${NODE_DIR}/bin/node"
NPM_BIN="${NODE_DIR}/bin/npm"
[[ -x "${NODE_BIN}" ]] || fail "缺少 ${NODE_BIN}（便携版 Node 未就绪）"
if [[ ! -x "${NPM_BIN}" ]]; then
  NPM_BIN="$(command -v npm || true)"
  [[ -n "${NPM_BIN}" ]] || fail "缺少 ${NODE_DIR}/bin/npm：请重新运行（或换一个含 npm 的 Node 版本）"
fi
log "node: ${NODE_BIN} · npm: ${NPM_BIN}（prefix=${NPM_PREFIX}）"

npm_install() {
  local pkg="$1"
  log "安装 ${pkg} → ${NPM_PREFIX}"
  if [[ -n "${NPM_REGISTRY:-}" ]]; then
    PATH="${NODE_DIR}/bin:${PATH}" "${NPM_BIN}" install --global --prefix "${NPM_PREFIX}" \
      --no-fund --no-audit --registry "${NPM_REGISTRY}" "${pkg}" \
      || fail "安装 ${pkg} 失败（检查 NPM_REGISTRY / HTTP_PROXY / HTTPS_PROXY）"
  else
    PATH="${NODE_DIR}/bin:${PATH}" "${NPM_BIN}" install --global --prefix "${NPM_PREFIX}" \
      --no-fund --no-audit "${pkg}" \
      || fail "安装 ${pkg} 失败（国内网络可设 NPM_REGISTRY=https://registry.npmmirror.com）"
  fi
}

# ---------------------------------------------------------------------------
# 2) wrapper 生成：自包含，显式优先用便携版 node
#    （容器内 /opt/pf-tools/node/bin/node，宿主机 <TOOLING_DIR>/node/bin/node）
# ---------------------------------------------------------------------------
write_npm_wrapper() {
  local name="$1"
  local wrapper="${BIN_DIR}/${name}"
  cat > "${wrapper}" <<EOF
#!/bin/sh
# 由 scripts/setup-tooling.sh 生成：显式优先用便携版 node，避免依赖镜像 PATH 里的 node / npm。
SELF_DIR=\$(CDPATH= cd -- "\$(dirname -- "\$0")" && pwd)
TOOLING_ROOT=\$(dirname "\${SELF_DIR}")
NODE=""
for candidate in /opt/pf-tools/node/bin/node "\${TOOLING_ROOT}/node/bin/node"; do
  if [ -x "\${candidate}" ]; then NODE="\${candidate}"; break; fi
done
ENTRY="\${SELF_DIR}/../npm-global/bin/${name}"
if [ ! -e "\${ENTRY}" ]; then
  # 容器内挂载点固定为 /opt/pf-tools
  ENTRY="/opt/pf-tools/npm-global/bin/${name}"
fi
# 入口判定：只有「#! 文本脚本」才需要我们用便携版 node 去执行；
# 原生 ELF/PE 二进制直接 exec（否则会把二进制当 JS 喂给 node 而报 SyntaxError）。
if [ -n "\${NODE}" ] && [ -f "\${ENTRY}" ]; then
  FIRST_TWO=\$(head -c 2 "\${ENTRY}" 2>/dev/null || true)
  if [ "\${FIRST_TWO}" = "#!" ]; then
    exec "\${NODE}" "\${ENTRY}" "\$@"
  fi
fi
exec "\${ENTRY}" "\$@"
EOF
  chmod +x "${wrapper}"
  log "wrapper: ${wrapper}"
}

# ---------------------------------------------------------------------------
# 3) 安装 / 链接各 CLI
# ---------------------------------------------------------------------------
if has_target codex; then
  npm_install "@openai/codex"
  write_npm_wrapper "codex"
fi

if has_target claude; then
  npm_install "@anthropic-ai/claude-code"
  write_npm_wrapper "claude"
fi

if has_target dsh; then
  DSH_REAL="${DSH_SOURCE:-}"
  if [[ -z "${DSH_REAL}" ]]; then
    DSH_REAL="$(command -v dsh || command -v deepseek || true)"
  fi
  if [[ -n "${DSH_REAL}" && -e "${DSH_REAL}" ]]; then
    # 拷贝进工具链：容器只读挂载 <TOOLING_DIR>，同一路径在容器内即可见
    cp -f "${DSH_REAL}" "${BIN_DIR}/dsh"
    chmod +x "${BIN_DIR}/dsh"
    log "dsh: ${DSH_REAL} → ${BIN_DIR}/dsh"
  else
    log "跳过 dsh：本机未找到 dsh（可用 DSH_SOURCE=/abs/path/to/dsh ./scripts/setup-tooling.sh dsh）"
  fi
fi

# ---------------------------------------------------------------------------
# 4) 验收：--version
# ---------------------------------------------------------------------------
verify() {
  local name="$1"
  local wrapper="${BIN_DIR}/${name}"
  if [[ ! -x "${wrapper}" ]]; then
    log "验收 ${name}: 未安装（跳过）"
    return 0
  fi
  local out
  out="$("${wrapper}" --version 2>&1 | head -n 1 || true)"
  if [[ -n "${out}" ]]; then
    log "验收 ${name}: ${out}"
  else
    log "验收 ${name}: 运行失败（不影响其它 CLI；容器内请确认镜像与工具链 ABI 兼容）"
  fi
}

verify claude
verify codex
verify dsh

cat <<EOF

[setup-tooling] 完成 ✅

工具链目录: ${TOOLING_DIR}
容器挂载点: ${CONTAINER_MOUNT}（只读；项目 1:1 容器启动时自动挂载）
PATH 追加 : ${CONTAINER_MOUNT}/bin:${CONTAINER_MOUNT}/node/bin（追加在末尾，保留镜像自带 conda / venv）

下一步：
  1. 重建 / 重启项目容器（控制台「项目容器」→ 重建，或停止后重新启动）；
  2. 回到「Agent 流程」页 → 项目容器状态条 → 「探测容器 CLI」，应看到 claude ✓（默认引擎）；
     按需安装的 codex / dsh 也会显示 ✓；
  3. 之后所有项目共享这一份 CLI，镜像里不用再装 Node / npm。
  4. 需要其他引擎时增量安装：./scripts/setup-tooling.sh codex|dsh|all
EOF
