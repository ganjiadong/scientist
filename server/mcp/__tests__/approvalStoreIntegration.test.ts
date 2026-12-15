/**
 * Phase 7 · `pf_request_approval` ↔ 真实 `ApprovalStore` ↔ `ScientistStore` 的集成回归
 *
 * 为什么必须用**真实** store：Phase 6 的单测用的是内存假 store，掩盖了三条生产 Bug：
 * 1. Standalone 会话没有 `pipeline_id` → `decideSessionApproval()` 直接 404（审批永远点不动）；
 * 2. 归属只按 `(pipeline_id, node_id)` 反查 → `agent_session_id` 为 `NULL`，
 *    `GET /agent-sessions/:id/approvals` 一条都查不出来；
 * 3. `allow_for_run` 缓存键与请求键不是同一个作用域（`run_id` vs 缺失）→ `[A] 本会话放行` 永不生效。
 *
 * 这 4 条用例直接跑 `store.listSessionApprovals()` / `store.decideSessionApproval()`，
 * 也就是 `GET/POST /api/v1/agent-sessions/:id/approvals*` 背后真正的那两个方法。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { ScientistStore } from '../../store'
import { createHostMcpHooks } from '../hostHooks'
import type { McpContext, McpHostHooks, RequestApprovalArgs } from '../server'

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/** Standalone 会话上下文（没有 runId，只有 sessionId —— 这正是出问题的那条路径） */
function standaloneContext(sessionId: string): McpContext {
  return {
    sessionId,
    runId: null,
    stepId: null,
    roleId: 'subset_coder',
    stage: 2,
    workspacePath: null,
    resultPath: null,
    readOnly: true,
  }
}

function shellArgs(overrides: Partial<RequestApprovalArgs> = {}): RequestApprovalArgs {
  return {
    kind: 'shell',
    summary: '在容器里跑全量训练（约 6 小时）',
    detail: null,
    command: 'python train.py --full',
    path: null,
    ...overrides,
  }
}

async function waitFor<T>(probe: () => T | null | undefined, timeoutMs = 2_000): Promise<T> {
  const startedAt = Date.now()
  for (;;) {
    const value = probe()
    if (value) return value
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor 超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface Fixture {
  store: ScientistStore
  hooks: Partial<McpHostHooks>
  dir: string
  cleanup: () => void
}

function makeFixture(options: { approvalTimeoutMs?: number } = {}): Fixture {
  const dir = tempDir('pf-approval-store-')
  const store = new ScientistStore(dir)
  const hooks = createHostMcpHooks(store, {
    shareRoot: path.join(dir, 'share'),
    // 只有 on_request / untrusted 才真的挂起（strict = granular 不挂起）
    approvalPolicy: () => 'on_request',
    ...(options.approvalTimeoutMs !== undefined ? { approvalTimeoutMs: options.approvalTimeoutMs } : {}),
  })
  return {
    store,
    hooks,
    dir,
    cleanup: () => {
      try {
        store.close()
      } catch {
        /* ignore */
      }
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

// ---------------------------------------------------------------------------
// a. Standalone：挂起 → 列表可见 → decideSessionApproval(deny + note) 唤醒
// ---------------------------------------------------------------------------

test('approvalStore 集成：standalone 会话挂起 → 会话审批列表可见 → deny + note 唤醒 CLI', async () => {
  const fx = makeFixture()
  try {
    const sessionId = 'ags_standalone_deny'
    const pending = fx.hooks.requestApproval!(standaloneContext(sessionId), shellArgs())

    // 1) 进程内立刻可见（不依赖 DB 落库时机），且归属到本会话
    const listed = await waitFor(() => {
      const snapshot = fx.store.listSessionApprovals(sessionId)
      return snapshot.items.length > 0 ? snapshot : null
    })
    assert.equal(listed.items.length, 1, '会话审批列表里必须能看到这条 pending')
    assert.equal(listed.pending, 1)
    const approvalId = listed.items[0]!.approval_id
    assert.equal(listed.items[0]!.agent_session_id, sessionId, '必须归属到发起它的会话')
    assert.equal(listed.items[0]!.status, 'pending')
    // 统一作用域键：standalone 用 `session:<id>`（`[A] 本会话放行` 缓存也按它匹配）
    assert.equal(listed.items[0]!.pipeline_id, `session:${sessionId}`)

    // 2) 落库也带上了归属（重启后仍能按会话查）
    const row = fx.store.db.getApproval(approvalId)
    assert.ok(row, 'pending 审批必须已落 approvals 表')
    assert.equal(row!.agent_session_id, sessionId)

    // 3) 前端点 [N] 拒绝并反馈 → 不再 404，且 note 回到等待者
    const decided = fx.store.decideSessionApproval(sessionId, approvalId, 'deny', '请先跑单测')
    assert.equal(decided.ok, true)
    assert.equal(decided.routed_to, 'session')

    const outcome = await pending
    assert.equal(outcome.ok, true, '拒绝是正常结论，不是工具错误')
    assert.equal(outcome.structured?.approved, false)
    assert.equal(outcome.structured?.decision, 'deny')
    assert.equal(outcome.structured?.feedback, '请先跑单测')
    assert.match(outcome.text, /请先跑单测/)

    // 4) 库里结案为 deny
    assert.equal(fx.store.db.getApproval(approvalId)?.decision, 'deny')
    assert.equal(fx.store.listSessionApprovals(sessionId).pending, 0)
  } finally {
    fx.cleanup()
  }
})

// ---------------------------------------------------------------------------
// b. allow_for_run → 同签名第二次秒回（scopeId 一致）
// ---------------------------------------------------------------------------

test('approvalStore 集成：standalone [A] 本会话放行后，同签名第二次调用秒回 session_cache', async () => {
  const fx = makeFixture()
  try {
    const sessionId = 'ags_standalone_reuse'
    const first = fx.hooks.requestApproval!(standaloneContext(sessionId), shellArgs())
    const listed = await waitFor(() => {
      const snapshot = fx.store.listSessionApprovals(sessionId)
      return snapshot.items.length > 0 ? snapshot : null
    })
    const approvalId = listed.items[0]!.approval_id

    // 前端 [A] = allow_for_run
    fx.store.decideSessionApproval(sessionId, approvalId, 'allow_for_run')
    const firstOutcome = await first
    assert.equal(firstOutcome.structured?.decision, 'allow_session')

    // 第二次同签名：必须命中缓存（若没命中的话这里会挂住 → 测试超时）
    const second = await fx.hooks.requestApproval!(standaloneContext(sessionId), shellArgs())
    assert.equal(second.ok, true)
    assert.equal(second.structured?.approved, true)
    assert.equal(second.structured?.bypass, 'session_cache')

    // 别的会话不受影响（作用域隔离）
    const otherSession = fx.hooks.requestApproval!(
      standaloneContext('ags_standalone_other'),
      shellArgs(),
    )
    const otherListed = await waitFor(() => {
      const snapshot = fx.store.listSessionApprovals('ags_standalone_other')
      return snapshot.items.length > 0 ? snapshot : null
    })
    assert.equal(otherListed.items.length, 1, '别会话的同签名操作仍要单独审批')
    fx.store.decideSessionApproval('ags_standalone_other', otherListed.items[0]!.approval_id, 'deny')
    assert.equal((await otherSession).structured?.decision, 'deny')
  } finally {
    fx.cleanup()
  }
})

// ---------------------------------------------------------------------------
// c. 单一超时真相源：超时后迟到点击只能 409
// ---------------------------------------------------------------------------

test('approvalStore 集成：超时自动 deny 后，迟到的 decideSessionApproval 必须 409（不能 200 放行）', async () => {
  const fx = makeFixture({ approvalTimeoutMs: 50 })
  try {
    const sessionId = 'ags_standalone_timeout'
    const startedAt = Date.now()
    const outcome = await fx.hooks.requestApproval!(standaloneContext(sessionId), shellArgs())
    const elapsed = Date.now() - startedAt

    assert.equal(outcome.structured?.approved, false)
    assert.equal(outcome.structured?.decision, 'deny')
    assert.match(String(outcome.structured?.feedback), /超时/)
    assert.ok(elapsed >= 40, `应按 approvalTimeoutMs 超时（实际 ${elapsed}ms）`)

    const approvalId = String(outcome.structured?.approval_id ?? '')
    assert.ok(approvalId, '超时结论里必须带 approval_id')

    // 超时已经原子收口：等待者清空 + 落库 timeout → 再点只能 409
    assert.equal(fx.store.db.getApproval(approvalId)?.decision, 'deny')
    assert.equal(fx.store.listSessionApprovals(sessionId).pending, 0)
    assert.throws(
      () => fx.store.decideSessionApproval(sessionId, approvalId, 'allow_once'),
      (err: unknown) => (err as { status?: number }).status === 409,
      '超时后的迟到点击必须 409',
    )
  } finally {
    fx.cleanup()
  }
})

// ---------------------------------------------------------------------------
// d. 跨会话越权隔离
// ---------------------------------------------------------------------------

test('approvalStore 集成：别的会话点这条审批必须 404（越权防护）', async () => {
  const fx = makeFixture()
  try {
    const sessionId = 'ags_owner'
    const pending = fx.hooks.requestApproval!(standaloneContext(sessionId), shellArgs())
    const listed = await waitFor(() => {
      const snapshot = fx.store.listSessionApprovals(sessionId)
      return snapshot.items.length > 0 ? snapshot : null
    })
    const approvalId = listed.items[0]!.approval_id

    assert.throws(
      () => fx.store.decideSessionApproval('ags_intruder', approvalId, 'allow_once'),
      (err: unknown) => (err as { status?: number }).status === 404,
      '别人的审批必须 404（不泄露存在性）',
    )
    // 别人的列表里也看不到
    assert.equal(fx.store.listSessionApprovals('ags_intruder').items.length, 0)

    // 真正的归属会话仍然可以处理它
    fx.store.decideSessionApproval(sessionId, approvalId, 'allow_once')
    assert.equal((await pending).structured?.decision, 'allow_once')
  } finally {
    fx.cleanup()
  }
})
