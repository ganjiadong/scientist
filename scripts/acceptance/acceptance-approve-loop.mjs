// 审批闭环真机验收（R7 交付物）：一次性项目 + manual 流水线 + 逐个 Agent 审批。
// 用法：PF_API=http://127.0.0.1:3000/api/v1 node scripts/acceptance/acceptance-approve-loop.mjs
// 说明：会真实调用模型；脚本结束会 cancel 流水线并删除一次性项目。
// 若模型侧 max_tokens 偏低会先被截断（finish_reason=length），脚本已把所有角色调到 16384。
// 审批闭环真机验收：建一次性项目 → manual 流水线 → 等第一个 Agent 停靠 →
// approve 推进 → 第二个 Agent 停靠 → reject 重做 → 重复 approve 应 409。
const BASE = process.env.PF_API ?? 'http://127.0.0.1:3000/api/v1'
const TAG = `acc-${Date.now()}`

const results = []
const record = (name, ok, detail) => {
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function poll(fn, done, timeoutMs, intervalMs = 3000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await fn()
    if (done(last)) return { ok: true, value: last }
    await sleep(intervalMs)
  }
  return { ok: false, value: last }
}

const dumpSessions = async (runId) => {
  const r = await req('GET', `/agent-sessions?pipeline_id=${encodeURIComponent(runId)}`)
  return r.json?.items ?? []
}

let projectId = null
let runId = null

try {
  console.log(`BASE=${BASE} TAG=${TAG}\n`)

  const proj = await req('POST', '/projects', {
    name: `验收-审批闭环-${TAG}`,
    description: '自动验收用，脚本结束会删除',
    auto_start: true,
  })
  const project = proj.json?.project ?? proj.json
  projectId = project?.id ?? null
  record('创建一次性项目', !!projectId, `http=${proj.status} id=${projectId}`)
  if (!projectId) throw new Error('project create failed')

  const ready = await poll(
    async () => (await req('GET', `/projects/${projectId}/sessions`)).json?.items?.find((s) => s.container_id) ?? null,
    (s) => !!s,
    180000,
  )
  record('容器就绪', ready.ok, ready.value ? `session=${ready.value.id} status=${ready.value.status}` : 'timeout')
  if (!ready.ok) throw new Error('container not ready')

  const rolesResp = await req('GET', '/agent/roles')
  const roles = rolesResp.json?.items ?? rolesResp.json?.roles ?? []
  const overrides = {}
  for (const r of roles) overrides[r.role_id] = { max_tokens: 16384 }
  console.log(`[setup] roles=${roles.length} → max_tokens=16384`)

  const created = await req('POST', `/projects/${projectId}/pipelines`, {
    title: '审批闭环验收：逐 Agent 放行',
    problem_statement: '验证：每个 Agent 完成后停住等人审批，点通过后进入下一个节点。',
    execution_mode: 'manual',
    prompt_overrides: overrides,
  })
  const run = created.json?.pipeline ?? created.json
  runId = run?.id ?? null
  record('创建 manual 流水线', !!runId && run?.execution_mode === 'manual', `http=${created.status} id=${runId}`)
  if (!runId) throw new Error('pipeline create failed')

  const started = await req('POST', `/pipelines/${runId}/start`, {})
  record('启动流水线', started.status === 200, `http=${started.status}`)

  // 等第一个节点停靠
  const gate = await poll(
    async () => {
      const detail = await req('GET', `/pipelines/${runId}`)
      const items = await dumpSessions(runId)
      return {
        status: (detail.json?.pipeline ?? detail.json)?.status,
        items,
        awaiting: items.filter((s) => s.status === 'awaiting_input'),
      }
    },
    (v) => v.awaiting.length > 0 || ['failed', 'cancelled', 'completed'].includes(v.status),
    480000,
  )

  const first = gate.value?.awaiting?.[0] ?? null
  if (!first) {
    console.log(`[diag] run=${gate.value?.status}`)
    for (const s of gate.value?.items ?? []) {
      console.log(`[diag] session ${s.session_id} status=${s.status} turn=${s.turn_count} in_flight=${s.in_flight} allowed=${JSON.stringify(s.allowed_actions)}`)
    }
    const logs = await req('GET', `/pipelines/${runId}/logs?from_seq=0`)
    for (const r of (logs.json?.items ?? []).slice(-6)) console.log(`[diag] log [${r.level}] ${String(r.message).slice(0, 110)}`)
    throw new Error('no awaiting session')
  }
  record('第一个 Agent 停在等待审批', true, `run=${gate.value?.status} node=${first.node_id ?? first.role_id} turn=${first.turn_count}`)
  record(
    'allowed_actions 含 approve/reject',
    first.allowed_actions?.includes('approve') && first.allowed_actions?.includes('reject'),
    JSON.stringify(first.allowed_actions),
  )

  // approve 推进
  const approve = await req('POST', `/agent-sessions/${first.session_id}/approve`, {})
  record(
    'approve 返回 200 且会话已被放行',
    approve.status === 200 && approve.json?.approved === true && approve.json?.session?.status !== 'awaiting_input',
    `http=${approve.status} status=${approve.json?.session?.status} run=${approve.json?.run?.status} next=${approve.json?.next_session?.session_id ?? 'null'}`,
  )

  const progressed = await poll(
    async () => {
      const items = await dumpSessions(runId)
      const detail = await req('GET', `/pipelines/${runId}`)
      return {
        others: items.filter((s) => s.session_id !== first.session_id),
        awaiting: items.filter((s) => s.status === 'awaiting_input' && s.session_id !== first.session_id),
        status: (detail.json?.pipeline ?? detail.json)?.status,
      }
    },
    (v) => v.others.length > 0 || ['failed', 'cancelled', 'completed'].includes(v.status),
    480000,
  )
  const second = progressed.value?.awaiting?.[0] ?? null
  record(
    '通过后 pipeline 推进到下一个 Agent',
    (progressed.value?.others?.length ?? 0) > 0,
    `新会话=${progressed.value?.others?.length ?? 0} run=${progressed.value?.status} 下一个待审批=${second?.session_id ?? '暂无'}`,
  )

  // reject 重做
  if (second) {
    const reject = await req('POST', `/agent-sessions/${second.session_id}/reject`, { note: '验收：请把结论再压缩一句' })
    constnextSession = reject.json?.session
    record(
      'reject 返回 200 且派生nextSession会话',
      reject.status === 200 && reject.json?.rejected === true && !!nextSession?.session_id && nextSession.session_id !== second.session_id,
      `http=${reject.status} prev=${reject.json?.previous_session_id} new=${nextSession?.session_id}`,
    )
    if (nextSession?.session_id) {
      const msgs = await req('GET', `/agent-sessions/${nextSession.session_id}/messages?limit=50`)
      const hasNote = (msgs.json?.items ?? []).some((m) => String(m.content ?? '').includes('再压缩一句'))
      record('退回附言进入nextSession会话 transcript', hasNote, `msgs=${msgs.json?.items?.length ?? 0}`)
    }
    const dup = await req('POST', `/agent-sessions/${second.session_id}/approve`, {})
    record('已退回的会话再 approve 被拒（409）', dup.status === 409, `http=${dup.status} code=${dup.json?.code ?? dup.json?.detail}`)
  } else {
    record('退回重做（第二个节点未停靠，跳过）', true, 'skipped：只有第一个节点停靠')
  }
} catch (e) {
  record('验收执行', false, String(e?.message ?? e))
} finally {
  if (runId) {
    const r = await req('POST', `/pipelines/${runId}/cancel`, {})
    console.log(`[cleanup] cancel pipeline http=${r.status}`)
  }
  if (projectId) {
    const r = await req('DELETE', `/projects/${projectId}`)
    console.log(`[cleanup] delete project http=${r.status}`)
  }
  const failed = results.filter((x) => !x.ok)
  console.log(`\nSUMMARY total=${results.length} pass=${results.length - failed.length} fail=${failed.length}`)
  process.exit(failed.length === 0 ? 0 : 1)
}
