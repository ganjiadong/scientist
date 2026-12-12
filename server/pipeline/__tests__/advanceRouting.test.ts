/**
 * R5（§5）· `POST /pipelines/:runId/advance` 的语义收窄
 *
 * 现在 `advance` 放行的是**当前 active session**（不是整条 run）：
 * - 只把那个会话从 `awaiting_input` 放回 `idle`，别的会话的闸门原样保留；
 * - `step_approved` 事件带上 `session_id` / `session_released`，前端据此只更新被放行的那条；
 * - `deferred_goto` 的既有行为不回归（v2 手动模式仍然在 advance 时应用延后的 goto）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import type { AgentRoleBindingView } from '../../../frontend/src/api/types'
import { FAKE_CFG } from '../../agent/__tests__/helpers'
import { PipelineEngine, type PipelineEngineHooks, type PipelineRecord } from '../../pipelineEngine'
import { RUN_SCOPE_KEY } from '../workflow'
import { makeSessionDb, makeSessionManager } from '../../agent/session/__tests__/harness'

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

function makeHooks(overrides: Partial<PipelineEngineHooks> = {}): PipelineEngineHooks {
  return {
    resolveRoleExecution: (roleId) => ({
      binding: bindingFor(roleId),
      llmConfig: FAKE_CFG,
      fallbacks: [],
    }),
    ...overrides,
  }
}

type EngineInternals = { clearTimer(run: PipelineRecord): void }

test('advanceRouting: advance 放行的是当前 active session，另一个会话的闸门不动', async () => {
  const temp = makeSessionDb('pf-r5-advance-')
  try {
    const { manager, registry } = makeSessionManager(temp.db)
    const engine = new PipelineEngine(
      makeHooks({
        getAgentSessions: () => manager.runtime,
        releaseSession: (sessionId, options) => {
          manager.releaseSession(sessionId, options ?? {})
          return true
        },
      }),
    )
    const run = engine.create({
      project_id: 'proj_advance',
      title: 'advance 按会话放行',
      execution_mode: 'manual',
    })
    const internals = engine as unknown as EngineInternals
    try {
      const active = await manager.createSession({
        projectId: 'proj_advance',
        pipelineId: run.id,
        roleId: 'subset_coder',
        stage: 2,
        mode: 'attached',
        nodeId: 'subset_coder',
        scopeKey: RUN_SCOPE_KEY,
        attemptNo: 1,
      })
      const other = await manager.createSession({
        projectId: 'proj_advance',
        pipelineId: run.id,
        roleId: 'subset_critic',
        stage: 2,
        mode: 'attached',
        nodeId: 'subset_critic',
        scopeKey: RUN_SCOPE_KEY,
        attemptNo: 1,
      })
      registry.setStatus(active.id, 'awaiting_input')
      registry.setStatus(other.id, 'awaiting_input')

      run.current_role = 'subset_coder'
      run.status = 'awaiting_review'
      run.state.status = 'awaiting_review'
      run.awaiting_step_id = 'step_1'

      const advanced = engine.control(run.id, 'advance')

      assert.equal(advanced.status, 'running', 'advance 之后 run 继续推进')
      assert.equal(registry.load(active.id)?.status, 'idle', 'active session 被放行')
      assert.equal(
        registry.load(other.id)?.status,
        'awaiting_input',
        '别的会话仍在等人工放行（advance 不是「放行整条 run」）',
      )

      const approved = advanced.events.filter((event) => event.event_type === 'step_approved').at(-1)
      assert.ok(approved, '必须有 step_approved 事件')
      assert.equal(approved!.payload.session_id, active.id)
      assert.equal(approved!.payload.session_released, true)
      assert.equal(approved!.payload.attempt_pending, false, 'checkpoint 模式没有 in-turn 等待者')
    } finally {
      internals.clearTimer(run)
    }
  } finally {
    temp.cleanup()
  }
})

test('advanceRouting: deferred_goto 行为不回归（v2 手动模式仍在 advance 时落地延后的 goto）', async () => {
  const temp = makeSessionDb('pf-r5-advance-defer-')
  try {
    const { manager, registry } = makeSessionManager(temp.db)
    const engine = new PipelineEngine(
      makeHooks({
        getAgentSessions: () => manager.runtime,
        releaseSession: (sessionId, options) => {
          manager.releaseSession(sessionId, options ?? {})
          return true
        },
      }),
    )
    const run = engine.create({
      project_id: 'proj_advance2',
      title: 'deferred goto',
      execution_mode: 'manual',
    })
    const internals = engine as unknown as EngineInternals
    try {
      const session = await manager.createSession({
        projectId: 'proj_advance2',
        pipelineId: run.id,
        roleId: 'limitation_extractor',
        stage: 1,
        mode: 'attached',
        nodeId: 'limitation_extractor',
        scopeKey: RUN_SCOPE_KEY,
        attemptNo: 1,
      })
      registry.setStatus(session.id, 'awaiting_input')

      run.workflow_version = 2
      run.current_role = 'limitation_extractor'
      run.status = 'awaiting_review'
      run.state.status = 'awaiting_review'
      run.state.node_status = { [`limitation_extractor::${RUN_SCOPE_KEY}`]: 'completed' }
      run.state.deferred_goto = { nodes: ['subset_coder'], reason: 'manual gate' }

      const advanced = engine.control(run.id, 'advance')

      assert.equal(advanced.state.deferred_goto, null, '延后的 goto 必须被应用掉')
      assert.equal(advanced.status, 'running')
      const approved = advanced.events.filter((event) => event.event_type === 'step_approved').at(-1)
      assert.ok(approved)
      // `activate()` 的激活键来自 idea 作用域；这个最小 run 没有作用域，所以这里只锁「延后的 goto
      // 确实被应用（而不是继续挂着）」+ 事件字段齐全，这是 R4 手动模式的关键回归点。
      const activated = (approved!.payload.deferred_nodes ?? []) as string[]
      assert.ok(Array.isArray(activated), 'deferred_nodes 必须是数组（前端按它渲染「放行了谁」）')
      assert.equal(advanced.awaiting_step_id, null, '放行后不再挂 awaiting_step_id')
      assert.equal(approved!.payload.session_id, session.id)
      assert.equal(approved!.payload.session_released, true)
      assert.equal(registry.load(session.id)?.status, 'idle')
    } finally {
      internals.clearTimer(run)
    }
  } finally {
    temp.cleanup()
  }
})

test('advanceRouting: 没有待放行的会话/闸门时 advance 仍然 409（不静默成功）', () => {
  const engine = new PipelineEngine(makeHooks())
  const run = engine.create({
    project_id: 'proj_advance3',
    title: '无可放行',
    execution_mode: 'manual',
  })
  const internals = engine as unknown as EngineInternals
  try {
    run.status = 'running'
    run.state.status = 'running'
    assert.throws(
      () => engine.control(run.id, 'advance'),
      (err: unknown) => (err as { status?: number }).status === 409,
    )
  } finally {
    internals.clearTimer(run)
  }
})
