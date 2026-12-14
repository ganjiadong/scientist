/**
 * R2B · steer（多轮交互，§4.4 / §6.1）
 *
 * 三件必须成立的事：
 * 1. **工具 batch 之间 drain**：注入的 `user_message` 出现在下一轮输入里
 * 2. **自动模式不暂停**：输入仅入队，run 状态不变
 * 3. **手动模式重开同一 attempt**：`awaiting_review → running`，tool 历史与 plan 不丢，`advance` 才提交
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentRoleBindingView, PipelineStepArtifact } from '../../../frontend/src/api/types'
import { runAgentStep } from '../agentLoop'
import type { TurnInput } from '../types'
import { makeEventSink, makeFakeLlm, makeStepInput, makeTempWorkspace, requestText, toolCall } from './helpers'
import { PipelineEngine, type PipelineEngineHooks, type PipelineRecord } from '../../pipelineEngine'
import { FAKE_CFG } from './helpers'

const DONE = JSON.stringify({ summary: '本步已完成', primary_metric_value: 0.8 })

const BINDING: AgentRoleBindingView = {
  role_id: 'subset_coder',
  display_name: '子集编码器',
  stage: 2,
  group: 'coding',
  llm_profile_name: 'fake-profile',
  model: 'fake-model',
  provider: 'openai',
  has_api_key: true,
  source: 'global_default',
  system_prompt: '你是 Paper Factory 的编码 Agent。',
  temperature: 0,
  max_tokens: 4096,
  prompt_overridden: false,
}

async function waitFor(label: string, check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`waitFor 超时：${label}`)
}

function makeEngine(
  temp: ReturnType<typeof makeTempWorkspace>,
  llm: ReturnType<typeof makeFakeLlm>,
  extra: Partial<PipelineEngineHooks> = {},
): { engine: PipelineEngine; savedSteps: PipelineStepArtifact[] } {
  const savedSteps: PipelineStepArtifact[] = []
  const hooks: PipelineEngineHooks = {
    resolveRoleExecution: () => ({ binding: BINDING, llmConfig: FAKE_CFG, fallbacks: [] }),
    getAgentWorkspace: () => temp.workspace,
    onTaskStepSaved: (_run, step) => {
      savedSteps.push(step)
    },
    agentLlmCall: llm.call,
    // CLI-Only：生产路径是外部 CLI；本用例验证 steer 通道，用 runAgentStep + 假 LLM 代替
    runStepWithRunner: (input) => runAgentStep(input),
    ...extra,
  }
  return { engine: new PipelineEngine(hooks, { approval_policy: 'never', sandbox_mode: 'danger_full_access', name: 'yolo' }), savedSteps }
}

function runStep(engine: PipelineEngine, run: PipelineRecord): Promise<boolean> {
  return (
    engine as unknown as { runOneStep: (record: PipelineRecord) => Promise<boolean> }
  ).runOneStep(run)
}

test('steer: 工具 batch 之间 drain（user_message / goal_update 前缀 + consumed 事件）', async () => {
  const temp = makeTempWorkspace()
  try {
    const pendingInput: TurnInput[] = []
    const llm = makeFakeLlm((index) => {
      if (index === 0) {
        pendingInput.push(
          { input_id: 'in_1', kind: 'user_message', text: '把 batch 改成 64', consumed: false },
          { input_id: 'in_2', kind: 'goal_update', text: '目标补充：只跑 3 个 epoch', consumed: false },
        )
        return { tool_calls: [toolCall('call_1', 'list_files', { pattern: '*.py' })] }
      }
      return { text: DONE }
    })
    const sink = makeEventSink()
    const result = await runAgentStep(makeStepInput(temp, llm, { pendingInput, onEvent: sink.onEvent }))

    assert.equal(result.finished, true)
    assert.equal(llm.requests.length, 2)
    const second = requestText(llm.requests[1])
    assert.match(second, /\[user_message\]/)
    assert.match(second, /把 batch 改成 64/)
    assert.match(second, /\[goal_update\]/)
    assert.match(second, /只跑 3 个 epoch/)
    assert.equal(pendingInput.length, 0, 'drain 后就地删除')
    const consumed = sink.events.filter((event) => event.type === 'user_input_consumed')
    assert.equal(consumed.length, 2)
    assert.equal(consumed[0].type === 'user_input_consumed' && consumed[0].kind, 'user_message')
  } finally {
    temp.cleanup()
  }
})

test('steer: 自动模式下输入只入队（不暂停），且在下一个 batch 边界被注入', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': 'print(1)\n' })
  try {
    let engineRef: PipelineEngine | null = null
    let runRef: PipelineRecord | null = null
    let queuedReopened: boolean | null = null
    const llm = makeFakeLlm((index) => {
      if (index === 0) {
        // 运行中插入用户消息（自动模式不该暂停）
        const res = engineRef!.submitPipelineInput(runRef!.id, {
          text: '顺手把 lr 调到 3e-4',
          kind: 'user_message',
        })
        queuedReopened = res.reopened
        return { tool_calls: [toolCall('call_1', 'read_file', { path: 'workspace/train.py' })] }
      }
      return { text: DONE }
    })
    const { engine, savedSteps } = makeEngine(temp, llm)
    engineRef = engine
    const run = engine.create({
      project_id: 'proj_test',
      title: 'steer 自动模式',
      execution_mode: 'auto',
      workspace_path: temp.root,
      linked_session_id: 'sess_test',
    })
    runRef = run
    run.state.goal = null
    run.pendingQueue = ['subset_coder']

    await runStep(engine, run)

    assert.equal(queuedReopened, false)
    assert.equal(run.events.some((event) => event.event_type === 'awaiting_review'), false)
    assert.equal(savedSteps.length, 1)
    assert.match(requestText(llm.requests[1]), /顺手把 lr 调到 3e-4/)
    assert.ok(
      run.events.some((event) => event.event_type === 'user_input_queued'),
      '入队要记事件',
    )
    assert.ok(run.events.some((event) => event.event_type === 'user_input_consumed'))
  } finally {
    temp.cleanup()
  }
})

test('steer: 手动模式 awaiting_review → user_message 重开同一 attempt，advance 才提交', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': 'print(1)\n' })
  try {
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'read_file', { path: 'workspace/train.py' })] },
      {
        tool_calls: [
          toolCall('call_2', 'update_plan', {
            plan: [{ step: '改 batch 并重跑', status: 'completed' }],
          }),
        ],
      },
      { text: DONE },
      { text: DONE },
    ])
    const { engine, savedSteps } = makeEngine(temp, llm)
    const run = engine.create({
      project_id: 'proj_test',
      title: 'steer 手动模式',
      execution_mode: 'manual',
      workspace_path: temp.root,
      linked_session_id: 'sess_test',
    })
    run.state.goal = null
    run.pendingQueue = ['subset_coder', 'subset_critic']

    const pending = runStep(engine, run)
    await waitFor('第一次 awaiting_review', () => run.status === 'awaiting_review')
    assert.equal(llm.requests.length, 3)
    assert.equal(savedSteps.length, 0, 'awaiting_review 时不得提交 attempt')
    assert.equal(run.steps.length, 0)

    const input = engine.submitPipelineInput(run.id, {
      text: '把 batch 改成 64 并重跑',
      kind: 'user_message',
    })
    assert.equal(input.reopened, true)
    assert.equal(input.queue_length, 1)

    await waitFor('重开后的第二次 awaiting_review', () => run.status === 'awaiting_review' && llm.requests.length === 4)
    // 同一 attempt：tool 历史与 plan 都在，模型能看到用户输入
    assert.match(requestText(llm.requests[3]), /把 batch 改成 64 并重跑/)
    assert.ok(run.events.some((event) => event.event_type === 'attempt_reopened'))
    assert.equal(savedSteps.length, 0)

    engine.control(run.id, 'advance')
    await pending

    assert.equal(savedSteps.length, 1)
    const step = savedSteps[0]
    assert.deepEqual(
      (step.tool_calls ?? []).map((call) => call.name),
      ['read_file', 'update_plan'],
      '重开不能丢 tool 历史',
    )
    assert.equal(step.turns, 4, '同一 attempt 的轮次连续累计')
    assert.ok(run.events.some((event) => event.event_type === 'step_approved'))
    assert.equal(run.steps.length, 1)
  } finally {
    temp.cleanup()
  }
})

test('steer: chatWithStep 委托 steer 通道（不再旁路聊天、不再额外调用 LLM）', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': 'print(1)\n' })
  try {
    const llm = makeFakeLlm([{ text: DONE }])
    const { engine } = makeEngine(temp, llm)
    const run = engine.create({
      project_id: 'proj_test',
      title: 'chatWithStep 委托',
      execution_mode: 'auto',
      workspace_path: temp.root,
      linked_session_id: 'sess_test',
    })
    run.state.goal = null
    run.pendingQueue = ['subset_coder']
    await runStep(engine, run)

    const step = run.steps[0]
    assert.ok(step)
    const before = llm.requests.length
    // 模拟手动模式停在节点边界（无活动闸门句柄）
    run.execution_mode = 'manual'
    run.state.execution_mode = 'manual'
    run.status = 'awaiting_review'
    run.state.status = 'awaiting_review'

    const res = await engine.chatWithStep(run.id, step.step_id, '把 batch 改成 64 并重跑', false)

    assert.equal(llm.requests.length, before, 'chatWithStep 不得再走旁路直接调 LLM')
    assert.equal(res.reply.role, 'assistant')
    assert.match(res.reply.content, /steer 指令/)
    // 用户消息落进会话，输入进 steer 队列
    assert.deepEqual(
      res.step.conversation.slice(-2).map((message) => message.role),
      ['user', 'assistant'],
    )
    assert.equal(run.pendingInput.length, 1)
    assert.equal(run.pendingInput[0].kind, 'user_message')
    assert.ok(run.events.some((event) => event.event_type === 'user_input_queued'))
  } finally {
    temp.cleanup()
  }
})

test('steer: goal=blocked 时用户补充输入即恢复 active', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([{ text: DONE }])
    const { engine } = makeEngine(temp, llm)
    const run = engine.create({
      project_id: 'proj_test',
      title: '阻塞恢复',
      execution_mode: 'auto',
      workspace_path: temp.root,
      linked_session_id: 'sess_test',
    })
    assert.ok(run.state.goal)
    run.state.goal = { ...run.state.goal!, status: 'blocked' }
    run.status = 'blocked'
    run.state.status = 'blocked'
    run.pendingQueue = []

    const res = engine.submitPipelineInput(run.id, { text: 'GPU 已经空出来了，继续', kind: 'user_message' })
    assert.equal(res.run.state.goal?.status, 'active')
    assert.equal(res.run.status, 'running')
    // 用户消息 + goal 快照变化（blocked → active）导致的差量 goal_update
    assert.equal(res.queue_length, 2)
    assert.deepEqual(
      run.pendingInput.map((item) => item.kind),
      ['user_message', 'goal_update'],
    )
    assert.match(run.pendingInput[1].text, /pf_internal_context/)
    assert.ok(run.events.some((event) => event.event_type === 'goal_status_changed'))
  } finally {
    temp.cleanup()
  }
})
