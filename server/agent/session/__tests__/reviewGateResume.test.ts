/**
 * R5（§2）· 审阅闸门从「函数内挂起」改为「跨 turn checkpoint」
 *
 * 两组断言：
 * 1. `runAgentStep` 在 `reviewCheckpoint` 模式下**不就地等 `reviewGate`**，而是返回
 *    `finish_reason='awaiting_review'` / `nextState='awaiting_input'` + 完整 transcript；
 * 2. 会话层把这份 transcript 完整落库（`agent_messages`），`resume` 后下一个 turn 的
 *    `historySeed` 里**仍有之前的工具结果**（中断后续跑不丢上下文）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { enableReviewCheckpoint, isAwaitingReview, runAgentStep } from '../../agentLoop'
import { makeFakeLlm, makeStepInput, makeTempWorkspace, toolCall } from '../../__tests__/helpers'
import { AgentSessionEventBus } from '../events'
import { AgentSessionManager } from '../manager'
import { AgentSessionRegistry } from '../registry'
import { AgentSessionRuntime } from '../runtime'
import { makeBuildStep, makeFakeRunStep, makeSessionDb } from './harness'

const SELF_STOP_JSON = '{"summary":"基线复现完成","primary_metric":"val_acc","primary_metric_value":0.88}'

test('reviewGateResume: checkpoint 模式下自停返回 awaiting_review / awaiting_input，且 transcript 完整', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'list_files', { pattern: '*.py' })] },
      { text: SELF_STOP_JSON },
    ])
    let gateCalled = 0
    const input = makeStepInput(temp, llm, {
      // checkpoint 模式**不该**进这个回调：进了就说明还在函数内挂起
      reviewGate: async () => {
        gateCalled += 1
        return 'finish'
      },
    })
    enableReviewCheckpoint(input)

    const result = await runAgentStep(input)

    assert.equal(gateCalled, 0, '跨 turn 闸门不得就地等待 reviewGate')
    assert.equal(isAwaitingReview(result), true)
    assert.equal(result.finish_reason, 'awaiting_review')
    assert.equal(result.nextState, 'awaiting_input')
    assert.equal(result.finished, false, '本 step 尚未定稿（等人工放行）')
    assert.equal(result.error, undefined)
    assert.ok(result.finalPayload, '结构化产出仍要交回（宿主照常落 step）')

    // transcript 完整：system + 工具调用 + 工具结果
    assert.equal(result.transcript[0]?.role, 'system')
    assert.ok(
      result.transcript.some(
        (message) => message.role === 'assistant' && message.content.startsWith('[tool_calls]'),
      ),
      'transcript 里必须有工具调用',
    )
    assert.ok(
      result.transcript.some(
        (message) => message.role === 'user' && message.content.startsWith('[tool_results]'),
      ),
      'transcript 里必须有工具结果',
    )
  } finally {
    temp.cleanup()
  }
})

test('reviewGateResume: 关闭 checkpoint（回滚路径）时 reviewGate 仍就地等待，语义不变', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([{ text: SELF_STOP_JSON }])
    let gateCalled = 0
    const result = await runAgentStep(
      makeStepInput(temp, llm, {
        reviewGate: async () => {
          gateCalled += 1
          return 'finish'
        },
      }),
    )
    assert.equal(gateCalled, 1, '没有 checkpoint 时仍走 R2B 的就地等待')
    assert.equal(result.finish_reason, 'self_stop')
    assert.equal(result.finished, true)
    assert.equal(result.nextState, 'idle')
  } finally {
    temp.cleanup()
  }
})

test('reviewGateResume: checkpoint 落库后 resume，下一个 turn 的 historySeed 保留之前的工具结果', async () => {
  const temp = makeSessionDb('pf-r5-resume-')
  try {
    // 自己装一次「runtime→事件总线」的接线（manager 层的默认接线也在，但这里要断言事件流）
    const registry = new AgentSessionRegistry({ db: temp.db })
    const events = new AgentSessionEventBus()
    const fake = makeFakeRunStep({ nextState: 'awaiting_input' })
    const runtime = new AgentSessionRuntime({
      registry,
      runStep: fake.runStep,
      emit: (event) => events.publishRuntimeEvent(event),
    })
    const manager = new AgentSessionManager({
      registry,
      runtime,
      events,
      buildStep: makeBuildStep({}),
      // CLI-Only：生产路径是外部 CLI；本用例验证跨 turn 闸门与 historySeed，用假内核代替
      runStepWithRunner: (input) => fake.runStep(input),
    })

    const session = await manager.createSession({
      projectId: 'proj_r5',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })

    manager.startSession(session.id, { resume: false })
    await manager.waitForIdle(session.id)

    const waiting = registry.load(session.id)
    assert.equal(waiting?.status, 'awaiting_input', 'manual 闸门必须落在 awaiting_input（不是 idle）')

    // transcript 完整落库（且不含 system —— system 每 turn 重建）
    const messages = registry.pageMessages(session.id, { limit: 200 }).items
    assert.ok(
      messages.some((message) => message.content.startsWith('[tool_results]')),
      'agent_messages 里必须有工具结果',
    )
    assert.ok(messages.some((message) => message.content.startsWith('[tool_calls]')))
    assert.equal(
      messages.some((message) => message.role === 'system'),
      false,
      'system 不得进 transcript',
    )
    assert.ok(
      manager.recentEvents(session.id).some((frame) => frame.event_type === 'awaiting_input'),
      'awaiting_input 事件要进会话事件流',
    )

    // 放行 → 用 historySeed = transcript 开下一个 turn
    manager.resumeSession(session.id)
    await manager.waitForIdle(session.id)

    assert.equal(fake.calls.length, 2, 'resume 必须真的开下一个 turn')
    const seed = fake.calls[1]?.historySeed ?? []
    assert.ok(
      seed.some((message) => message.role === 'user' && message.content.startsWith('[tool_results]')),
      '续跑 seed 里必须能看到之前的工具结果',
    )
    assert.ok(seed.some((message) => message.content.startsWith('[tool_calls]')))
    assert.equal(
      seed.some((message) => message.role === 'system'),
      false,
      'historySeed 不含 system（由 buildSystemPrompt 每 turn 重建）',
    )
  } finally {
    temp.cleanup()
  }
})
