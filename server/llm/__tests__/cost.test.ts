/**
 * R5 · 成本预算（规格 §5.1 `cost.test.ts`）
 *
 * 断言：计价正确（含 cached）；超 `max_cost_usd` → `budget_exhausted` 且当前步骤优雅结束。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { PipelineBudgetConfig } from '../../../frontend/src/api/types'
import {
  budgetStopFor,
  budgetWarnings,
  describeBudgetStop,
  emptyBudgetUsage,
  goalBudgetsFromConfig,
  type BudgetUsage,
} from '../../pipeline/budget'
import { isPricingStale, loadPricingTable, resolvePrice, stepCost, usageCostUsd } from '../pricing'
import { GATE_BUDGET_DEFAULTS } from '../../pipeline/gates'
import { DEFAULT_BUDGET } from '../../pipelineEngine'

const PRICE = { input_per_1m: 3, output_per_1m: 15, cached_input_per_1m: 0.3 }

test('cost: 计价正确（含 cached 折扣）', () => {
  // 1M 输入（其中 400k 命中缓存）+ 100k 输出
  const cost = usageCostUsd(
    { input_tokens: 1_000_000, output_tokens: 100_000, cached_input_tokens: 400_000 },
    PRICE,
  )
  const expected = (600_000 / 1e6) * 3 + (400_000 / 1e6) * 0.3 + (100_000 / 1e6) * 15
  assert.ok(Math.abs(cost - expected) < 1e-6, `cost=${cost} expected=${expected}`)
})

test('cost: 未知模型走 default 并标「估算」；最长前缀优先', () => {
  const table = loadPricingTable()
  const mini = resolvePrice('gpt-4o-mini', table)
  const full = resolvePrice('gpt-4o', table)
  assert.equal(mini.matched, 'gpt-4o-mini', 'gpt-4o-mini 不能误命中 gpt-4o')
  assert.equal(full.matched, 'gpt-4o')
  assert.equal(mini.estimated, false)
  const unknown = resolvePrice('totally-unknown-model-xyz', table)
  assert.equal(unknown.matched, null)
  assert.equal(unknown.estimated, true)
  assert.ok(table.updated_at.length > 0, 'pricing.json 必须带 updated_at')
  assert.equal(isPricingStale(new Date().toISOString()), false)
  assert.equal(isPricingStale('2000-01-01'), true)
})

test('cost: stepCost 输出 pipeline_steps 的四列', () => {
  const cost = stepCost('gpt-4o-mini', {
    input_tokens: 1200,
    output_tokens: 300,
    cached_input_tokens: 200,
  })
  assert.equal(cost.prompt_tokens, 1200)
  assert.equal(cost.completion_tokens, 300)
  assert.equal(cost.cached_tokens, 200)
  assert.ok(cost.cost_usd > 0)
  assert.equal(cost.estimated, false)
})

test('cost: 超 max_cost_usd → 命中预算（run 状态 budget_exhausted 的来源）', () => {
  const budget: PipelineBudgetConfig = { ...GATE_BUDGET_DEFAULTS, max_cost_usd: 0.05 }
  const usage: BudgetUsage = { ...emptyBudgetUsage(), cost_usd: 0.0501, stage: 2 }
  const stop = budgetStopFor(budget, usage)
  assert.ok(stop)
  assert.equal(stop!.key, 'max_cost_usd')
  assert.equal(stop!.limit, 0.05)
  assert.ok(describeBudgetStop(stop!).includes('max_cost_usd'))
  // 未超限 → null；70% 会告警
  assert.equal(budgetStopFor(budget, { ...usage, cost_usd: 0.04 }), null)
  const warnings = budgetWarnings(budget, { ...usage, cost_usd: 0.036 })
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].ratio, 0.7)
})

test('cost: goal 预算 ← max_tokens_total / max_wall_clock_sec（R2B 遗留接线）', () => {
  assert.deepEqual(goalBudgetsFromConfig({ ...DEFAULT_BUDGET }), {
    token_budget: null,
    time_budget_sec: null,
  })
  assert.deepEqual(
    goalBudgetsFromConfig({ ...DEFAULT_BUDGET, max_tokens_total: 500000, max_wall_clock_sec: 3600 }),
    { token_budget: 500000, time_budget_sec: 3600 },
  )
})