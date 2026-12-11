/**
 * R5 · 两级压缩（规格 §5.1 `compact.test.ts`）
 *
 * 断言：压缩后 `verdict` / `metric_id` / `open_issues` 仍存在（结构断言，不比对摘要文本）；
 * 摘要失败 → 降级为预算重置（reset）；超 hard_limit → 直接 reset（不调摘要）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { assembleContext } from '../assemble'
import {
  compactBundle,
  emptyRetention,
  keepLastRounds,
  parseCompactionSummary,
  renderRetentionList,
  type CompactionSummary,
  type RetentionList,
} from '../compact'
import { createTokenBudget } from '../tokens'

const RETENTION: RetentionList = {
  verdicts: [{ step_id: 'step_a', role_id: 'subset_critic', verdict: 'Good' }],
  metrics: [{ metric_id: 'met_ab12cd', name: 'val_score', value: 0.8123 }],
  open_issues: ['ablation baseline 缺少 seed=42 的对照'],
  git_sha: 'deadbeefcafe',
  task_ids: ['task_123'],
}

const SUMMARY: CompactionSummary = {
  decisions: ['subset_critic 判 Good（val_score 提升 0.03）'],
  facts: ['val_score=0.8123', 'workspace/train.py 已改 optimizer'],
  open_issues: ['ablation 还没跑 seed=42 对照'],
  tool_actions: ['python workspace/train.py --epochs 3 → exit=0'],
}

/** 装配时窗口很大（不裁剪），压缩时再给小预算 —— 这样才是「压缩」而不是「装配裁剪」 */
function heavyBundle() {
  const recent = Array.from({ length: 120 }, (_, i) => `第 ${i} 轮：${'讨论内容'.repeat(20)}`).join('\n\n')
  const toolResults = 'T'.repeat(4000)
  return assembleContext({
    system: '平台铁律',
    role_contract: '工具：read_file',
    project_instructions: 'AGENTS：必须 --seed 42',
    run_state: '## StepDigest\n- step_a subset_critic Good',
    references: '',
    recent,
    tool_results: toolResults,
    instruction: '本步任务',
    budget: createTokenBudget({ window: 400000, reserve_output: 0, env: {} }),
  })
}

/** 让 compact_threshold < estimated < hard_limit（必然走摘要压缩） */
function summaryBudget(estimated: number) {
  return createTokenBudget({ window: Math.ceil(estimated / 0.8), reserve_output: 0, env: {} })
}

/** 让 hard_limit < estimated（必然走预算重置） */
function resetBudget(estimated: number) {
  return createTokenBudget({ window: Math.ceil(estimated), reserve_output: 0, env: {} })
}

test('compact: 未超阈值 → mode=none（不花摘要调用）', async () => {
  const bundle = assembleContext({
    system: '平台铁律',
    role_contract: '工具',
    project_instructions: 'AGENTS',
    run_state: '状态',
    instruction: '任务',
    budget: createTokenBudget({ window: 200000, env: {} }),
  })
  let called = 0
  const result = await compactBundle({
    bundle,
    budget: createTokenBudget({ window: 200000, env: {} }),
    retention: RETENTION,
    summarize: async () => {
      called += 1
      return SUMMARY
    },
  })
  assert.equal(result.mode, 'none')
  assert.equal(called, 0)
  assert.equal(result.attempts, 0)
})

test('compact: 摘要压缩后保留清单（verdict / metric_id / open_issues / git_sha / task_id）仍在', async () => {
  const bundle = heavyBundle()
  const result = await compactBundle({
    bundle,
    budget: summaryBudget(bundle.estimated_tokens),
    retention: RETENTION,
    summarize: async () => SUMMARY,
  })
  assert.equal(result.mode, 'summary')
  assert.equal(result.attempts, 1)
  const runState = result.bundle.layers.find((layer) => layer.id === 'run_state')!.content
  assert.ok(runState.includes('Good'), 'verdict 必须保留')
  assert.ok(runState.includes('met_ab12cd'), 'metric_id 必须保留')
  assert.ok(runState.includes('val_score=0.8123'), '指标数值必须保留')
  assert.ok(runState.includes('ablation baseline 缺少 seed=42 的对照'), 'open_issues 必须保留')
  assert.ok(runState.includes('deadbeefcafe'), 'git_sha 必须保留')
  assert.ok(runState.includes('task_123'), 'task_id 必须保留')
  assert.ok(runState.includes('压缩摘要'), '摘要文本也进来（与保留清单互补）')
  assert.ok(result.dropped.length > 0, '压缩必须可审计（DroppedRecord）')
})

test('compact: 摘要失败 1 次重试后直接降级为 reset（不无限重试）', async () => {
  const bundle = heavyBundle()
  const budget = summaryBudget(bundle.estimated_tokens)
  let calls = 0
  const result = await compactBundle({
    bundle,
    budget,
    retention: RETENTION,
    summarize: async () => {
      calls += 1
      throw new Error('summary model 503')
    },
  })
  assert.equal(result.mode, 'reset')
  assert.equal(calls, 2, '首次 + 1 次重试')
  assert.ok(result.error && result.error.includes('降级为预算重置'))
  const runState = result.bundle.layers.find((layer) => layer.id === 'run_state')!.content
  assert.ok(runState.includes('met_ab12cd'), 'reset 后保留清单依然在')
})

test('compact: 超过 hard_limit → 直接预算重置（不调摘要）', async () => {
  const bundle = heavyBundle()
  const budget = resetBudget(bundle.estimated_tokens)
  assert.ok(bundle.estimated_tokens > budget.hard_limit)
  let calls = 0
  const result = await compactBundle({
    bundle,
    budget,
    retention: RETENTION,
    summarize: async () => {
      calls += 1
      return SUMMARY
    },
  })
  assert.equal(result.mode, 'reset')
  assert.equal(calls, 0)
  assert.ok(result.bundle.estimated_tokens <= result.bundle.budget.hard_limit)
})

test('compact: 摘要解析容错 + keepLastRounds + renderRetentionList', () => {
  assert.deepEqual(parseCompactionSummary('no json here'), null)
  const parsed = parseCompactionSummary(
    '```json\n{"decisions":["a"],"facts":["b"],"open_issues":[],"tool_actions":["c"]}\n```',
  )
  assert.deepEqual(parsed, { decisions: ['a'], facts: ['b'], open_issues: [], tool_actions: ['c'] })
    // 2 轮 = 4 条消息（user/assistant 各 2），保留最后 4 段
  assert.equal(keepLastRounds('A\n\nB\n\nC\n\nD\n\nE', 2), 'B\n\nC\n\nD\n\nE')
  assert.equal(keepLastRounds('', 2), '')
  assert.ok(renderRetentionList(emptyRetention()).includes('保留清单'))
})