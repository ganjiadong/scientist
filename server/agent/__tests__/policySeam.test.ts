/**
 * R2 · 策略接缝（§3.8 / §5.1）：forbidden 时工具不执行，且错误带 justification
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { runAgentStep } from '../agentLoop'
import { allowAllPolicy } from '../policy'
import { buildToolSetForRole, toolSpecsForRole, writeScopeForRole } from '../tools/registry'
import type { ToolPolicy } from '../types'
import {
  makeEventSink,
  makeFakeLlm,
  makeRole,
  makeStepInput,
  makeTempWorkspace,
  requestText,
  toolCall,
} from './helpers'

test('policySeam: forbidden → 工具未执行且回灌带 justification', async () => {
  const temp = makeTempWorkspace()
  try {
    const policy: ToolPolicy = {
      check: (call) =>
        call.name === 'write_file'
          ? { decision: 'forbidden', justification: '写操作需审批（R6 接管）' }
          : { decision: 'allow' },
    }
    const llm = makeFakeLlm([
      {
        tool_calls: [
          toolCall('call_1', 'write_file', { path: 'a.py', content: 'x = 1\n', mode: 'create' }),
        ],
      },
      { tool_calls: [toolCall('call_2', 'submit_result', { summary: '写操作被策略拒绝，报告阻塞' })] },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm, { policy }))

    assert.equal(result.finished, true)
    assert.equal(result.toolCalls[0].ok, false)
    assert.equal(result.toolCalls[0].error_kind, 'policy_forbidden')
    assert.deepEqual(result.toolCalls[0].policy, {
      decision: 'forbidden',
      justification: '写操作需审批（R6 接管）',
    })
    // 没有真的写文件
    assert.equal(temp.exists('a.py'), false)
    // 错误回灌给模型
    const second = requestText(llm.requests[1])
    assert.match(second, /\[tool_error\] write_file/)
    assert.match(second, /被策略拒绝执行/)
    assert.match(second, /写操作需审批/)
  } finally {
    temp.cleanup()
  }
})

test('policySeam: 策略抛异常时 fail-closed（视为 forbidden）', async () => {
  const temp = makeTempWorkspace()
  try {
    const policy: ToolPolicy = {
      check: () => {
        throw new Error('策略引擎不可用')
      },
    }
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'list_files', { pattern: '*' })] },
      { tool_calls: [toolCall('call_2', 'submit_result', { summary: '策略引擎故障' })] },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm, { policy }))
    assert.equal(result.toolCalls[0].ok, false)
    assert.equal(result.toolCalls[0].error_kind, 'policy_forbidden')
    assert.match(requestText(llm.requests[1]), /fail-closed/)
  } finally {
    temp.cleanup()
  }
})

test('policySeam: prompt 降级为 allow，但记 policy_pending 事件', async () => {
  const temp = makeTempWorkspace()
  try {
    const policy: ToolPolicy = {
      check: (call) =>
        call.name === 'apply_patch'
          ? { decision: 'prompt', justification: '补丁需人工确认（R6）' }
          : { decision: 'allow' },
    }
    const sink = makeEventSink()
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'list_files', { pattern: '*.py' })] },
      {
        tool_calls: [
          toolCall('call_2', 'apply_patch', {
            patch: [
              '*** Begin Patch',
              '*** Add File: ok.py',
              '+x = 1',
              '*** End Patch',
            ].join('\n'),
          }),
        ],
      },
      { tool_calls: [toolCall('call_3', 'submit_result', { summary: '新建了 ok.py' })] },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm, { policy, onEvent: sink.onEvent }))

    assert.equal(result.finished, true)
    assert.equal(result.toolCalls[1].ok, true)
    assert.equal(temp.exists('ok.py'), true)
    const pending = sink.events.filter((event) => event.type === 'policy_pending')
    assert.equal(pending.length, 1)
  } finally {
    temp.cleanup()
  }
})

test('policySeam: allowAllPolicy 下正常执行（默认 R2 行为）', async () => {
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'list_files', { pattern: '*' })] },
      { tool_calls: [toolCall('call_2', 'submit_result', { summary: '列了文件' })] },
    ])
    const result = await runAgentStep(makeStepInput(temp, llm, { policy: allowAllPolicy }))
    assert.equal(result.toolCalls[0].ok, true)
    assert.deepEqual(result.toolCalls[0].policy, { decision: 'allow' })
  } finally {
    temp.cleanup()
  }
})

test('registry: 角色工具隔离（review/ideation 无写工具；writing 限 paper/）', () => {
  for (const group of ['review', 'ideation'] as const) {
    const names = toolSpecsForRole(makeRole({ role_id: `${group}_role`, group })).map((spec) => spec.name)
    assert.equal(names.includes('apply_patch'), false, `${group} 不应看到 apply_patch`)
    assert.equal(names.includes('write_file'), false, `${group} 不应看到 write_file`)
    assert.equal(names.includes('submit_result'), true)
    assert.equal(names.includes('read_file'), true)
    assert.equal(names.includes('grep'), true)
  }

  const coding = buildToolSetForRole(makeRole({ group: 'coding' })).map((tool) => tool.spec.name)
  for (const name of ['read_file', 'list_files', 'grep', 'apply_patch', 'write_file', 'submit_result', 'finish', 'update_plan']) {
    assert.equal(coding.includes(name), true, `coding 应包含 ${name}`)
  }

  const writing = buildToolSetForRole(makeRole({ role_id: 'initial_drafter', group: 'writing' })).map(
    (tool) => tool.spec.name,
  )
  assert.equal(writing.includes('apply_patch'), true)
  assert.equal(writing.includes('write_file'), false)
  assert.deepEqual(writeScopeForRole(makeRole({ group: 'writing' })), ['paper/'])
  assert.equal(writeScopeForRole(makeRole({ group: 'coding' })), undefined)
})
