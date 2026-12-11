/**
 * R3 §5.1 · `protocol.test.ts`
 * 换 seed 或换评测脚本 → `protocol_hash` 变化 → 比较器判 `Invalid`（不进入更好/更差讨论）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { makeTempWorkspace } from '../../agent/__tests__/helpers'
import { compareMetrics } from '../compare'
import { computeProtocolHash, detectEvalScriptSha, sha256Hex } from '../protocol'
import type { MetricRecord } from '../types'

const BASE = {
  split: 'test',
  seed: 42,
  eval_script_sha: 'sha_eval_v1',
  dataset_id: 'LongBench',
  metric_name: 'val_score',
  higher_is_better: true,
}

function metric(overrides: Partial<MetricRecord> = {}): MetricRecord {
  return {
    metric_id: 'met_base',
    pipeline_id: 'pipe_p',
    idea_id: null,
    attempt_id: 'step_base',
    name: 'val_score',
    value: 0.8,
    higher_is_better: true,
    split: 'test',
    seed: 42,
    config_hash: 'cfg',
    code_git_sha: 'sha',
    protocol_hash: computeProtocolHash(BASE),
    source: 'stdout_marker',
    source_ref: 'task_a',
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('protocol: 同样输入 → 同样的 protocol_hash（确定性）', () => {
  assert.equal(computeProtocolHash(BASE), computeProtocolHash({ ...BASE }))
})

test('protocol: 换 seed → protocol_hash 变化', () => {
  assert.notEqual(computeProtocolHash(BASE), computeProtocolHash({ ...BASE, seed: 43 }))
})

test('protocol: 换评测脚本（eval_script_sha）→ protocol_hash 变化', () => {
  assert.notEqual(
    computeProtocolHash(BASE),
    computeProtocolHash({ ...BASE, eval_script_sha: 'sha_eval_v2' }),
  )
})

test('protocol: 换数据集 / 指标方向 → protocol_hash 变化', () => {
  assert.notEqual(computeProtocolHash(BASE), computeProtocolHash({ ...BASE, dataset_id: 'GSM8K' }))
  assert.notEqual(
    computeProtocolHash(BASE),
    computeProtocolHash({ ...BASE, higher_is_better: false }),
  )
})

test('protocol: 读取工作区评测入口的内容 sha（改文件 → sha 变化）', () => {
  const temp = makeTempWorkspace({ 'eval.py': 'print("eval v1")\n' })
  try {
    const sha1 = detectEvalScriptSha(temp.root)
    assert.equal(sha1, sha256Hex('print("eval v1")\n'))
    temp.write('eval.py', 'print("eval v2 — 改了评测脚本")\n')
    const sha2 = detectEvalScriptSha(temp.root)
    assert.notEqual(sha1, sha2)
  } finally {
    temp.cleanup()
  }
})

test('protocol: 探测不到评测入口时返回空串（不编造哈希）', () => {
  const temp = makeTempWorkspace({})
  try {
    assert.equal(detectEvalScriptSha(temp.root), '')
  } finally {
    temp.cleanup()
  }
})

test('protocol: protocol_hash 不一致 → 比较器判 Invalid', () => {
  const steps = [
    { step_id: 'step_base', role_id: 'baseline_coder' },
    { step_id: 'step_full', role_id: 'fullset_coder' },
  ]
  const baseline = metric({ metric_id: 'met_base', attempt_id: 'step_base', value: 0.8 })
  const drifted = metric({
    metric_id: 'met_full',
    attempt_id: 'step_full',
    value: 0.95,
    protocol_hash: computeProtocolHash({ ...BASE, seed: 7 }),
  })
  const result = compareMetrics([baseline, drifted], {}, steps)
  assert.equal(result.verdict, 'Invalid')
  assert.match(result.reason, /协议不一致/)

  // 同协议 → 正常比较
  const sameProtocol = metric({ metric_id: 'met_full', attempt_id: 'step_full', value: 0.95 })
  const ok = compareMetrics([baseline, sameProtocol], {}, steps)
  assert.equal(ok.verdict, 'StrictlyBetter')
  assert.equal(ok.protocol_hash, baseline.protocol_hash)
})

test('protocol: 没有 baseline / candidate 指标 → Invalid（不给默认值兜底）', () => {
  const steps = [
    { step_id: 'step_base', role_id: 'baseline_coder' },
    { step_id: 'step_full', role_id: 'fullset_coder' },
  ]
  assert.equal(compareMetrics([], {}, steps).verdict, 'Invalid')
  const onlyBaseline = compareMetrics([metric()], {}, steps)
  assert.equal(onlyBaseline.verdict, 'Invalid')
  assert.match(onlyBaseline.reason, /candidate/)
})
