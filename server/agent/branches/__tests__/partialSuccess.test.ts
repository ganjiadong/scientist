/**
 * R8 · 部分成功与分支记账（规格 §3.8 / §3.9 / §5.1 `partialSuccess.test.ts`）
 *
 * 1. 单个分支失败**不**杀死 run：只淘汰该作用域；
 * 2. 全部分支失败 → `no_improvement`，`finished_reason` 列出每个分支原因；
 * 3. 每分支独立记账（steps 按 `scope_key` 汇总；attempt 的 `usage_json` 兜底）；
 * 4. `idea_selector` 的成本输入带每 idea 的 `cost_usd` 与“同等增益选便宜者”规则。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { arbitrateBranchOutcomes } from '../isolation'
import { branchBudgetShare, branchUsageOf, renderBranchCosts } from '../ledger'

test('partialSuccess: 单分支失败只淘汰该作用域，run 继续', () => {
  const verdict = arbitrateBranchOutcomes([
    { scope_id: 'idea_1', status: 'succeeded' },
    { scope_id: 'idea_2', status: 'failed', reason: 'fullset_coder 连续失败 3 次' },
  ])
  assert.equal(verdict.status, 'continue')
  assert.equal(verdict.finished_reason, null)
  assert.deepEqual(verdict.eliminated, ['idea_2'])
})

test('partialSuccess: 全部分支失败 → no_improvement 并列出每个原因', () => {
  const verdict = arbitrateBranchOutcomes([
    { scope_id: 'idea_1', status: 'failed', reason: 'OOM' },
    { scope_id: 'idea_2', status: 'eliminated', reason: 'review 判 Bad' },
    { scope_id: 'idea_3', status: 'waiting_gpu', reason: 'GPU 租约超时' },
  ])
  assert.equal(verdict.status, 'no_improvement')
  assert.ok(verdict.finished_reason?.includes('所有分支均未成功'))
  assert.ok(verdict.finished_reason?.includes('idea_1: failed（OOM）'))
  assert.ok(verdict.finished_reason?.includes('idea_3: waiting_gpu'))
  assert.deepEqual(verdict.eliminated, ['idea_1', 'idea_2', 'idea_3'])
})

test('branchLedger: 每分支独立记账（cost / tokens / steps / attempts）', () => {
  const usage = branchUsageOf({
    steps: [
      { scope_key: 'idea_1', role_id: 'subset_coder', cost_usd: 0.2, prompt_tokens: 1000, completion_tokens: 200 },
      { scope_key: 'idea_1', role_id: 'subset_critic', cost_usd: 0.05, prompt_tokens: 500, completion_tokens: 100 },
      { scope_key: 'idea_2', role_id: 'subset_coder', cost_usd: 0.7, prompt_tokens: 3000, completion_tokens: 400 },
      { scope_key: '__run__', role_id: 'baseline_coder', cost_usd: 0.3, prompt_tokens: 900, completion_tokens: 100 },
    ],
    attempts: [
      { scope_key: 'idea_1', node_id: 'subset_coder', status: 'succeeded' },
      { scope_key: 'idea_1', node_id: 'subset_critic', status: 'failed', usage_json: '{"cost_usd":9}' },
      { scope_key: 'idea_2', node_id: 'subset_coder', status: 'succeeded' },
      { scope_key: 'idea_4', node_id: 'subset_coder', status: 'interrupted', usage_json: '{"cost_usd":0.11,"input_tokens":30,"output_tokens":10}' },
    ],
    scope_status: { idea_1: 'good', idea_2: 'eliminated', idea_4: 'coding' },
  })
  const byId = new Map(usage.map((item) => [item.scope_id, item]))
  assert.equal(byId.get('idea_1')?.cost_usd, 0.25)
  assert.equal(byId.get('idea_1')?.tokens, 1800)
  assert.equal(byId.get('idea_1')?.steps, 2)
  assert.equal(byId.get('idea_1')?.attempts, 2)
  assert.equal(byId.get('idea_1')?.status, 'good')
  assert.deepEqual(byId.get('idea_1')?.roles, ['subset_coder', 'subset_critic'])
  // 没有 step 行的分支用 attempt.usage_json 兜底
  assert.equal(byId.get('idea_4')?.cost_usd, 0.11)
  assert.equal(byId.get('idea_4')?.steps, 0)
  assert.equal(byId.get('__run__')?.cost_usd, 0.3)
})

test('branchLedger: idea_selector 的成本输入含每 idea cost_usd 与“选便宜者”规则', () => {
  const usage = branchUsageOf({
    steps: [
      { scope_key: 'idea_1', cost_usd: 1.2 },
      { scope_key: 'idea_2', cost_usd: 0.4 },
    ],
    attempts: [],
    scope_status: { idea_1: 'good', idea_2: 'good' },
  })
  const text = renderBranchCosts(usage)
  assert.ok(text.includes('- idea_1：cost_usd=$1.2'))
  assert.ok(text.includes('- idea_2：cost_usd=$0.4'))
  assert.ok(text.includes('成本极差'))
  assert.ok(text.includes('增益相同时选成本更低者'))
})

test('branchLedger: 分支预算 = 剩余预算 / 分支数', () => {
  assert.equal(branchBudgetShare(4, 2), 2)
  assert.equal(branchBudgetShare(3, 2), 1.5)
  assert.equal(branchBudgetShare(5, 0), 5)
  assert.equal(branchBudgetShare(null, 3), null)
})
