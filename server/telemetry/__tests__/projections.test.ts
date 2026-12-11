/**
 * R7（§3.3 / §5.1）· 投影等价性（**事件溯源唯一真正重要的不变量**）
 *
 * 断言：`projectRunState(全部事件)` === 增量维护出来的 state（深比较），
 * 且两边的 `computeReady` 完全一致。样本 = 200 组随机操作序列（固定种子，可复现）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { PipelineBudgetConfig, PipelineStateSnapshot } from '../../../frontend/src/api/types'
import {
  applyTransition,
  computeReady,
  emptyFlow,
  nodeKey,
  pickReady,
  syncPendingQueue,
  type InterpreterFlow,
  type ReadyNode,
} from '../../pipeline/interpreter'
import { NODE_ORDER, RUN_SCOPE_KEY, WORKFLOW, type Transition } from '../../pipeline/workflow'
import type { PipelineEventEnvelope, PipelineEventType } from '../events'
import {
  applyProjectionToState,
  diffRecords,
  projectFlow,
  projectLoops,
  projectRunState,
  projectSteps,
  projectToolCalls,
  snapshotFromFlow,
} from '../projections'

const BUDGET: PipelineBudgetConfig = {
  max_limitation_rounds: 0,
  n_seed: 0,
  n_eng: 0,
  n_0: 0,
  max_evolve_rounds: 0,
  n_k: 0,
  n_e: 0,
  target_good_ideas: 0,
  h_best: 0,
  n_abl: 0,
  review_accept_threshold: 0,
  n_peer: 0,
  n_meta: 0,
  max_total_agent_calls: 0,
  max_cost_usd: 0,
  max_tokens_per_step: 0,
  max_tokens_total: 0,
  max_wall_clock_sec: 0,
}

/** mulberry32：确定性伪随机（200 组样本必须可复现） */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const IDEA_IDS = ['idea_a', 'idea_b', 'idea_c']

function pick<T>(rand: () => number, items: T[]): T {
  return items[Math.floor(rand() * items.length) % items.length]!
}

/** 随机转移（覆盖面优先：goto / loop_back / eliminate_scope / end / block_goal） */
function randomTransition(rand: () => number, ready: ReadyNode, scopeKeys: string[]): Transition {
  const roll = rand()
  const successors = WORKFLOW.next[ready.node_id] ?? []
  if (roll < 0.5) {
    const nodes = successors.length > 0 ? [pick(rand, successors)] : [pick(rand, NODE_ORDER)]
    return {
      kind: 'goto',
      nodes,
      reason: 'rand_goto',
      ...(rand() < 0.2 ? { flags: ['low_score'] } : {}),
      ...(rand() < 0.15 ? { chain: true } : {}),
    }
  }
  if (roll < 0.7) {
    return {
      kind: 'loop_back',
      to: pick(rand, NODE_ORDER),
      loop_id: pick(rand, ['refine', 'escape', 'evolve']),
      reason: 'rand_loop',
      ...(rand() < 0.3 ? { resume_chain: [pick(rand, NODE_ORDER)] } : {}),
    }
  }
  if (roll < 0.85 && scopeKeys.length > 0) {
    return { kind: 'eliminate_scope', scope_id: pick(rand, scopeKeys), reason: 'rand_eliminate' }
  }
  if (roll < 0.93) {
    return { kind: 'end', status: 'completed', reason: 'rand_end' }
  }
  return { kind: 'block_goal', reason: 'rand_block', needs: 'user_input' }
}

interface Harness {
  events: PipelineEventEnvelope[]
  flow: InterpreterFlow
  push: (
    type: PipelineEventType,
    payload: Record<string, unknown>,
    ctx?: { attempt_id?: string | null; node_id?: string | null; scope_key?: string | null },
  ) => void
  attempts: number
  toolCalls: number
  seq: number
}

function newHarness(): Harness {
  const flow = emptyFlow(BUDGET)
  flow.nodeStatus[nodeKey(WORKFLOW.entry, RUN_SCOPE_KEY)] = 'pending'
  const events: PipelineEventEnvelope[] = []
  const harness: Harness = {
    events,
    flow,
    attempts: 0,
    toolCalls: 0,
    seq: 0,
    push: (type, payload, ctx = {}) => {
      harness.seq += 1
      events.push({
        event_id: `ev_${harness.seq}`,
        pipeline_id: 'pipe_x',
        seq: harness.seq,
        type,
        schema_version: 1,
        attempt_id: ctx.attempt_id ?? null,
        node_id: ctx.node_id ?? null,
        scope_key: ctx.scope_key ?? null,
        payload,
        created_at: new Date(1_700_000_000_000 + harness.seq * 1000).toISOString(),
      })
    },
  }
  return harness
}

/** 一次「增量」操作：直接改 flow（引擎路径）+ 把事实写成事件 */
function applyOp(h: Harness, rand: () => number, op: 'open_scope' | 'step'): void {
  if (op === 'open_scope') {
    const ideaId = pick(rand, IDEA_IDS)
    if (h.flow.scopes[ideaId]) return
    h.flow.scopes[ideaId] = { idea_id: ideaId, title: `${ideaId} title`, status: 'seed', loops: {} }
    syncPendingQueue(h.flow)
    h.push('scope_opened', { idea_id: ideaId, title: `${ideaId} title`, status: 'seed' }, { scope_key: ideaId })
    return
  }
  syncPendingQueue(h.flow)
  const ready = pickReady(h.flow)
  if (!ready) return
  const attemptId = `att_${h.attempts + 1}`
  h.flow.nodeStatus[ready.key] = 'running'
  h.flow.currentRole = ready.node_id
  h.flow.currentScopeKey = ready.scope_key
  h.attempts += 1
  h.push('node_ready', { node_id: ready.node_id, scope_key: ready.scope_key }, {
    node_id: ready.node_id,
    scope_key: ready.scope_key,
  })
  h.push(
    'attempt_started',
    { attempt_id: attemptId, node_id: ready.node_id, scope_key: ready.scope_key, attempt_no: 1 },
    { attempt_id: attemptId, node_id: ready.node_id, scope_key: ready.scope_key },
  )
  const transition = randomTransition(rand, ready, Object.keys(h.flow.scopes))
  const applied = applyTransition(h.flow, transition, ready)
  h.push(
    'gate_evaluated',
    {
      node_id: ready.node_id,
      scope_key: ready.scope_key,
      transition,
      transition_kind: transition.kind,
      reason: transition.reason,
    },
    { attempt_id: attemptId, node_id: ready.node_id, scope_key: ready.scope_key },
  )
  if (applied.eliminated) {
    h.push('scope_eliminated', { idea_id: applied.eliminated, reason: transition.reason })
  }
}

test('projections: 200 组随机操作序列 —— 从零重放 === 增量维护（含 computeReady）', () => {
  let checked = 0
  for (let sample = 0; sample < 200; sample += 1) {
    const rand = rng(1000 + sample)
    const h = newHarness()
    h.push('pipeline_created', {
      status: 'pending',
      workflow_version: 2,
      stage_status: { ...h.flow.stageStatus },
      loops: {},
      current_scope_key: RUN_SCOPE_KEY,
    })
    const ops = 2 + Math.floor(rand() * 10)
    for (let i = 0; i < ops; i += 1) {
      const roll = rand()
      applyOp(h, rand, roll < 0.25 ? 'open_scope' : 'step')
    }

    const incremental = snapshotFromFlow(h.flow, {
      pipeline_id: 'pipe_x',
      status: 'pending',
      attempt_count: h.attempts,
      tool_call_count: h.toolCalls,
    })
    const replayed = projectRunState(h.events, { status: 'pending' })
    const label = `sample#${sample}`
    assert.deepEqual(replayed, incremental, `${label}: from-zero replay != incremental state`)

    const readyIncremental = computeReady(h.flow).map((item) => item.key)
    const readyReplayed = computeReady(projectFlow(h.events)).map((item) => item.key)
    assert.deepEqual(readyReplayed, readyIncremental, `${label}: computeReady mismatch`)
    assert.deepEqual(replayed.pending_queue, readyIncremental, `${label}: pending_queue != computeReady`)
    checked += 1
  }
  assert.equal(checked, 200)
})

test('projections: 事件必须携带完整转移 —— 丢掉 transition 就被检测出来', () => {
  const rand = rng(7)
  const h = newHarness()
  h.push('pipeline_created', { status: 'pending', stage_status: { ...h.flow.stageStatus }, loops: {} })
  applyOp(h, rand, 'open_scope')
  applyOp(h, rand, 'step')
  applyOp(h, rand, 'step')
  const withTransition = projectRunState(h.events)
  const stripped = h.events.map((event) =>
    event.type === 'gate_evaluated'
      ? { ...event, payload: { ...(event.payload as Record<string, unknown>), transition: undefined } }
      : event,
  )
  const withoutTransition = projectRunState(stripped)
  assert.notDeepEqual(withoutTransition, withTransition, 'removing transition must change state')
})

test('projections: projectSteps / projectToolCalls / projectLoops 从事件重建', () => {
  const events: PipelineEventEnvelope[] = [
    {
      event_id: 'e1',
      pipeline_id: 'pipe_x',
      seq: 1,
      type: 'attempt_finished',
      schema_version: 1,
      attempt_id: 'att_1',
      node_id: 'limitation_extractor',
      scope_key: RUN_SCOPE_KEY,
      payload: {
        step_id: 'step_1',
        step_snapshot: { step_id: 'step_1', role_id: 'limitation_extractor', verdict: 'Good' },
      },
      created_at: '2024-01-01T00:00:00.000Z',
    },
    {
      event_id: 'e2',
      pipeline_id: 'pipe_x',
      seq: 2,
      type: 'tool_call_finished',
      schema_version: 1,
      attempt_id: 'att_1',
      node_id: 'limitation_extractor',
      scope_key: RUN_SCOPE_KEY,
      payload: { call_id: 'c1', name: 'exec_command', ok: false, exit_code: 2, duration_ms: 12 },
      created_at: '2024-01-01T00:00:01.000Z',
    },
    {
      event_id: 'e3',
      pipeline_id: 'pipe_x',
      seq: 3,
      type: 'gate_evaluated',
      schema_version: 1,
      attempt_id: 'att_1',
      node_id: 'limitation_extractor',
      scope_key: RUN_SCOPE_KEY,
      payload: {
        node_id: 'limitation_extractor',
        scope_key: RUN_SCOPE_KEY,
        transition: { kind: 'loop_back', to: 'limitation_extractor', loop_id: 'refine', reason: 'r' },
      },
      created_at: '2024-01-01T00:00:02.000Z',
    },
  ]
  assert.equal(projectSteps(events).length, 1)
  assert.equal(projectSteps(events)[0]?.step_id, 'step_1')
  const calls = projectToolCalls(events)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.ok, false)
  assert.equal(calls[0]?.exit_code, 2)
  assert.equal(projectLoops(events)[`refine::${RUN_SCOPE_KEY}`], 1)
})

test('projections: applyProjectionToState 只覆盖事件派生字段', () => {
  const events: PipelineEventEnvelope[] = [
    {
      event_id: 'e1',
      pipeline_id: 'pipe_x',
      seq: 1,
      type: 'pipeline_created',
      schema_version: 1,
      attempt_id: null,
      node_id: null,
      scope_key: null,
      payload: { status: 'paused', loops: { 'refine::__run__': 2 } },
      created_at: '2024-01-01T00:00:00.000Z',
    },
  ]
  const base = {
    status: 'paused',
    execution_mode: 'auto',
    current_stage: 1,
    current_role: null,
    step_mode: false,
    limitations: null,
    seed_ideas: [],
    good_ideas: [],
    tested_ideas: [],
    eliminated_ideas: [],
    h_best: null,
    best_artifact: null,
    comparison: null,
    peer_reviews: [],
    meta_reviews: [],
    integrity: null,
    coe_audit: null,
    loops: {},
    total_agent_calls: 9,
    stage_status: {},
    finished_reason: 'keep me',
    failed_role_id: null,
    error_message: null,
  }
  const merged = applyProjectionToState(
    { ...base } as unknown as PipelineStateSnapshot,
    projectRunState(events),
  )
  assert.equal(merged.loops['refine::__run__'], 2)
  assert.equal(merged.total_agent_calls, 9)
  assert.equal(merged.finished_reason, 'keep me')
})

test('projections: diffRecords 能定位到具体变更字段', () => {
  const changes = diffRecords(
    { node_status: { 'a::__run__': 'pending' }, loops: {} },
    { node_status: { 'a::__run__': 'completed' }, loops: { 'refine::__run__': 1 } },
  )
  const paths = changes.map((item) => item.path).sort()
  assert.deepEqual(paths, ['loops.refine::__run__', 'node_status.a::__run__'])
})