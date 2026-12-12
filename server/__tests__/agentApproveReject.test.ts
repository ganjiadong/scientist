/**
 * R7（Agent 逐个审批）· `POST /api/v1/agent-sessions/:id/{approve,reject}` 契约
 *
 * 真 express + 真 HTTP（临时端口 + `fetch`）+ **真 `PipelineEngine`**（会话层与编排层按 store 的方式接线）：
 * 1. `approve`：attached + awaiting_input → 200，run 继续推进，`next_session` 选对（两个会话构造）；
 * 2. `approve` 错误分支：非 attached 409 / 非 awaiting_input 409（含重复 approve）/ 不存在 404；
 * 3. `reject`：派生新会话（`parent_session_id`）+ transcript 复制 + note 入队 + 该节点 attempt 被标
 *    `interrupted`；
 * 4. `allowed_actions` 矩阵：只有 `attached + awaiting_input` 才有 `approve` / `reject`，standalone 永远没有。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import express, { type NextFunction, type Request, type Response } from 'express'

import type { AgentRoleBindingView, PipelineAttemptView } from '../../frontend/src/api/types'
import { FAKE_CFG } from '../agent/__tests__/helpers'
import { SESSION_STATUSES, allowedActions } from '../agent/session/lifecycle'
import type { AgentSessionManager } from '../agent/session/manager'
import type { AgentSessionRegistry } from '../agent/session/registry'
import { makeSessionDb, makeSessionManager } from '../agent/session/__tests__/harness'
import type { PaperFactoryDb } from '../db'
import { PipelineEngine, type PipelineEngineHooks, type PipelineRecord } from '../pipelineEngine'
import { RUN_SCOPE_KEY } from '../pipeline/workflow'
import { AGENT_SESSIONS_MOUNT_PATH, createAgentSessionsRouter } from '../routes/agentSessions'

// ---------------------------------------------------------------------------
// 夹具：真 engine + 真 manager（接线方式与 `store.ts` 一致）
// ---------------------------------------------------------------------------

function bindingFor(roleId: string): AgentRoleBindingView {
  return {
    role_id: roleId,
    display_name: roleId,
    stage: 2,
    group: 'coding',
    llm_profile_name: 'fake-profile',
    model: 'fake-model',
    provider: 'openai',
    has_api_key: true,
    source: 'global_default',
    system_prompt: '你是 Paper Factory 的编码 Agent。',
    temperature: 0,
    max_tokens: 1024,
    prompt_overridden: false,
  }
}

function makeHooks(
  overrides: Partial<PipelineEngineHooks>,
): PipelineEngineHooks {
  return {
    resolveRoleExecution: (roleId) => ({
      binding: bindingFor(roleId),
      llmConfig: FAKE_CFG,
      fallbacks: [],
    }),
    ...overrides,
  }
}

interface Rig {
  engine: PipelineEngine
  manager: AgentSessionManager
  registry: AgentSessionRegistry
}

/** 按 `store.ts` 的接线造一份「会话控制面 + 编排器」 */
function makeRig(db: PaperFactoryDb): Rig {
  let manager: AgentSessionManager | null = null
  const engine = new PipelineEngine(
    makeHooks({
      getAgentSessions: () => manager?.runtime ?? null,
      releaseSession: (sessionId, options) => {
        manager?.releaseSession(sessionId, options ?? {})
        return true
      },
      notifySessionApproval: (sessionId, type, payload) =>
        manager?.notifyApproval(sessionId, type, payload),
    }),
  )
  const built = makeSessionManager(db, {
    deps: {
      // attached 会话的 resume / approve / restart / input 全部交给编排器（与 store 同款）
      routeAttachedResume: (session, options) => engine.resumeSessionReview(session.id, options),
      routeAttachedApprove: (session) =>
        engine.approveSessionCheckpoint(session.id, { reason: 'approve' }),
      getRunStatus: (pipelineId) => engine.get(pipelineId)?.status ?? null,
      routeAttachedInput: (session, input) =>
        engine.submitSessionInput(session.id, { text: input.text, kind: input.kind }),
      onAttachedRestart: (previous) => {
        if (!previous.pipeline_id) return
        engine.redoNodeForSession({
          pipelineId: previous.pipeline_id,
          nodeId: previous.node_id,
          scopeKey: previous.scope_key,
        })
      },
    },
  })
  manager = built.manager
  return { engine, manager: built.manager, registry: built.registry }
}

interface TestApp {
  base: string
  close: () => Promise<void>
}

async function withApp(manager: AgentSessionManager): Promise<TestApp> {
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

type EngineInternals = { clearTimer(run: PipelineRecord): void }

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// 1. approve 正常路径
// ---------------------------------------------------------------------------

test('approve：attached + awaiting_input → 200，run 继续，next_session 选同 run 的下一个会话', async () => {
  const temp = makeSessionDb('pf-r7-approve-')
  const rig = makeRig(temp.db)
  const app = await withApp(rig.manager)
  const internals = rig.engine as unknown as EngineInternals
  let run: PipelineRecord | null = null
  try {
    run = rig.engine.create({
      project_id: 'proj_r7_approve',
      title: 'approve 放行',
      execution_mode: 'manual',
    })
    run.current_role = 'subset_coder'
    run.status = 'awaiting_review'
    run.state.status = 'awaiting_review'
    run.awaiting_step_id = 'step_1'

    const current = await rig.manager.createSession({
      projectId: 'proj_r7_approve',
      pipelineId: run.id,
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: RUN_SCOPE_KEY,
      attemptNo: 1,
    })
    const downstream = await rig.manager.createSession({
      projectId: 'proj_r7_approve',
      pipelineId: run.id,
      roleId: 'subset_critic',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_critic',
      scopeKey: RUN_SCOPE_KEY,
      attemptNo: 1,
    })
    // 拉开发时间戳：`next_session` 按 `updated_at ASC` 取最早的那个（= downstream）
    await delay(10)
    rig.registry.setStatus(current.id, 'awaiting_input')

    const waiting = await call(app, `/${current.id}`)
    assert.equal((waiting.body.status as string), 'awaiting_input')
    assert.ok(
      (waiting.body.allowed_actions as string[]).includes('approve'),
      'awaiting_input 的 attached 会话必须允许 approve',
    )

    const res = await call(app, `/${current.id}/approve`, { method: 'POST', body: {} })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.approved, true)

    const session = res.body.session as Record<string, unknown>
    assert.equal(session.id, current.id)
    assert.equal(session.status, 'idle', 'approve 之后会话回到 idle')
    assert.equal(
      (session.allowed_actions as string[]).includes('approve'),
      false,
      '已放行的会话不再给 approve（幂等靠 409）',
    )

    const runView = res.body.run as Record<string, unknown>
    assert.equal(runView.id, run.id)
    assert.equal(runView.status, 'running', 'run 必须继续推进（不是停在 awaiting_review）')
    assert.equal(run.status, 'running')
    assert.equal(run.awaiting_step_id, null)

    const nextSession = res.body.next_session as Record<string, unknown>
    assert.equal(nextSession.id, downstream.id, 'next_session 必须是同 run 的下一个会话')
    assert.equal(nextSession.status, 'created')
    assert.equal(rig.registry.load(current.id)?.status, 'idle')

    // 事件：approve / release 都要能在会话事件流里看到
    const events = rig.manager.recentEvents(current.id).map((frame) => frame.event_type)
    assert.ok(events.includes('session_approved'), 'approve 必须写 session_approved 事件')
    assert.ok(events.includes('session_released'), '放行仍要写 session_released（兼容既有前端）')
  } finally {
    if (run) internals.clearTimer(run)
    await app.close()
    temp.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 2. approve / reject 的错误分支
// ---------------------------------------------------------------------------

test('approve / reject：404 / 409 not_attached / 409 not_awaiting_input（重复 approve 不静默成功）', async () => {
  const temp = makeSessionDb('pf-r7-approve-errors-')
  const rig = makeRig(temp.db)
  const app = await withApp(rig.manager)
  try {
    const missing = await call(app, '/ags_missing/approve', { method: 'POST', body: {} })
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'session_not_found')
    assert.equal(
      (await call(app, '/ags_missing/reject', { method: 'POST', body: {} })).status,
      404,
    )

    const standalone = await rig.manager.createSession({
      projectId: 'proj_r7_err',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    rig.registry.setStatus(standalone.id, 'awaiting_input')
    for (const endpoint of ['approve', 'reject'] as const) {
      const res = await call(app, `/${standalone.id}/${endpoint}`, { method: 'POST', body: {} })
      assert.equal(res.status, 409, `${endpoint}: standalone 会话不能逐个审批`)
      assert.equal(res.body.code, 'not_attached')
    }

    // attached 但没在等审阅（created）→ 409 not_awaiting_input
    const pending = await rig.manager.createSession({
      projectId: 'proj_r7_err',
      pipelineId: 'pl_no_run',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: RUN_SCOPE_KEY,
      attemptNo: 1,
    })
    for (const endpoint of ['approve', 'reject'] as const) {
      const res = await call(app, `/${pending.id}/${endpoint}`, { method: 'POST', body: {} })
      assert.equal(res.status, 409, `${endpoint}: created 状态不能裁决`)
      assert.equal(res.body.code, 'not_awaiting_input')
    }

    // 宿主还没接线 run（`pl_no_run` 不存在）→ approve 退化为纯状态放行，run / next_session 都是 null
    rig.registry.setStatus(pending.id, 'awaiting_input')
    const degraded = await call(app, `/${pending.id}/approve`, { method: 'POST', body: {} })
    assert.equal(degraded.status, 200)
    assert.equal(degraded.body.run, null)
    assert.equal(degraded.body.next_session, null)
    assert.equal((degraded.body.session as Record<string, unknown>).status, 'idle')

    // 重复 approve → 409（不静默成功）
    const again = await call(app, `/${pending.id}/approve`, { method: 'POST', body: {} })
    assert.equal(again.status, 409)
    assert.equal(again.body.code, 'not_awaiting_input')
  } finally {
    await app.close()
    temp.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 3. reject：派生新会话 + transcript 复制 + note 入队 + attempt interrupted
// ---------------------------------------------------------------------------

test('reject：派生新会话（parent_session_id）、复制 transcript、note 入队、attempt 标 interrupted', async () => {
  const temp = makeSessionDb('pf-r7-reject-')
  const rig = makeRig(temp.db)
  const app = await withApp(rig.manager)
  const internals = rig.engine as unknown as EngineInternals
  let run: PipelineRecord | null = null
  try {
    run = rig.engine.create({
      project_id: 'proj_r7_reject',
      title: 'reject 重做',
      execution_mode: 'manual',
    })
    run.current_role = 'subset_coder'
    run.status = 'running'
    run.state.status = 'running'

    const rejected = await rig.manager.createSession({
      projectId: 'proj_r7_reject',
      pipelineId: run.id,
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: RUN_SCOPE_KEY,
      attemptNo: 1,
    })
    rig.registry.appendMessage(rejected.id, {
      role: 'assistant',
      content: '基线复现完成：val_acc=0.88',
    })
    rig.registry.appendMessage(rejected.id, {
      role: 'user',
      content: '[tool_results] 1 个调用，1 成功 / 0 失败',
    })
    rig.registry.setStatus(rejected.id, 'awaiting_input')
    // 该节点上正在跑的 attempt（reject 必须把它标 interrupted）
    const attempt: PipelineAttemptView = {
      attempt_id: 'att_r7_1',
      pipeline_id: run.id,
      node_id: 'subset_coder',
      scope_key: RUN_SCOPE_KEY,
      attempt_no: 1,
      status: 'running',
      started_at: new Date().toISOString(),
    }
    run.attempts.push(attempt)

    const res = await call(app, `/${rejected.id}/reject`, {
      method: 'POST',
      body: { note: '  请补一个 baseline 对照组  ' },
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.equal(res.body.rejected, true)
    assert.equal(res.body.previous_session_id, rejected.id)
    assert.equal(res.body.copied_messages, 2, 'transcript 必须复制到新会话')
    assert.equal(res.body.note_queued, true)

    const session = res.body.session as Record<string, unknown>
    const nextId = session.id as string
    assert.notEqual(nextId, rejected.id)
    assert.equal(session.parent_session_id, rejected.id, '新会话的 parent_session_id 指向旧 id')
    assert.equal(session.node_id, 'subset_coder')

    const runView = res.body.run as Record<string, unknown>
    assert.equal(runView.id, run.id)
    assert.equal(typeof runView.status, 'string')

    // 1) 旧会话关闭，新会话拿到 transcript
    assert.equal(rig.registry.load(rejected.id)?.status, 'stopped')
    assert.equal(rig.registry.countMessages(nextId), 2)

    // 2) note 作为 user_message 入队（收件箱可见，trim 过）
    const open = rig.registry.openInputs(nextId)
    assert.ok(
      open.some((item) => item.text === '请补一个 baseline 对照组'),
      'note 必须投给**新**会话',
    )

    // 3) 该节点的 attempt 被标 interrupted，编排器下一轮会重跑它
    assert.equal(run.attempts[0]?.status, 'interrupted')
    assert.equal(run.attempts[0]?.finished_at != null, true)
    assert.equal(run.state.node_status?.['subset_coder'], 'pending')

    // 4) 事件
    const events = rig.manager.recentEvents(rejected.id)
    const rejectedEvent = events.find((frame) => frame.event_type === 'session_rejected')
    assert.ok(rejectedEvent, 'reject 必须写 session_rejected 事件')
    assert.equal(rejectedEvent!.payload.note, '请补一个 baseline 对照组')
    assert.equal(rejectedEvent!.payload.new_session_id, nextId)
  } finally {
    if (run) internals.clearTimer(run)
    await app.close()
    temp.cleanup()
  }
})

test('reject：note 为空时只重做，不投消息', async () => {
  const temp = makeSessionDb('pf-r7-reject-empty-')
  const rig = makeRig(temp.db)
  const app = await withApp(rig.manager)
  try {
    const session = await rig.manager.createSession({
      projectId: 'proj_r7_reject_empty',
      pipelineId: 'pl_no_run',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: RUN_SCOPE_KEY,
      attemptNo: 1,
    })
    rig.registry.setStatus(session.id, 'awaiting_input')

    const res = await call(app, `/${session.id}/reject`, { method: 'POST', body: { note: '   ' } })
    assert.equal(res.status, 200)
    assert.equal(res.body.rejected, true)
    assert.equal(res.body.note_queued, false)
    const nextId = (res.body.session as Record<string, unknown>).id as string
    assert.deepEqual(rig.registry.openInputs(nextId), [], 'note 为空不得投递')
    const event = rig.manager
      .recentEvents(session.id)
      .find((frame) => frame.event_type === 'session_rejected')
    assert.ok(event)
    assert.equal(event!.payload.note, undefined)
  } finally {
    await app.close()
    temp.cleanup()
  }
})

test('reject：note 超长截断到 2000 字（不报错）', async () => {
  const temp = makeSessionDb('pf-r7-reject-long-')
  const rig = makeRig(temp.db)
  const app = await withApp(rig.manager)
  try {
    const session = await rig.manager.createSession({
      projectId: 'proj_r7_reject_long',
      pipelineId: 'pl_no_run',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: RUN_SCOPE_KEY,
      attemptNo: 1,
    })
    rig.registry.setStatus(session.id, 'awaiting_input')
    const longNote = 'x'.repeat(2500)
    const res = await call(app, `/${session.id}/reject`, {
      method: 'POST',
      body: { note: longNote },
    })
    assert.equal(res.status, 200)
    const nextId = (res.body.session as Record<string, unknown>).id as string
    const open = rig.registry.openInputs(nextId)
    assert.equal(open.length, 1)
    assert.equal(open[0]?.text.length, 2000)
  } finally {
    await app.close()
    temp.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 4. allowed_actions 矩阵
// ---------------------------------------------------------------------------

test('allowed_actions：只有 attached + awaiting_input 才有 approve / reject，standalone 永远没有', async () => {
  const temp = makeSessionDb('pf-r7-actions-')
  const rig = makeRig(temp.db)
  const app = await withApp(rig.manager)
  try {
    const attached = await rig.manager.createSession({
      projectId: 'proj_r7_actions',
      pipelineId: 'pl_no_run',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: RUN_SCOPE_KEY,
      attemptNo: 1,
    })
    const standalone = await rig.manager.createSession({
      projectId: 'proj_r7_actions',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })

    for (const status of SESSION_STATUSES) {
      rig.registry.setStatus(attached.id, status)
      rig.registry.setStatus(standalone.id, status)

      for (const [mode, id] of [
        ['attached', attached.id],
        ['standalone', standalone.id],
      ] as const) {
        const view = (await call(app, `/${id}`)).body
        const actions = view.allowed_actions as string[]
        const expected = mode === 'attached' && status === 'awaiting_input'
        // 既有动作面不被破坏：除两个闸门动作外，与状态机表逐字一致
        const expectedActions = [
          ...allowedActions(status),
          ...(expected ? ['approve', 'reject'] : []),
        ]
        assert.deepEqual(actions, expectedActions, `${mode} × ${status} 的动作面`)
      }
    }
  } finally {
    await app.close()
    temp.cleanup()
  }
})
