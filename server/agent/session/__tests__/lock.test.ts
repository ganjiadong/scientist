/**
 * R3（§test）· session 级锁：同一 session 的并发 `executeTurn` 必须串行；不同 session 可并行；
 * 前一个 turn 抛错不能卡住后续。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentStepInput, AgentStepResult } from '../../types'
import { sessionLockCount, withSessionLock } from '../lock'
import { makeBuild, makeRegistry, makeSessionDb } from './harness'
import { AgentSessionRuntime } from '../runtime'

function resultOf(input: AgentStepInput): AgentStepResult {
  return {
    finished: true,
    finalPayload: null,
    toolCalls: [],
    usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 },
    turns: 1,
    transcript: [
      { role: 'system', content: 'system' },
      ...(input.historySeed ?? []),
      { role: 'user', content: input.instruction },
      { role: 'assistant', content: `done: ${input.instruction}` },
    ],
    usageDelta: { input_tokens: 10, output_tokens: 5, tool_calls: 0, wall_ms: 1 },
    nextState: 'idle',
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** 等到条件成立（默认 2s 超时） */
async function until(label: string, check: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`until 超时：${label}`)
}

test('lock: 同一 session 的并发 executeTurn 串行（第二次要等第一次结束）', async () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    const order: string[] = []
    const gate = deferred()
    let calls = 0
    const runtime = new AgentSessionRuntime({
      registry,
      runStep: async (input) => {
        const index = calls
        calls += 1
        order.push(`start_${index}`)
        if (index === 0) await gate.promise
        order.push(`end_${index}`)
        return resultOf(input)
      },
    })
    const session = registry.create({
      projectId: 'proj_test',
      pipelineId: 'run_lock',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
    })

    const first = runtime.executeTurn(session.id, { build: makeBuild({ instruction: '第一次' }) })
    // 第二个 turn 与第一个 turn 同 session：必须先等锁
    const second = runtime.executeTurn(session.id, { build: makeBuild({ instruction: '第二次' }) })

    await until('第一个 turn 已经开跑', () => order.includes('start_0'))
    // 给第二个 turn 一点时间尝试进入（若没加锁，会出现 start_1）
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(order, ['start_0'], '同一 session 第二个 turn 不得并发进入 runStep')

    gate.resolve()
    const [r1, r2] = await Promise.all([first, second])
    assert.deepEqual(order, ['start_0', 'end_0', 'start_1', 'end_1'], '严格串行（先进先出）')
    assert.equal(r1.turns, 1)
    assert.equal(r2.turns, 1)
    assert.equal(registry.turnCount(session.id), 2)
    assert.equal(registry.countMessages(session.id), 4)
  } finally {
    temp.cleanup()
  }
})

test('lock: 不同 session 并行（两个 turn 同时进入 runStep）', async () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    const started: string[] = []
    const gate = deferred()
    let calls = 0
    const runtime = new AgentSessionRuntime({
      registry,
      runStep: async (input) => {
        calls += 1
        started.push(input.instruction)
        await gate.promise
        return resultOf(input)
      },
    })
    const a = registry.create({ projectId: 'p', pipelineId: 'run', roleId: 'r', stage: 2, nodeId: 'n1', scopeKey: 's', attemptNo: 1 })
    const b = registry.create({ projectId: 'p', pipelineId: 'run', roleId: 'r', stage: 2, nodeId: 'n2', scopeKey: 's', attemptNo: 1 })

    const pa = runtime.executeTurn(a.id, { build: makeBuild({ instruction: 'A' }) })
    const pb = runtime.executeTurn(b.id, { build: makeBuild({ instruction: 'B' }) })
    await until('两个 turn 都已进入 runStep', () => started.length === 2)
    assert.deepEqual(started.sort(), ['A', 'B'], '不同 session 不互相阻塞')
    gate.resolve()
    await Promise.all([pa, pb])
    assert.equal(calls, 2)
  } finally {
    temp.cleanup()
  }
})

test('lock: 前一个 turn 抛错不会卡住后续（链本身永远 resolve）', async () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    let calls = 0
    const runtime = new AgentSessionRuntime({
      registry,
      runStep: async (input) => {
        calls += 1
        if (calls === 1) throw new Error('模拟 LLM 崩溃')
        return resultOf(input)
      },
    })
    const session = registry.create({
      projectId: 'p',
      pipelineId: 'run_err',
      roleId: 'r',
      stage: 2,
      nodeId: 'n',
      scopeKey: 's',
      attemptNo: 1,
    })

    await assert.rejects(
      () => runtime.executeTurn(session.id, { build: makeBuild({ instruction: '会失败' }) }),
      /模拟 LLM 崩溃/,
    )
    // 失败的 turn 把会话置 failed（不是永远 running）
    const failed = registry.load(session.id)
    assert.equal(failed?.status, 'failed')
    assert.equal(Number(failed?.usage.wall_ms ?? -1) >= 0, true)

    const ok = await runtime.executeTurn(session.id, { build: makeBuild({ instruction: '恢复正常' }) })
    assert.equal(ok.status, 'idle')
    assert.equal(registry.turnCount(session.id), 2)
  } finally {
    temp.cleanup()
  }
})

test('lock: withSessionLock 直接用法（同 id 串行 / 不同 id 并行 / 抛错不卡链）', async () => {
  const order: string[] = []
  const gate = deferred()
  const first = withSessionLock('lock_unit_a', async () => {
    order.push('a1_start')
    await gate.promise
    order.push('a1_end')
  })
  const second = withSessionLock('lock_unit_a', async () => {
    order.push('a2_start')
    order.push('a2_end')
  })
  const other = withSessionLock('lock_unit_b', async () => {
    order.push('b_start')
    order.push('b_end')
  })
  await until('b 先完成（不同 id 并行）', () => order.includes('b_end'))
  assert.equal(order.includes('a2_start'), false, '同 id 的第二次调用必须等第一次')
  gate.resolve()
  await Promise.all([first, second, other])
  assert.deepEqual(order, ['a1_start', 'b_start', 'b_end', 'a1_end', 'a2_start', 'a2_end'])

  await assert.rejects(
    () => withSessionLock('lock_unit_c', async () => {
      throw new Error('boom')
    }),
    /boom/,
  )
  const after = await withSessionLock('lock_unit_c', async () => 'ok')
  assert.equal(after, 'ok', '抛错后链仍然可用')
  // 清理完成后不残留锁链
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(sessionLockCount(), 0)
})
