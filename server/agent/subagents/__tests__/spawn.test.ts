/**
 * R8 · 受控派生（规格 §5.1 `spawn.test.ts`）
 *
 * 1. 非白名单角色调用 spawn → 拒绝；
 * 2. `budget_overrides` 超父级剩余 50% → 拒绝；
 * 3. 子 Agent 上下文里**不含**父 transcript（只拿 task / inputs / manifest）；
 * 4. 同步语义：spawn 返回结构化摘要，不回传 transcript。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { budgetForRole } from '../../types'
import { parentRemainingOf } from '../budget'
import { buildSubagentSummary, validateSpawnRequest } from '../spawn'
import { SubagentRuntime } from '../runtime'
import { MAX_SPAWN_DEPTH, CHILD_BUDGET_SHARE } from '../registry'

const PARENT_BUDGET = budgetForRole({ role_id: 'ablation_planner', group: 'coding', system_prompt: '', output_schema: {} as never })

const REMAINING = parentRemainingOf(
  PARENT_BUDGET,
  { turns: 8, toolCalls: 20, wallClockMs: 0 },
  10,
)

const baseRequest = {
  role_id: 'ablation_coder',
  scope_id: 'idea_3',
  task: '实现消融变体：去掉路由头的 Top-K 稀疏，其余保持一致',
  inputs: ['artifacts/base/metrics.json', 'workspace/configs/base.yaml'],
  acceptance: [{ kind: 'metric_at_least', spec: { metric: 'val_score', min: 0.83 } }],
}

test('spawn: 非白名单角色（peer_reviewer / fullset_coder）调用 spawn → 拒绝', () => {
  for (const parent of ['peer_reviewer', 'fullset_coder', 'idea_selector']) {
    const verdict = validateSpawnRequest({
      parent_role_id: parent,
      request: baseRequest,
      remaining: REMAINING,
      depth: 2,
      base_budget: PARENT_BUDGET,
    })
    assert.equal(verdict.ok, false, `${parent} 不应能派生`)
    assert.ok(
      verdict.errors.some((error) => error.includes('不可派生')),
      `错误应说明白名单：${verdict.errors.join(' / ')}`,
    )
    assert.equal(verdict.request, null)
  }
})

test('spawn: 白名单角色 + 合格请求 → 通过并带上子预算', () => {
  const verdict = validateSpawnRequest({
    parent_role_id: 'ablation_planner',
    request: baseRequest,
    remaining: REMAINING,
    depth: 2,
    base_budget: PARENT_BUDGET,
  })
  assert.equal(verdict.ok, true, verdict.errors.join(' / '))
  assert.deepEqual(verdict.request?.acceptance, baseRequest.acceptance)
  assert.ok(verdict.budget?.allocated)
  // 父级剩余 turns = 40 - 8 = 32 → 子上限 floor(32 * 0.5) = 16
  assert.equal(verdict.budget?.allocated?.maxTurns, Math.floor(REMAINING.turns * CHILD_BUDGET_SHARE))
})

test('spawn: budget_overrides 超父级剩余 50% → 拒绝（不静默截断）', () => {
  const over = validateSpawnRequest({
    parent_role_id: 'ablation_planner',
    request: { ...baseRequest, budget_overrides: { max_turns: 999 } },
    remaining: REMAINING,
    depth: 2,
    base_budget: PARENT_BUDGET,
  })
  assert.equal(over.ok, false)
  assert.ok(over.errors.some((error) => error.includes('50%')), over.errors.join(' / '))

  const cost = validateSpawnRequest({
    parent_role_id: 'ablation_planner',
    request: { ...baseRequest, budget_overrides: { max_cost_usd: 9 } },
    remaining: REMAINING,
    depth: 2,
    base_budget: PARENT_BUDGET,
  })
  assert.equal(cost.ok, false)
  assert.ok(cost.errors.some((error) => error.includes('max_cost_usd')))
})

test('spawn: acceptance 必填、深度 ≤ 2、scope 不重复', () => {
  const noAcceptance = validateSpawnRequest({
    parent_role_id: 'ablation_planner',
    request: { ...baseRequest, acceptance: undefined },
    remaining: REMAINING,
    depth: 2,
    base_budget: PARENT_BUDGET,
  })
  assert.equal(noAcceptance.ok, false)
  assert.ok(noAcceptance.errors.some((error) => error.includes('acceptance 必填')))

  const tooDeep = validateSpawnRequest({
    parent_role_id: 'ablation_planner',
    request: baseRequest,
    remaining: REMAINING,
    depth: MAX_SPAWN_DEPTH + 1,
    base_budget: PARENT_BUDGET,
  })
  assert.equal(tooDeep.ok, false)
  assert.ok(tooDeep.errors.some((error) => error.includes('嵌套深度')))

  const duplicate = validateSpawnRequest({
    parent_role_id: 'ablation_planner',
    request: baseRequest,
    remaining: REMAINING,
    depth: 2,
    base_budget: PARENT_BUDGET,
    active_scopes: ['idea_3'],
  })
  assert.equal(duplicate.ok, false)
  assert.ok(duplicate.errors.some((error) => error.includes('已有子 Agent')))
})

test('spawn: 子 Agent 上下文不含父 transcript（只拿 task / inputs / 摘要）', async () => {
  let seen = ''
  const runtime = new SubagentRuntime({
    depth: 1,
    validate: () => ({
      ok: true,
      errors: [],
      plan: {
        role_id: 'ablation_coder',
        scope_id: 'idea_3',
        task: baseRequest.task,
        inputs: baseRequest.inputs,
        acceptance: baseRequest.acceptance,
        budget: PARENT_BUDGET,
        depth: 2,
        runtime_profile_name: 'yolo',
      },
    }),
    run: async (plan) => {
      // 子 Agent 能看到的“上下文”只有 plan 本身
      seen = JSON.stringify(plan)
      return {
        verdict: 'Good',
        summary: '消融变体已实现，val_score=0.834（met_x1）',
        metrics: [{ name: 'val_score', value: 0.834, metric_id: 'met_x1' }],
        files_touched: ['workspace/models/sparse_router.py'],
        cost_usd: 0.42,
        steps: 5,
        acceptance_met: true,
      }
    },
  })
  // 父 Agent 的对话（不应被子 Agent 看到）
  const parentTranscript = 'PARENT-SECRET：我上一步把 lr 调到 3e-4，先别告诉评审'
  const result = await runtime.spawn(baseRequest)
  assert.equal(result.ok, true, result.content)
  assert.equal(seen.includes('PARENT-SECRET'), false, '子 Agent 上下文里出现了父 transcript')
  assert.ok(seen.includes(baseRequest.task))
  // 回传的是结构化摘要（含 cost / steps / metrics），不是 transcript
  const summary = (result.data?.summary ?? {}) as Record<string, unknown>
  assert.equal(summary.cost_usd, 0.42)
  assert.equal(summary.steps, 5)
  assert.equal(summary.acceptance_met, true)
  assert.equal(JSON.stringify(summary).includes(parentTranscript), false)
  // list / wait 拿到同一份摘要
  const listed = runtime.list()
  assert.ok(listed.content.includes('idea_3'))
  const waited = await runtime.wait(['idea_3'])
  assert.equal(waited.ok, true)
})

test('spawn: 摘要截断到 240 字符，失败带 error 且 status=failed', () => {
  const summary = buildSubagentSummary({
    subagent_id: 'sub_1',
    role_id: 'ablation_coder',
    scope_id: 'idea_3',
    depth: 2,
    outcome: { summary: 'x'.repeat(500), status: 'failed', error: '训练 NaN' },
  })
  assert.equal(summary.summary.length, 240)
  assert.equal(summary.status, 'failed')
  assert.ok(summary.error?.includes('NaN'))
  assert.equal(summary.acceptance_met, false)
})

test('spawn: runtime 未装校验器 → 明确报错而不是静默放行', async () => {
  const runtime = new SubagentRuntime({ run: async () => ({}) })
  const result = await runtime.spawn(baseRequest)
  assert.equal(result.ok, false)
  assert.ok(result.content.includes('未安装派生校验器'))
})
