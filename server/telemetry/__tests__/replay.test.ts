/**
 * R7（§3.7 / §3.3 / §5.1）· 回放：
 * - `replay(upto=last)` 与当前投影逐字段相等
 * - `replay/diff` 能定位到具体变更字段
 * - 旧 run（无事件流）走 synthetic（读 `state_json`，**不写库**）
 * - `PAPER_FACTORY_STATE_SOURCE` 的两种读路径（json 原样 / events 投影覆盖）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PaperFactoryDb } from '../../db'
import { ScientistStore } from '../../store'
import { PipelineEventStore } from '../events'

function probeWith(
  db: PaperFactoryDb,
  events: PipelineEventStore,
  run: Record<string, unknown> | null,
  stateSource: 'json' | 'events' = 'json',
): Record<string, unknown> {
  const probe = Object.create(ScientistStore.prototype) as Record<string, unknown>
  probe.db = db
  probe.events = events
  probe.stateSource = stateSource
  probe.pipelines = {
    get: () => run,
    listAll: () => (run ? [run] : []),
    serializeOne: () => (run ? { ...run, steps: [] } : null),
  }
  return probe
}

function seedEvents(store: PipelineEventStore): void {
  store.append({
    pipeline_id: 'pipe_r',
    type: 'pipeline_created',
    created_at: '2024-01-01T00:00:00.000Z',
    payload: { status: 'running', stage_status: { '1': 'running' } },
  })
  store.append({
    pipeline_id: 'pipe_r',
    type: 'scope_opened',
    created_at: '2024-01-01T00:00:01.000Z',
    payload: { idea_id: 'idea_a', title: 'A', status: 'seed' },
  })
  store.append({
    pipeline_id: 'pipe_r',
    type: 'node_ready',
    node_id: 'limitation_extractor',
    scope_key: '__run__',
    created_at: '2024-01-01T00:00:02.000Z',
    payload: { node_id: 'limitation_extractor', scope_key: '__run__' },
  })
  store.append({
    pipeline_id: 'pipe_r',
    type: 'attempt_started',
    attempt_id: 'att_1',
    node_id: 'limitation_extractor',
    scope_key: '__run__',
    created_at: '2024-01-01T00:00:03.000Z',
    payload: {
      attempt_id: 'att_1',
      node_id: 'limitation_extractor',
      scope_key: '__run__',
      attempt_no: 1,
    },
  })
  store.append({
    pipeline_id: 'pipe_r',
    type: 'gate_evaluated',
    attempt_id: 'att_1',
    node_id: 'limitation_extractor',
    scope_key: '__run__',
    created_at: '2024-01-01T00:00:04.000Z',
    payload: {
      node_id: 'limitation_extractor',
      scope_key: '__run__',
      transition_kind: 'goto',
      transition: { kind: 'goto', nodes: ['limitation_verifier'], reason: 'g' },
    },
  })
  store.append({
    pipeline_id: 'pipe_r',
    type: 'attempt_finished',
    attempt_id: 'att_1',
    node_id: 'limitation_extractor',
    scope_key: '__run__',
    created_at: '2024-01-01T00:00:05.000Z',
    payload: {
      step_id: 'step_1',
      step_snapshot: { step_id: 'step_1', role_id: 'limitation_extractor', verdict: 'Good' },
    },
  })
}

test('replay: replay(upto=last) 与当前投影逐字段相等', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-replay-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    const events = new PipelineEventStore(db)
    seedEvents(events)
    const probe = probeWith(db, events, { id: 'pipe_r', status: 'paused', state: {} })
    const replay = (probe.replayPipeline as (runId: string, upto?: number) => Record<string, unknown>)(
      'pipe_r',
      0,
    )
    const maxSeq = replay.max_seq as number
    assert.equal(replay.synthetic, false)
    assert.equal(replay.upto_seq, maxSeq)

    // 全量重放 === 分页回放到最后一条（逐字段）
    const full = replay.state as Record<string, unknown>
    const viaSeq = (probe.replayPipeline as (a: string, b?: number) => Record<string, unknown>)(
      'pipe_r',
      maxSeq,
    ).state as Record<string, unknown>
    assert.deepEqual(viaSeq, full)

    assert.deepEqual(full.node_status, {
      'limitation_extractor::__run__': 'completed',
      'limitation_verifier::__run__': 'pending',
    })
    assert.deepEqual(full.readiness ?? full.pending_queue, ['limitation_verifier::__run__'])
    assert.deepEqual(replay.readiness, ['limitation_verifier::__run__'])
    assert.equal((replay.steps as unknown[]).length, 1)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('replay: replay/diff 能定位到具体变更字段', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-replay-diff-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    const events = new PipelineEventStore(db)
    seedEvents(events)
    const probe = probeWith(db, events, { id: 'pipe_r', status: 'paused', state: {} })
    const diff = (probe.replayDiff as (a: string, b: number, c: number) => {
      changes: Array<{ path: string; from: unknown; to: unknown }>
    })('pipe_r', 3, 5)
    const paths = diff.changes.map((item) => item.path)
    assert.ok(paths.includes('node_status.limitation_extractor::__run__'), JSON.stringify(paths))
    const moved = diff.changes.find(
      (item) => item.path === 'node_status.limitation_extractor::__run__',
    )
    assert.equal(moved?.from, 'pending')
    assert.equal(moved?.to, 'completed')
    // 中点回放：seq=4 时节点处于 running
    const mid = (probe.replayPipeline as (x: string, y?: number) => Record<string, unknown>)('pipe_r', 4)
    assert.equal(
      (mid.state as { node_status: Record<string, string> }).node_status['limitation_extractor::__run__'],
      'running',
    )
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('replay: 旧 run（无事件流）走 synthetic，且不写库', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-replay-synth-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    const events = new PipelineEventStore(db)
    const run = {
      id: 'pipe_legacy',
      status: 'paused',
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-02T00:00:00.000Z',
      workflow_version: 1,
      state: { loops: {}, stage_status: {}, idea_scopes: [] },
      steps: [],
    }
    const probe = probeWith(db, events, run)
    const before = db.countPipelineEvents()
    const replay = (probe.replayPipeline as (a: string, b?: number) => Record<string, unknown>)(
      'pipe_legacy',
      0,
    )
    assert.equal(replay.synthetic, true)
    assert.ok((replay.state as { pending_queue: string[] }).pending_queue.length >= 0)
    const timeline = (probe.listPipelineTimeline as (a: string, b?: number, c?: number) => {
      items: Array<{ synthetic?: boolean }>
      synthetic: boolean
    })('pipe_legacy', 0, 10)
    assert.equal(timeline.synthetic, true)
    assert.ok(timeline.items.every((item) => item.synthetic === true))
    assert.equal(db.countPipelineEvents(), before, '合成事件不许写库')
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('replay: PAPER_FACTORY_STATE_SOURCE 两种读路径（json 原样 / events 投影覆盖）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-state-source-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    const events = new PipelineEventStore(db)
    seedEvents(events)

    const baseState = {
      status: 'paused',
      node_status: { 'limitation_extractor::__run__': 'pending' },
      loops: {},
      stage_status: {},
      total_agent_calls: 42,
    }
    const makeRun = () => ({ id: 'pipe_r', status: 'paused', state: { ...baseState } })

    // json（默认）：state_json 原样，投影不参与
    const jsonRun = makeRun()
    const jsonProbe = probeWith(db, events, jsonRun, 'json')
    ;(jsonProbe.applyStateSourceToRuns as () => void)()
    assert.deepEqual(jsonRun.state.node_status, { 'limitation_extractor::__run__': 'pending' })
    assert.equal(jsonRun.state.total_agent_calls, 42)

    // events：事件派生字段被投影覆盖（其余字段保持 state_json 基线）
    const evRun = makeRun()
    const evProbe = probeWith(db, events, evRun, 'events')
    ;(evProbe.applyStateSourceToRuns as () => void)()
    assert.equal(evRun.state.node_status['limitation_extractor::__run__'], 'completed')
    assert.equal(evRun.state.total_agent_calls, 42, '非事件字段仍来自 state_json')
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})