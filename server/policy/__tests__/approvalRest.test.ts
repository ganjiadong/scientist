/**
 * R6b（§5.1 补）：审批 REST 语义 —— `POST /pipelines/:runId/approvals/:id/decision`
 *
 * 端点本身是薄封装，真正的判定在这里覆盖：
 * 200 + resumed（唤醒策略层 await）/ deny / 超时后 409 / 未知 id 404 / 重启后挂起行结案。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { STRICT_HUMAN } from '../../agent/runtime/policy'
import type { ToolCallRequest } from '../../agent/types'
import { ApprovalStore, decidePersistedApproval, isApprovalChoice } from '../approvals'
import { createToolPolicy } from '../index'

const call = (cmd: string): ToolCallRequest => ({ id: 'c1', name: 'exec_command', arguments: { cmd } })
const ctx = { role: { role_id: 'baseline_coder', group: 'coding' }, cwd: '.' } as never
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

test('approvalRest: allow_once → 200 + resumed，策略层 await 被唤醒继续执行', async () => {
  const approvals = new ApprovalStore({ timeout_ms: 5000 })
  const policy = createToolPolicy({ runtime: STRICT_HUMAN, pipeline_id: 'run_r1', approvals })
  const pendingDecision = policy.check(call('git push origin main'), ctx)
  await tick()
  const [request] = approvals.pending('run_r1')
  assert.ok(request)

  const outcome = approvals.resolveByUser(request.approval_id, 'allow_once')
  assert.equal(outcome.status, 200)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.resumed, true)
  assert.equal((await pendingDecision).decision, 'allow')

  // 同一条审批再点一次 → 409（已决）
  const second = approvals.resolveByUser(request.approval_id, 'allow_once')
  assert.equal(second.status, 409)
  assert.equal(second.ok, false)
  assert.match(second.detail ?? '', /已处理|expired/)
})

test('approvalRest: deny → 工具错误回灌（含「用户拒绝」），不再执行命令', async () => {
  const approvals = new ApprovalStore({ timeout_ms: 5000 })
  const policy = createToolPolicy({ runtime: STRICT_HUMAN, pipeline_id: 'run_r2', approvals })
  const pendingDecision = policy.check(call('git push origin main'), ctx)
  await tick()
  const [request] = approvals.pending('run_r2')
  const outcome = approvals.resolveByUser(request.approval_id, 'deny')
  assert.equal(outcome.status, 200)
  const decision = await pendingDecision
  assert.equal(decision.decision, 'forbidden')
  if (decision.decision === 'forbidden') assert.match(decision.justification, /用户拒绝/)
})

test('approvalRest: 超时自动 deny 之后再决策 → 409', async () => {
  const approvals = new ApprovalStore({ timeout_ms: 20 })
  const policy = createToolPolicy({ runtime: STRICT_HUMAN, pipeline_id: 'run_r3', approvals })
  const decision = await policy.check(call('git push origin main'), ctx)
  assert.equal(decision.decision, 'forbidden')
  const [request] = approvals.list('run_r3')
  const outcome = approvals.resolveByUser(request.approval_id, 'allow_once')
  assert.equal(outcome.status, 409)
})

test('approvalRest: 未知 approvalId → 404', () => {
  const approvals = new ApprovalStore()
  const outcome = approvals.resolveByUser('apr_missing', 'allow_once')
  assert.equal(outcome.status, 404)
  assert.match(outcome.detail ?? '', /不存在/)
})

test('approvalRest: 重启后只剩库里的挂起行 → 可结案；已决 → 409', () => {
  const pendingRow = { decision: null }
  const first = decidePersistedApproval(pendingRow, 'allow_rule')
  assert.equal(first.status, 200)
  assert.equal(first.resumed, false)
  const second = decidePersistedApproval({ decision: 'allow' }, 'allow_once')
  assert.equal(second.status, 409)
  const missing = decidePersistedApproval(null, 'allow_once')
  assert.equal(missing.status, 404)
})

test('approvalRest: 请求体 decision 白名单与 ApprovalChoice 同源', () => {
  for (const choice of ['allow_once', 'allow_for_run', 'allow_rule', 'deny'] as const) {
    assert.equal(isApprovalChoice(choice), true)
  }
  for (const bad of ['approve', 'ALLOW_ONCE', '', null, 1, undefined]) {
    assert.equal(isApprovalChoice(bad), false)
  }
})
