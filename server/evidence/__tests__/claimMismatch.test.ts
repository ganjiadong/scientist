/**
 * R3 §5.1 · `claimMismatch.test.ts`
 * 声明 0.91 / 台账 0.8123 → 工具错误回灌（含实测值），连续两次后步骤 `invalid_payload`；台账不受影响。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { runAgentStep } from '../../agent/agentLoop'
import {
  makeEventSink,
  makeFakeLlm,
  makeStepInput,
  makeTempWorkspace,
  requestText,
  toolCall,
} from '../../agent/__tests__/helpers'
import type { AgentExecCapability, AgentExecSnapshot } from '../../agent/types'
import { validateMetricClaim } from '../claim'
import { collectMetrics } from '../collectMetrics'

const MARKER_0812 =
  '[PF_METRIC] {"name":"val_score","value":0.8123,"split":"test","seed":42,"higher_is_better":true}'

function snapshot(overrides: Partial<AgentExecSnapshot> & { task_id: string }): AgentExecSnapshot {
  return {
    status: 'succeeded',
    exit_code: 0,
    stdout: '',
    stderr: '',
    tail: '',
    next_offset: 0,
    cwd: '/workspace',
    ...overrides,
  }
}

function fakeExec(log: string): AgentExecCapability {
  return {
    run: async () =>
      snapshot({ task_id: 'task_ok', stdout: log, tail: log.slice(-200) }),
    readOutput: async (request) => ({
      task_id: request.task_id,
      status: 'succeeded',
      exit_code: 0,
      data: log,
      offset: 0,
      next_offset: log.length,
      eof: true,
      size: log.length,
    }),
    stop: async (request) => ({
      task_id: request.task_id,
      status: 'killed',
      exit_code: -15,
      terminated: true,
      signal: 'SIGTERM',
    }),
  }
}

const BAD_CLAIM = {
  summary: '子集实验完成',
  primary_metric: 'val_score',
  primary_metric_name: 'val_score',
  primary_metric_value: 0.91,
  metric_source_task_id: 'task_ok',
}

test('claimMismatch: 声明 0.91 vs 实测 0.8123 → 回灌具体错误，两次后 invalid_payload，台账不变', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': 'print(1)\n' })
  try {
    // 台账由宿主从真实日志采集（唯一写者）
    const collected = collectMetrics({
      pipeline_id: 'pipe_claim',
      attempt_id: 'step_claim',
      step_id: 'step_claim',
      root_dir: temp.root,
      head_sha: null,
      exec_logs: [{ task_id: 'task_ok', text: MARKER_0812 }],
      scan_artifacts: false,
    })
    const ledger = collected.metrics
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].value, 0.8123)

    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'exec_command', { cmd: 'python workspace/train.py' })] },
      { tool_calls: [toolCall('call_2', 'submit_result', BAD_CLAIM)] },
      { tool_calls: [toolCall('call_3', 'submit_result', BAD_CLAIM)] },
    ])
    const sink = makeEventSink()
    const input = makeStepInput(temp, llm, {
      exec: fakeExec(MARKER_0812),
      onValidateClaim: (payload) => {
        const result = validateMetricClaim({
          role_id: 'subset_coder',
          payload,
          ledger,
          step_task_ids: ['task_ok'],
          head_sha: null,
        })
        return result.ok ? { ok: true } : { ok: false, error: result.error }
      },
      onEvent: sink.onEvent,
    })

    const result = await runAgentStep(input)

    // ① 两次连续失败 → 步骤以 invalid_payload 结束
    assert.equal(result.error?.kind, 'invalid_payload')
    assert.match(String(result.error?.message ?? ''), /声明校验连续失败 2 次/)
    assert.match(String(result.error?.message ?? ''), /0\.8123/)

    // ② 第一次失败时把「含实测值」的错误回灌给模型
    const feedback = requestText(llm.requests[2])
    assert.match(feedback, /声明值 0\.91 与实测 0\.8123 不一致/)
    assert.match(feedback, /task_ok/)

    // ③ 事件：两次 claim_rejected
    const rejections = sink.events.filter((event) => event.type === 'claim_rejected')
    assert.equal(rejections.length, 2)

    // ④ 台账不受影响（不是声明值覆盖台账）
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].value, 0.8123)
    assert.equal(ledger[0].metric_id, collected.metrics[0].metric_id)
  } finally {
    temp.cleanup()
  }
})

test('claimMismatch: 声明与实测一致 → 正常提交（校验只读台账）', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': 'print(1)\n' })
  try {
    const collected = collectMetrics({
      pipeline_id: 'pipe_claim2',
      attempt_id: 'step_claim2',
      step_id: 'step_claim2',
      root_dir: temp.root,
      head_sha: null,
      exec_logs: [{ task_id: 'task_ok', text: MARKER_0812 }],
      scan_artifacts: false,
    })
    const ledger = collected.metrics
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'exec_command', { cmd: 'python workspace/train.py' })] },
      {
        tool_calls: [
          toolCall('call_2', 'submit_result', { ...BAD_CLAIM, primary_metric_value: 0.8123 }),
        ],
      },
    ])
    const input = makeStepInput(temp, llm, {
      exec: fakeExec(MARKER_0812),
      onValidateClaim: (payload) => {
        const result = validateMetricClaim({
          role_id: 'subset_coder',
          payload,
          ledger,
          step_task_ids: ['task_ok'],
          head_sha: null,
        })
        return result.ok ? { ok: true } : { ok: false, error: result.error }
      },
    })
    const result = await runAgentStep(input)
    assert.equal(result.error, undefined)
    assert.equal(result.finalPayload?.primary_metric_value, 0.8123)
  } finally {
    temp.cleanup()
  }
})

test('claimMismatch: 声明来源不属于本步 → 报错；本步有实测却不说来源 → fail-closed', () => {
  const ledger = collectMetrics({
    pipeline_id: 'pipe_claim3',
    attempt_id: 'step_claim3',
    step_id: 'step_claim3',
    root_dir: process.cwd(),
    head_sha: null,
    exec_logs: [{ task_id: 'task_ok', text: MARKER_0812 }],
    scan_artifacts: false,
  }).metrics

  const wrongTask = validateMetricClaim({
    role_id: 'subset_coder',
    payload: { primary_metric_value: 0.8123, metric_source_task_id: 'task_other' },
    ledger,
    step_task_ids: ['task_ok'],
    head_sha: null,
  })
  assert.equal(wrongTask.ok, false)
  assert.match(String(wrongTask.error), /找不到 task_id=task_other 或不属于本步/)

  const noSource = validateMetricClaim({
    role_id: 'subset_coder',
    payload: { primary_metric_value: 0.91 },
    ledger,
    step_task_ids: ['task_ok'],
    head_sha: null,
  })
  assert.equal(noSource.ok, false)
  assert.match(String(noSource.error), /缺少 metric_source_task_id/)
  assert.match(String(noSource.error), /0\.8123/)
})
