/**
 * R5（§2）· 审阅闸门 = 跨 turn checkpoint（Phase 4 由 CLI 结果承接）
 *
 * 两组断言：
 * 1. `buildCliStepResult` 在 `reviewCheckpoint` 模式下返回
 *    `finish_reason='awaiting_review'` / `nextState='awaiting_input'`，产出仍交回宿主；
 *    没打 checkpoint 时照常 `submit_result` / `idle`（老语义不变）。
 * 2. 会话层把这份 transcript 完整落库，`resume` 后下一个 turn 的 `historySeed` 仍在（见文件末用例）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { buildCliStepResult } from '../../runners/cliOutcome'
import type { ChildRunResult } from '../../runners/childProcess'
import type { StepArtifactPaths } from '../../runners/promptContract'
import { enableReviewCheckpoint, isAwaitingReview } from '../../reviewCheckpoint'
import { makeFakeLlm, makeStepInput, makeTempWorkspace } from '../../__tests__/helpers'
import { AgentSessionEventBus } from '../events'
import { AgentSessionManager } from '../manager'
import { AgentSessionRegistry } from '../registry'
import { AgentSessionRuntime } from '../runtime'
import { makeBuildStep, makeFakeRunStep, makeSessionDb } from './harness'

const PAYLOAD = { summary: '基线复现完成', primary_metric: 'val_acc', primary_metric_value: 0.88 }

const PATHS: StepArtifactPaths = {
  dir: '/tmp/step',
  promptPath: '/tmp/step/prompt.md',
  resultPath: '/tmp/step/result.json',
  relativeDir: '.pf/runs/run_test/steps/subset_coder__s2__a1__run',
  relativePromptPath: '.pf/runs/run_test/steps/k/prompt.md',
  relativeResultPath: '.pf/runs/run_test/steps/k/result.json',
}

const CHILD: ChildRunResult = {
  ok: true,
  exit_code: 0,
  signal: null,
  stdout: '{"summary":"done"}',
  stderr: '',
  timed_out: false,
  aborted: false,
  duration_ms: 12,
}

function stepResultWith(reviewCheckpoint: boolean) {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([{ text: 'ok' }])
    const input = makeStepInput(temp, llm, {})
    if (reviewCheckpoint) enableReviewCheckpoint(input)
    return buildCliStepResult({
      input,
      runnerKind: 'codex',
      paths: PATHS,
      prompt: 'task',
      child: CHILD,
      extraction: { ok: true, payload: PAYLOAD, source: 'result_file', file_present: true },
      finalText: '基线复现完成',
      toolCalls: [],
      usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 },
      turns: 1,
    })
  } finally {
    temp.cleanup()
  }
}

test('reviewGateResume: checkpoint 模式下 CLI 结果返回 awaiting_review / awaiting_input，产出仍交回', () => {
  const result = stepResultWith(true)
  assert.equal(isAwaitingReview(result), true)
  assert.equal(result.finish_reason, 'awaiting_review')
  assert.equal(result.nextState, 'awaiting_input')
  assert.equal(result.finished, true, '本 step 产出已完整，只是等人工放行')
  assert.equal(result.error, undefined)
  assert.deepEqual(result.finalPayload, PAYLOAD, '结构化产出仍要交回（宿主照常落 step）')
})

test('reviewGateResume: 没有 checkpoint 时照常 submit_result / idle（老语义不变）', () => {
  const result = stepResultWith(false)
  assert.equal(isAwaitingReview(result), false)
  assert.equal(result.finish_reason, 'submit_result')
  assert.equal(result.nextState, 'idle')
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
