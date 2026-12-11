/**
 * R3 §5.1 · `refFailClosed.test.ts`
 * 缺 `evidence` 的引用 → 按未核验处理 → `integrity_passed=false`（fail-closed，不再 `verified !== false`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { extractCitations, summarizeCitationChecks } from '../coe'
import { buildCoeReport } from '../coe'

const DRAFT = {
  sections: {
    abstract: '我们提出了一种新方法。',
    references: '[1] Wang et al., Sparse Attention, NeurIPS 2023\n[2] Li et al., Routing, ICLR 2022',
  },
}

function run(citationChecks: unknown[]) {
  return {
    id: 'pipe_r',
    title: '引用核验',
    state: { metric_ledger: [] },
    steps: [
      { step_id: 'step_draft', role_id: 'initial_drafter', output: DRAFT },
      { step_id: 'step_ref', role_id: 'ref_verifier', output: { citation_checks: citationChecks } },
    ],
  }
}

test('refFailClosed: verified=true 但没有 evidence → 未核验 → integrity_passed=false', () => {
  const report = buildCoeReport(
    run([
      { ref_id: '[1]', title: 'Sparse Attention', venue: 'NeurIPS 2023', verified: true, note: '' },
    ]),
  )
  assert.equal(report.citation_verified, 0)
  assert.equal(report.citation_unverified, 1)
  assert.equal(report.citation_checks[0].verified, false)
  assert.match(report.citation_checks[0].note, /缺少可核验证据/)
  assert.equal(report.integrity_passed, false)
  assert.ok(report.issues.some((issue) => issue.includes('evidence.ref')))
})

test('refFailClosed: verified 缺省（旧记录）也按未核验处理', () => {
  const report = buildCoeReport(run([{ ref_id: '[1]', title: 'x', venue: 'y', note: '' }]))
  assert.equal(report.citation_unverified, 1)
  assert.equal(report.integrity_passed, false)
})

test('refFailClosed: 有 evidence.ref 才算通过', () => {
  const report = buildCoeReport(
    run([
      {
        ref_id: '[1]',
        title: 'Sparse Attention',
        venue: 'NeurIPS 2023',
        verified: true,
        note: '',
        evidence: { kind: 'db', ref: 'bib/ref1.bib', fetched_at: '2025-01-01T00:00:00.000Z' },
      },
      {
        ref_id: '[2]',
        title: 'Routing',
        venue: 'ICLR 2022',
        verified: true,
        note: '',
        evidence: { kind: 'db', ref: 'bib/ref2.bib', fetched_at: '2025-01-01T00:00:00.000Z' },
      },
    ]),
  )
  assert.equal(report.citation_verified, 2)
  assert.equal(report.citation_unverified, 0)
  assert.equal(report.integrity_passed, true, JSON.stringify(report.issues))
})

test('refFailClosed: ref_verifier 没给逐条结果 → 引用未经核验（不让它默认通过）', () => {
  const report = buildCoeReport({
    id: 'pipe_r',
    title: 't',
    state: { metric_ledger: [] },
    steps: [{ step_id: 'step_draft', role_id: 'initial_drafter', output: DRAFT }],
  })
  assert.equal(report.citation_verified, 0)
  assert.equal(report.citation_unverified, 2)
  assert.equal(report.integrity_passed, false)
})

test('refFailClosed: 草稿没有可解析参考文献 → citations_unparseable', () => {
  const report = buildCoeReport({
    id: 'pipe_r',
    title: 't',
    state: { metric_ledger: [] },
    steps: [
      { step_id: 'step_draft', role_id: 'initial_drafter', output: { sections: { abstract: '无引用' } } },
    ],
  })
  assert.equal(report.integrity_passed, false)
  assert.ok(report.issues.some((issue) => issue.includes('citations_unparseable')))
})

test('refFailClosed: extractCitations 识别 [n] 编号与 Author et al. Year 两种模式', () => {
  const citations = extractCitations(DRAFT.sections)
  const ids = citations.map((item) => item.ref_id)
  assert.ok(ids.includes('[1]'))
  assert.ok(ids.includes('[2]'))
  assert.equal(citations.length, 2)
})

test('refFailClosed: summarizeCitationChecks 只认 verified===true && evidence.ref', () => {
  const summary = summarizeCitationChecks([
    { ref_id: '[1]', verified: true, evidence: { ref: 'doi:10.1/x' } },
    { ref_id: '[2]', verified: 'yes', evidence: { ref: 'doi:10.1/y' } },
    { ref_id: '[3]', verified: true, evidence: { ref: '   ' } },
  ])
  assert.equal(summary.total, 3)
  assert.equal(summary.verified, 1)
  assert.equal(summary.unverified, 2)
})
