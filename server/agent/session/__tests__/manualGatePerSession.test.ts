/**
 * R5（§1）· 审阅闸门下沉到会话：**每个 Agent 会话一个闸门**
 *
 * 锁定的三条语义：
 * 1. `run.reviewWaiters` 是 `Map<sessionId, handle>` —— 两个会话同时挂审阅时**不会互相覆盖**；
 * 2. 两个会话可以同时处于 `awaiting_input`（不同 agent 各自等自己的放行）；
 * 3. 放行 A 不影响 B（B 的会话状态与句柄都原样保留）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { FAKE_CFG } from '../../__tests__/helpers'
import type { AgentRoleBindingView } from '../../../../frontend/src/api/types'
import { makeSessionDb, makeSessionManager } from './harness'

import {
  PipelineEngine,
  type PipelineEngineHooks,
  type PipelineRecord,
} from '../../../pipelineEngine'
import { RUN_SCOPE_KEY } from '../../../pipeline/workflow'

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

type EngineInternals = {
  waitForReview(run: PipelineRecord, sessionId?: string | null): Promise<'continue' | 'finish'>
  resolveReviewWaiter(
    run: PipelineRecord,
    decision: 'continue' | 'finish',
    sessionId?: string | null,
  ): boolean
  releaseSessionCheckpoint(run: PipelineRecord, sessionId: string | null, reason: string): boolean
  awaitingSessionIdFor(run: PipelineRecord): string | null
  clearTimer(run: PipelineRecord): void
}

function internals(engine: PipelineEngine): EngineInternals {
  return engine as unknown as EngineInternals
}

const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('manualGatePerSession: reviewWaiters 按会话分桶，两个会话同时挂审阅不覆盖', async () => {
  const engine = new PipelineEngine(makeHooks())
  const run = engine.create({
    project_id: 'proj_gate',
    title: '按会话闸门',
    execution_mode: 'manual',
  })
  const api = internals(engine)
  try {
    const waitA = api.waitForReview(run, 'sess_a')
    const waitB = api.waitForReview(run, 'sess_b')
    assert.equal(run.reviewWaiters.size, 2, '两个会话必须各有一个句柄（不允许覆盖）')
    assert.deepEqual([...run.reviewWaiters.keys()].sort(), ['sess_a', 'sess_b'])

    // 放行 A：只有 A 被唤醒
    assert.equal(api.resolveReviewWaiter(run, 'finish', 'sess_a'), true)
    assert.equal(await waitA, 'finish')
    assert.equal(run.reviewWaiters.size, 1, 'A 结算后句柄表只剩 B')

    let bSettled = false
    void waitB.then(() => {
      bSettled = true
    })
    await tick()
    assert.equal(bSettled, false, '放行 A 不得影响 B')

    // 放行 B
    assert.equal(api.resolveReviewWaiter(run, 'continue', 'sess_b'), true)
    assert.equal(await waitB, 'continue')
    assert.equal(run.reviewWaiters.size, 0)
  } finally {
    api.clearTimer(run)
  }
})

test('manualGatePerSession: 两个会话同时 awaiting_input，放行 A 后 B 仍在等（run 级推进照常）', async () => {
  const temp = makeSessionDb('pf-r5-gate-')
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
      project_id: 'proj_gate2',
      title: '两个 agent 同时等放行',
      execution_mode: 'manual',
    })
    const api = internals(engine)
    try {
      // 两个 attached 会话：A = 当前节点，B = 另一个节点
      const sessionA = await manager.createSession({
        projectId: 'proj_gate2',
        pipelineId: run.id,
        roleId: 'subset_coder',
        stage: 2,
        mode: 'attached',
        nodeId: 'subset_coder',
        scopeKey: RUN_SCOPE_KEY,
        attemptNo: 1,
      })
      const sessionB = await manager.createSession({
        projectId: 'proj_gate2',
        pipelineId: run.id,
        roleId: 'subset_critic',
        stage: 2,
        mode: 'attached',
        nodeId: 'subset_critic',
        scopeKey: RUN_SCOPE_KEY,
        attemptNo: 1,
      })
      registry.setStatus(sessionA.id, 'awaiting_input')
      registry.setStatus(sessionB.id, 'awaiting_input')
      assert.equal(registry.load(sessionA.id)?.status, 'awaiting_input')
      assert.equal(registry.load(sessionB.id)?.status, 'awaiting_input')

      run.current_role = 'subset_coder'
      run.status = 'awaiting_review'
      run.state.status = 'awaiting_review'

      // advance 路由到 A
      assert.equal(api.awaitingSessionIdFor(run), sessionA.id)

      const released = api.releaseSessionCheckpoint(run, sessionA.id, 'advance')
      assert.equal(released, true, 'A 必须被放行')
      assert.equal(registry.load(sessionA.id)?.status, 'idle', 'A 从 awaiting_input 回到 idle')
      assert.equal(
        registry.load(sessionB.id)?.status,
        'awaiting_input',
        'B 必须仍在等人工放行（放行 A 不影响 B）',
      )

      // 再放行一次是幂等的（不会把 B 顺带放开）
      assert.equal(api.releaseSessionCheckpoint(run, sessionA.id, 'advance'), false)
      assert.equal(registry.load(sessionB.id)?.status, 'awaiting_input')

      // 会话事件流里能看到 session_released，且只针对 A
      const releasedEvents = manager.recentEvents(sessionA.id).filter(
        (frame) => frame.event_type === 'session_released',
      )
      assert.equal(releasedEvents.length, 1)
      assert.equal(
        manager.recentEvents(sessionB.id).some((frame) => frame.event_type === 'session_released'),
        false,
      )
    } finally {
      api.clearTimer(run)
    }
  } finally {
    temp.cleanup()
  }
})
