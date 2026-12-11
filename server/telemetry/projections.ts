/**
 * R7（§3.3）· 事件流 → 投影（**纯函数**，无 IO、无时钟）
 *
 * 唯一真正重要的不变量：
 *   `projectRunState(allEvents) === 增量维护的 state`
 * 由 `projections.test.ts` 用 200 组随机操作序列验证（`computeReady` 也参与比对）。
 *
 * 投影只读事件，**不**读 `state_json`：这样"回放"和"当前状态"才是同一份数据。
 * 旧 run（无事件流）由 `syntheticEventsFromRecord()` 合成事件后走同一套投影。
 */
import type { PipelineStepArtifact, PipelineStateSnapshot } from '../../frontend/src/api/types'
import type { ToolCallRecord } from '../agent/types'
import {
  applyTransition,
  computeReady,
  emptyFlow,
  nodeKey,
  parseNodeKey,
  syncPendingQueue,
  type InterpreterFlow,
  type NodeRuntimeStatus,
} from '../pipeline/interpreter'
import {
  RUN_SCOPE_KEY,
  migrateLegacyLoops,
  WORKFLOW,
  type IdeaScopeState,
  type LoopCounters,
  type PipelineStatusExt,
  type Transition,
} from '../pipeline/workflow'
import type { PipelineEventEnvelope } from './events'

export interface ProjectedRunState {
  pipeline_id: string
  status: string
  current_stage: number
  current_role: string | null
  current_scope_key: string
  /** = `computeReady(flow)` 的 key 列表（canonical 顺序，可随时从零重算） */
  pending_queue: string[]
  node_status: Record<string, NodeRuntimeStatus>
  node_resume: Record<string, string[]>
  loops: LoopCounters
  stage_status: Record<string, string>
  idea_scopes: IdeaScopeState[]
  terminal: { status: PipelineStatusExt; reason: string } | null
  blocked: { reason: string; needs: string } | null
  flags: string[]
  deferred_goto: { nodes: string[]; reason: string; chain?: boolean } | null
  attempt_count: number
  tool_call_count: number
}

function payloadOf(event: PipelineEventEnvelope): Record<string, unknown> {
  const value = event.payload
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

/** 事件里带的转移对象（`gate_evaluated.payload.transition`） */
function transitionOf(payload: Record<string, unknown>): Transition | null {
  const raw = payload.transition
  if (!raw || typeof raw !== 'object') return null
  const kind = str((raw as Record<string, unknown>).kind)
  if (!kind) return null
  return raw as Transition
}

/** 投影出解释器 flow（增量维护侧与从零重放侧共用同一套语义） */
export function projectFlow(
  events: PipelineEventEnvelope[],
  options: { entryNode?: string } = {},
): InterpreterFlow {
  const entry = options.entryNode ?? WORKFLOW.entry
  const flow = emptyFlow({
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
  })
  for (const event of events) {
    const payload = payloadOf(event)
    const type = String(event.type)
    switch (type) {
      case 'scope_opened': {
        const ideaId = str(payload.idea_id, str(event.scope_key))
        if (!ideaId || ideaId === RUN_SCOPE_KEY) break
        const existing = flow.scopes[ideaId]
        flow.scopes[ideaId] = {
          idea_id: ideaId,
          title: str(payload.title, ideaId),
          status: (str(payload.status, existing?.status ?? 'seed') as IdeaScopeState['status']) ?? 'seed',
          ...(existing?.eliminate_reason ? { eliminate_reason: existing.eliminate_reason } : {}),
          loops: existing?.loops ?? {},
        }
        break
      }
      case 'node_ready': {
        const key = nodeKey(str(payload.node_id, str(event.node_id)), str(payload.scope_key, RUN_SCOPE_KEY))
        if (!flow.nodeStatus[key]) flow.nodeStatus[key] = 'pending'
        break
      }
      case 'attempt_started': {
        const nodeId = str(payload.node_id, str(event.node_id))
        const scopeKey = str(payload.scope_key, str(event.scope_key, RUN_SCOPE_KEY))
        if (!nodeId) break
        flow.nodeStatus[nodeKey(nodeId, scopeKey)] = 'running'
        flow.currentRole = nodeId
        flow.currentScopeKey = scopeKey
        break
      }
      case 'attempt_interrupted': {
        const nodeId = str(payload.node_id, str(event.node_id))
        const scopeKey = str(payload.scope_key, str(event.scope_key, RUN_SCOPE_KEY))
        if (!nodeId) break
        const key = nodeKey(nodeId, scopeKey)
        if (flow.nodeStatus[key] === 'running') flow.nodeStatus[key] = 'pending'
        break
      }
      case 'gate_evaluated': {
        const transition = transitionOf(payload)
        if (!transition) break
        const nodeId = str(payload.node_id, str(event.node_id))
        const scopeKey = str(payload.scope_key, str(event.scope_key, RUN_SCOPE_KEY))
        if (!nodeId) break
        applyTransition(flow, transition, { node_id: nodeId, scope_key: scopeKey })
        break
      }
      case 'scope_eliminated': {
        const ideaId = str(payload.idea_id)
        const scope = ideaId ? flow.scopes[ideaId] : undefined
        if (!scope) break
        scope.status = 'eliminated'
        if (payload.reason) scope.eliminate_reason = str(payload.reason)
        for (const key of Object.keys(flow.nodeStatus)) {
          if (parseNodeKey(key).scope_key !== ideaId) continue
          if (flow.nodeStatus[key] === 'pending' || flow.nodeStatus[key] === 'running') {
            flow.nodeStatus[key] = 'eliminated'
          }
        }
        break
      }
      case 'attempt_finished': {
        // 真实链路里节点状态由 `gate_evaluated` 的转移落地；这里只兜「合成事件」
        // （旧 run 只有 attempt_finished，没有转移）—— 注册为 completed。
        const nodeId = str(payload.node_id, str(event.node_id, str(payload.role_id)))
        const scopeKey = str(payload.scope_key, str(event.scope_key, RUN_SCOPE_KEY))
        if (!nodeId) break
        const key = nodeKey(nodeId, scopeKey)
        if (flow.nodeStatus[key] === undefined) flow.nodeStatus[key] = 'completed'
        break
      }
      case 'pipeline_created': {
        if (payload.stage_status && typeof payload.stage_status === 'object') {
          flow.stageStatus = { ...(payload.stage_status as Record<string, string>) }
        }
        if (payload.loops && typeof payload.loops === 'object') {
          flow.loops = migrateLegacyLoops(payload.loops as Record<string, number>)
        }
        if (typeof payload.current_scope_key === 'string') {
          flow.currentScopeKey = payload.current_scope_key
        }
        break
      }
      case 'stage_entered':
      case 'stage_completed': {
        if (typeof payload.stage === 'number' || typeof payload.stage === 'string') {
          flow.stageStatus[String(payload.stage)] = type === 'stage_entered' ? 'running' : 'completed'
        }
        break
      }
      default:
        break
    }
  }
  if (Object.keys(flow.nodeStatus).length === 0) {
    flow.nodeStatus[nodeKey(entry, RUN_SCOPE_KEY)] = 'pending'
  }
  syncPendingQueue(flow)
  return flow
}

function statusOf(events: PipelineEventEnvelope[]): string {
  let status = 'pending'
  for (const event of events) {
    const payload = payloadOf(event)
    switch (String(event.type)) {
      case 'pipeline_created':
        status = str(payload.status, status)
        break
      case 'pipeline_started':
        status = 'running'
        break
      case 'pipeline_paused':
        status = 'paused'
        break
      case 'pipeline_resumed':
        status = 'running'
        break
      case 'pipeline_finished':
        status = str(payload.status, 'completed')
        break
      case 'pipeline_cancelled':
        status = 'cancelled'
        break
      case 'pipeline_restarted':
        status = str(payload.status, 'pending')
        break
      case 'budget_exhausted':
      case 'pipeline_budget_exhausted':
        status = 'budget_exhausted'
        break
      default:
        break
    }
  }
  return status
}

function stageOf(flow: InterpreterFlow): number {
  const role = flow.currentRole
  if (!role) return 1
  const spec = WORKFLOW.nodes[role]
  return spec?.stage ?? 1
}

/** 把 flow 摊成可深比较的状态快照（增量侧与重放侧都用它做序列化） */
export function snapshotFromFlow(
  flow: InterpreterFlow,
  meta: {
    pipeline_id: string
    status?: string
    attempt_count?: number
    tool_call_count?: number
  },
): ProjectedRunState {
  const pending = computeReady(flow).map((item) => item.key)
  const scopes = Object.values(flow.scopes)
    .map((scope) => ({ ...scope, loops: { ...scope.loops } }))
    .sort((a, b) => a.idea_id.localeCompare(b.idea_id))
  return {
    pipeline_id: meta.pipeline_id,
    status: meta.status ?? 'pending',
    current_stage: stageOf(flow),
    current_role: flow.currentRole,
    current_scope_key: flow.currentScopeKey,
    pending_queue: pending,
    node_status: { ...flow.nodeStatus },
    node_resume: { ...flow.nodeResume },
    loops: { ...flow.loops },
    stage_status: { ...flow.stageStatus },
    idea_scopes: scopes,
    terminal: flow.terminal ? { ...flow.terminal } : null,
    blocked: flow.blocked ? { ...flow.blocked } : null,
    flags: [...flow.flags],
    deferred_goto: flow.deferredGoto ? { ...flow.deferredGoto } : null,
    attempt_count: meta.attempt_count ?? 0,
    tool_call_count: meta.tool_call_count ?? 0,
  }
}

/**
 * `upto_seq` = 0/缺省表示「全部事件」。
 * 返回的是**语义状态**（节点/作用域/循环/ready），不是 `state_json`。
 */
export function projectRunState(
  events: PipelineEventEnvelope[],
  options: { uptoSeq?: number; entryNode?: string; status?: string } = {},
): ProjectedRunState {
  const sliced = sliceEvents(events, options.uptoSeq)
  const flow = projectFlow(sliced, options)
  const attempts = sliced.filter((event) => String(event.type) === 'attempt_started').length
  const toolCalls = sliced.filter((event) => String(event.type) === 'tool_call_finished').length
  return snapshotFromFlow(flow, {
    pipeline_id: sliced[0]?.pipeline_id ?? '',
    status: options.status ?? statusOf(sliced),
    attempt_count: attempts,
    tool_call_count: toolCalls,
  })
}

/** 步骤投影（真实事件带 `step_snapshot`；合成事件同字段） */
export function projectSteps(events: PipelineEventEnvelope[]): PipelineStepArtifact[] {
  const out: PipelineStepArtifact[] = []
  for (const event of events) {
    if (String(event.type) !== 'attempt_finished') continue
    const payload = payloadOf(event)
    const snapshot = payload.step_snapshot
    if (snapshot && typeof snapshot === 'object') {
      out.push(snapshot as PipelineStepArtifact)
    }
  }
  return out
}

/** 工具调用投影（事件流里的 `tool_call_finished`） */
export function projectToolCalls(events: PipelineEventEnvelope[]): ToolCallRecord[] {
  const out: ToolCallRecord[] = []
  for (const event of events) {
    if (String(event.type) !== 'tool_call_finished') continue
    const payload = payloadOf(event)
    out.push({
      call_id: str(payload.call_id),
      name: str(payload.name),
      arguments: (payload.arguments as Record<string, unknown>) ?? {},
      ok: payload.ok === true,
      duration_ms: typeof payload.duration_ms === 'number' ? payload.duration_ms : 0,
      turn: typeof payload.turn === 'number' ? payload.turn : 0,
      ...(typeof payload.exit_code === 'number' ? { exit_code: payload.exit_code } : {}),
      ...(payload.truncated === true ? { truncated: true } : {}),
      ...(typeof payload.spill_path === 'string' ? { spill_path: payload.spill_path } : {}),
      ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
      ...(typeof payload.hint === 'string' ? { hint: payload.hint } : {}),
    })
  }
  return out
}

/** 循环计数投影（`__run__` 与 per-idea 一起；legacy 键已迁移） */
export function projectLoops(events: PipelineEventEnvelope[]): LoopCounters {
  return { ...projectFlow(events).loops }
}

export function sliceEvents(
  events: PipelineEventEnvelope[],
  uptoSeq?: number,
): PipelineEventEnvelope[] {
  if (!uptoSeq || uptoSeq <= 0) return events
  return events.filter((event) => event.seq <= uptoSeq)
}

/**
 * `events` 模式（`PAPER_FACTORY_STATE_SOURCE=events`）的读路径：
 * 事件派生的字段覆盖 `state_json` 的同名 R4 字段；其余字段（指标台账、goal、
 * 上下文快照等）仍来自 base（双写期 base 总是完整的）。
 */
export function applyProjectionToState(
  base: PipelineStateSnapshot,
  projected: ProjectedRunState,
): PipelineStateSnapshot {
  return {
    ...base,
    loops: { ...projected.loops },
    stage_status: { ...projected.stage_status },
    /** R4 只增字段 */
    idea_scopes: projected.idea_scopes.map((scope) => ({ ...scope, loops: { ...scope.loops } })),
    node_status: { ...projected.node_status },
    node_resume: { ...projected.node_resume },
    current_scope_key: projected.current_scope_key,
    deferred_goto: projected.deferred_goto ? { ...projected.deferred_goto } : null,
  }
}

// ---------------------------------------------------------------------------
// 字段级差异（`replay/diff` 用）
// ---------------------------------------------------------------------------

function flatten(value: unknown, prefix: string, out: Map<string, unknown>): void {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>)
    if (entries.length === 0) return
    for (const [key, child] of entries) {
      flatten(child, prefix ? `${prefix}.${key}` : key, out)
    }
    return
  }
  out.set(prefix, value)
}

/**
 * 两个状态快照的字段级差异（`path` 用点号表达嵌套）。
 * 用于「这一步到底改了什么状态」。
 */
export function diffRecords(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Array<{ path: string; from: unknown; to: unknown }> {
  const flatA = new Map<string, unknown>()
  const flatB = new Map<string, unknown>()
  flatten(a, '', flatA)
  flatten(b, '', flatB)
  const keys = new Set([...flatA.keys(), ...flatB.keys()])
  const changes: Array<{ path: string; from: unknown; to: unknown }> = []
  for (const key of [...keys].sort()) {
    const before = flatA.get(key)
    const after = flatB.get(key)
    if (JSON.stringify(before) === JSON.stringify(after)) continue
    changes.push({ path: key, from: before === undefined ? null : before, to: after === undefined ? null : after })
  }
  return changes
}
