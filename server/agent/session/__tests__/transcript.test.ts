/**
 * R3（§test）· transcript 续跑：第 2 个 turn 的 `historySeed` 必须带上第 1 个 turn 的 assistant / tool 消息，
 * 且**不含 system**（system 每 turn 由 `buildSystemPrompt` 重建）。
 *
 * 两个层面都验：
 * 1. 假 `runStep`：直接看注入的 `historySeed`；
 * 2. 真 `runAgentStep` + 假 LLM：看**真实 LLM 请求**里的消息序列（system 只有一条）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { makeFakeLlm, makeStepInput, makeTempWorkspace, requestText, toolCall } from '../../__tests__/helpers'
import type { TurnInput } from '../../types'
import { AgentSessionRuntime } from '../runtime'
import type { SessionStepFactory } from '../types'
import { makeBuild, makeFakeRunStep, makeRegistry, makeRuntime, makeSessionDb } from './harness'

const DONE = JSON.stringify({ summary: '本步已完成', primary_metric_value: 0.8 })

test('transcript: 第 2 turn 的 historySeed 含第 1 turn 的 assistant / tool 消息，且不含 system', async () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    const fake = makeFakeRunStep()
    const { runtime } = makeRuntime(registry, { runStep: fake.runStep })
    const session = registry.create({
      projectId: 'proj_test',
      pipelineId: 'run_test',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
    })

    const first = await runtime.executeTurn(session.id, { build: makeBuild({ instruction: '第一轮：修 train.py' }) })
    assert.equal(first.next_state, 'idle')
    assert.equal(first.status, 'idle')
    // 第 1 turn 落库：user 指令 + tool_calls + tool_results + 收尾文本
    assert.equal(first.appended_messages, 4)
    assert.equal(registry.countMessages(session.id), 4)
    assert.deepEqual(
      registry.history(session.id).map((message) => message.role),
      ['user', 'assistant', 'user', 'assistant'],
      'transcript 不含 system（含 system 会让模型看到两套指令）',
    )

    const second = await runtime.executeTurn(session.id, { build: makeBuild({ instruction: '第二轮：加日志' }) })
    assert.equal(second.next_state, 'idle')

    // 假 runStep 第二次调用收到的 seed
    const seedOfSecond = fake.calls[1].historySeed ?? []
    assert.equal(seedOfSecond.length, 4, '第 2 turn 要看到第 1 turn 的全部 4 条消息')
    assert.equal(
      seedOfSecond.some((message) => message.role === 'system'),
      false,
      'seed 里不得有 system',
    )
    const seedText = seedOfSecond.map((message) => message.content).join('\n')
    assert.match(seedText, /本步完成/, '第 1 turn 的 assistant 文本要能续跑')
    assert.match(seedText, /\[tool_results\]/, '第 1 turn 的工具结果要能续跑')

    // 第 2 turn 只落增量（不重复写第 1 turn 的消息）
    assert.equal(registry.countMessages(session.id), 8)
    assert.equal(second.appended_messages, 4)
    assert.equal(registry.turnCount(session.id), 2)

    // usage 累加（两个 turn 各 100/40/1）
    const loaded = registry.load(session.id)
    assert.ok(loaded)
    assert.equal(loaded!.usage.input_tokens, 200)
    assert.equal(loaded!.usage.output_tokens, 80)
    assert.equal(loaded!.usage.tool_calls, 2)
  } finally {
    temp.cleanup()
  }
})

test('transcript: 真 runAgentStep 的第 2 turn LLM 请求里有第 1 turn 的 assistant/tool 消息，且 system 只有一条', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': 'print(1)\n' })
  const sessionDb = makeSessionDb()
  try {
    const registry = makeRegistry(sessionDb.db)
    const session = registry.create({
      projectId: 'proj_test',
      pipelineId: 'run_test',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
    })
    // 真 runAgentStep（不注入 runStep）
    const runtime = new AgentSessionRuntime({ registry })

    // 每一 turn 第一次调用要工具，之后自停（两个 turn 都跑完整）
    const llm = makeFakeLlm((index) =>
      index === 0 || index === 2
        ? { tool_calls: [toolCall(`call_${index + 1}`, 'list_files', { pattern: '*.py' })] }
        : { text: DONE },
    )
    const build: SessionStepFactory = ({ historySeed, pendingInput, session: current }) => ({
      ...makeStepInput(temp, llm, { historySeed, pendingInput }),
      sessionId: current.id,
    })

    const first = await runtime.executeTurn(session.id, { build })
    assert.equal(first.finished, true)
    assert.ok(llm.requests.length >= 2)

    // 第 1 turn 落库：user + assistant(tool_calls) + user(tool_results) + assistant(结果)
    const afterFirst = registry.history(session.id)
    assert.ok(afterFirst.length >= 3, `第 1 turn 应落多条消息，实际 ${afterFirst.length}`)

    const before = llm.requests.length
    const second = await runtime.executeTurn(session.id, { build })
    assert.equal(second.finished, true)
    const request = llm.requests[before]
    assert.ok(request, '第 2 turn 必须发起 LLM 请求')

    const systems = request.filter((message) => message.role === 'system')
    assert.equal(systems.length, 1, 'system 只有一条（每 turn 重建，seed 里不得混入）')
    const text = requestText(request)
    assert.match(text, /本步已完成|primary_metric_value/, '第 1 turn 的 assistant 结果要出现在第 2 turn 的请求里')
    assert.match(text, /\[tool_results\]/, '第 1 turn 的工具结果要出现在第 2 turn 的请求里')
    assert.equal(registry.turnCount(session.id), 2)
  } finally {
    sessionDb.cleanup()
    temp.cleanup()
  }
})

test('transcript: turn 内新入队的 steer（内存队列 + agent_inbox）在 turn 结束后被标记 consumed', async () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    const memoryQueue: TurnInput[] = []
    const session = registry.create({
      projectId: 'proj_test',
      pipelineId: 'run_steer',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
    })
    const fake = makeFakeRunStep({
      onBeforeReturn: (index) => {
        if (index !== 0) return
        // 模拟 turn 进行中用户在 LLM 调用里插话：既进内存队列，也进 agent_inbox
        const injected: TurnInput = {
          input_id: 'in_during_turn',
          kind: 'user_message',
          text: 'turn 中插话：顺手把 lr 调到 3e-4',
          consumed: false,
        }
        memoryQueue.push(injected)
        registry.pushInput(session.id, {
          kind: 'user_message',
          text: injected.text,
          inputId: injected.input_id,
        })
      },
    })
    const { runtime } = makeRuntime(registry, { runStep: fake.runStep })

    const turn = await runtime.executeTurn(session.id, {
      build: makeBuild({ instruction: '第一轮：需要用户确认学习率' }),
      memoryQueue,
    })
    assert.equal(turn.next_state, 'idle')
    // 内存队列被 drain 干净
    assert.equal(memoryQueue.length, 0, 'drain 后就地删除（旧语义）')
    // DB 收件箱也必须同步置 consumed（否则下一 turn 会重复注入）
    assert.equal(registry.openInputs(session.id).length, 0, 'turn 内消费的输入要落 consumed_at')
    // 插话文本进了 transcript
    const text = registry.history(session.id).map((message) => message.content).join('\n')
    assert.match(text, /turn 中插话：顺手把 lr 调到 3e-4/)
  } finally {
    temp.cleanup()
  }
})
