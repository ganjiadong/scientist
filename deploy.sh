#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Paper Factory · 科研实验工厂 一键部署与运维脚本
# 支持命令:
#   ./deploy.sh [install]   安装依赖、初始化 .env 与数据目录、构建前端并后台启动
#   ./deploy.sh start       后台启动生产服务
#   ./deploy.sh stop        停止后台服务
#   ./deploy.sh restart     重启后台服务
#   ./deploy.sh status      查看服务进程与健康检查状态
#   ./deploy.sh logs        实时跟踪服务运行日志
#   ./deploy.sh build       仅执行 TypeScript 检查与前端生产构建
#   ./deploy.sh systemd     生成 systemd 服务单元文件 (可选自动安装启用)
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

ENV_FILE="$ROOT_DIR/.env"
ENV_EXAMPLE="$ROOT_DIR/.env.example"

CYAN='\033[0;36m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

info()  { echo -e "${CYAN}[Paper Factory]${NC} $*"; }
ok()    { echo -e "${GREEN}[OK]${NC} $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
error() { echo -e "${RED}[ERROR]${NC} $*" >&2; }

# ------------------------------------------------------------------------------
# 读取环境变量 (.env) 并计算运行时目录
# ------------------------------------------------------------------------------
load_env() {
  if [[ -f "$ENV_FILE" ]]; then
    set -a
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    set +a
  fi
  export PORT="${PORT:-3000}"
  export HOST="${HOST:-0.0.0.0}"
  export PAPER_FACTORY_STORAGE_ROOT="${PAPER_FACTORY_STORAGE_ROOT:-./storage}"
  export PAPER_FACTORY_SHARED_SUBDIR="${PAPER_FACTORY_SHARED_SUBDIR:-shared}"
  export PAPER_FACTORY_TASKS_SUBDIR="${PAPER_FACTORY_TASKS_SUBDIR:-tasks}"

  if [[ "$PAPER_FACTORY_STORAGE_ROOT" = /* ]]; then
    STORAGE_ROOT="$PAPER_FACTORY_STORAGE_ROOT"
  else
    STORAGE_ROOT="$ROOT_DIR/${PAPER_FACTORY_STORAGE_ROOT#./}"
  fi
  DATA_DIR="$STORAGE_ROOT/.meta"
  PID_FILE="$DATA_DIR/server.pid"
  LOG_FILE="$DATA_DIR/server.log"
}

check_node() {
  if ! command -v node >/dev/null 2>&1; then
    error "未检测到 Node.js，请先安装 Node.js >= 18（推荐 20 或 22 LTS）。"
    exit 1
  fi
  if ! command -v npm >/dev/null 2>&1; then
    error "未检测到 npm，请随 Node.js 一并安装 npm。"
    exit 1
  fi

  local node_major
  node_major="$(node -p "process.versions.node.split('.')[0]")"
  if [[ "$node_major" -lt 18 ]]; then
    error "当前 Node.js 版本为 $(node -v)，最低要求 v18.0.0（推荐 v20/v22）。"
    exit 1
  fi
  ok "Node.js $(node -v) / npm $(npm -v)"
}

init_env_file() {
  if [[ ! -f "$ENV_FILE" ]]; then
    if [[ -f "$ENV_EXAMPLE" ]]; then
      cp "$ENV_EXAMPLE" "$ENV_FILE"
      ok "已从 .env.example 生成 $ENV_FILE"
    else
      cat >"$ENV_FILE" <<'EOF'
MOBIUS_API_KEY=
PAPER_FACTORY_STORAGE_ROOT=./storage
PAPER_FACTORY_SHARED_SUBDIR=shared
PAPER_FACTORY_TASKS_SUBDIR=tasks
PORT=3000
HOST=0.0.0.0
EOF
      ok "已生成默认 $ENV_FILE"
    fi

    # 若交互式终端且通过环境变量未预设 MOBIUS_API_KEY，可提示输入
    if [[ -t 0 && -z "${MOBIUS_API_KEY:-}" ]]; then
      echo ""
      read -r -p "请输入 MOBIUS_API_KEY（可直接回车跳过，稍后在配置中心填写）: " input_key || true
      if [[ -n "${input_key:-}" ]]; then
        if grep -q '^MOBIUS_API_KEY=' "$ENV_FILE"; then
          sed -i.bak "s|^MOBIUS_API_KEY=.*|MOBIUS_API_KEY=$input_key|" "$ENV_FILE"
          rm -f "$ENV_FILE.bak"
        else
          echo "MOBIUS_API_KEY=$input_key" >>"$ENV_FILE"
        fi
        ok "已将 MOBIUS_API_KEY 写入 .env"
      else
        warn "暂未设置 MOBIUS_API_KEY，未配置真实密钥时流水线将自动回退确定性演练模式。"
      fi
    fi
  else
    ok "检测到已有配置文件 $ENV_FILE"
  fi
}

install_deps() {
  info "正在安装 Node 依赖..."
  if [[ -f "$ROOT_DIR/package-lock.json" ]]; then
    npm ci
  else
    npm install
  fi
  ok "依赖安装完成"
}

build_app() {
  info "正在校验服务端与前端 TypeScript 类型并构建前端静态资源..."
  npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution bundler --esModuleInterop --skipLibCheck server.ts
  npm run build
  ok "构建完成 (frontend/dist)"
}

is_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

start_server() {
  load_env
  mkdir -p "$DATA_DIR"

  if is_running; then
    warn "服务已在运行中 (PID $(cat "$PID_FILE"))，如需更新请执行: ./deploy.sh restart"
    return 0
  fi

  if [[ ! -f "$ROOT_DIR/frontend/dist/index.html" ]]; then
    warn "未检测到前端构建产物 frontend/dist，自动执行构建..."
    build_app
  fi

  info "正在后台启动 Paper Factory 生产服务 (http://${HOST}:${PORT})..."
  NODE_ENV=production nohup "$ROOT_DIR/node_modules/.bin/tsx" "$ROOT_DIR/server.ts" \
    >>"$LOG_FILE" 2>&1 &
  local pid=$!
  echo "$pid" >"$PID_FILE"

  local health_url="http://127.0.0.1:${PORT}/api/v1/health"
  local ready=0
  for _ in $(seq 1 25); do
    if ! kill -0 "$pid" 2>/dev/null; then
      error "服务进程提前退出，请检查日志: $LOG_FILE"
      tail -n 30 "$LOG_FILE" >&2 || true
      rm -f "$PID_FILE"
      exit 1
    fi
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS "$health_url" >/dev/null 2>&1; then
        ready=1
        break
      fi
    else
      if node -e "fetch('$health_url').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
        ready=1
        break
      fi
    fi
    sleep 0.5
  done

  if [[ "$ready" -eq 1 ]]; then
    ok "服务启动成功！PID=$pid"
    echo -e "  访问地址: ${GREEN}http://${HOST}:${PORT}${NC}"
    echo -e "  数据目录: ${CYAN}${DATA_DIR}${NC}"
    echo -e "  运行日志: ${CYAN}${LOG_FILE}${NC}"
    echo -e "  常用命令: ./deploy.sh status | logs | restart | stop"
  else
    warn "服务进程正在运行 (PID=$pid)，但健康检查暂未就绪，请执行 ./deploy.sh logs 查看输出。"
  fi
}

stop_server() {
  load_env
  if ! is_running; then
    rm -f "$PID_FILE"
    warn "服务未在运行。"
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  info "正在停止 Paper Factory 服务 (PID=$pid)..."
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$PID_FILE"
      ok "服务已停止"
      return 0
    fi
    sleep 0.3
  done
  warn "进程未响应 SIGTERM，发送 SIGKILL..."
  kill -KILL "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  ok "服务已强制停止"
}

status_server() {
  load_env
  if is_running; then
    local pid
    pid="$(cat "$PID_FILE")"
    ok "服务运行中 (PID=$pid, 监听=${HOST}:${PORT})"
    local health_url="http://127.0.0.1:${PORT}/api/v1/health"
    if command -v curl >/dev/null 2>&1; then
      curl -fsS "$health_url" && echo "" || warn "健康端点无响应: $health_url"
    else
      node -e "fetch('$health_url').then(r=>r.text()).then(t=>console.log(t)).catch(()=>process.exit(1))" || warn "健康端点无响应"
    fi
  else
    warn "服务未运行"
    return 1
  fi
}

show_logs() {
  load_env
  if [[ ! -f "$LOG_FILE" ]]; then
    warn "日志文件尚不存在: $LOG_FILE"
    exit 0
  fi
  tail -n 100 -f "$LOG_FILE"
}

setup_systemd() {
  load_env
  local node_bin tsx_bin unit_file run_user
  node_bin="$(command -v node)"
  tsx_bin="$ROOT_DIR/node_modules/.bin/tsx"
  run_user="${SUDO_USER:-$(id -un)}"
  unit_file="$ROOT_DIR/paperfactory.service"

  cat >"$unit_file" <<EOF
[Unit]
Description=Paper Factory Automated Research Platform
After=network.target

[Service]
Type=simple
User=${run_user}
WorkingDirectory=${ROOT_DIR}
Environment=NODE_ENV=production
EnvironmentFile=-${ENV_FILE}
ExecStart=${node_bin} ${tsx_bin} ${ROOT_DIR}/server.ts
Restart=always
RestartSec=3
StandardOutput=append:${DATA_DIR}/server.log
StandardError=append:${DATA_DIR}/server.log

[Install]
WantedBy=multi-user.target
EOF
  ok "已生成 systemd 服务文件: $unit_file"

  if [[ "$EUID" -eq 0 ]]; then
    mkdir -p "$DATA_DIR"
    cp "$unit_file" /etc/systemd/system/paperfactory.service
    systemctl daemon-reload
    systemctl enable --now paperfactory.service
    ok "已安装并启动 systemd 服务: paperfactory.service"
    systemctl status paperfactory.service --no-pager || true
  else
    info "如需注册为系统开机自启服务，请以 root 权限执行以下命令："
    echo "  sudo cp \"$unit_file\" /etc/systemd/system/paperfactory.service"
    echo "  sudo systemctl daemon-reload && sudo systemctl enable --now paperfactory.service"
  fi
}

# ------------------------------------------------------------------------------
# 主入口
# ------------------------------------------------------------------------------
ACTION="${1:-install}"

case "$ACTION" in
  install)
    check_node
    init_env_file
    load_env
    install_deps
    build_app
    if is_running; then
      stop_server
    fi
    start_server
    ;;
  start)
    check_node
    start_server
    ;;
  stop)
    stop_server
    ;;
  restart)
    check_node
    stop_server
    start_server
    ;;
  status)
    status_server
    ;;
  logs)
    show_logs
    ;;
  build)
    check_node
    load_env
    build_app
    ;;
  systemd)
    check_node
    setup_systemd
    ;;
  *)
    echo "用法: $0 {install|start|stop|restart|status|logs|build|systemd}"
    exit 1
    ;;
esac
