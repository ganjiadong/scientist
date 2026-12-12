// 真机验收脚本（R2 / R4 交付物）。需要服务正在运行，且依赖仓库内的 ws 包。
// 用法：
//   node scripts/acceptance/acceptance-terminal.mjs <sessionId>
//   PF_PROJECT=<projectId> node scripts/acceptance/acceptance-agent-sessions.mjs
//   PF_SESSION=<sessionId> node scripts/acceptance/acceptance-terminal-switch.mjs off|on
import { WebSocket } from 'ws'

const mode = process.argv[2] ?? 'on'
const SESSION = process.env.PF_SESSION ?? 'sess_proj_ab0074208c10'
const url = `ws://127.0.0.1:3000/api/v1/sessions/${SESSION}/terminal/ws?cols=80&rows=24`

const ws = new WebSocket(url)
let ready = false
let closed = null
let errored = null

ws.on('message', (raw) => {
  try {
    const msg = JSON.parse(raw.toString())
    if (msg.type === 'ready') ready = true
  } catch {
    // ignore
  }
})
ws.on('close', (code) => {
  closed = code
})
ws.on('error', (e) => {
  errored = e.message
})

await new Promise((r) => setTimeout(r, 3000))
try {
  ws.close()
} catch {
  // ignore
}

if (mode === 'off') {
  const rejected = !ready && (closed !== null || errored !== null)
  console.log(`${rejected ? 'PASS' : 'FAIL'}  开关关闭时终端被拒绝  :: ready=${ready} closed=${closed} err=${errored}`)
  process.exit(rejected ? 0 : 1)
}
const accepted = ready
console.log(`${accepted ? 'PASS' : 'FAIL'}  开关打开时终端可用  :: ready=${ready} closed=${closed} err=${errored}`)
process.exit(accepted ? 0 : 1)
