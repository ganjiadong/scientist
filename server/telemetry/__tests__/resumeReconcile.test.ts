/**
 * R7（§3.6 / §5.1）· 启动 reconcile 六步：
 * 建一条 `running` attempt + 一条 `running` exec_task 后"重启" →
 * 分别变 `interrupted` / `orphaned`；`running` run → `paused`（reason=服务重启中断）；
 * 过期审批 → denied；**并断言没有发生任何自动续跑**。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PaperFactoryDb } from '../../db'
import { PipelineEventStore } from '../events'
import {
  RESTART_PAUSE_REASON,
  reconcileInterruptedAttempts,
  runStartupReconcile,
} from '../reconcile'

function setup(): { db: PaperFactoryDb; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-reconcile-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  // 单测只验证 reconcile 行为；projects / pipelines 行由 store 负责，这里关掉外键
  db.db.exec('PRAGMA foreign_keys = OFF')
  return { db, dir }
}

function insertPipelineRow(db: PaperFactoryDb, id: string, status: string): void {
  db.db
    .prepare(
      `INSERT INTO pipelines
         (id, project_id, title, problem_statement, status, execution_mode, current_stage,
          workspace_path, created_at, updated_at, budget_json, stub_script_json, overrides_json,
          prompt_overrides_json, state_json, stage_entered_json, pending_queue_json)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      'proj_1',
      't',
      'p',
      status,
      'auto',
      1,
      'C:/tmp/ws',
      '2024-01-01T00:00:00.000Z',
      '2024-01-01T00:00:00.000Z',
      '{}',
      '{}',
      '{}',
      '{}',
      '{}',
      '{}',
      '[]',
    )
}

function insertRunningTask(db: PaperFactoryDb, id: string): void {
  db.db
    .prepare(
      `INSERT INTO exec_tasks
         (id, session_id, project_id, command, cwd, status, log_file_path, created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      'sess_1',
      'proj_1',
      'python train.py',
      '/workspace',
      'running',
      'C:/tmp/ws/train.log',
      '2024-01-01T00:00:00.000Z',
    )
}

function insertApproval(db: PaperFactoryDb, id: string, expiresAt: string): void {
  db.db
    .prepare(
      `INSERT INTO approvals
         (approval_id, pipeline_id, node_id, step_id, tool_call_id, kind, payload_json,
          justification, created_at, expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      'pipe_1',
      'subset_coder',
      null,
      'call_1',
      'exec',
      '{}',
      '需要人审',
      '2024-01-01T00:00:00.000Z',
      expiresAt,
    )
}

test('resumeReconcile: running attempt → interrupted，running exec_task → orphaned（并 kill）', async () => {
  const { db, dir } = setup()
  try {
    const events = new PipelineEventStore(db, { now: () => '2024-02-01T00:00:00.000Z' })
    insertPipelineRow(db, 'pipe_1', 'running')
    db.beginPipelineAttempt({
      attempt_id: 'att_1',
      pipeline_id: 'pipe_1',
      node_id: 'ablation_coder',
      scope_key: 'idea_a',
      attempt_no: 1,
      status: 'running',
      started_at: '2024-01-01T00:00:00.000Z',
    })
    insertRunningTask(db, 'task_1')
    insertApproval(db, 'ap_expired', '2024-01-15T00:00:00.000Z')
    insertApproval(db, 'ap_alive', '2999-01-01T00:00:00.000Z')

    const killed: string[] = []
    const report = await runStartupReconcile({
      db,
      events,
      now: () => '2024-02-01T00:00:00.000Z',
      killOrphanTask: (task) => {
        killed.push(task.id)
      },
    })

    // 第 2 步
    assert.equal(report.interrupted_attempts, 1)
    assert.equal(report.interrupted_events, 1)
    assert.equal(db.listPipelineAttempts('pipe_1')[0]?.status, 'interrupted')

    // 第 4 步
    assert.equal(report.orphaned_tasks, 1)
    assert.deepEqual(killed, ['task_1'])
    const task = db.db.prepare('SELECT status FROM exec_tasks WHERE id = ?').get('task_1') as {
      status?: string
    }
    assert.equal(task.status, 'orphaned')

    // 第 5 步
    assert.equal(report.paused_runs, 1)
    const pipe = db.db.prepare('SELECT status FROM pipelines WHERE id = ?').get('pipe_1') as {
      status?: string
    }
    assert.equal(pipe.status, 'paused')

    // 第 6 步
    assert.equal(report.expired_approvals, 1)
    const expired = db.db
      .prepare('SELECT decision, decided_by FROM approvals WHERE approval_id = ?')
      .get('ap_expired') as { decision?: string; decided_by?: string }
    assert.equal(expired.decision, 'deny')
    assert.equal(expired.decided_by, 'timeout')
    const alive = db.db
      .prepare('SELECT decision FROM approvals WHERE approval_id = ?')
      .get('ap_alive') as { decision?: string | null }
    assert.equal(alive.decision, null, '未过期的审批不许动')

    // 事件：attempt_interrupted + pipeline_paused（reason=服务重启中断）
    const stream = events.listAll('pipe_1')
    const types = stream.map((event) => String(event.type))
    assert.ok(types.includes('attempt_interrupted'))
    assert.ok(types.includes('pipeline_paused'))
    const paused = stream.find((event) => event.type === 'pipeline_paused')!
    assert.equal((paused.payload as { reason?: string }).reason, RESTART_PAUSE_REASON)
    const interrupted = stream.find((event) => event.type === 'attempt_interrupted')!
    assert.equal(interrupted.attempt_id, 'att_1')
    assert.equal(interrupted.node_id, 'ablation_coder')
    assert.equal((interrupted.payload as { synthetic?: boolean }).synthetic, false, '真实事实不是合成事件')

    // **禁止自动续跑**：不许出现 pipeline_resumed / pipeline_started / attempt_started
    assert.deepEqual(
      types.filter((type) => ['pipeline_resumed', 'pipeline_started', 'attempt_started'].includes(type)),
      [],
      '重启后一切暂停，等用户决定',
    )
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('resumeReconcile: 幂等 —— 连跑两次不产生重复事件、不再改状态', async () => {
  const { db, dir } = setup()
  try {
    const events = new PipelineEventStore(db)
    insertPipelineRow(db, 'pipe_1', 'running')
    db.beginPipelineAttempt({
      attempt_id: 'att_1',
      pipeline_id: 'pipe_1',
      node_id: 'subset_coder',
      scope_key: '__run__',
      attempt_no: 1,
      status: 'running',
      started_at: '2024-01-01T00:00:00.000Z',
    })
    const first = await runStartupReconcile({ db, events })
    const second = await runStartupReconcile({ db, events })
    assert.equal(first.interrupted_attempts, 1)
    assert.equal(second.interrupted_attempts, 0)
    assert.equal(second.paused_runs, 0)
    const pausedEvents = events
      .listAll('pipe_1')
      .filter((event) => String(event.type) === 'pipeline_paused')
    assert.equal(pausedEvents.length, 1, '第二次不许重复写事件')
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('resumeReconcile: 第 2 步可单独调用（store 在 loadFromDb 里同步执行）', () => {
  const { db, dir } = setup()
  try {
    const events = new PipelineEventStore(db)
    db.beginPipelineAttempt({
      attempt_id: 'att_1',
      pipeline_id: 'pipe_1',
      node_id: 'x',
      scope_key: '__run__',
      attempt_no: 1,
      status: 'running',
      started_at: '2024-01-01T00:00:00.000Z',
    })
    const result = reconcileInterruptedAttempts({ db, events })
    assert.equal(result.count, 1)
    assert.equal(result.events, 1)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})