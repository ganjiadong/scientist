/**
 * R3 §5.1 · `claimMismatch.test.ts`
 * 声明 0.91 / 台账 0.8123 → 工具错误回灌（含实测值），连续两次后步骤 `invalid_payload`；台账不受影响。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { makeTempWorkspace } from '../../agent/__tests__/helpers'
import { validateMetricClaim } from '../claim'
import { collectMetrics } from '../collectMetrics'

const MARKER_0812 =
  '[PF_METRIC] {"name":"val_score","value":0.8123,"split":"test","seed":42,"higher_is_better":true}'
const BAD_CLAIM = {
  summary: '子集实验完成',
  primary_metric: 'val_score',
  primary_metric_name: 'val_score',
  primary_metric_value: 0.91,
  metric_source_task_id: 'task_ok',
}

test('claimMismatch: 声明 0.91 vs 实测 0.8123 → 精确错误（含实测值与来源 task），台账不变', () => {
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

    // ① 声明与实测不一致 → 拒绝，且错误里带「声明值 / 实测值 / 来源 task」
    const rejected = validateMetricClaim({
      role_id: 'subset_coder',
      payload: BAD_CLAIM,
      ledger,
      step_task_ids: ['task_ok'],
      head_sha: null,
    })
    assert.equal(rejected.ok, false)
    assert.match(String(rejected.error), /声明值 0\.91 与实测 0\.8123 不一致/)
    assert.match(String(rejected.error), /task_ok/)

    // ② 台账不受影响（不是声明值覆盖台账）
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].value, 0.8123)
    assert.equal(ledger[0].metric_id, collected.metrics[0].metric_id)
  } finally {
    temp.cleanup()
  }
})

test('claimMismatch: 声明与实测一致 → 校验通过（只读台账）', () => {
  const collected = collectMetrics({
    pipeline_id: 'pipe_claim2',
    attempt_id: 'step_claim2',
    step_id: 'step_claim2',
    root_dir: process.cwd(),
    head_sha: null,
    exec_logs: [{ task_id: 'task_ok', text: MARKER_0812 }],
    scan_artifacts: false,
  })
  const accepted = validateMetricClaim({
    role_id: 'subset_coder',
    payload: { ...BAD_CLAIM, primary_metric_value: 0.8123 },
    ledger: collected.metrics,
    step_task_ids: ['task_ok'],
    head_sha: null,
  })
  assert.equal(accepted.ok, true)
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
