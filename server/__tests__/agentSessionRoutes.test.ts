/**
 * R4（`01-target-architecture.md` §4）· `/api/v1/agent-sessions` 端点契约
 *
 * 真 express + 真 HTTP（临时端口 + `fetch`），只把「执行」替换成假 runStep：
 * 覆盖 400 / 404 / 409 / 422 / 429 与响应字段。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import express, { type NextFunction, type Request, type Response } from 'express'
import { makeSessionDb, makeSessionManager, type TestSessionManager } from '../agent/session/__tests__/harness'
import {
  handleAgentSessionEventsSocket,
  matchAgentSessionEventsPath,
} from '../agent/session/wsEvents'
import { AGENT_SESSIONS_MOUNT_PATH, createAgentSessionsRouter } from '../routes/agentSessions'

interface TestApp {
  base: string
  close: () => Promise<void>
}

async function withApp(manager: TestSessionManager['manager']): Promise<TestApp> {
  const app = express()
  app.use(express.json())
  app.use(AGENT_SESSIONS_MOUNT_PATH, createAgentSessionsRouter(manager))
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ detail: String(err) })
  })
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${port}${AGENT_SESSIONS_MOUNT_PATH}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function call(
  app: TestApp,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${app.base}${path}`, {
    method: init.method ?? 'GET',
    ...(init.body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }
      : {}),
  })
  const body = (await response.json()) as Record<string, unknown>
  return { status: response.status, body }
}

test('routes：POST / 参数校验（400 / 422）与 201 响应字段', async () => {
  const temp = makeSessionDb('pf-routes-create-')
  const { manager } = makeSessionManager(temp.db)
  const app = await withApp(manager)
  try {
    const missing = await call(app, '', { method: 'POST', body: { role_id: 'subset_coder', stage: 2 } })
    assert.equal(missing.status, 400)
    assert.match(String(missing.body.detail), /project_id/)

    const noStage = await call(app, '', { method: 'POST', body: { project_id: 'p', role_id: 'r' } })
    assert.equal(noStage.status, 400)

    const badStage = await call(app, '', {
      method: 'POST',
      body: { project_id: 'p', role_id: 'r', stage: 9 },
    })
    assert.equal(badStage.status, 422)

    const badMode = await call(app, '', {
      method: 'POST',
      body: { project_id: 'p', role_id: 'r', stage: 2, mode: 'detached' },
    })
    assert.equal(badMode.status, 422)

    const attachedNoPipeline = await call(app, '', {
      method: 'POST',
      body: { project_id: 'p', role_id: 'r', stage: 2 },
    })
    assert.equal(attachedNoPipeline.status, 422)
    assert.match(String(attachedNoPipeline.body.detail), /pipeline_id|standalone/)

    const created = await call(app, '', {
      method: 'POST',
      body: { project_id: 'proj_1', role_id: 'subset_coder', stage: 2, mode: 'standalone' },
    })
    assert.equal(created.status, 201)
    const session = created.body.session as Record<string, unknown>
    assert.equal(session.mode, 'standalone')
    assert.equal(session.status, 'created')
    assert.equal(session.pipeline_id, null)
    assert.equal(session.turn_count, 0)
    assert.deepEqual(session.usage, {
      input_tokens: 0,
      output_tokens: 0,
      tool_calls: 0,
      wall_ms: 0,
    })
    assert.deepEqual(session.allowed_actions, ['start', 'pause', 'stop', 'restart', 'input'])
  } finally {
    await app.close()
    temp.cleanup()
  }
})

test('routes：GET / 列表（status 过滤 / limit 校验）与 GET /:id 404', async () => {
  const temp = makeSessionDb('pf-routes-list-')
  const { manager } = makeSessionManager(temp.db)
  const app = await withApp(manager)
  try {
    await call(app, '', {
      method: 'POST',
      body: { project_id: 'proj_1', role_id: 'subset_coder', stage: 2, mode: 'standalone' },
    })
    const list = await call(app, '')
    assert.equal(list.status, 200)
    assert.equal((list.body.items as unknown[]).length, 1)
    assert.equal(list.body.total, 1)
    const concurrency = list.body.concurrency as Record<string, unknown>
    assert.equal(concurrency.limit, 3)

    const filtered = await call(app, '?status=created')
    assert.equal((filtered.body.items as unknown[]).length, 1)
    const emptyFilter = await call(app, '?status=stopped')
    assert.equal((emptyFilter.body.items as unknown[]).length, 0)

    const badStatus = await call(app, '?status=nope')
    assert.equal(badStatus.status, 422)
    const badLimit = await call(app, '?limit=abc')
    assert.equal(badLimit.status, 400)

    const missing = await call(app, '/ags_missing')
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'session_not_found')

    const approvals = await call(app, `/${(list.body.items as Array<Record<string, unknown>>)[0]!.id}/approvals`)
    assert.equal(approvals.status, 200)
    assert.deepEqual(approvals.body.items, [])
    assert.equal(approvals.body.pending, 0)
  } finally {
    await app.close()
    temp.cleanup()
  }
})

test('routes：GET /:id/messages 分页参数（400 / 422）', async () => {
  const temp = makeSessionDb('pf-routes-messages-')
  const { manager } = makeSessionManager(temp.db)
  const app = await withApp(manager)
  try {
    const created = await call(app, '', {
      method: 'POST',
      body: { project_id: 'proj_1', role_id: 'subset_coder', stage: 2, mode: 'standalone' },
    })
    const id = (created.body.session as Record<string, unknown>).id as string

    const ok = await call(app, `/${id}/messages?limit=10`)
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.body.items, [])
    assert.equal(ok.body.total, 0)
    assert.equal(ok.body.has_more, false)

    assert.equal((await call(app, `/${id}/messages?before_seq=abc`)).status, 400)
    assert.equal((await call(app, `/${id}/messages?limit=0`)).status, 422)
    assert.equal((await call(app, `/${id}/messages?limit=501`)).status, 422)
    assert.equal((await call(app, '/ags_missing/messages')).status, 404)
  } finally {
    await app.close()
    temp.cleanup()
  }
})

test('routes：生命周期动作 200 + 幂等 + 非法状态 409', async () => {
  const temp = makeSessionDb('pf-routes-actions-')
  const { manager } = makeSessionManager(temp.db)
  const app = await withApp(manager)
  try {
    const created = await call(app, '', {
      method: 'POST',
      body: { project_id: 'proj_1', role_id: 'subset_coder', stage: 2, mode: 'standalone' },
    })
    const id = (created.body.session as Record<string, unknown>).id as string

    const started = await call(app, `/${id}/start`, { method: 'POST', body: {} })
    assert.equal(started.status, 200)
    assert.equal((started.body.session as Record<string, unknown>).status, 'running')
    assert.equal(started.body.action, 'start')
    await manager.waitForIdle(id)

    const paused = await call(app, `/${id}/pause`, { method: 'POST', body: {} })
    assert.equal(paused.status, 200)
    assert.equal((paused.body.session as Record<string, unknown>).status, 'paused')
    assert.equal(paused.body.pause_requested, false)

    // 非法：paused 时 start（首轮语义）→ 409
    const illegal = await call(app, `/${id}/start`, { method: 'POST', body: {} })
    assert.equal(illegal.status, 409)
    assert.equal(illegal.body.code, 'illegal_transition')
    assert.ok(Array.isArray(illegal.body.allowed))

    const resumed = await call(app, `/${id}/resume`, { method: 'POST', body: {} })
    assert.equal(resumed.status, 200)
    assert.equal((resumed.body.session as Record<string, unknown>).status, 'running')
    await manager.waitForIdle(id)

    const stopped = await call(app, `/${id}/stop`, {
      method: 'POST',
      body: { kill_container_procs: true },
    })
    assert.equal(stopped.status, 200)
    assert.equal(stopped.body.already_stopped, false)
    const kill = stopped.body.kill_container_procs as Record<string, unknown>
    assert.equal(kill.skipped, true)
    assert.equal(kill.reason, 'capability_not_wired')

    const stoppedAgain = await call(app, `/${id}/stop`, { method: 'POST', body: {} })
    assert.equal(stoppedAgain.status, 200)
    assert.equal(stoppedAgain.body.already_stopped, true)

    // 未知动作 → 404（不是 405，方便前端区分「路径写错」）
    const unknown = await call(app, `/${id}/frobnicate`, { method: 'POST', body: {} })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.code, 'unknown_action')

    // 未知会话 → 404
    assert.equal((await call(app, '/ags_missing/start', { method: 'POST', body: {} })).status, 404)
  } finally {
    await app.close()
    temp.cleanup()
  }
})

test('routes：restart 200（keep_transcript / clean_workspace）字段', async () => {
  const temp = makeSessionDb('pf-routes-restart-')
  const cleaned: string[] = []
  const { manager } = makeSessionManager(temp.db, {
    deps: {
      resetWorkspace: (session) => {
        cleaned.push(session.id)
        return true
      },
    },
  })
  const app = await withApp(manager)
  try {
    const created = await call(app, '', {
      method: 'POST',
      body: { project_id: 'proj_1', role_id: 'subset_coder', stage: 2, mode: 'standalone' },
    })
    const id = (created.body.session as Record<string, unknown>).id as string
    await call(app, `/${id}/input`, { method: 'POST', body: { text: '跑一个最小例子' } })
    await manager.waitForIdle(id)

    const restarted = await call(app, `/${id}/restart`, {
      method: 'POST',
      body: { keep_transcript: true, clean_workspace: true },
    })
    assert.equal(restarted.status, 200)
    assert.equal(restarted.body.previous_session_id, id)
    assert.ok(Number(restarted.body.copied_messages) > 0)
    assert.equal(restarted.body.workspace_reset, true)
    assert.deepEqual(cleaned, [id])
    const next = restarted.body.session as Record<string, unknown>
    assert.equal(next.parent_session_id, id)
    assert.equal(next.turn_count, 0)
    assert.equal(next.status, 'created')

    // 布尔参数类型校验
    const bad = await call(app, `/${next.id}/restart`, {
      method: 'POST',
      body: { keep_transcript: 'maybe' },
    })
    assert.equal(bad.status, 422)
  } finally {
    await app.close()
    temp.cleanup()
  }
})

test('routes：input 202（{queued, drained_at}）+ 422 + 429', async () => {
  const temp = makeSessionDb('pf-routes-input-')
  let release: (() => void) | null = null
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const { manager } = makeSessionManager(temp.db, {
    limit: 1,
    script: { onBeforeReturn: async () => void (await gate) },
  })
  const app = await withApp(manager)
  try {
    const first = await call(app, '', {
      method: 'POST',
      body: { project_id: 'proj_1', role_id: 'subset_coder', stage: 2, mode: 'standalone' },
    })
    const second = await call(app, '', {
      method: 'POST',
      body: { project_id: 'proj_1', role_id: 'subset_coder', stage: 2, mode: 'standalone' },
    })
    const firstId = (first.body.session as Record<string, unknown>).id as string
    const secondId = (second.body.session as Record<string, unknown>).id as string

    const emptyText = await call(app, `/${firstId}/input`, { method: 'POST', body: { text: '  ' } })
    assert.equal(emptyText.status, 422)
    assert.equal(emptyText.body.code, 'invalid_input')

    const accepted = await call(app, `/${firstId}/input`, {
      method: 'POST',
      body: { text: '把 batch size 改成 32' },
    })
    assert.equal(accepted.status, 202)
    assert.equal(accepted.body.queued, true)
    assert.equal(accepted.body.started_turn, true)
    assert.equal(accepted.body.deferred, false)
    assert.equal(accepted.body.drained_at, null)
    assert.equal(typeof accepted.body.input_id, 'string')

    // 并发超限（limit=1，第一个 turn 还卡着）→ 429 + retry_after_ms
    const overloaded = await call(app, `/${secondId}/input`, {
      method: 'POST',
      body: { text: '另开一个调试会话' },
    })
    assert.equal(overloaded.status, 429)
    assert.equal(overloaded.body.code, 'too_many_sessions')
    assert.equal(typeof overloaded.body.retry_after_ms, 'number')

    release!()
    await manager.waitForAllIdle()
  } finally {
    await app.close()
    temp.cleanup()
  }
})

// ---------------------------------------------------------------------------
// WS 帧协议（`01-target-architecture.md` §5.1）—— 假 socket 直跑帧处理器
// ---------------------------------------------------------------------------

class FakeSocket {
  readyState = 1
  sent: string[] = []
  closed: { code?: number; reason?: string } | null = null
  private readonly handlers = new Map<string, (...args: unknown[]) => void>()

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason }
    this.readyState = 3
  }

  on(event: 'message' | 'close' | 'error', handler: (...args: unknown[]) => void): void {
    this.handlers.set(event, handler)
  }

  emit(event: 'message' | 'close' | 'error', ...args: unknown[]): void {
    this.handlers.get(event)?.(...args)
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)
  }
}

test('ws：路径匹配只认 /api/v1/agent-sessions/:id/events/ws', () => {
  assert.equal(matchAgentSessionEventsPath('/api/v1/agent-sessions/ags_1/events/ws'), 'ags_1')
  assert.equal(matchAgentSessionEventsPath('/api/v1/agent-sessions/ags%5F1/events/ws'), 'ags_1')
  assert.equal(matchAgentSessionEventsPath('/api/v1/agent-sessions/ags_1/events/ws/'), null)
  assert.equal(matchAgentSessionEventsPath('/api/v1/agent-sessions/ags_1/messages'), null)
  assert.equal(matchAgentSessionEventsPath('/api/v1/tasks/t1/logs/ws'), null)
})

test('ws：未知会话 → error 帧 + close(4404)', () => {
  const temp = makeSessionDb('pf-ws-404-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const ws = new FakeSocket()
    handleAgentSessionEventsSocket(ws, { sessionId: 'ags_missing', manager })
    assert.equal(ws.closed?.code, 4404)
    const frames = ws.frames()
    assert.equal(frames.length, 1)
    assert.equal(frames[0]!.type, 'error')
    assert.match(String(frames[0]!.message), /ags_missing/)
  } finally {
    temp.cleanup()
  }
})

test('ws：snapshot → event → heartbeat → ping/subscribe 上行', async () => {
  const temp = makeSessionDb('pf-ws-frames-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    const ws = new FakeSocket()
    const handle = handleAgentSessionEventsSocket(ws, {
      sessionId: session.id,
      manager,
      heartbeatMs: 600_000,
    })
    try {
      const frames = ws.frames()
      assert.equal(frames[0]!.type, 'snapshot', '第一帧必须是 snapshot')
      const snapshotSession = frames[0]!.session as Record<string, unknown>
      assert.equal(snapshotSession.id, session.id)
      assert.equal(typeof frames[0]!.last_seq, 'number')
      const baseSeq = Number(frames[0]!.last_seq)

      manager.pauseSession(session.id)
      const events = ws.frames().filter((frame) => frame.type === 'event')
      assert.equal(events.length, 1)
      assert.equal(events[0]!.event_type, 'session_status')
      assert.equal(Number(events[0]!.seq), baseSeq + 1)
      assert.equal((events[0]!.payload as Record<string, unknown>).status, 'paused')

      // 上行 ping → heartbeat
      const beforePing = ws.frames().length
      ws.emit('message', JSON.stringify({ type: 'ping' }))
      const heartbeat = ws.frames().slice(beforePing)
      assert.equal(heartbeat.length, 1)
      assert.equal(heartbeat[0]!.type, 'heartbeat')
      assert.equal(typeof heartbeat[0]!.ts, 'number')

      // 上行 subscribe(from_seq=0) → 回放
      const beforeReplay = ws.frames().length
      ws.emit('message', JSON.stringify({ type: 'subscribe', from_seq: 0 }))
      const replayed = ws.frames().slice(beforeReplay).filter((frame) => frame.type === 'event')
      assert.equal(
        replayed.length,
        Number(events[0]!.seq),
        '回放应当从 from_seq(=0) 起把已发生的事件全部发一遍',
      )
      assert.equal(replayed[replayed.length - 1]!.seq, events[0]!.seq)

      // 非法帧：忽略 / 报 error，不崩
      ws.emit('message', 'not-json')
      ws.emit('message', JSON.stringify({ type: 'subscribe' }))
      assert.equal(ws.frames().filter((frame) => frame.type === 'error').length, 1)
    } finally {
      handle.close()
    }

    // 关闭后不再推送
    const countAfterClose = ws.sent.length
    manager.pauseSession(session.id)
    assert.equal(ws.sent.length, countAfterClose)
  } finally {
    temp.cleanup()
  }
})
