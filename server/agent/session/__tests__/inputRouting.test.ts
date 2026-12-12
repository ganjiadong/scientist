/**
 * R4（`round-04` §1 `input`）· 多轮 / 插话的投递路径
 *
 * 覆盖：
 * - `idle`/`created` 时 `input` **立即**开一个 turn；
 * - `running` 时延后到 drain 点生效，且打在**同一个数组引用**上（R3 硬约束）；
 * - run 级兼容入口（`submitPipelineInput`）路由到 active session 的队列；
 * - attached 会话的 `input` 交给宿主路由（`pipelineEngine.submitSessionInput`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { PipelineEngine, type PipelineEngineHooks } from '../../../pipelineEngine'
import { FakeRunStep, makeSessionDb, makeSessionManager } from './harness'

const MIN_HOOKS: PipelineEngineHooks = {
  resolveRoleExecution: (roleId) => ({
    binding: {
      role_id: roleId,
      display_name: roleId,
      stage: 2,
      group: 'coding',
      llm_profile_name: 'p',
      model: 'fake-model',
      provider: 'openai',
      has_api_key: true,
      source: 'global_default',
      system_prompt: 'sys',
      temperature: 0,
      max_tokens: 1024,
      prompt_overridden: false,
    },
    llmConfig: null,
    fallbacks: [],
  }),
}

test('inputRouting：idle/created 时 input 立即开 turn', async () => {
  const temp = makeSessionDb('pf-input-idle-')
  try {
    const { manager, fake } = makeSessionManager(temp.db)
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    const result = manager.sendInput(session.id, { text: '先看 workspace/train.py' })
    assert.equal(result.started_turn, true)
    assert.equal(result.deferred, false)
    assert.equal(result.queued, true)
    assert.equal(result.status, 'running')
    await manager.waitForIdle(session.id)

    assert.equal(fake.calls.length, 1)
    // 用户文本进了 instruction（首轮指令 = 收件箱文本）
    assert.match(fake.calls[0]!.instruction, /先看 workspace\/train\.py/)
    // 落库：agent_inbox 被消费、agent_messages 有 user 消息
    assert.equal(manager.requireSession(session.id).status, 'idle')
    const messages = manager.messages(session.id, { limit: 100 })
    assert.ok(messages.items.some((item) => item.role === 'user'))
    assert.equal(
      temp.db.listOpenInbox(session.id).length,
      0,
      '本 turn 应当已消费收件箱',
    )
  } finally {
    temp.cleanup()
  }
})

test('inputRouting：running 时延后到 drain，且复用同一数组引用', async () => {
  const temp = makeSessionDb('pf-input-running-')
  try {
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    // 关键：drain 发生在 `onBeforeReturn` **之后**（`makeFakeRunStep` 的顺序），
    // 所以在这里插话才能被同一个 turn 看到。
    const { manager, fake } = makeSessionManager(temp.db, {
      script: {
        onBeforeReturn: async () => {
          await gate
        },
      },
    })
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    manager.startSession(session.id)
    assert.equal(manager.requireSession(session.id).status, 'running')
    // turn 的 `build` 在锁链上异步执行，这里等它把「当前队列本体」登记上来
    let activeQueue = manager.activeQueue(session.id)
    for (let i = 0; i < 50 && !activeQueue; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2))
      activeQueue = manager.activeQueue(session.id)
    }
    assert.ok(activeQueue, 'turn 内应当登记当前队列本体')

    const result = manager.sendInput(session.id, { text: '顺便把 seed 固定成 42' })
    assert.equal(result.deferred, true)
    assert.equal(result.started_turn, false)
    assert.equal(result.status, 'running')
    // 同一个数组引用（不是新建队列）
    assert.equal(manager.activeQueue(session.id), activeQueue)
    assert.ok(activeQueue!.some((item) => item.input_id === result.input_id))

    release!()
    await manager.waitForIdle(session.id)

    assert.equal(fake.calls.length, 1, '延后的输入不新开 turn')
    const transcript = manager.messages(session.id, { limit: 100 })
    assert.ok(
      transcript.items.some((item) => item.content.includes('顺便把 seed 固定成 42')),
      'drain 点应当把插话写进 transcript',
    )
  } finally {
    temp.cleanup()
  }
})

test('inputRouting：run 级兼容入口路由到 active session 的队列', async () => {
  const temp = makeSessionDb('pf-input-compat-')
  try {
    const { manager, registry } = makeSessionManager(temp.db)
    const engine = new PipelineEngine({ ...MIN_HOOKS, getAgentSessions: () => manager.runtime })
    const run = engine.create({
      project_id: 'proj_1',
      title: '兼容入口',
      problem_statement: '验证 steer 路由',
      execution_mode: 'auto',
    })
    run.current_role = 'subset_coder'
    run.state.current_scope_key = '__run__'
    // 只有「本 run 的、当前 role 的、idle 的」attached 会话会被 findActive 命中
    const sessionForRun = await manager.createSession({
      projectId: 'proj_1',
      pipelineId: run.id,
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
      mode: 'attached',
    })
    registry.setStatus(sessionForRun.id, 'idle')
    const result = engine.submitPipelineInput(run.id, { text: '再看看 workspace 里的日志' })
    assert.ok(result.queue_length >= 1, '兼容入口要报「真正落到的队列」长度')
    // 入的是「该会话的队列」（run 级兜底队列没被用到）
    assert.equal(run.fallbackPendingInput.length, 0)
    const sessionQueue = run.pendingInputBySession.get(sessionForRun.id)
    assert.ok(sessionQueue, '输入必须落到 active session 的队列')
    assert.equal(result.queue_length, sessionQueue!.length)
    assert.ok(sessionQueue!.some((item) => /再看看 workspace 里的日志/.test(item.text)))
    const queued = run.events.filter((event) => event.event_type === 'user_input_queued')
    assert.ok(queued.length >= 1)
    assert.ok(queued.every((event) => event.payload.session_id === sessionForRun.id))
  } finally {
    temp.cleanup()
  }
})

test('inputRouting：attached 会话的 input 交给宿主路由（不自己开 turn）', async () => {
  const temp = makeSessionDb('pf-input-attached-')
  try {
    const routed: Array<{ session: string; kind: string; text: string }> = []
    const { manager, fake } = makeSessionManager(temp.db, {
      deps: {
        routeAttachedInput: (session, input) => {
          routed.push({ session: session.id, kind: input.kind, text: input.text })
          return { queued: true, queue_length: 1 }
        },
      },
    })
    const session = await manager.createSession({
      projectId: 'proj_1',
      pipelineId: 'run_1',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
      mode: 'attached',
    })
    const result = manager.sendInput(session.id, { text: '继续', kind: 'system_note' })
    assert.equal(result.started_turn, false)
    assert.equal(result.queue_length, 1)
    assert.deepEqual(routed, [{ session: session.id, kind: 'system_note', text: '继续' }])
    assert.equal(fake.calls.length, 0, 'attached 会话不由控制面自己开 turn')
    // 收件箱仍然落库（跨进程可取）
    assert.equal(temp.db.listOpenInbox(session.id).length, 1)
  } finally {
    temp.cleanup()
  }
})

test('inputRouting：空文本 422；paused 409', async () => {
  const temp = makeSessionDb('pf-input-invalid-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    assert.throws(
      () => manager.sendInput(session.id, { text: '   ' }),
      (err: unknown) => {
        const typed = err as { status?: number; code?: string }
        assert.equal(typed.status, 422)
        assert.equal(typed.code, 'invalid_input')
        return true
      },
    )
    manager.pauseSession(session.id)
    assert.throws(
      () => manager.sendInput(session.id, { text: '继续' }),
      (err: unknown) => {
        const typed = err as { status?: number }
        assert.equal(typed.status, 409)
        return true
      },
    )
  } finally {
    temp.cleanup()
  }
})

// 让 `FakeRunStep` 的类型导入不被 tree-shake 掉（同时固定夹具形态）
export type { FakeRunStep }
