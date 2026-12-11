/**
 * R2B · goal 状态机与 acceptance 判定（§4.2 / §6.1）
 *
 * 铁律：**acceptance 只由宿主证据判定**，模型自述（"我完成了"）不构成完成。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  consecutiveFailures,
  createGoalFromRun,
  defaultAcceptance,
  describeCriterion,
  evaluateAcceptance,
  goalRunStatus,
  GoalObjectiveTooLongError,
  isGoalTerminal,
  MAX_GOAL_OBJECTIVE_CHARS,
  settleGoal,
  transitionGoal,
  unmetCriteria,
  validateBlockRequest,
  type GoalEvaluationContext,
  type PipelineGoal,
} from '../goal'

function makeGoal(overrides: Partial<Parameters<typeof createGoalFromRun>[0]> = {}): PipelineGoal {
  return createGoalFromRun({
    pipeline_id: 'pipe_test',
    title: 'DR-BSA 长序列注意力',
    problem_statement: '验证动态路由块稀疏注意力在长序列上的效率与精度',
    ...overrides,
  })
}

function step(role_id: string, verdict: string, step_id = `step_${role_id}`) {
  return { step_id, role_id, verdict, output: {} }
}

test('goalState: objective = title + problem_statement，默认 acceptance 两项', () => {
  const goal = makeGoal()
  assert.equal(goal.status, 'active')
  assert.match(goal.objective, /DR-BSA 长序列注意力/)
  assert.match(goal.objective, /验证动态路由块稀疏注意力/)
  assert.deepEqual(
    goal.acceptance.map((item) => item.kind),
    ['node_succeeded', 'integrity_passed'],
  )
  assert.deepEqual(
    goal.acceptance.map((item) => item.id),
    defaultAcceptance().map((item) => item.id),
  )
  assert.equal(goal.token_budget, null)
  assert.equal(goal.time_budget_sec, null)
  assert.equal(goal.tokens_used, 0)
  assert.equal(isGoalTerminal(goal.status), false)
})

test('goalState: objective 超 4000 字符 → 拒绝创建（不截断）', () => {
  assert.throws(
    () => makeGoal({ problem_statement: 'x'.repeat(MAX_GOAL_OBJECTIVE_CHARS) }),
    (err: unknown) => {
      assert.ok(err instanceof GoalObjectiveTooLongError)
      assert.equal((err as { status?: number }).status, 422)
      assert.match((err as Error).message, /过长/)
      return true
    },
  )
  // 边界内可创建
  const ok = makeGoal({ problem_statement: 'y'.repeat(100) })
  assert.ok(ok.objective.length <= MAX_GOAL_OBJECTIVE_CHARS)
})

test('goalState: acceptance 全满足 → 宿主结算为 complete（active → complete）', () => {
  const goal = makeGoal()
  const ctx: GoalEvaluationContext = {
    steps: [step('method_code_auditor', 'Passed')],
    state: { integrity: { passed: true }, coe_audit: null, best_artifact: null, comparison: null },
  }
  const evaluation = evaluateAcceptance(goal, ctx)
  assert.equal(evaluation.allSatisfied, true)
  assert.equal(evaluation.acceptance[0].satisfied_by, 'step_method_code_auditor')

  const settled = settleGoal(goal, ctx, { tokensUsed: 1234, timeUsedSeconds: 42 })
  assert.equal(settled.goal.status, 'complete')
  assert.equal(settled.changed, true)
  assert.equal(settled.goal.tokens_used, 1234)
  assert.equal(settled.goal.time_used_seconds, 42)
  assert.equal(isGoalTerminal(settled.goal.status), true)
})

test('goalState: 只有模型声明完成、acceptance 未满足 → 保持 active 并给出未满足项', () => {
  const goal = makeGoal()
  // 模型声称完成：既没有 auditor step，也没有 integrity
  const ctx: GoalEvaluationContext = { steps: [step('subset_coder', 'Completed')], state: null }
  const evaluation = evaluateAcceptance(goal, ctx)
  assert.equal(evaluation.allSatisfied, false)
  const settled = settleGoal(goal, ctx)
  assert.equal(settled.goal.status, 'active')
  assert.equal(settled.changed, false)
  assert.deepEqual(
    unmetCriteria(settled.goal).map((item) => item.id),
    ['ac_node_succeeded_0', 'ac_integrity_passed_1'],
  )
  assert.deepEqual(unmetCriteria(settled.goal).map(describeCriterion), [
    'node_succeeded: method_code_auditor',
    'integrity_passed',
  ])
})

test('goalState: node_succeeded 只采信宿主 verdict（Failed 不算达成）', () => {
  const goal = makeGoal()
  const failed = evaluateAcceptance(goal, {
    steps: [step('method_code_auditor', 'Failed')],
    state: { integrity: { passed: true }, coe_audit: null, best_artifact: null, comparison: null },
  })
  assert.equal(failed.acceptance[0].satisfied, false)
  assert.equal(failed.acceptance[1].satisfied, true)
  assert.equal(failed.allSatisfied, false)
})

test('goalState: metric_at_least 只认 metric ledger / 宿主 state，不认模型自述数字', () => {
  const goal = makeGoal()
  goal.acceptance = [
    { id: 'ac_metric', kind: 'metric_at_least', spec: { metric: 'val_score', min: 0.8 }, satisfied: false },
  ]
  // 无证据 → 未满足
  assert.equal(evaluateAcceptance(goal, { steps: [], state: null }).allSatisfied, false)

  // 宿主 state 的 best_artifact（由 exec 结果驱动）
  const fromState = evaluateAcceptance(goal, {
    steps: [],
    state: {
      integrity: null,
      coe_audit: null,
      best_artifact: { primary_metric_value: 0.85 },
      comparison: null,
    },
  })
  assert.equal(fromState.acceptance[0].satisfied, true)
  assert.equal(fromState.acceptance[0].satisfied_by, 'state:best_artifact.primary_metric_value')

  // 阈值不足 → 未满足
  const tooLow = evaluateAcceptance(goal, {
    steps: [],
    state: {
      integrity: null,
      coe_audit: null,
      best_artifact: { primary_metric_value: 0.5 },
      comparison: null,
    },
  })
  assert.equal(tooLow.acceptance[0].satisfied, false)

  // R3 metric ledger 优先
  const fromLedger = evaluateAcceptance(goal, {
    steps: [],
    state: null,
    metrics: [{ metric_id: 'met_1', name: 'val_score', value: 0.91 }],
  })
  assert.equal(fromLedger.acceptance[0].satisfied_by, 'met_1')
})

test('goalState: user_approved 只认宿主记录的批准', () => {
  const goal = makeGoal()
  goal.acceptance = [
    { id: 'ac_approve', kind: 'user_approved', spec: { role: 'subset_coder' }, satisfied: false },
  ]
  assert.equal(evaluateAcceptance(goal, { steps: [], state: null }).allSatisfied, false)
  assert.equal(
    evaluateAcceptance(goal, { steps: [], state: null, approvals: ['subset_coder'] }).allSatisfied,
    true,
  )
  assert.equal(
    evaluateAcceptance(goal, { steps: [], state: null, approvals: ['*'] }).acceptance[0]
      .satisfied_by,
    'approval:*',
  )
})

test('goalState: 状态迁移表（非法迁移抛错；blocked → active 允许）', () => {
  const goal = makeGoal()
  const blocked = transitionGoal(goal, 'blocked', { reason: '缺 GPU' })
  assert.equal(blocked.status, 'blocked')
  assert.equal(goal.status, 'active', '纯函数不能修改入参')

  const resumed = transitionGoal(blocked, 'active', { reason: '用户补充资源' })
  assert.equal(resumed.status, 'active')

  assert.throws(() => transitionGoal(blocked, 'complete'), /非法 goal 状态迁移/)
  const complete = transitionGoal(goal, 'complete')
  assert.throws(() => transitionGoal(complete, 'active'), /非法 goal 状态迁移/)
})

test('goalState: goal 终态 → run 终态映射（§4.2 / §4.6）', () => {
  assert.equal(goalRunStatus('complete'), 'completed')
  assert.equal(goalRunStatus('blocked'), 'blocked')
  assert.equal(goalRunStatus('usage_limited'), 'budget_exhausted')
  assert.equal(goalRunStatus('budget_limited'), 'budget_exhausted')
  assert.equal(goalRunStatus('paused'), 'paused')
  assert.equal(goalRunStatus('active'), 'running')
})

test('goalState: report_blocked 需宿主校验（模型不能单方面宣布阻塞）', () => {
  // 空 reason → 拒绝
  assert.equal(validateBlockRequest({ reason: '', needs: 'GPU' }).accepted, false)
  // 措辞强硬但没有证据 → 拒绝
  const vague = validateBlockRequest({ reason: '我做不完', needs: '需要更多时间' })
  assert.equal(vague.accepted, false)
  assert.match(vague.detail, /未接受阻塞声明/)
  // 同一节点连续失败 ≥ 2 → 接受
  const failures = validateBlockRequest(
    { reason: '测试一直失败', needs: '' },
    { consecutiveFailures: 2 },
  )
  assert.equal(failures.accepted, true)
  // 明确指出缺外部资源 → 接受
  const external = validateBlockRequest({ reason: '无法训练', needs: '需要 GPU 显存 24G' })
  assert.equal(external.accepted, true)
  assert.match(external.detail, /外部资源/)
})

test('goalState: consecutiveFailures 只统计连续的失败 step', () => {
  const steps = [
    step('subset_coder', 'Failed', 's1'),
    step('subset_coder', 'Failed', 's2'),
    step('subset_coder', 'Completed', 's3'),
    step('subset_coder', 'Failed', 's4'),
  ]
  assert.equal(consecutiveFailures(steps, 'subset_coder'), 1)
  assert.equal(consecutiveFailures(steps.slice(0, 2), 'subset_coder'), 2)
  assert.equal(consecutiveFailures(steps, 'fullset_coder'), 0)
})
