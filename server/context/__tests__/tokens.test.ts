/**
 * R5 · token 计量与校准（规格 §5.1 `tokens.test.ts`）
 *
 * 断言：中英混合估算误差 < 35%；校准后误差 < 15%。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CALIBRATION_MAX,
  CALIBRATION_MIN,
  CALIBRATION_WINDOW,
  calibrationRatio,
  calibrationSamples,
  createTokenBudget,
  DEFAULT_CONTEXT_WINDOW,
  estimateTokens,
  estimateTokensWithCalibration,
  recordActualUsage,
  resetCalibration,
  resolveContextWindow,
  usableInputBudget,
} from '../tokens'

const CJK = /[\u3000-\u303f\u3040-\u30ff\u4e00-\u9fff\uff00-\uffef]/g

/**
 * 参考分词器（模拟真实 provider 的口径，与实现不同才有意义）：
 * CJK 1.15 token/字、拉丁 chars/4.2。这是「真值」，用来量误差。
 */
function referenceTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0
  const latin = Math.max(0, text.length - cjk)
  return Math.ceil(cjk * 1.15 + latin / 4.2)
}

const MIXED = [
  '你是 Paper Factory 的子集编码器，需要在基线上实现最小可运行原型。',
  'Run `python workspace/train.py --epochs 3 --seed 42` and check that val_score >= 0.8123.',
  '如果评测没有打印 [PF_METRIC] 标记行，请先补上再重跑；不要猜测数字。',
  'The ablation table must include: baseline, w/o module A, w/o module B, full method.',
  '最终结论必须给出 verdict（Good / Engineer / Bad）与具体证据（metric_id）。',
].join('\n')

test('tokens: 中英混合估算误差 < 35%', () => {
  const estimated = estimateTokens(MIXED)
  const reference = referenceTokens(MIXED)
  const error = Math.abs(estimated - reference) / reference
  assert.ok(error < 0.35, `估算误差过大：estimated=${estimated} reference=${reference} error=${error.toFixed(3)}`)
})

test('tokens: 纯拉丁与纯中文的单调性/合理性', () => {
  const latin = 'a'.repeat(1000)
  const chinese = '中'.repeat(1000)
  assert.ok(estimateTokens(latin) < estimateTokens(chinese))
  assert.ok(estimateTokens(chinese) >= 1000, 'CJK 至少 1 token/字')
  assert.ok(estimateTokens('') > 0, '空文本也有固定开销')
})

test('tokens: 前 5 次真实 usage 校准后误差 < 15%', () => {
  resetCalibration()
  try {
    const reference = referenceTokens(MIXED)
    const estimatedRaw = estimateTokens(MIXED)
    // 模拟 5 次真实调用返回 reference 级别的 usage
    for (let i = 0; i < CALIBRATION_WINDOW; i += 1) {
      recordActualUsage(estimatedRaw, reference)
    }
    assert.equal(calibrationSamples(), CALIBRATION_WINDOW)
    const ratio = calibrationRatio()
    assert.ok(ratio >= CALIBRATION_MIN && ratio <= CALIBRATION_MAX, `校准比值越界：${ratio}`)
    const calibrated = estimateTokensWithCalibration(MIXED)
    const error = Math.abs(calibrated - reference) / reference
    assert.ok(error < 0.15, `校准后误差过大：calibrated=${calibrated} reference=${reference} error=${error.toFixed(3)}`)
  } finally {
    resetCalibration()
  }
})

test('tokens: 校准比值夹在 [0.6, 1.6] 且滑动窗口只保留 5 个样本', () => {
  resetCalibration()
  try {
    recordActualUsage(100, 10000) // 比值 100 → 夹到 1.6
    assert.equal(calibrationRatio(), CALIBRATION_MAX)
    resetCalibration()
    recordActualUsage(10000, 100) // 比值 0.01 → 夹到 0.6
    assert.equal(calibrationRatio(), CALIBRATION_MIN)
    resetCalibration()
    for (let i = 0; i < 10; i += 1) recordActualUsage(100, 150)
    assert.equal(calibrationSamples(), CALIBRATION_WINDOW)
    // 无效样本（0 / NaN）不得污染校准器
    resetCalibration()
    recordActualUsage(0, 100)
    recordActualUsage(100, 0)
    assert.equal(calibrationSamples(), 0)
    assert.equal(calibrationRatio(), 1)
  } finally {
    resetCalibration()
  }
})

test('tokens: TokenBudget 阈值来自窗口而非写死', () => {
  const budget = createTokenBudget({ window: 16000, reserve_output: 4000, env: {} })
  assert.equal(budget.window, 16000)
  assert.equal(budget.reserve_output, 4000)
  assert.equal(budget.compact_threshold, Math.floor(usableInputBudget(16000, 4000) * 0.75))
  assert.equal(budget.hard_limit, Math.floor(usableInputBudget(16000, 4000) * 0.92))
  // 环境变量可改默认窗口；未配置则 128000
  assert.equal(resolveContextWindow({}, null), DEFAULT_CONTEXT_WINDOW)
  assert.equal(resolveContextWindow({ PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW: '32000' }, null), 32000)
  assert.equal(createTokenBudget({ env: { PAPER_FACTORY_COMPACT_THRESHOLD: '0.5' } }).compact_threshold, Math.floor(128000 * 0.5))
})