/**
 * R3（§test）· 迁移幂等：同一 db 跑两次初始化不报错、三张表存在；空库 / 已有库都成立。
 * 顺带把 `agent_sessions` / `agent_messages` / `agent_inbox` 的 CRUD 走一遍（含 seq 分配与分页）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PaperFactoryDb } from '../../../db'
import { AgentSessionRegistry } from '../registry'

function tableNames(db: PaperFactoryDb): string[] {
  const rows = db.db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .all() as Array<{ name?: string }>
  return rows.map((row) => String(row.name ?? ''))
}

function indexNames(db: PaperFactoryDb): string[] {
  const rows = db.db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name`)
    .all() as Array<{ name?: string }>
  return rows.map((row) => String(row.name ?? ''))
}

const AGENT_TABLES = ['agent_sessions', 'agent_messages', 'agent_inbox']

test('dbMigrate: 同一 db 连开两次不报错，agent_* 三张表与索引都在（空库 → 已有库）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-session-migrate-'))
  const dbPath = path.join(dir, 'test.db')
  try {
    // 第 1 次：空库建表
    const first = new PaperFactoryDb(dbPath)
    const tables1 = tableNames(first)
    for (const name of AGENT_TABLES) assert.ok(tables1.includes(name), `缺表 ${name}`)
    const indexes1 = indexNames(first)
    for (const name of ['idx_agent_sessions_pipeline', 'idx_agent_messages_seq', 'idx_agent_inbox_open']) {
      assert.ok(indexes1.includes(name), `缺索引 ${name}`)
    }
    // 写一条会话，验证「已有库」上的第二次初始化不丢数据
    const registry = new AgentSessionRegistry({ db: first })
    const session = registry.create({
      projectId: 'proj_migrate',
      pipelineId: 'run_migrate',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
    })
    registry.appendMessage(session.id, { role: 'user', content: '第一条' })
    first.close()

    // 第 2 次：已有库再初始化（幂等）
    const second = new PaperFactoryDb(dbPath)
    const tables2 = tableNames(second)
    for (const name of AGENT_TABLES) assert.ok(tables2.includes(name), `第二次初始化缺表 ${name}`)
    assert.deepEqual(tables2.slice().sort(), tables1.slice().sort(), '两次初始化的表集合一致')
    const reloaded = second.loadAgentSession(session.id)
    assert.ok(reloaded, '第二次初始化不能丢已有会话')
    assert.equal(reloaded!.project_id, 'proj_migrate')
    assert.equal(second.countAgentMessages(session.id), 1)
    second.close()

    // 第 3 次：再开一次（迁移必须能反复跑）
    const third = new PaperFactoryDb(dbPath)
    assert.ok(tableNames(third).includes('agent_sessions'))
    third.close()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dbMigrate: agent_sessions / agent_messages / agent_inbox 的 CRUD（seq 连续、分页、收件箱消费）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-session-crud-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  try {
    const registry = new AgentSessionRegistry({ db })
    const a = registry.create({
      projectId: 'proj_crud',
      pipelineId: 'run_crud',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: 'idea_a',
      attemptNo: 1,
      workspacePath: '/workspace',
      containerId: 'sess_container',
    })
    const b = registry.create({
      projectId: 'proj_crud',
      pipelineId: 'run_crud',
      roleId: 'subset_critic',
      stage: 2,
      nodeId: 'subset_critic',
      scopeKey: 'idea_a',
      attemptNo: 2,
    })
    assert.equal(a.status, 'created')
    assert.equal(a.mode, 'attached')
    assert.equal(a.usage.input_tokens, 0)

    // 列表过滤（pipeline / project / status）
    assert.equal(registry.list({ pipelineId: 'run_crud' }).length, 2)
    assert.equal(registry.list({ projectId: 'proj_crud' }).length, 2)
    assert.equal(registry.list({ projectId: 'proj_other' }).length, 0)
    assert.equal(registry.list({ pipelineId: 'run_crud', status: 'idle' }).length, 0)

    // 状态 / 用量 / turn_count
    registry.setStatus(a.id, 'idle')
    assert.equal(registry.load(a.id)?.status, 'idle')
    registry.updateUsage(a.id, { input_tokens: 7, output_tokens: 3, tool_calls: 2, wall_ms: 12 })
    const withUsage = registry.load(a.id)
    assert.equal(withUsage?.usage.input_tokens, 7)
    assert.equal(withUsage?.usage.wall_ms, 12)
    registry.beginTurn(a.id)
    assert.equal(registry.turnCount(a.id), 1)
    assert.equal(registry.load(a.id)?.status, 'running')

    // transcript：seq 连续、分页取最近 N 条、升序返回
    for (let index = 1; index <= 5; index += 1) {
      registry.appendMessage(a.id, { role: index % 2 === 0 ? 'assistant' : 'user', content: `m${index}` })
    }
    const rows = db.listAgentMessages(a.id)
    assert.deepEqual(rows.map((row) => row.seq), [1, 2, 3, 4, 5])
    assert.deepEqual(rows.map((row) => row.content), ['m1', 'm2', 'm3', 'm4', 'm5'])
    const page = db.listAgentMessages(a.id, { limit: 2 })
    assert.deepEqual(page.map((row) => row.content), ['m4', 'm5'], '分页取最近的 limit 条并升序返回')
    const before = db.listAgentMessages(a.id, { beforeSeq: 4, limit: 2 })
    assert.deepEqual(before.map((row) => row.content), ['m2', 'm3'])
    assert.equal(db.countAgentMessages(a.id), 5)
    assert.equal(db.countAgentMessages(a.id, 4), 3)

    // system 消息可落库，但不参与 seed
    registry.appendMessage(a.id, { role: 'system', content: '旧 system' })
    assert.equal(db.countAgentMessages(a.id), 6)
    assert.equal(registry.history(a.id).some((message) => message.role === 'system'), false)
    assert.equal(registry.history(a.id, { limit: 100 }).length, 5)

    // deleteAgentMessagesAfter：回滚 transcript
    assert.equal(db.deleteAgentMessagesAfter(a.id, 3), 3)
    assert.equal(db.countAgentMessages(a.id), 3)

    // 收件箱：入队 → openInputs → 消费
    const input = registry.pushInput(a.id, { kind: 'user_message', text: '把 batch 改成 64' })
    assert.equal(registry.openInputs(a.id).length, 1)
    assert.equal(registry.openInputs(a.id)[0].kind, 'user_message')
    assert.equal(registry.openInputs(b.id).length, 0)
    assert.equal(registry.consumeInputs(a.id, [input.input_id]), 1)
    assert.equal(registry.openInputs(a.id).length, 0)
    assert.equal(registry.consumeInputs(a.id, [input.input_id]), 0, '重复消费是幂等的（已置 consumed_at）')

    // budget / usage JSON 能往返
    db.updateAgentSession({
      ...{
        id: a.id,
        pipeline_id: a.pipeline_id,
        project_id: a.project_id,
        stage: a.stage,
        role_id: a.role_id,
        node_id: a.node_id,
        scope_key: a.scope_key,
        attempt_no: a.attempt_no,
        parent_session_id: null,
        mode: 'attached',
        status: 'idle',
        execution_mode: 'auto',
        runtime_profile: 'strict',
        workspace_path: '/workspace',
        container_id: 'sess_container',
        turn_count: 3,
        created_at: a.created_at,
        updated_at: a.updated_at,
        closed_at: null,
      },
      budget_json: JSON.stringify({ max_tokens: 1000 }),
      usage_json: JSON.stringify({ input_tokens: 1, output_tokens: 2, tool_calls: 3, wall_ms: 4 }),
    })
    const roundTrip = registry.load(a.id)
    assert.deepEqual(roundTrip?.budget, { max_tokens: 1000 })
    assert.equal(roundTrip?.runtime_profile, 'strict')
    assert.equal(roundTrip?.execution_mode, 'auto')
    assert.equal(roundTrip?.turn_count, 3)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
