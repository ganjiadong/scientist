/**
 * R5（§3）· 审批归属到会话（`approvals.agent_session_id`）
 *
 * 三组断言：
 * 1. `db.listApprovalsBySession` 按 `agent_session_id` 过滤；旧数据（`NULL`）**只在 run 级**端点出现；
 * 2. 迁移幂等：老库（approvals 表没有该列）→ 启动补列；重复启动不会重复加列、不丢数据；
 * 3. 路由契约：`GET /:id/approvals` 用真实查询，`POST /:id/approvals/:approvalId/decision` 复用 run 级决策。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import express, { type NextFunction, type Request, type Response } from 'express'
import { PaperFactoryDb } from '../db'
import { AGENT_SESSIONS_MOUNT_PATH, createAgentSessionsRouter } from '../routes/agentSessions'
import type {
  SessionApprovalDecision,
  SessionApprovalItem,
  SessionApprovalList,
} from '../agent/session/approvals'
import { makeSessionDb, makeSessionManager } from '../agent/session/__tests__/harness'

const NOW = '2026-01-01T00:00:00.000Z'

function approvalRow(input: {
  approvalId: string
  sessionId?: string | null
  pipelineId?: string
  nodeId?: string
}): Parameters<PaperFactoryDb['insertApproval']>[0] {
  return {
    approval_id: input.approvalId,
    pipeline_id: input.pipelineId ?? 'run_r5',
    agent_session_id: input.sessionId ?? null,
    node_id: input.nodeId ?? 'subset_coder',
    step_id: null,
    tool_call_id: 'call_1',
    kind: 'exec',
    payload_json: JSON.stringify({ cmd: 'rm -rf build' }),
    justification: '需要清理构建目录',
    matched_rule: null,
    signature: null,
    created_at: NOW,
    expires_at: NOW,
  }
}

test('approvalsBySession: 按 agent_session_id 过滤；旧数据（NULL）仍能在 run 级端点查到', () => {
  const temp = makeSessionDb('pf-r5-approvals-')
  try {
    const { db } = temp
    db.insertApproval(approvalRow({ approvalId: 'apr_a', sessionId: 'sess_a' }))
    db.insertApproval(approvalRow({ approvalId: 'apr_b', sessionId: 'sess_b', nodeId: 'subset_critic' }))
    // R5 之前的旧行：没有归属
    db.insertApproval(approvalRow({ approvalId: 'apr_legacy', sessionId: null }))

    const ofA = db.listApprovalsBySession('sess_a').map((row) => row.approval_id)
    const ofB = db.listApprovalsBySession('sess_b').map((row) => row.approval_id)
    assert.deepEqual(ofA, ['apr_a'])
    assert.deepEqual(ofB, ['apr_b'])

    // run 级端点（`listApprovals`）保持原语义：能看到全部，含旧数据
    const ofRun = db.listApprovals('run_r5').map((row) => row.approval_id)
    assert.deepEqual(ofRun.sort(), ['apr_a', 'apr_b', 'apr_legacy'])
    assert.equal(db.getApproval('apr_legacy')?.agent_session_id, null)

    // 未决计数只算本会话
    assert.equal(db.countPendingApprovalsBySession('sess_a'), 1)
    db.resolveApproval('apr_a', 'allow', 'once', 'user', NOW)
    assert.equal(db.countPendingApprovalsBySession('sess_a'), 0)
    assert.equal(db.countPendingApprovalsBySession('sess_b'), 1)
    assert.equal(db.getApproval('apr_a')?.decision, 'allow')
  } finally {
    temp.cleanup()
  }
})

test('approvalsBySession: 迁移幂等（老库无该列 → 补列；重复初始化不重复加列、不丢行）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-r5-approvals-migrate-'))
  const dbPath = path.join(dir, 'legacy.db')
  try {
    // 造一个「R5 之前」的库：approvals 没有 agent_session_id 列，且已有一行旧审批
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE approvals (
        approval_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        node_id TEXT NOT NULL DEFAULT '',
        step_id TEXT,
        tool_call_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        justification TEXT NOT NULL,
        matched_rule TEXT,
        signature TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decision TEXT,
        scope TEXT,
        decided_by TEXT,
        decided_at TEXT
      );
    `)
    legacy
      .prepare(
        `INSERT INTO approvals (approval_id, pipeline_id, node_id, tool_call_id, kind, payload_json, justification, created_at, expires_at)
         VALUES ('apr_old', 'run_old', 'subset_coder', 'call_old', 'exec', '{}', 'legacy row', '2025-01-01T00:00:00.000Z', '2025-01-01T00:30:00.000Z')`,
      )
      .run()
    legacy.close()

    const columnsOf = (db: PaperFactoryDb): string[] =>
      (db.db.prepare(`PRAGMA table_info(approvals)`).all() as Array<{ name?: string }>).map((row) =>
        String(row.name ?? ''),
      )

    // 第 1 次初始化：补列（ALTER TABLE ADD COLUMN，不重建表）
    const first = new PaperFactoryDb(dbPath)
    assert.equal(
      columnsOf(first).filter((name) => name === 'agent_session_id').length,
      1,
      '必须补上且只补一次 agent_session_id 列',
    )
    const old = first.getApproval('apr_old')
    assert.ok(old, '旧行不能丢')
    assert.equal(old!.agent_session_id, null)
    assert.equal(first.listApprovalsBySession('sess_any').length, 0, '旧行不被误归属到任何会话')
    assert.equal(first.listApprovals('run_old').length, 1, '旧行仍能在 run 级端点查到')
    // 新行可写可读
    first.insertApproval(approvalRow({ approvalId: 'apr_new', sessionId: 'sess_new', pipelineId: 'run_old' }))
    assert.deepEqual(
      first.listApprovalsBySession('sess_new').map((row) => row.approval_id),
      ['apr_new'],
    )
    first.close()

    // 第 2、3 次初始化：迁移必须能反复跑
    const second = new PaperFactoryDb(dbPath)
    assert.equal(columnsOf(second).filter((name) => name === 'agent_session_id').length, 1)
    assert.equal(second.listApprovals('run_old').length, 2)
    second.close()
    const third = new PaperFactoryDb(dbPath)
    assert.equal(columnsOf(third).filter((name) => name === 'agent_session_id').length, 1)
    assert.equal(third.listApprovals('run_old').length, 2)
    third.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 路由层：`GET|POST /:id/approvals[...]`
// ---------------------------------------------------------------------------

interface TestApp {
  base: string
  close: () => Promise<void>
}

async function withApp(manager: Parameters<typeof createAgentSessionsRouter>[0]): Promise<TestApp> {
  const app = express()
  app.use(express.json())
  app.use(AGENT_SESSIONS_MOUNT_PATH, createAgentSessionsRouter(manager))
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ detail: String(err) })
  })
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${port}${AGENT_SESSIONS_MOUNT_PATH}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function call(
  app: TestApp,
  p: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${app.base}${p}`, {
    method: init.method ?? 'GET',
    ...(init.body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }
      : {}),
  })
  const body = (await response.json()) as Record<string, unknown>
  return { status: response.status, body }
}

function approvalItem(input: {
  approvalId: string
  sessionId: string
  status?: SessionApprovalItem['status']
}): SessionApprovalItem {
  return {
    approval_id: input.approvalId,
    pipeline_id: 'run_routes',
    agent_session_id: input.sessionId,
    node_id: 'subset_coder',
    step_id: null,
    tool_call_id: 'call_1',
    kind: 'exec',
    payload: { cmd: 'ls' },
    justification: '测试审批',
    matched_rule: null,
    signature: null,
    created_at: NOW,
    expires_at: NOW,
    status: input.status ?? 'pending',
    decision: input.status === 'pending' ? null : 'allow',
    scope: null,
    decided_by: null,
    decided_at: null,
  }
}

test('approvalsBySession: GET /:id/approvals 走真实查询（含 status 过滤），POST decision 复用决策逻辑', async () => {
  const temp = makeSessionDb('pf-r5-approvals-route-')
  const decisions: Array<{ sessionId: string; approvalId: string; choice: string }> = []
  try {
    const pending = approvalItem({ approvalId: 'apr_pending', sessionId: 'placeholder' })
    const decided = approvalItem({
      approvalId: 'apr_decided',
      sessionId: 'placeholder',
      status: 'allowed',
    })
    const port = {
      list: (sessionId: string): SessionApprovalList => ({
        items: [
          { ...pending, agent_session_id: sessionId },
          { ...decided, agent_session_id: sessionId },
        ],
        pending: 1,
      }),
      decide: (input: {
        sessionId: string
        approvalId: string
        choice: string
        note?: string
      }): SessionApprovalDecision => {
        decisions.push({ sessionId: input.sessionId, approvalId: input.approvalId, choice: input.choice })
        return {
          ok: true,
          approval: {
            ...decided,
            approval_id: input.approvalId,
            agent_session_id: input.sessionId,
            decision: input.choice === 'deny' ? 'deny' : 'allow',
          },
          routed_to: 'session',
        }
      },
    }
    const { manager } = makeSessionManager(temp.db, { deps: { approvals: port } })
    const session = await manager.createSession({
      projectId: 'proj_routes',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    const app = await withApp(manager)
    try {
      const all = await call(app, `/${session.id}/approvals`)
      assert.equal(all.status, 200)
      assert.equal(all.body.session_id, session.id)
      assert.equal(all.body.pending, 1)
      assert.equal((all.body.items as SessionApprovalItem[]).length, 2)

      const onlyPending = await call(app, `/${session.id}/approvals?status=pending`)
      assert.equal(onlyPending.status, 200)
      assert.equal((onlyPending.body.items as SessionApprovalItem[]).length, 1)
      assert.equal((onlyPending.body.items as SessionApprovalItem[])[0]?.status, 'pending')

      const badStatus = await call(app, `/${session.id}/approvals?status=whatever`)
      assert.equal(badStatus.status, 422)

      const unknown = await call(app, `/ags_missing/approvals`)
      assert.equal(unknown.status, 404, '未知会话 404（不泄露）')

      const badChoice = await call(app, `/${session.id}/approvals/apr_pending/decision`, {
        method: 'POST',
        body: { choice: 'maybe' },
      })
      assert.equal(badChoice.status, 422)

      const ok = await call(app, `/${session.id}/approvals/apr_pending/decision`, {
        method: 'POST',
        body: { choice: 'allow_once', note: '看着没问题' },
      })
      assert.equal(ok.status, 200)
      assert.equal(ok.body.routed_to, 'session')
      assert.equal(ok.body.session_id, session.id)
      assert.deepEqual(decisions, [
        { sessionId: session.id, approvalId: 'apr_pending', choice: 'allow_once' },
      ])

      // 决策事件进会话事件流
      assert.ok(
        manager
          .recentEvents(session.id)
          .some((frame) => frame.event_type === 'approval_decided'),
        'approval_decided 必须进会话事件总线',
      )
    } finally {
      await app.close()
    }
  } finally {
    temp.cleanup()
  }
})

test('approvalsBySession: 宿主没接线审批端口时 GET 返回空数组（前端契约不破）', async () => {
  const temp = makeSessionDb('pf-r5-approvals-none-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const session = await manager.createSession({
      projectId: 'proj_routes2',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    const app = await withApp(manager)
    try {
      const listed = await call(app, `/${session.id}/approvals`)
      assert.equal(listed.status, 200)
      assert.deepEqual(listed.body.items, [])
      assert.equal(listed.body.pending, 0)

      const decided = await call(app, `/${session.id}/approvals/apr_x/decision`, {
        method: 'POST',
        body: { choice: 'deny' },
      })
      assert.equal(decided.status, 404)
      assert.equal(decided.body.code, 'approvals_unavailable')
    } finally {
      await app.close()
    }
  } finally {
    temp.cleanup()
  }
})
