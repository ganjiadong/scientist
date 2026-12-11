/**
 * R8 · 隔离评审器（规格 §5.1 `reviewIsolation.test.ts` / D47）
 *
 * 断言：
 * 1. `evidence_only` 评审的 prompt dump 里**不含**作者的 `StepDigest.summary`；
 * 2. 也不含作者 / 其他评审的对话（`recent` 层恒空）；
 * 3. 但是**含**证据：metric ledger、ChangeLedger diff、草稿正文、CoE 报告、rubric；
 * 4. 没有 `evidence_refs` 的意见被**丢弃**（不进 rebuttal）；
 * 5. 5 个评审/审计角色的 manifest 都是 `evidence_only`，作者类角色是 `none`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createTokenBudget } from '../../../context/tokens'
import type { StepDigest } from '../../../context/digest'
import {
  buildEvidenceOnlyLayers,
  coercePeerReview,
  hasEvidenceRef,
  isEvidenceOnlyRole,
  renderEvidenceOnlyPrompt,
  RUBRIC_DIMENSIONS,
} from '../isolation'

const AUTHOR_CLAIM = '本阶段实验极其充分，消融完整，无需任何补充实验。'

function digestOf(overrides: Partial<StepDigest> = {}): StepDigest {
  return {
    step_id: 'step_abc123',
    role_id: 'fullset_coder',
    role_display_name: '全集编码器',
    stage: 2,
    scope_key: 'idea_1',
    verdict: 'Good',
    summary: AUTHOR_CLAIM,
    metrics: [{ name: 'val_score', value: 0.834, metric_id: 'met_c3d4' }],
    files_touched: [{ path: 'workspace/models/sparse_router.py', change: 'update' }],
    commands: [{ cmd: 'python train.py --config configs/base.yaml', exit_code: 0 }],
    open_issues: ['缺少 3 seed 方差'],
    key_artifacts: ['.pf/artifacts/tool_1.log'],
    ...overrides,
  }
}

function promptDump(): { prompt: string; dropped: number } {
  const context = buildEvidenceOnlyLayers({
    digests: [digestOf()],
    metric_ledger: 'val_score=0.834 (met_c3d4) · baseline_val_score=0.801 (met_b001)',
    change_ledger: [
      'diff --git a/workspace/models/sparse_router.py b/workspace/models/sparse_router.py',
      '+  self.top_k = top_k',
      '-  self.top_k = 64',
    ].join('\n'),
    draft_text: '## 3 Method\n我们提出稀疏路由头，Top-K 从 64 降到 16……',
    coe_report: 'integrity_passed=true · mismatched_claims=0',
    rubric: '评分侧重：方法严谨性（correctness / novelty / clarity / evidence）',
    project_instructions: '## 任务级规范\n- 所有实验必须给 metrics.json',
    role_contract: '- 允许的工具：read_file, grep, exec_command, submit_result',
    instruction: '请以隔离评审身份审阅本稿并提交 PeerReview。',
    budget: createTokenBudget({ window: 128000, reserve_output: 2560 }),
    system: 'PLATFORM RULES：数字只能来自台账。',
  })
  return { prompt: renderEvidenceOnlyPrompt(context.layers), dropped: context.dropped_summaries }
}

test('reviewIsolation: evidence_only 评审的 prompt dump 不含作者 summary', () => {
  const { prompt, dropped } = promptDump()
  assert.equal(dropped, 1, '应记录 1 条被移除的作者叙述')
  assert.equal(
    prompt.includes(AUTHOR_CLAIM),
    false,
    '隔离评审的 prompt 里出现了作者的 StepDigest.summary（D47 未修好）',
  )
  assert.equal(prompt.includes('实验极其充分'), false)
  assert.equal(prompt.includes('摘要：'), false, '不得出现 digest 的整段摘要行')
})

test('reviewIsolation: 隔离评审看不到对话历史，但看得到全部证据', () => {
  const { prompt } = promptDump()
  // 看不到作者 / 其他评审的对话
  assert.equal(prompt.includes('# recent'), false, 'recent 层必须为空')
  assert.equal(prompt.includes('评审团'), false)
  // 看得到证据
  assert.ok(prompt.includes('val_score=0.834 (met_c3d4)'), '缺 metric_ledger')
  assert.ok(prompt.includes('sparse_router.py'), '缺 ChangeLedger diff')
  assert.ok(prompt.includes('## 3 Method'), '缺草稿正文')
  assert.ok(prompt.includes('integrity_passed=true'), '缺 CoE 报告')
  assert.ok(prompt.includes('评分侧重：方法严谨性'), '缺 rubric')
  assert.ok(prompt.includes('任务级规范'), '缺 AGENTS.md 层（任务级规范）')
  assert.ok(prompt.includes('evidence_only'), '角色契约里应声明隔离模式')
})

test('reviewIsolation: 历史步骤只留事实（判决 / 指标），不留作者叙述', () => {
  const { prompt } = promptDump()
  // 单行事实里只有 step 事实（判决 / 指标）与 open_issues 计数，没有人读摘要
  assert.ok(prompt.includes('[Stage2/fullset_coder/idea_1/Good]'), '缺单行事实渲染')
  assert.ok(prompt.includes('val_score=0.834'), '缺指标渲染')
  // 未解决项只以计数出现，不含作者的措辞
  assert.equal(prompt.includes('缺少 3 seed 方差'), false)
})

test('reviewIsolation: 没有 evidence_refs 的意见被丢弃，有锚点的保留', () => {
  const coerced = coercePeerReview({
    rubric_scores: { correctness: 7, novelty: 6, clarity: 8, evidence: 5 },
    must_fix: [
      '实验极其充分但仍然不够（纯主观，没有任何锚点）',
      'workspace/train.py:42 里 seed 固定为 0，需要多 seed 重跑',
      { text: 'val_score 提升与消融不一致', evidence_refs: ['met_c3d4'] },
      { text: '这条被丢弃：没有任何 ref', evidence_refs: [] },
    ],
    evidence_refs: ['configs/base.yaml'],
  })
  assert.deepEqual(coerced.dropped_opinions, [
    '实验极其充分但仍然不够（纯主观，没有任何锚点）',
    '这条被丢弃：没有任何 ref',
  ])
  assert.deepEqual(coerced.must_fix, [
    'workspace/train.py:42 里 seed 固定为 0，需要多 seed 重跑',
    'val_score 提升与消融不一致',
  ])
  assert.ok(coerced.evidence_refs.includes('met_c3d4'))
  assert.ok(coerced.evidence_refs.includes('configs/base.yaml'))
  // score = 四分位中位数（5,6,7,8 → 6.5）
  assert.equal(coerced.score, 6.5)
  assert.equal(coerced.rubric_complete, true)
})

test('reviewIsolation: 缺维度的 rubric 视为不完整（评分不可用，宿主判证据不足）', () => {
  const coerced = coercePeerReview({ rubric_scores: { correctness: 9 }, must_fix: [] })
  assert.equal(coerced.rubric_complete, false)
  assert.equal(coerced.score, 0, 'rubric 不完整 → 评分不可用（宿主判证据不足）')
  assert.deepEqual(
    RUBRIC_DIMENSIONS.filter((dim) => coerced.rubric_scores[dim] > 0),
    ['correctness'],
  )
  // 完全空 payload 也不能崩
  const empty = coercePeerReview(null)
  assert.equal(empty.rubric_complete, false)
  assert.equal(empty.score, 0)
})

test('reviewIsolation: 证据锚点判定（路径 / 行号 / metric_id / task_id）', () => {
  assert.equal(hasEvidenceRef('workspace/models/x.py:12 的 top_k 写死'), true)
  assert.equal(hasEvidenceRef('artifacts/ablation/metrics.json 缺 variance'), true)
  assert.equal(hasEvidenceRef('met_c3d4 与 baseline 不一致'), true)
  assert.equal(hasEvidenceRef('task_9f8e 的日志里没有 loss'), true)
  assert.equal(hasEvidenceRef('实验极其充分'), false)
  assert.equal(hasEvidenceRef(''), false)
})

test('reviewIsolation: 只有 5 个评审/审计角色是 evidence_only', () => {
  for (const roleId of ['peer_reviewer', 'meta_reviewer', 'spec_auditor', 'ref_verifier', 'method_code_auditor']) {
    assert.equal(isEvidenceOnlyRole(roleId), true, `${roleId} 必须是 evidence_only`)
  }
  for (const roleId of ['initial_drafter', 'fullset_coder', 'rebuttal_planner', 'idea_selector']) {
    assert.equal(isEvidenceOnlyRole(roleId), false, `${roleId} 不应是 evidence_only`)
  }
})
