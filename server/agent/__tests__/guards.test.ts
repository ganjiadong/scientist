/**
 * R2 · 守卫与预算（§3.7 / §5.1）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { runAgentStep } from '../agentLoop'
import { makeBudget, makeFakeLlm, makeStepInput, makeTempWorkspace, requestText, toolCall } from './helpers'

const TRAIN_PY = 'import torch\n\n\ndef build_optimizer(model, cfg):\n    return torch.optim.Adam(model.parameters())\n'

test('guards: 连续 3 次相同调用 → no_progress', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': TRAIN_PY })
  try {
    const llm = makeFakeLlm(() => ({
      tool_calls: [toolCall('same_call', 'read_file', { path: 'workspace/train.py' })],
    }))
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, false)
    assert.equal(result.error?.kind, 'no_progress')
    assert.match(result.error?.message ?? '', /相同的工具调用/)
    assert.equal(result.toolCalls.length, 3)
    assert.equal(llm.requests.length, 3)
  } finally {
    temp.cleanup()
  }
})

test('guards: 墙钟到点先注入提示 + 宽限 1 轮再结束', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': TRAIN_PY })
  try {
    const llm = makeFakeLlm(() => ({
      tool_calls: [toolCall('read', 'read_file', { path: 'workspace/train.py' })],
      delayMs: 60,
    }))
    const result = await runAgentStep(
      makeStepInput(temp, llm, { budget: makeBudget({ maxWallClockMs: 50 }) }),
    )

    assert.equal(result.finished, false)
    assert.equal(result.error?.kind, 'budget')
    assert.match(result.error?.message ?? '', /maxWallClockMs/)

    // 第 1 轮正常；第 2 轮（宽限）先注入警告再请求模型
    assert.equal(llm.requests.length, 2)
    assert.doesNotMatch(requestText(llm.requests[0]), /时间预算即将耗尽/)
    assert.match(requestText(llm.requests[1]), /时间预算即将耗尽/)
    assert.equal(result.toolCalls.length, 2)
    assert.equal(result.turns, 3)
  } finally {
    temp.cleanup()
  }
})

test('guards: 同一工具连续失败 5 次 → 中断', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm((index) => ({
      tool_calls: [toolCall(`call_${index}`, 'read_file', { path: `workspace/missing_${index}.py` })],
    }))
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, false)
    assert.equal(result.error?.kind, 'budget')
    assert.match(result.error?.message ?? '', /连续失败 5 次/)
    assert.equal(result.toolCalls.length, 5)
    assert.equal(result.toolCalls.every((record) => record.ok === false), true)
  } finally {
    temp.cleanup()
  }
})

test('guards: maxTurns 到点即结束', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm((index) => ({
      tool_calls: [toolCall(`call_${index}`, 'list_files', { pattern: `*.${index}` })],
    }))
    const result = await runAgentStep(makeStepInput(temp, llm, { budget: makeBudget({ maxTurns: 2 }) }))
    assert.equal(result.error?.kind, 'budget')
    assert.match(result.error?.message ?? '', /maxTurns=2/)
    assert.equal(llm.requests.length, 2)
  } finally {
    temp.cleanup()
  }
})

test('guards: abort 信号 → error.kind=aborted', async () => {
  const temp = makeTempWorkspace()
  try {
    const controller = new AbortController()
    const llm = makeFakeLlm(() => {
      controller.abort()
      return { tool_calls: [toolCall('read', 'list_files', {})] }
    })
    const result = await runAgentStep(makeStepInput(temp, llm, { signal: controller.signal }))
    assert.equal(result.finished, false)
    assert.equal(result.error?.kind, 'aborted')
  } finally {
    temp.cleanup()
  }
})
