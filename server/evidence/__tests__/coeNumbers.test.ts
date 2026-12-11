/**
 * R3 §5.1 · `coeNumbers.test.ts`
 * 草稿含 `81.2%` 与台账 `0.812` → 对齐；草稿含 `0.93` 无台账 → `issues` 含该数字；年份/表号不误报。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { buildCoeReport, extractNumbers } from '../coe'
import { computeProtocolHash } from '../protocol'
import type { MetricRecord } from '../types'

const PROTOCOL = computeProtocolHash({
  split: 'test',
  seed: 42,
  eval_script_sha: 'sha',
  dataset_id: 'LongBench',
  metric_name: 'val_score',
  higher_is_better: true,
})

function metric(overrides: Partial<MetricRecord> = {}): MetricRecord {
  return {
    metric_id: 'met_1',
    pipeline_id: 'pipe_n',
    idea_id: null,
    attempt_id: 'step_full',
    name: 'val_score',
    value: 0.812,
    higher_is_better: true,
    split: 'test',
    seed: 42,
    config_hash: 'cfg',
    code_git_sha: 'sha',
    protocol_hash: PROTOCOL,
    source: 'stdout_marker',
    source_ref: 'task_full',
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  }
}

const VERIFIED_CITATION = {
  ref_id: '[1]',
  title: 'Sparse Attention',
  venue: 'NeurIPS 2023',
  verified: true,
  note: '',
  evidence: { kind: 'db', ref: 'bib/ref1.bib', fetched_at: '2025-01-01T00:00:00.000Z' },
}

function runWith(draftText: string, ledger: MetricRecord[], citations: unknown[] = [VERIFIED_CITATION]) {
  return {
    id: 'pipe_n',
    title: '测试论文',
    state: { metric_ledger: ledger },
    steps: [
      { step_id: 'step_full', role_id: 'fullset_coder', output: {} },
      { step_id: 'step_draft', role_id: 'initial_drafter', output: { sections: { abstract: draftText } } },
      { step_id: 'step_ref', role_id: 'ref_verifier', output: { citation_checks: citations } },
    ],
  }
}

test('coeNumbers: 81.2% 与台账 0.812 对齐（百分比归一化）', () => {
  const numbers = extractNumbers('本文方法在 LongBench 上达到 81.2% 的准确率。')
  assert.equal(numbers.length, 1)
  assert.equal(numbers[0].percent, true)
  assert.equal(numbers[0].text, 81.2)

  const report = buildCoeReport(runWith('本文方法在 LongBench 上达到 81.2% 的准确率。', [metric()]))
  assert.equal(report.generated_by, 'computed')
  assert.equal(report.numbers_found, 1)
  assert.equal(report.numbers_aligned, 1)
  assert.deepEqual(report.unmatched_numbers, [])
  assert.equal(report.integrity_passed, true, JSON.stringify(report.issues))
  assert.equal(report.citation_verified, 1)
})

test('coeNumbers: 草稿 0.93 没有台账 → unmatched + issues 含该数字（完整性不通过）', () => {
  const report = buildCoeReport(runWith('消融后准确率提升到 0.93。', [metric()]))
  assert.equal(report.numbers_found, 1)
  assert.equal(report.numbers_aligned, 0)
  assert.equal((report.unmatched_numbers ?? []).length, 1)
  assert.equal((report.unmatched_numbers ?? [])[0].raw, '0.93')
  assert.ok(report.issues.some((issue) => issue.includes('0.93')))
  assert.equal(report.integrity_passed, false)
})

test('coeNumbers: 年份 / 表号 / 章节号 / 参数量不误报', () => {
  const text = 'Wang et al. 2023 在 Table 2 的 1.2.3 节报告了 0.812 的结果，模型规模 7B。'
  const numbers = extractNumbers(text)
  const whitelisted = numbers.filter((item) => item.whitelisted).map((item) => item.raw)
  assert.ok(whitelisted.includes('2023'))
  assert.ok(whitelisted.includes('2'))
  assert.ok(whitelisted.includes('1.2'))
  // `7B`（参数量后缀）根本不会被数字正则捕获：`(?![\w])` 挡住了 `7B`，等价于白名单
  assert.ok(!numbers.some((item) => item.raw === '7'))
  assert.equal(whitelisted.length, 3)

  const report = buildCoeReport(runWith(text, [metric()]))
  assert.equal(report.numbers_found, 1)
  assert.equal(report.numbers_aligned, 1)
  assert.deepEqual(report.unmatched_numbers, [])
})

test('coeNumbers: 旧 run 无台账 → generated_by=legacy 且跳过数字对齐', () => {
  const report = buildCoeReport(runWith('准确率提升到 0.93。', []))
  assert.equal(report.generated_by, 'legacy')
  assert.equal(report.numbers_found, 0)
  assert.deepEqual(report.unmatched_numbers, [])
  assert.ok(!report.issues.some((issue) => issue.includes('0.93')))
})

test('coeNumbers: 消融指标来自台账（不是 LLM 自述）', () => {
  const report = buildCoeReport({
    id: 'pipe_n',
    title: 't',
    state: {
      metric_ledger: [
        metric({ metric_id: 'met_b', attempt_id: 'step_base', value: 0.7 }),
        metric({ metric_id: 'met_c', attempt_id: 'step_full', value: 0.812 }),
      ],
    },
    steps: [
      { step_id: 'step_base', role_id: 'baseline_coder', output: { primary_metric_value: 0.999 } },
      { step_id: 'step_full', role_id: 'fullset_coder', output: {} },
    ],
  })
  assert.equal(report.ablation_metrics.baseline, 0.7)
  assert.equal(report.ablation_metrics.full_method, 0.812)
})
