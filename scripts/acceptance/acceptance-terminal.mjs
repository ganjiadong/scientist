// 真机验收脚本（R2 / R4 交付物）。需要服务正在运行，且依赖仓库内的 ws 包。
// 用法：
//   node scripts/acceptance/acceptance-terminal.mjs <sessionId>
//   PF_PROJECT=<projectId> node scripts/acceptance/acceptance-agent-sessions.mjs
//   PF_SESSION=<sessionId> node scripts/acceptance/acceptance-terminal-switch.mjs off|on
import { WebSocket } from 'ws'

const BASE = process.env.PF_BASE ?? 'ws://127.0.0.1:3000'
const SESSION_ID = process.argv[2]
if (!SESSION_ID) {
  console.error('usage: node .acc-terminal.mjs <sessionId>')
  process.exit(2)
}

const results = []
function record(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`)
}

function openTerm(sessionId, cols = 100, rows = 30) {
  const url = `${BASE}/api/v1/sessions/${encodeURIComponent(sessionId)}/terminal/ws?cols=${cols}&rows=${rows}`
  const ws = new WebSocket(url)
  const state = { buf: '', frames: [], closed: null, ready: null }
  ws.on('message', (raw) => {
    let msg
    try {
      msg = JSON.parse(raw.toString())
    } catch {
      return
    }
    state.frames.push(msg)
    if (msg.type === 'ready') state.ready = msg
    if (typeof msg.data === 'string') state.buf += msg.data
  })
  ws.on('close', (code) => {
    state.closed = code
  })
  ws.on('error', () => {})
  return { ws, state }
}

function sendInput(ws, data) {
  ws.send(JSON.stringify({ type: 'input', data }))
}

async function waitFor(state, needle, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (state.buf.includes(needle)) return true
    await new Promise((r) => setTimeout(r, 60))
  }
  return state.buf.includes(needle)
}

const main = openTerm(SESSION_ID)
await new Promise((resolve) => {
  const timer = setTimeout(resolve, 6000)
  main.ws.once('open', () => clearTimeout(timer) || resolve())
  main.ws.once('close', () => clearTimeout(timer) || resolve())
})
await new Promise((r) => setTimeout(r, 400))

if (!main.state.ready) {
  record('终端握手 ready 帧', false, JSON.stringify(main.state.frames.slice(0, 2)))
  console.log('--- frames ---')
  console.log(JSON.stringify(main.state.frames.slice(0, 5), null, 1))
  process.exit(1)
}
record('终端握手 ready 帧', true, `shell=${main.state.ready.shell} tty=${main.state.ready.tty} ${main.state.ready.cols}x${main.state.ready.rows}`)

// 1) 尺寸（open 时 100x30）
sendInput(main.ws, "printf 'MKA %s %s\\n' \"$(tput cols)\" \"$(tput lines)\"\n")
record('初始 PTY 尺寸 100x30', await waitFor(main.state, 'MKA 100 30'), main.state.buf.match(/MKA[^\r\n]*/)?.[0] ?? 'no-output')

// 2) resize 后尺寸跟随
main.ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }))
await new Promise((r) => setTimeout(r, 400))
sendInput(main.ws, "printf 'MKB %s %s\\n' \"$(tput cols)\" \"$(tput lines)\"\n")
record('resize 后尺寸 120x40', await waitFor(main.state, 'MKB 120 40'), main.state.buf.match(/MKB[^\r\n]*/)?.[0] ?? 'no-output')

// 3) 真 TTY
sendInput(main.ws, "printf 'MKT %s\\n' \"$(tty 2>&1)\"\n")
const ttyOk = await waitFor(main.state, 'MKT /dev/')
record('容器内是真 TTY (/dev/pts)', ttyOk, main.state.buf.match(/MKT[^\r\n]*/)?.[0] ?? 'no-output')

// 4) TERM 与颜色转义（用带方括号的唯一标记，避免匹配到 PTY 回显的命令行本身）
sendInput(main.ws, "printf 'TERMOUT=[%s]\\n' \"$TERM\"\n")
await waitFor(main.state, 'TERMOUT=[')
const termVal = main.state.buf.match(/TERMOUT=\[([A-Za-z0-9_.-]+)\]/)?.[1] ?? 'unmatched'
sendInput(main.ws, "printf '\\033[1;31mRED\\033[0m\\n'\n")
await new Promise((r) => setTimeout(r, 500))
const hasAnsi = /\u001b\[[0-9;]*m/.test(main.state.buf)
record('颜色转义透传', hasAnsi && termVal !== 'unmatched', `TERM=${termVal} ansi=${hasAnsi}`)

// 5) TUI 可用性（同样用方括号标记，'NONE' 表示镜像里没有 vim/vi）
sendInput(main.ws, "printf 'VIMOUT=[%s]\\n' \"$(command -v vim || command -v vi || echo NONE)\"\n")
await waitFor(main.state, 'VIMOUT=[')
const vimVal = main.state.buf.match(/VIMOUT=\[(\/[^\]\r\n]+|NONE)\]/)?.[1] ?? 'unmatched'
record('镜像内有 vim/vi', vimVal !== 'NONE' && vimVal !== 'unmatched', vimVal)

// 6) 交互式（不是一次性）：连续两次输入都能响应
sendInput(main.ws, "printf 'MK1 ok\\n'\n")
const first = await waitFor(main.state, 'MK1 ok')
sendInput(main.ws, "printf 'MK2 ok\\n'\n")
const second = await waitFor(main.state, 'MK2 ok')
record('同一会话可连续交互', first && second, `first=${first} second=${second}`)

// 7) 第二个终端会话隔离
const other = openTerm(SESSION_ID, 80, 24)
await new Promise((r) => setTimeout(r, 1200))
sendInput(other.ws, "printf 'MKOTHER only-here\\n'\n")
const otherGot = await waitFor(other.state, 'MKOTHER only-here')
await new Promise((r) => setTimeout(r, 600))
const leaked = main.state.buf.includes('MKOTHER only-here')
record('双终端互不串流', otherGot && !leaked, `other_got=${otherGot} leaked_to_first=${leaked}`)

// 8) 未知 session 应被拒
const bad = openTerm('sess_does_not_exist_000', 80, 24)
await new Promise((r) => setTimeout(r, 1500))
const badRejected = bad.state.closed !== null || bad.state.frames.some((f) => f.type === 'error')
record('未知 session 被拒绝', badRejected, `closed=${bad.state.closed} frames=${JSON.stringify(bad.state.frames.slice(0, 2))}`)

main.ws.close()
other.ws.close()
bad.ws.close()

const failed = results.filter((r) => !r.ok)
console.log(`\nSUMMARY total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`)
process.exit(failed.length === 0 ? 0 : 1)
