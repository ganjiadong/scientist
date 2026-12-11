/**
 * R4 · attempt 与断点续跑（§3.6 / D14 / D15）
 *
 * 模拟「`beginAttempt` 写库后进程被杀」：
 * 1. 启动期 reconcile 把 `running` 改成 `interrupted`（不自动重跑）
 * 2. 重算 `computeReady` 仍给出同一节点（缓存可从 state + spec 重建）
 * 3. `retry` 语义 = 同一 `(node_id, scope_key)` 新建 attempt（`attempt_no = 2`）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentRoleBindingView, PipelineAttemptView } from '../../../frontend/src/api/types'
import { PaperFactoryDb } from '../../db'
import {
  PipelineEngine,
  type PipelineEngineHooks,
  type PipelineRecord,
} from '../../pipelineEngine'
import { computeReady, flowFromRun, nodeKey, pickReady } from '../interpreter'
import { RUN_SCOPE_KEY } from '../workflow'

const BINDING: AgentRoleBindingView = {
  role_id: 'limitation_extractor',
  display_name: '局限提取器',
  stage: 1,
  group: 'ideation',
  llm_profile_name: 'fake-profile',
  model: 'fake-model',
  provider: 'openai',
  has_api_key: true,
  source: 'global_default',
  system_prompt: '你是 Paper Factory 的局限提取 Agent。',
  temperature: 0,
  max_tokens: 4096,
  prompt_overridden: false,
}

function hooks(store: {
  begin?: (attempt: PipelineAttemptView) => void
  commit?: (attempt: PipelineAttemptView) => void
  load?: (runId: string) => PipelineAttemptView[]
}): PipelineEngineHooks {
  return {
    resolveRoleExecution: () => ({
      binding: BINDING,
      llmConfig: null,
      fallbacks: [],
    }),
    onAttemptStarted: (_run, attempt) => store.begin?.(attempt),
    onAttemptCommitted: (_run, attempt) => store.commit?.(attempt),
    ...(store.load ? { loadAttempts: store.load } : {}),
  }
}

function attemptOf(overrides: Partial<PipelineAttemptView> = {}): PipelineAttemptView {
  return {
    attempt_id: 'att_1',
    pipeline_id: 'pipe_x',
    node_id: 'limitation_extractor',
    scope_key: RUN_SCOPE_KEY,
    attempt_no: 1,
    status: 'running',
    started_at: new Date('2024-01-01T00:00:00.000Z').toISOString(),
    finished_at: null,
    tool_call_count: 0,
    ...overrides,
  }
}

test('attemptResume：beginAttempt 先落库 → 崩溃后 reconcile 为 interrupted，节点仍 ready', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-attempt-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  // 单测只验证 attempt 记账；pipelines/projects 行由 store 负责，这里关掉外键
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    const engine = new PipelineEngine(hooks({}))
    const run = engine.create({ project_id: 'proj_1', title: '断点续跑' })
    assert.equal(run.workflow_version, 2, '新建 run 必须是 v2')

    // 首次 computeReady：入口节点
    const flow = flowFromRun(run)
    const ready = pickReady(flow)
    assert.equal(ready?.node_id, 'limitation_extractor')
    assert.equal(ready?.key, nodeKey('limitation_extractor', RUN_SCOPE_KEY))

    // D14：先写库（running），然后「进程被杀」——永远不会有 commit
    db.beginPipelineAttempt(attemptOf({ pipeline_id: run.id }))
    assert.equal(db.listPipelineAttempts(run.id)[0]?.status, 'running')

    // 启动期 reconcile：running → interrupted（不自动重跑）
    const reconciled = db.reconcileRunningAttempts()
    assert.equal(reconciled, 1)
    const afterCrash = db.listPipelineAttempts(run.id)
    assert.equal(afterCrash.length, 1)
    assert.equal(afterCrash[0]?.status, 'interrupted')
    assert.ok(afterCrash[0]?.finished_at)
    assert.match(String(afterCrash[0]?.error ?? ''), /reconcile|未提交/)

    // 重新加载 run：attempt 从库里带回，节点集合不变（v1 记录不会被误升）
    const serialized = engine.serializeOne(run.id)
    assert.ok(serialized)
    const reloadedEngine = new PipelineEngine(
      hooks({ load: (runId) => db.listPipelineAttempts(runId) }),
    )
    reloadedEngine.loadSerialized([serialized!])
    const reloaded = reloadedEngine.get(run.id)!
    assert.equal(reloaded.workflow_version, 2)
    assert.equal(reloaded.attempts.length, 1)
    assert.equal(reloaded.attempts[0]?.status, 'interrupted')

    // computeReady 仍给出同一节点（缓存 = state + spec 重算）
    const reloadedFlow = flowFromRun(reloaded)
    const reloadedReady = computeReady(reloadedFlow)
    assert.deepEqual(
      reloadedReady.map((item) => item.key),
      [nodeKey('limitation_extractor', RUN_SCOPE_KEY)],
    )

    // D15：retry = 同一 (node_id, scope_key) 新建 attempt（attempt_no = 2）
    const nextNo =
      (
        reloadedEngine as unknown as {
          nextAttemptNo: (run: PipelineRecord, nodeId: string, scopeKey: string) => number
        }
      ).nextAttemptNo(reloaded, 'limitation_extractor', RUN_SCOPE_KEY) ?? 1
    assert.equal(nextNo, 2, 'retry 必须新建 attempt_no=2')
    db.beginPipelineAttempt(
      attemptOf({
        attempt_id: 'att_2',
        pipeline_id: run.id,
        attempt_no: nextNo,
      }),
    )
    const all = db.listPipelineAttempts(run.id)
    assert.equal(all.length, 2)
    assert.deepEqual(all.map((item) => item.attempt_no), [1, 2])

    // commitAttempt：同事务写 attempt 完成态 + pipeline_steps + 状态快照
    db.commitPipelineAttempt(
      attemptOf({
        attempt_id: 'att_2',
        pipeline_id: run.id,
        attempt_no: 2,
        status: 'succeeded',
        finished_at: new Date().toISOString(),
      }),
      reloadedEngine.serializeOne(run.id),
    )
    const committed = db.listPipelineAttempts(run.id).find((item) => item.attempt_id === 'att_2')
    assert.equal(committed?.status, 'succeeded')
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('attemptResume：engine 的 onAttemptStarted 钩子把 running 行写进库', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-attempt-hook-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    const engine = new PipelineEngine(
      hooks({
        begin: (attempt) => db.beginPipelineAttempt(attempt),
        commit: (attempt) => db.commitPipelineAttempt(attempt, null),
        load: (runId) => db.listPipelineAttempts(runId),
      }),
    )
    const run = engine.create({ project_id: 'proj_1', title: '钩子落库' })
    // 直接触发钩子（模拟解释器第 4 步；不等真实 LLM）
    const attempt = attemptOf({ attempt_id: 'att_hook', pipeline_id: run.id })
    ;(engine as unknown as { hooks: PipelineEngineHooks }).hooks.onAttemptStarted?.(run, attempt)
    const rows = db.listPipelineAttempts(run.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.status, 'running')
    assert.equal(rows[0]?.node_id, 'limitation_extractor')
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
