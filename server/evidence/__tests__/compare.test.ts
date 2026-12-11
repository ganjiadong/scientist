/**
 * R3 §5.1 · `compare.test.ts`
 * `higher_is_better` 双向；差值 0 → NotBetter；3 seed 均值比较；min_delta 噪声阈值。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { compareMetrics, MIN_SEEDS_FOR_SIGNIFICANCE } from '../compare'
import { computeProtocolHash } from '../protocol'
import type { MetricRecord } from '../types'

const PROTOCOL = computeProtocolHash({
  split: 'test',
  seed: 42,
  eval_script_sha: 'sha_eval',
  dataset_id: 'LongBench',
  metric_name: 'val_score',
  higher_is_better: true,
})

const STEPS = [
  { step_id: 'step_base', role_id: 'baseline_coder' },
  { step_id: 'step_full', role_id: 'fullset_coder' },
]

function metric(overrides: Partial<MetricRecord> = {}): MetricRecord {
  return {
    metric_id: 'met_x',
    pipeline_id: 'pipe_c',
    idea_id: null,
    attempt_id: 'step_base',
    name: 'val_score',
    value: 0.8,
    higher_is_better: true,
    split: 'test',
    seed: 42,
    config_hash: 'cfg',
    code_git_sha: 'sha',
    protocol_hash: PROTOCOL,
    source: 'stdout_marker',
    source_ref: 'task_x',
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('compare: higher_is_better=true（越大越好）', () => {
  const baseline = metric({ metric_id: 'met_b', attempt_id: 'step_base', value: 0.8 })
  const candidate = metric({ metric_id: 'met_c', attempt_id: 'step_full', value: 0.9 })
  const result = compareMetrics([baseline, candidate], {}, STEPS)
  assert.equal(result.verdict, 'StrictlyBetter')
  assert.equal(result.delta, 0.1)
  assert.equal(result.improvement, 0.1)
  assert.equal(result.higher_is_better, true)
})

test('compare: higher_is_better=false（越小越好，perplexity）', () => {
  const baseline = metric({
    metric_id: 'met_b',
    attempt_id: 'step_base',
    name: 'perplexity',
    value: 12,
    higher_is_better: false,
  })
  const candidate = metric({
    metric_id: 'met_c',
    attempt_id: 'step_full',
    name: 'perplexity',
    value: 9,
    higher_is_better: false,
  })
  const better = compareMetrics([baseline, candidate], {}, STEPS)
  assert.equal(better.verdict, 'StrictlyBetter')
  assert.equal(better.delta, -3)
  assert.equal(better.improvement, 3)

  // 反向：越小越好的指标变大了 → NotBetter
  const worse = compareMetrics([baseline, { ...candidate, value: 15 }], {}, STEPS)
  assert.equal(worse.verdict, 'NotBetter')
})

test('compare: 差值 0 → NotBetter（不判显著）', () => {
  const baseline = metric({ metric_id: 'met_b', attempt_id: 'step_base', value: 0.8123 })
  const candidate = metric({ metric_id: 'met_c', attempt_id: 'step_full', value: 0.8123 })
  const result = compareMetrics([baseline, candidate], {}, STEPS)
  assert.equal(result.verdict, 'NotBetter')
  assert.equal(result.delta, 0)
})

test('compare: min_delta 噪声阈值（差值不够大 → NotBetter）', () => {
  const baseline = metric({ metric_id: 'met_b', attempt_id: 'step_base', value: 0.8 })
  const candidate = metric({ metric_id: 'met_c', attempt_id: 'step_full', value: 0.8005 })
  assert.equal(compareMetrics([baseline, candidate], {}, STEPS).verdict, 'StrictlyBetter')
  assert.equal(
    compareMetrics([baseline, candidate], { min_delta: 0.001 }, STEPS).verdict,
    'NotBetter',
  )
})

test('compare: 3 seed 均值比较（auto → mean_stdev）', () => {
  const baseline = [0.79, 0.8, 0.81].map((value, index) =>
    metric({
      metric_id: `met_b${index}`,
      attempt_id: 'step_base',
      value,
      seed: 1 + index,
      created_at: `2025-01-01T00:0${index}:00.000Z`,
    }),
  )
  const candidate = [0.89, 0.9, 0.91].map((value, index) =>
    metric({
      metric_id: `met_c${index}`,
      attempt_id: 'step_full',
      value,
      seed: 1 + index,
      created_at: `2025-01-01T00:1${index}:00.000Z`,
    }),
  )
  const result = compareMetrics([...baseline, ...candidate], {}, STEPS)
  assert.equal(result.aggregation, 'mean_stdev')
  assert.equal(result.n_seeds, MIN_SEEDS_FOR_SIGNIFICANCE)
  assert.equal(result.verdict, 'StrictlyBetter')
  assert.equal(result.baseline_metric_value, 0.8)
  assert.equal(result.candidate_metric_value, 0.9)
  assert.ok(typeof result.stdev === 'number' && result.stdev > 0)
})

test('compare: 单 seed → 只做点估计（不装作显著）', () => {
  const baseline = metric({ metric_id: 'met_b', attempt_id: 'step_base', value: 0.7 })
  const candidate = metric({ metric_id: 'met_c', attempt_id: 'step_full', value: 0.75 })
  const result = compareMetrics([baseline, candidate], {}, STEPS)
  assert.equal(result.aggregation, 'point')
  assert.equal(result.n_seeds, 0)
  assert.equal(result.stdev, null)
})

test('compare: 取每个 scope 的最新一条（旧跑次不参与）', () => {
  const oldBaseline = metric({
    metric_id: 'met_old_b',
    attempt_id: 'step_base',
    value: 0.5,
    created_at: '2025-01-01T00:00:00.000Z',
  })
  const newBaseline = metric({
    metric_id: 'met_new_b',
    attempt_id: 'step_base',
    value: 0.8,
    created_at: '2025-01-02T00:00:00.000Z',
  })
  const candidate = metric({
    metric_id: 'met_c',
    attempt_id: 'step_full',
    value: 0.85,
    created_at: '2025-01-03T00:00:00.000Z',
  })
  const result = compareMetrics([oldBaseline, newBaseline, candidate], {}, STEPS)
  assert.equal(result.baseline_metric_id, 'met_new_b')
  assert.equal(result.baseline_metric_value, 0.8)
  assert.equal(result.verdict, 'StrictlyBetter')
})
