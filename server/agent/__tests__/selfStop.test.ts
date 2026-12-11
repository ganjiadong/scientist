/**
 * R2 · 模型自停（§3.1 / §5.1）：不调用工具直接给文本是正常结束路径；不可解析则 fail-closed
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { getRoleOutputSchema } from '../../llm/schemas/roleOutputs'
import { validateJsonSchema } from '../../llm/structured'
import { MAX_SELF_STOP_CORRECTIONS, runAgentStep } from '../agentLoop'
import { makeFakeLlm, makeStepInput, makeTempWorkspace, requestText } from './helpers'

test('selfStop: 不调用任何工具、直接给合法 JSON → 正常结束且 payload 过校验', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([
      { text: '{"summary":"基线复现完成","primary_metric":"val_acc","primary_metric_value":0.88}' },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, true)
    assert.equal(result.error, undefined)
    assert.equal(result.finish_reason, 'self_stop')
    assert.equal(result.turns, 1)
    assert.equal(result.toolCalls.length, 0)
    assert.ok(result.finalPayload)
    assert.equal(
      validateJsonSchema(result.finalPayload, getRoleOutputSchema('subset_coder')).valid,
      true,
    )
    assert.equal(result.finalPayload?.summary, '基线复现完成')
  } finally {
    temp.cleanup()
  }
})

test('selfStop: 不可解析文本 → 纠正 2 次后 invalid_payload（不静默通过）', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm(() => ({ text: '这段回答只有散文，没有任何结构化结果。' }))
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, false)
    assert.equal(result.error?.kind, 'invalid_payload')
    assert.equal(result.finalPayload, null)
    assert.equal(llm.requests.length, MAX_SELF_STOP_CORRECTIONS + 1)
    // 纠正提示要求使用 submit_result
    assert.match(requestText(llm.requests[1]), /submit_result/)
    assert.match(requestText(llm.requests[2]), /submit_result/)
  } finally {
    temp.cleanup()
  }
})

test('selfStop: 第 2 次纠正成功后正常结束', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([
      { text: '先给一句散文。' },
      { text: '{"summary":"补齐成 JSON 了"}' },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, true)
    assert.equal(result.finish_reason, 'self_stop')
    assert.equal(result.finalPayload?.summary, '补齐成 JSON 了')
    assert.equal(llm.requests.length, 2)
  } finally {
    temp.cleanup()
  }
})

test('selfStop: 散文里夹着 JSON 代码块也能自停', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([
      { text: '结论如下：\n```json\n{"summary":"夹在代码块里","primary_metric_value":1}\n```' },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, true)
    assert.equal(result.finalPayload?.summary, '夹在代码块里')
  } finally {
    temp.cleanup()
  }
})
