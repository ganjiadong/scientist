/**
 * R8 · 评审团（规格 §3.6 / §5.1 `panel.test.ts`）
 *
 * 断言：
 * 1. 三人评分 → 每个维度取**中位数**（不是平均值）；
 * 2. 某项极差 > 4 → 标记 `controversial`（进入 rebuttal 优先项）；
 * 3. `must_fix` 并集去重；
 * 4. 人数 / 开关可配（`PAPER_FACTORY_N_REVIEWERS` / `PAPER_FACTORY_REVIEW_PANEL`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { coercePeerReview } from '../isolation'
import {
  aggregatePanel,
  DEFAULT_N_REVIEWERS,
  describePanel,
  N_REVIEWERS_ENV,
  PANEL_CONTROVERSIAL_RANGE,
  panelEnabled,
  panelVariants,
  resolvePanelSize,
  REVIEW_PANEL_ENV,
} from '../panel'

function reviewOf(scores: [number, number, number, number], mustFix: string[] = []) {
  return coercePeerReview({
    rubric_scores: {
      correctness: scores[0],
      novelty: scores[1],
      clarity: scores[2],
      evidence: scores[3],
    },
    must_fix: mustFix,
  })
}

test('panel: 三人评分取中位数（不是平均数）', () => {
  const panel = aggregatePanel([
    reviewOf([4, 6, 8, 5]),
    reviewOf([6, 6, 7, 6]),
    reviewOf([9, 6, 2, 7]),
  ])
  assert.equal(panel.n_reviewers, 3)
  assert.equal(panel.rubric_scores.correctness, 6, '4/6/9 的中位数应为 6')
  assert.equal(panel.rubric_scores.novelty, 6)
  assert.equal(panel.rubric_scores.clarity, 7)
  assert.equal(panel.rubric_scores.evidence, 6)
  // 各评审 score = 各自 4 维中位数（5.5 / 6 / 6.5）→ 中位数 6
  assert.equal(panel.score, 6)
})

test('panel: 极差 > 4 标记争议（4/6/2 的 clarity 极差 = 7）', () => {
  const panel = aggregatePanel([reviewOf([4, 6, 8, 5]), reviewOf([6, 6, 7, 6]), reviewOf([9, 6, 2, 7])])
  assert.equal(PANEL_CONTROVERSIAL_RANGE, 4)
  assert.equal(panel.has_controversy, true)
  assert.deepEqual(
    panel.controversial.map((item) => ({ dimension: item.dimension, range: item.range })),
    [
      { dimension: 'correctness', range: 5 },
      { dimension: 'clarity', range: 6 },
    ],
  )
  // 极差正好 4（不 > 4）不算争议
  const calm = aggregatePanel([reviewOf([5, 5, 5, 5]), reviewOf([9, 9, 9, 9])])
  assert.equal(calm.has_controversy, false, '极差 = 4 不应标记争议')
  assert.deepEqual(calm.controversial, [])
})

test('panel: must_fix 并集去重（保序）', () => {
  const panel = aggregatePanel([
    reviewOf([6, 6, 6, 6], ['workspace/train.py:42 seed 写死', '缺少 artifacts/ablation/metrics.json']),
    reviewOf([6, 6, 6, 6], ['workspace/train.py:42 seed 写死', 'met_c3d4 与 baseline 不可比']),
    reviewOf([6, 6, 6, 6], []),
  ])
  assert.deepEqual(panel.must_fix, [
    'workspace/train.py:42 seed 写死',
    '缺少 artifacts/ablation/metrics.json',
    'met_c3d4 与 baseline 不可比',
  ])
})

test('panel: 无证据意见在汇总里被计数丢弃（不进 rebuttal）', () => {
  const panel = aggregatePanel([
    coercePeerReview({
      rubric_scores: { correctness: 5, novelty: 5, clarity: 5, evidence: 5 },
      must_fix: ['实验极其充分（无锚点）', 'workspace/x.py:1 有问题'],
    }),
    coercePeerReview({
      rubric_scores: { correctness: 5, novelty: 5, clarity: 5, evidence: 5 },
      must_fix: ['结论站不住（无锚点）'],
    }),
  ])
  assert.equal(panel.dropped_opinions, 2)
  assert.deepEqual(panel.must_fix, ['workspace/x.py:1 有问题'])
})

test('panel: 三份 rubric 侧重不同且互不重复（方法 / 实验 / 可复现）', () => {
  const variants = panelVariants(3)
  assert.equal(variants.length, 3)
  assert.deepEqual(
    variants.map((variant) => variant.focus),
    ['rigor', 'evidence', 'reproducibility'],
  )
  const rubrics = new Set(variants.map((variant) => variant.rubric))
  assert.equal(rubrics.size, 3, '三个侧重的 rubric 必须不同')
  for (const variant of variants) {
    assert.ok(variant.rubric.includes('correctness') && variant.rubric.includes('evidence'))
    assert.ok(variant.label.length > 0)
  }
})

test('panel: 人数与开关可配（默认 3 人、默认开启、可降到 1）', () => {
  assert.equal(DEFAULT_N_REVIEWERS, 3)
  assert.equal(resolvePanelSize({}), 3)
  assert.equal(resolvePanelSize({ [N_REVIEWERS_ENV]: '1' }), 1)
  assert.equal(resolvePanelSize({ [N_REVIEWERS_ENV]: '9' }), 3, '上限 = 3 个侧重')
  assert.equal(resolvePanelSize({ [N_REVIEWERS_ENV]: 'oops' }), 3)
  assert.equal(panelVariants(1).length, 1)
  assert.equal(panelEnabled({}), true)
  assert.equal(panelEnabled({ [REVIEW_PANEL_ENV]: 'off' }), false)
  assert.equal(panelEnabled({ [REVIEW_PANEL_ENV]: '0' }), false)
})

test('panel: 人读摘要包含中位数、must_fix 条数与争议维度', () => {
  const panel = aggregatePanel([reviewOf([4, 6, 8, 5]), reviewOf([6, 6, 7, 6]), reviewOf([9, 6, 2, 7])])
  const text = describePanel(panel)
  assert.ok(text.includes('评审团 3 人'))
  assert.ok(text.includes('correctness=6'))
  assert.ok(text.includes('争议'))
  assert.ok(text.includes('clarity'))
})
