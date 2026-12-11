/**
 * R2 · 主循环端到端（脚本化假 LLM，§5.1）
 *
 * 轨迹：read_file → apply_patch(失败) → apply_patch(成功) → read_file(失败) → submit_result
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { getRoleOutputSchema } from '../../llm/schemas/roleOutputs'
import { validateJsonSchema } from '../../llm/structured'
import { runAgentStep } from '../agentLoop'
import {
  makeEventSink,
  makeFakeLlm,
  makeStepInput,
  makeTempWorkspace,
  requestText,
  toolCall,
} from './helpers'

const TRAIN_PY = [
  'import torch',
  '',
  '',
  'def build_optimizer(model, cfg):',
  '    return torch.optim.Adam(model.parameters(), lr=cfg.lr)',
  '',
  '',
  'def train(cfg):',
  "    print('training')",
  '',
].join('\n')

const GOOD_PATCH = [
  '*** Begin Patch',
  '*** Update File: workspace/train.py',
  '@@ def build_optimizer(model, cfg):',
  ' def build_optimizer(model, cfg):',
  '-    return torch.optim.Adam(model.parameters(), lr=cfg.lr)',
  '+    return torch.optim.AdamW(model.parameters(), lr=cfg.lr, weight_decay=cfg.wd)',
  '*** End Patch',
].join('\n')

const BAD_PATCH = [
  '*** Begin Patch',
  '*** Update File: workspace/train.py',
  '@@ def build_optimizer(model, cfg):',
  ' def build_optimizer(model, cfg):',
  '-    return torch.optim.SGD(model.parameters())',
  '+    return torch.optim.AdamW(model.parameters())',
  '*** End Patch',
].join('\n')

test('agentLoop: 读文件 → 补丁失败 → 重试补丁 → 读失败文件 → submit_result', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': TRAIN_PY })
  try {
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'read_file', { path: 'workspace/train.py' })] },
      { tool_calls: [toolCall('call_2', 'apply_patch', { patch: BAD_PATCH })] },
      { tool_calls: [toolCall('call_3', 'apply_patch', { patch: GOOD_PATCH })] },
      { tool_calls: [toolCall('call_4', 'read_file', { path: 'workspace/missing.py' })] },
      {
        tool_calls: [
          toolCall('call_5', 'submit_result', {
            summary: '已把 Adam 换成 AdamW 并加上 weight_decay',
            primary_metric: 'val_acc',
            primary_metric_value: 0.91,
            notes: '只改了 build_optimizer 一行',
          }),
        ],
      },
    ])
    const sink = makeEventSink()
    const result = await runAgentStep(makeStepInput(temp, llm, { onEvent: sink.onEvent }))

    // ① 结束状态：走 submit_result 收尾
    assert.equal(result.error, undefined)
    assert.equal(result.finished, true)
    assert.equal(result.finish_reason, 'submit_result')
    assert.equal(result.turns, 5)
    assert.equal(llm.requests.length, 5)

    // ② toolCalls 计数与顺序正确（失败的也算一次）
    assert.equal(result.toolCalls.length, 5)
    assert.deepEqual(
      result.toolCalls.map((record) => record.name),
      ['read_file', 'apply_patch', 'apply_patch', 'read_file', 'submit_result'],
    )
    assert.deepEqual(
      result.toolCalls.map((record) => record.ok),
      [true, false, true, false, true],
    )
    assert.equal(result.toolCalls[1].error_kind, 'not_found')
    assert.equal(result.toolCalls[3].error_kind, 'not_found')
    assert.ok(result.toolCalls[3].hint, '失败工具要带 hint')

    // ③ 失败信息出现在下一轮 model 入参里
    const thirdRequest = requestText(llm.requests[2])
    assert.match(thirdRequest, /\[tool_error\] apply_patch call_id=call_2/)
    assert.match(thirdRequest, /找不到匹配/)
    assert.match(thirdRequest, /--- hint ---/)
    const fifthRequest = requestText(llm.requests[4])
    assert.match(fifthRequest, /\[tool_error\] read_file call_id=call_4/)
    assert.match(fifthRequest, /文件不存在：workspace\/missing.py/)

    // ④ 最终 payload 过 schema 校验
    assert.ok(result.finalPayload)
    assert.equal(
      validateJsonSchema(result.finalPayload, getRoleOutputSchema('subset_coder')).valid,
      true,
    )
    assert.equal(result.finalPayload?.primary_metric_value, 0.91)

    // ⑤ 工具真的改了文件（未触及行不变）
    const after = temp.read('workspace/train.py')
    assert.match(after, /torch\.optim\.AdamW\(model\.parameters\(\), lr=cfg\.lr, weight_decay=cfg\.wd\)/)
    assert.ok(after.startsWith('import torch\n\n\ndef build_optimizer(model, cfg):\n'))
    assert.ok(after.endsWith("def train(cfg):\n    print('training')\n"))

    // ⑥ usage 累计与事件
    assert.equal(result.usage.input_tokens, 500)
    assert.equal(result.usage.output_tokens, 250)
    const turnStarted = sink.events.filter((event) => event.type === 'agent_turn_started')
    assert.equal(turnStarted.length, 5)
    const toolFinished = sink.events.filter((event) => event.type === 'tool_call_finished')
    assert.equal(toolFinished.length, 4)
  } finally {
    temp.cleanup()
  }
})

test('agentLoop: finish 带 deliver 时作为结构化产出并结束', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': TRAIN_PY })
  try {
    const llm = makeFakeLlm([
      {
        tool_calls: [
          toolCall('call_1', 'finish', {
            reason: '无需改动',
            deliver: { summary: '现有实现已满足要求', primary_metric_value: 0.9 },
          }),
        ],
      },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, true)
    assert.equal(result.finish_reason, 'finish')
    assert.equal(result.finalPayload?.summary, '现有实现已满足要求')
    assert.equal(
      validateJsonSchema(result.finalPayload, getRoleOutputSchema('subset_coder')).valid,
      true,
    )
  } finally {
    temp.cleanup()
  }
})

test('agentLoop: finish 不带 deliver 时 payload 为 null（合法自停）', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([{ tool_calls: [toolCall('call_1', 'finish', { reason: '阻塞：缺少配置' })] }])
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, true)
    assert.equal(result.finish_reason, 'finish')
    assert.equal(result.finalPayload, null)
  } finally {
    temp.cleanup()
  }
})

test('agentLoop: submit_result 参数不合法 → 回灌校验错误后继续，不静默通过', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'submit_result', { verdict: 'Good' })] },
      { tool_calls: [toolCall('call_2', 'submit_result', { summary: '补齐了 summary' })] },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, true)
    assert.equal(result.toolCalls.length, 2)
    assert.equal(result.toolCalls[0].ok, false)
    assert.equal(result.toolCalls[0].error_kind, 'invalid_payload')
    assert.match(requestText(llm.requests[1]), /submit_result 参数未通过 schema 校验/)
    assert.equal(result.finalPayload?.summary, '补齐了 summary')
  } finally {
    temp.cleanup()
  }
})

test('agentLoop: finish_reason=length → 直接判 budget 并提示 max_tokens', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([{ text: '{"summary":"半截', finish_reason: 'length', truncated: true }])
    const result = await runAgentStep(makeStepInput(temp, llm))
    assert.equal(result.finished, false)
    assert.equal(result.error?.kind, 'budget')
    assert.match(result.error?.message ?? '', /max_tokens/)
    assert.equal(result.finalPayload, null)
  } finally {
    temp.cleanup()
  }
})
