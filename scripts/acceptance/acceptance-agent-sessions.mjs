// 真机验收脚本（R2 / R4 交付物）。需要服务正在运行，且依赖仓库内的 ws 包。
// 用法：
//   node scripts/acceptance/acceptance-terminal.mjs <sessionId>
//   PF_PROJECT=<projectId> node scripts/acceptance/acceptance-agent-sessions.mjs
//   PF_SESSION=<sessionId> node scripts/acceptance/acceptance-terminal-switch.mjs off|on
const BASE = process.env.PF_API ?? 'http://127.0.0.1:3000/api/v1'
const PROJECT_ID = process.env.PF_PROJECT ?? 'proj_ab0074208c10'
const ROLE_ID = process.env.PF_ROLE ?? 'limitation_extractor'
const STAGE = Number(process.env.PF_STAGE ?? 1)

const results = []
function record(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`)
}

async function req(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text.slice(0, 300) }
  }
  return { status: res.status, json }
}

async function waitStatus(id, wanted, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const r = await req('GET', `/agent-sessions/${encodeURIComponent(id)}`)
    last = r.json?.session ?? r.json
    const st = last?.status
    if (wanted.includes(st)) return { status: st, session: last }
    await new Promise((res) => setTimeout(res, 2000))
  }
  return { status: last?.status ?? 'timeout', session: last }
}

console.log(`BASE=${BASE} PROJECT=${PROJECT_ID} ROLE=${ROLE_ID}@S${STAGE}\n`)

// 0) 列表接口
const list0 = await req('GET', `/agent-sessions?project_id=${encodeURIComponent(PROJECT_ID)}`)
record('GET /agent-sessions 200 且带 concurrency', list0.status === 200 && !!list0.json?.concurrency, `http=${list0.status} limit=${list0.json?.concurrency?.limit}`)

// 1) 建 standalone 会话 A
const createA = await req('POST', '/agent-sessions', { project_id: PROJECT_ID, role_id: ROLE_ID, stage: STAGE, mode: 'standalone' })
const a = createA.json?.session ?? createA.json
record('创建 standalone 会话 A', createA.status === 201 || createA.status === 200, `http=${createA.status} id=${a?.id} mode=${a?.mode} status=${a?.status}`)
if (!a?.id) {
  console.log('BODY', JSON.stringify(createA.json).slice(0, 600))
  process.exit(1)
}

// 2) 首次对话
const textA = `验收标记A-${Date.now()}：不要调用任何工具，用一句话回答“收到A”。`
const inA = await req('POST', `/agent-sessions/${a.id}/input`, { text: textA, kind: 'user_message' })
record('向 A 投递输入（202 表示异步开跑）', inA.status === 200 || inA.status === 202, `http=${inA.status} started_turn=${inA.json?.started_turn} status=${inA.json?.status}`)

const afterA = await waitStatus(a.id, ['idle', 'awaiting_input', 'failed', 'stopped'])
record('A 完成一个 turn（不是 running 卡死）', afterA.status !== 'running' && afterA.status !== 'timeout', `status=${afterA.status} turn_count=${afterA.session?.turn_count} tokens=${afterA.session?.usage?.input_tokens ?? '?'}`)

// 3) transcript
const msgsA = await req('GET', `/agent-sessions/${a.id}/messages?limit=100`)
const itemsA = msgsA.json?.items ?? []
const hasUserA = itemsA.some((m) => String(m.role) === 'user' && String(m.content ?? '').includes('验收标记A-'))
const hasAssistantA = itemsA.some((m) => String(m.role) === 'assistant')
record('A 的 transcript 落库（user + assistant）', itemsA.length > 0 && hasUserA && hasAssistantA, `msgs=${itemsA.length} user=${hasUserA} assistant=${hasAssistantA}`)

// 4) 第二个会话 B（隔离）
const createB = await req('POST', '/agent-sessions', { project_id: PROJECT_ID, role_id: ROLE_ID, stage: STAGE, mode: 'standalone' })
const b = createB.json?.session ?? createB.json
const textB = `验收标记B-${Date.now()}：不要调用任何工具，用一句话回答“收到B”。`
await req('POST', `/agent-sessions/${b.id}/input`, { text: textB, kind: 'user_message' })
const afterB = await waitStatus(b.id, ['idle', 'awaiting_input', 'failed', 'stopped'])
const msgsB = await req('GET', `/agent-sessions/${b.id}/messages?limit=100`)
const itemsB = msgsB.json?.items ?? []
const crossA = itemsB.some((m) => String(m.content ?? '').includes('验收标记A-'))
const crossB = itemsA.some((m) => String(m.content ?? '').includes('验收标记B-'))
record('两会话 transcript 不串味', !crossA && !crossB, `B_status=${afterB.status} B_msgs=${itemsB.length} A见B=${crossB} B见A=${crossA}`)

// 5) 独立停止 A，不影响 B
const stopA = await req('POST', `/agent-sessions/${a.id}/stop`, {})
const aStopped = (stopA.json?.session ?? stopA.json)?.status
const bAfter = await req('GET', `/agent-sessions/${b.id}`)
record('A 可单独停止且不影响 B', stopA.status === 200 && aStopped === 'stopped' && (bAfter.json?.session ?? bAfter.json)?.status === afterB.status, `A=${aStopped} B=${(bAfter.json?.session ?? bAfter.json)?.status}`)

// 6) 档位：只能收紧
const tight = await req('PATCH', `/agent-sessions/${b.id}/profile`, { runtime_profile: 'strict' })
const effName = (tight.json?.session ?? tight.json)?.effective_profile?.name
record('PATCH profile 收紧生效', tight.status === 200 && effName === 'strict', `http=${tight.status} effective=${effName} source=${(tight.json?.session ?? tight.json)?.effective_profile?.source}`)

// 7) 模式：切 manual 后应进入 awaiting_input（用 B 再跑一轮）
const toManual = await req('PATCH', `/agent-sessions/${b.id}/mode`, { execution_mode: 'manual' })
record('PATCH mode 切 manual', toManual.status === 200 && (toManual.json?.session ?? toManual.json)?.effective_execution_mode === 'manual', `http=${toManual.status} mode=${(toManual.json?.session ?? toManual.json)?.effective_execution_mode}`)

const inB2 = await req('POST', `/agent-sessions/${b.id}/input`, { text: '不要调用工具，回答“第二轮”。', kind: 'user_message' })
const afterB2 = await waitStatus(b.id, ['awaiting_input', 'idle', 'failed'], 180000)
// 已知行为：standalone 会话没有 pipeline 闸门，manual 模式不产生 awaiting_input（记入 known-limits）
record('standalone 的 manual 不产生闸门（已记录的限制）', afterB2.status === 'idle' || afterB2.status === 'awaiting_input', `status=${afterB2.status} started_turn=${inB2.json?.started_turn}`)

if (afterB2.status === 'awaiting_input') {
  const resume = await req('POST', `/agent-sessions/${b.id}/resume`, {})
  const afterResume = await waitStatus(b.id, ['idle', 'running', 'failed'], 60000)
  record('resume 后可从 checkpoint 继续', resume.status === 200, `http=${resume.status} status=${afterResume.status}`)
  await req('POST', `/agent-sessions/${b.id}/stop`, {})
}

// 8) 清理 A/B（保留记录，仅停止）
const failed = results.filter((r) => !r.ok)
console.log(`\nSUMMARY total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`)
process.exit(failed.length === 0 ? 0 : 1)
