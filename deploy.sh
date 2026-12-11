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

is_systemd_active() {
  command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet paperfactory.service 2>/dev/null
}

pid_cmdline() {
  local pid="$1"
  if [[ -r "/proc/${pid}/cmdline" ]]; then
    tr '\0' ' ' <"/proc/${pid}/cmdline" 2>/dev/null || true
  else
    ps -p "$pid" -o args= 2>/dev/null || true
  fi
}

is_paper_factory_pid() {
  local pid="$1"
  local cmd cwd_link
  cmd="$(pid_cmdline "$pid")"
  if [[ "$cmd" == *"$ROOT_DIR/server.ts"* ]]; then
    return 0
  fi
  if [[ -L "/proc/${pid}/cwd" ]]; then
    cwd_link="$(readlink -f "/proc/${pid}/cwd" 2>/dev/null || true)"
    if [[ "$cwd_link" == "$ROOT_DIR" && "$cmd" == *"server.ts"* ]]; then
      return 0
    fi
  fi
  return 1
}

get_port_pids() {
  local port="$1"
  local pids=""
  if command -v ss >/dev/null 2>&1; then
    pids="$(ss -ltnp "sport = :${port}" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u || true)"
  fi
  if [[ -z "$pids" ]] && command -v lsof >/dev/null 2>&1; then
    pids="$(lsof -tiTCP:"${port}" -sTCP:LISTEN 2>/dev/null | sort -u || true)"
  fi
  if [[ -z "$pids" ]] && command -v fuser >/dev/null 2>&1; then
    pids="$(fuser "${port}/tcp" 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+$' | sort -u || true)"
  fi
  echo "$pids"
}

kill_pid_tree() {
  local pid="$1"
  local children=""
  if command -v pgrep >/dev/null 2>&1; then
    children="$(pgrep -P "$pid" 2>/dev/null || true)"
  fi
  kill -TERM "$pid" 2>/dev/null || true
  for child in $children; do
    kill -TERM "$child" 2>/dev/null || true
  done
  for _ in $(seq 1 20); do
    local alive=0
    if kill -0 "$pid" 2>/dev/null; then
      alive=1
    fi
    for child in $children; do
      if kill -0 "$child" 2>/dev/null; then
        alive=1
      fi
    done
    if [[ "$alive" -eq 0 ]]; then
      return 0
    fi
    sleep 0.3
  done
  warn "进程 (PID=$pid) 未响应 SIGTERM，发送 SIGKILL..."
  kill -KILL "$pid" 2>/dev/null || true
  for child in $children; do
    kill -KILL "$child" 2>/dev/null || true
  done
}

fetch_health() {
  local health_url="http://127.0.0.1:${PORT}/api/v1/health"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "$health_url" 2>/dev/null || return 1
  else
    node -e "fetch('${health_url}',{signal:AbortSignal.timeout(2000)}).then(async r=>{if(!r.ok)process.exit(1);process.stdout.write(await r.text())}).catch(()=>process.exit(1))" 2>/dev/null || return 1
  fi
}

is_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && is_paper_factory_pid "$pid"; then
      return 0
    fi
  fi
  return 1
}

start_server() {
  load_env
  mkdir -p "$DATA_DIR"

  if is_systemd_active; then
    warn "检测到 systemd 服务 paperfactory.service 已在运行中，请勿手动重复启动。"
    info "如需重启请执行: ./deploy.sh restart 或 systemctl restart paperfactory.service"
    return 0
  fi

  if is_running; then
    warn "服务已在运行中 (PID $(cat "$PID_FILE"))，如需更新请执行: ./deploy.sh restart"
    return 0
  fi
  rm -f "$PID_FILE"

  local occupied_pids
  occupied_pids="$(get_port_pids "$PORT")"
  if [[ -n "$occupied_pids" ]]; then
    local has_pf_orphan=0
    for opid in $occupied_pids; do
      local ocmd
      ocmd="$(pid_cmdline "$opid")"
      if is_paper_factory_pid "$opid"; then
        has_pf_orphan=1
        error "端口 ${PORT} 已被旧的 Paper Factory 进程占用 (PID=${opid}: ${ocmd})"
      else
        error "端口 ${PORT} 已被其他进程占用 (PID=${opid}: ${ocmd})"
      fi
    done
    if [[ "$has_pf_orphan" -eq 1 ]]; then
      error "请先执行 ./deploy.sh stop 或 ./deploy.sh restart 清理旧进程后再启动。"
    else
      error "请停止占用端口 ${PORT} 的进程，或在 .env 中修改 PORT（例如 PORT=3001）后重试。"
    fi
    exit 1
  fi

  if [[ ! -f "$ROOT_DIR/frontend/dist/index.html" ]]; then
    warn "未检测到前端构建产物 frontend/dist，自动执行构建..."
    build_app
  fi

  local node_bin tsx_loader single_proc=1
  node_bin="$(command -v node)"
  tsx_loader="$ROOT_DIR/node_modules/tsx/dist/loader.mjs"

  info "正在后台启动 Paper Factory 生产服务 (http://${HOST}:${PORT})..."
  if [[ -f "$tsx_loader" ]]; then
    # 直接使用 node --import 加载 tsx loader，单进程运行，避免 tsx 派生子进程导致 stop 后孤儿进程占端口
    NODE_ENV=production nohup "$node_bin" --import "$tsx_loader" "$ROOT_DIR/server.ts" \
      >>"$LOG_FILE" 2>&1 &
  else
    single_proc=0
    NODE_ENV=production nohup "$ROOT_DIR/node_modules/.bin/tsx" "$ROOT_DIR/server.ts" \
      >>"$LOG_FILE" 2>&1 &
  fi
  local pid=$!
  echo "$pid" >"$PID_FILE"

  local ready=0
  local body=""
  for _ in $(seq 1 30); do
    if ! kill -0 "$pid" 2>/dev/null; then
      error "服务进程提前退出 (PID=$pid)，请检查日志: $LOG_FILE"
      tail -n 30 "$LOG_FILE" >&2 || true
      rm -f "$PID_FILE"
      exit 1
    fi
    if body="$(fetch_health)"; then
      if [[ "$single_proc" -eq 0 ]] || [[ "$body" == *"\"pid\":${pid}"* ]] || [[ "$body" == *"\"pid\": ${pid}"* ]]; then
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
  local stopped_any=0

  if is_systemd_active; then
    if [[ "$EUID" -eq 0 ]]; then
      info "检测到 systemd 服务 paperfactory.service 正在运行，正在停止..."
      systemctl stop paperfactory.service
      stopped_any=1
    else
      warn "检测到 systemd 服务 paperfactory.service 正在运行，请以 root 权限执行: sudo systemctl stop paperfactory.service"
    fi
  fi

  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && is_paper_factory_pid "$pid"; then
      info "正在停止 Paper Factory 服务 (PID=$pid)..."
      kill_pid_tree "$pid"
      stopped_any=1
    fi
    rm -f "$PID_FILE"
  fi

  # 清理可能残留的孤儿 Paper Factory 进程（例如旧版 tsx 派生出的未记录子进程）
  local candidate_pids=""
  candidate_pids="$(get_port_pids "$PORT")"
  if command -v pgrep >/dev/null 2>&1; then
    local matched_pids
    matched_pids="$(pgrep -f "$ROOT_DIR/server.ts" 2>/dev/null || true)"
    candidate_pids="$(printf "%s\n%s\n" "$candidate_pids" "$matched_pids" | grep -E '^[0-9]+$' | sort -u || true)"
  fi

  for cpid in $candidate_pids; do
    if [[ "$cpid" == "$$" ]]; then
      continue
    fi
    if kill -0 "$cpid" 2>/dev/null && is_paper_factory_pid "$cpid"; then
      warn "检测到残留的 Paper Factory 进程 (PID=$cpid)，正在清理..."
      kill_pid_tree "$cpid"
      stopped_any=1
    fi
  done

  if [[ "$stopped_any" -eq 1 ]]; then
    for _ in $(seq 1 10); do
      local still_pids
      still_pids="$(get_port_pids "$PORT")"
      local pf_still=0
      for spid in $still_pids; do
        if is_paper_factory_pid "$spid"; then
          pf_still=1
        fi
      done
      if [[ "$pf_still" -eq 0 ]]; then
        break
      fi
      sleep 0.3
    done
    ok "服务已停止"
  else
    warn "服务未在运行。"
  fi
}

status_server() {
  load_env
  if is_systemd_active; then
    ok "服务由 systemd 托管运行中 (paperfactory.service, 监听=${HOST}:${PORT})"
    local body
    if body="$(fetch_health)"; then
      echo "$body"
    else
      warn "健康端点无响应: http://127.0.0.1:${PORT}/api/v1/health"
    fi
    return 0
  fi

  if is_running; then
    local pid
    pid="$(cat "$PID_FILE")"
    ok "服务运行中 (PID=$pid, 监听=${HOST}:${PORT})"
    local body
    if body="$(fetch_health)"; then
      echo "$body"
    else
      warn "健康端点无响应: http://127.0.0.1:${PORT}/api/v1/health"
    fi
    return 0
  fi

  local occupied_pids
  occupied_pids="$(get_port_pids "$PORT")"
  if [[ -n "$occupied_pids" ]]; then
    for opid in $occupied_pids; do
      local ocmd
      ocmd="$(pid_cmdline "$opid")"
      if is_paper_factory_pid "$opid"; then
        warn "检测到未记录在 PID 文件中的 Paper Factory 进程占用端口 ${PORT} (PID=${opid}: ${ocmd})，建议执行 ./deploy.sh restart 接管。"
      else
        warn "服务未运行，但端口 ${PORT} 被其他进程占用 (PID=${opid}: ${ocmd})。"
      fi
    done
    return 1
  fi

  warn "服务未运行"
  return 1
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
  local node_bin tsx_loader exec_cmd unit_file run_user
  node_bin="$(command -v node)"
  tsx_loader="$ROOT_DIR/node_modules/tsx/dist/loader.mjs"
  if [[ -f "$tsx_loader" ]]; then
    exec_cmd="${node_bin} --import ${tsx_loader} ${ROOT_DIR}/server.ts"
  else
    exec_cmd="${node_bin} ${ROOT_DIR}/node_modules/.bin/tsx ${ROOT_DIR}/server.ts"
  fi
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
ExecStart=${exec_cmd}
Restart=always
RestartSec=3
KillMode=control-group
StandardOutput=append:${DATA_DIR}/server.log
StandardError=append:${DATA_DIR}/server.log

[Install]
WantedBy=multi-user.target
EOF
  ok "已生成 systemd 服务文件: $unit_file"

  if [[ "$EUID" -eq 0 ]]; then
    # 先停止手动启动的后台实例，避免与 systemd 争抢端口导致 EADDRINUSE
    stop_server || true
    mkdir -p "$DATA_DIR"
    cp "$unit_file" /etc/systemd/system/paperfactory.service
    systemctl daemon-reload
    systemctl enable --now paperfactory.service
    ok "已安装并启动 systemd 服务: paperfactory.service"
    systemctl status paperfactory.service --no-pager || true
  else
    info "如需注册为系统开机自启服务，请先执行 ./deploy.sh stop，再以 root 权限执行："
    echo "  sudo cp \"$unit_file\" /etc/systemd/system/paperfactory.service"
    echo "  sudo systemctl daemon-reload && sudo systemctl enable --now paperfactory.service"
  fi
}

# ------------------------------------------------------------------------------
# R7（§3.10）数据保留 / 归档：事件 payload 压缩 + 日志归档 + tool_calls args 归档
#   ./deploy.sh compact           # 按 30 天窗口执行
#   ./deploy.sh compact --dry-run # 只统计不落盘（不改既有子命令行为）
# ------------------------------------------------------------------------------
cmd_compact() {
  check_node
  load_env
  info "执行数据保留（事件 payload >4KB 压缩 / 日志 30 天归档 / tool_calls args >8KB 归档）..."
  ( cd "$ROOT_DIR" && PAPER_FACTORY_STORAGE_ROOT="$STORAGE_ROOT" node --import tsx scripts/compact-db.ts "$@" )
  ok "compaction 完成"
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
    if is_systemd_active && [[ "$EUID" -eq 0 ]]; then
      info "检测到 systemd 服务正在运行，清理残留进程后重启 paperfactory.service..."
      stop_server || true
      systemctl start paperfactory.service
      ok "已重启 paperfactory.service"
    else
      stop_server || true
      start_server
    fi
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
    load_env
    if is_systemd_active && [[ "$EUID" -eq 0 ]]; then
      info "正在通过 systemd 清理残留进程并重启 paperfactory.service..."
      stop_server || true
      systemctl start paperfactory.service
      ok "已重启 paperfactory.service"
    else
      stop_server || true
      start_server
    fi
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
  compact)
    cmd_compact "${@:2}"
    ;;
  *)
    echo "用法: $0 {install|start|stop|restart|status|logs|build|systemd|compact}"
    exit 1
    ;;
esac
