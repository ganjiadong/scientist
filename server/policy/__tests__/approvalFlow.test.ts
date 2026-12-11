/** R6（§5.1）：审批流（默认 never 不产生挂起；只有 untrusted/on_request 才会挂起） */
import assert from 'node:assert/strict'
import test from 'node:test'
import { STRICT_HUMAN, YOLO } from '../../agent/runtime/policy'
import type { ToolCallRequest } from '../../agent/types'
import { ApprovalStore, requiresHumanApproval } from '../approvals'
import { createToolPolicy } from '../index'

const call = (cmd: string): ToolCallRequest => ({ id: 'c1', name: 'exec_command', arguments: { cmd } })
const ctx = { role: { role_id: 'baseline_coder', group: 'coding' }, cwd: '.' } as never

test('approvalFlow: never 档下 prompt/forbidden 都不产生 awaiting_approval', async () => {
  const approvals = new ApprovalStore()
  const policy = createToolPolicy({ runtime: YOLO, pipeline_id: 'run_1', approvals })
  const forbidden = await policy.check(call('rm -rf /'), ctx)
  assert.equal(forbidden.decision, 'forbidden')
  if (forbidden.decision === 'forbidden') assert.match(forbidden.justification, /回灌/)
  // prompt 规则（git push / curl）在 never 档同样直接拒绝，不挂审批
  const prompted = await policy.check(call('git push origin main'), ctx)
  assert.equal(prompted.decision, 'forbidden')
  assert.equal(approvals.pending().length, 0)
  assert.equal(approvals.list().length, 0)
  assert.equal(requiresHumanApproval('never'), false)
  assert.equal(requiresHumanApproval('on_request'), true)
})

test('approvalFlow: on_request 档 prompt → 挂起 → allow_once 后继续执行', async () => {
  const approvals = new ApprovalStore({ timeout_ms: 5000 })
  const policy = createToolPolicy({ runtime: STRICT_HUMAN, pipeline_id: 'run_2', approvals })
  const pendingPromise = policy.check(call('git push origin main'), ctx)
  // 等一轮 microtask，让策略层把审批请求登记进来
  await new Promise((resolve) => setTimeout(resolve, 10))
  const pending = approvals.pending('run_2')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].kind, 'exec')
  assert.match(pending[0].justification, /git 出网|确认/)
  assert.ok(approvals.approve(pending[0].approval_id, 'allow_once'))
  const decision = await pendingPromise
  assert.equal(decision.decision, 'allow')
})

test('approvalFlow: 超时（30 分钟默认值可注入）→ 自动 deny 并回灌', async () => {
  const approvals = new ApprovalStore({ timeout_ms: 20 })
  const policy = createToolPolicy({ runtime: STRICT_HUMAN, pipeline_id: 'run_3', approvals })
  const decision = await policy.check(call('git push origin main'), ctx)
  assert.equal(decision.decision, 'forbidden')
  if (decision.decision === 'forbidden') assert.match(decision.justification, /超时/)
  assert.equal(approvals.pending('run_3').length, 0)
})

test('approvalFlow: allow_rule 后同规则不再询问', async () => {
  const approvals = new ApprovalStore({ timeout_ms: 5000 })
  const policy = createToolPolicy({ runtime: STRICT_HUMAN, pipeline_id: 'run_4', approvals })
  const first = policy.check(call('git push origin main'), ctx)
  await new Promise((resolve) => setTimeout(resolve, 10))
  const pending = approvals.pending('run_4')
  assert.equal(pending.length, 1)
  assert.equal(pending[0].matched_rule, 'git_network')
  approvals.approve(pending[0].approval_id, 'allow_rule')
  assert.equal((await first).decision, 'allow')

  // 同规则（不同参数）的第二次调用：直接放行，不产生新的 pending
  const second = await policy.check(call('git push upstream dev'), ctx)
  assert.equal(second.decision, 'allow')
  assert.equal(approvals.pending('run_4').length, 0)
})

test('approvalFlow: 审计落库（policy_decisions）记录 allow/prompt/approved', async () => {
  const records: Array<{ decision: string; kind: string; subject: string }> = []
  const approvals = new ApprovalStore({ timeout_ms: 5000 })
  const policy = createToolPolicy({
    runtime: STRICT_HUMAN,
    pipeline_id: 'run_5',
    approvals,
    audit: { record: (entry) => records.push({ decision: entry.decision, kind: entry.kind, subject: entry.subject }) },
  })
  const pendingPromise = policy.check(call('git push origin main'), ctx)
  await new Promise((resolve) => setTimeout(resolve, 10))
  approvals.approve(approvals.pending('run_5')[0].approval_id, 'allow_once')
  await pendingPromise
  assert.ok(records.some((row) => row.decision === 'prompt'))
  assert.ok(records.some((row) => row.decision === 'approved'))
})
