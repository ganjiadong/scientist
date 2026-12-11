/**
 * R4 · 预算全量生效（§3.8 / D13）
 *
 * 1. `DEFAULT_BUDGET` 的每个 key 在 `server/pipeline/` 下**至少被引用一次**
 *    （静态字符串扫描；`#region budget-defaults` 默认值块不计入，避免自证）。
 * 2. `GATE_BUDGET_DEFAULTS` 必须与 `pipelineEngine.DEFAULT_BUDGET` 完全一致（防漂移）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DEFAULT_BUDGET } from '../../pipelineEngine'
import { GATE_BUDGET_DEFAULTS } from '../gates'

const PIPELINE_DIR = path.join(process.cwd(), 'server', 'pipeline')

function stripDefaultsRegion(source: string): string {
  const start = source.indexOf('// #region budget-defaults')
  if (start < 0) return source
  const end = source.indexOf('// #endregion', start)
  if (end < 0) return source
  return source.slice(0, start) + source.slice(end + '// #endregion'.length)
}

function pipelineSources(): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = []
  for (const entry of fs.readdirSync(PIPELINE_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (!entry.name.endsWith('.ts')) continue
    if (entry.name.endsWith('.test.ts')) continue
    const full = path.join(PIPELINE_DIR, entry.name)
    out.push({
      file: entry.name,
      text: stripDefaultsRegion(fs.readFileSync(full, 'utf-8')),
    })
  }
  return out
}

test('budgetCoverage: GATE_BUDGET_DEFAULTS 与 DEFAULT_BUDGET 一致', () => {
  assert.deepEqual(GATE_BUDGET_DEFAULTS, DEFAULT_BUDGET)
})

test('budgetCoverage: 每个 budget key 在 server/pipeline/ 下至少一处引用', () => {
  const sources = pipelineSources()
  assert.ok(sources.length > 0, '未扫描到 server/pipeline/ 源码')
  const missing: string[] = []
  for (const key of Object.keys(DEFAULT_BUDGET)) {
    const hit = sources.find((source) => source.text.includes(key))
    if (!hit) missing.push(key)
  }
  assert.deepEqual(missing, [], `以下 budget key 未被任何 pipeline 代码引用：${missing.join(', ')}`)
})

test('budgetCoverage: 引用点覆盖 §3.8 表中的关键字段（逐字段给出使用位置）', () => {
  const sources = pipelineSources()
  const usage: Record<string, string> = {
    max_limitation_rounds: 'limitation_verifier',
    n_seed: 'novelty_checker',
    n_eng: 'subset_critic / fullset_critic / spec_auditor / method_code_auditor',
    n_0: 'subset_coder',
    max_evolve_rounds: 'idea_evolver',
    n_k: 'idea_evolver',
    n_e: 'idea_evolver',
    target_good_ideas: 'idea_evolver',
    h_best: 'idea_selector',
    n_abl: 'ablation_planner',
    review_accept_threshold: 'peer_reviewer',
    n_peer: 'peer_reviewer',
    n_meta: 'meta_reviewer / ref_verifier',
    max_total_agent_calls: 'interpreter 入口',
    // R5（§3.8）：成本 / token / 墙钟闸门
    max_cost_usd: 'pipeline/budget.ts::budgetStopFor（Agent 循环每轮 + 解释器节点开始）',
    max_tokens_per_step: 'pipeline/budget.ts::budgetStopFor',
    max_tokens_total: 'pipeline/budget.ts::goalBudgetsFromConfig → goal.token_budget',
    max_wall_clock_sec: 'pipeline/budget.ts::goalBudgetsFromConfig → goal.time_budget_sec',
  }
  for (const [key, where] of Object.entries(usage)) {
    const files = sources.filter((source) => source.text.includes(key)).map((source) => source.file)
    assert.ok(files.length > 0, `${key}（${where}）没有任何引用`)
  }
  // 14 → 18 个字段（R5 新增 4 个成本/token/墙钟闸门）全部在表里
  assert.equal(Object.keys(usage).length, Object.keys(DEFAULT_BUDGET).length)
})
