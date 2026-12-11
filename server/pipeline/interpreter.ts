/**
 * R4 · 流程解释器（§3.2 / §3.6 / §3.9 / §3.12）
 *
 * 职责边界（**关键约束**）：
 * - `runNode` 不得触碰流程状态；
 * - `applyTransition` 是**唯一**修改 `pendingQueue` / `current_role` / 节点状态的地方；
 * - `computeReady` / `computeStageStatus` / `applyTransition` 都是纯函数（不依赖时钟/IO）。
 *
 * `pendingQueue` 降级为「解释器缓存」：可随时由 `computeReady(state, spec)` 从零重算。
 */
import { evaluateGate, L as loopOf, makeGateContext, type GateContext } from './gates'
import {
  NODE_ORDER,
  RUN_SCOPE_KEY,
  WORKFLOW,
  bumpLoop,
  loopKey,
  migrateLegacyLoops,
  nodesOfStage,
  readLoop,
  type IdeaScopeState,
  type IdeaScopeStatus,
  type LoopCounters,
  type PipelineStatusExt,
  type Transition,
  type WorkflowSpec,
} from './workflow'
import type { PipelineBudgetConfig, PipelineMetricView } from '../../frontend/src/api/types'

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** `${node_id}::${scope_key}` */
export type NodeKey = string

export type NodeRuntimeStatus = 'pending' | 'running' | 'completed' | 'eliminated' | 'skipped'

export interface ReadyNode {
  key: NodeKey
  node_id: string
  scope_key: string
  stage: number
  scope: 'run' | 'idea'
}

export interface InterpreterFlow {
  /** 解释器缓存（= computeReady 的结果；可随时重算） */
  pendingQueue: NodeKey[]
  currentRole: string | null
  currentScopeKey: string
  nodeStatus: Record<NodeKey, NodeRuntimeStatus>
  /** `loop_back.resume_chain` 的落地：`nodeKey → 后续节点链` */
  nodeResume: Record<NodeKey, string[]>
  scopes: Record<string, IdeaScopeState>
  loops: LoopCounters
  stageStatus: Record<string, string>
  budget: PipelineBudgetConfig
  /** 终态（`end`） */
  terminal: { status: PipelineStatusExt; reason: string } | null
  /** 阻塞（`block_goal`） */
  blocked: { reason: string; needs: string } | null
  /** 手动模式延后执行的 `goto`（`advance` 时再 apply） */
  deferredGoto: { nodes: string[]; reason: string; chain?: boolean } | null
  /** 门禁写入的标记（如 `low_score`） */
  flags: string[]
  /** `result_comparator` / `eliminate_scope` 等等待宿主执行的回滚点 */
  rollbackRequest: { reason: string; scope_key: string } | null
}

/** 节点执行结果（`runNode` 的返回值；只带「事实」，不带流程决策） */
export interface WorkflowNodeExecution {
  verdict: string
  parsed: Record<string, unknown> | null
  tool_call_count: number
  git_sha: string | null
  step_id?: string
  block_request?: { reason: string; needs: string } | null
  consecutive_failures?: number
  metrics?: PipelineMetricView[]
}

/** 每个节点完成后由解释器触发的「访问计数」（§3.4 作用域化） */
export const LOOP_BUMP_ON_VISIT: Record<string, string> = {
  subset_coder: 'enter_subset',
  idea_evolver: 'evolve',
  ablation_planner: 'ablation',
  peer_reviewer: 'peer_review',
  meta_reviewer: 'meta_review',
}

/** `requires` 里 `idea_scope.<status>` 的满足条件 */
const IDEA_SCOPE_READY: Record<string, IdeaScopeStatus[]> = {
  'idea_scope.coding': ['coding', 'good', 'ablation', 'selected', 'documented'],
  'idea_scope.good': ['good', 'ablation', 'selected', 'documented'],
  'idea_scope.selected': ['selected', 'ablation', 'documented'],
  'idea_scope.ablation': ['ablation', 'documented'],
}

/** 产出 → 生产者（`requires` 校验用） */
const PRODUCER_OF: Record<string, string> = {
  limitations: 'limitation_extractor',
  ideas: 'idea_generator',
  seed_ideas: 'novelty_checker',
  sections: 'initial_drafter',
}

// ---------------------------------------------------------------------------
// flow ↔ run 适配
// ---------------------------------------------------------------------------

export function nodeKey(nodeId: string, scopeKey: string): NodeKey {
  return `${nodeId}::${scopeKey}`
}

export function parseNodeKey(key: NodeKey): { node_id: string; scope_key: string } {
  const idx = key.lastIndexOf('::')
  if (idx < 0) return { node_id: key, scope_key: RUN_SCOPE_KEY }
  return { node_id: key.slice(0, idx), scope_key: key.slice(idx + 2) }
}

export function emptyFlow(budget: PipelineBudgetConfig): InterpreterFlow {
  const stageStatus: Record<string, string> = {}
  for (const stage of [1, 2, 3, 4, 5, 6]) stageStatus[String(stage)] = 'pending'
  return {
    pendingQueue: [],
    currentRole: null,
    currentScopeKey: RUN_SCOPE_KEY,
    nodeStatus: {},
    nodeResume: {},
    scopes: {},
    loops: {},
    stageStatus,
    budget,
    terminal: null,
    blocked: null,
    deferredGoto: null,
    flags: [],
    rollbackRequest: null,
  }
}

/** 需要的最小 run 视图（`PipelineRecord` 结构满足；测试可用假对象） */
export interface FlowRunLike {
  id: string
  budget: PipelineBudgetConfig
  pendingQueue: string[]
  current_role: string | null
  current_stage?: number
  state: {
    loops: Record<string, number>
    stage_status: Record<string, string>
    idea_scopes?: IdeaScopeState[]
    node_status?: Record<string, string>
    node_resume?: Record<string, string[]>
    current_scope_key?: string
    deferred_goto?: { nodes: string[]; reason: string; chain?: boolean } | null
  }
}

export function flowFromRun(run: FlowRunLike): InterpreterFlow {
  const flow = emptyFlow(run.budget)
  flow.pendingQueue = [...(run.pendingQueue ?? [])]
  flow.currentRole = run.current_role ?? null
  flow.currentScopeKey = run.state?.current_scope_key ?? RUN_SCOPE_KEY
  flow.nodeStatus = { ...(run.state?.node_status ?? {}) } as Record<NodeKey, NodeRuntimeStatus>
  flow.nodeResume = { ...(run.state?.node_resume ?? {}) }
  flow.loops = migrateLegacyLoops(run.state?.loops)
  flow.stageStatus = { ...(run.state?.stage_status ?? {}) }
  flow.deferredGoto = run.state?.deferred_goto ?? null
  for (const scope of run.state?.idea_scopes ?? []) {
    if (!scope || !scope.idea_id) continue
    flow.scopes[scope.idea_id] = {
      ...scope,
      loops: scope.loops ?? {},
    }
  }
  // 首次进入 v2：登记入口节点
  if (Object.keys(flow.nodeStatus).length === 0) {
    flow.nodeStatus[nodeKey(WORKFLOW.entry, RUN_SCOPE_KEY)] = 'pending'
  }
  syncPendingQueue(flow)
  return flow
}

export function applyFlowToRun(run: FlowRunLike, flow: InterpreterFlow): void {
  run.pendingQueue = [...flow.pendingQueue]
  run.current_role = flow.currentRole
  run.state.node_status = { ...flow.nodeStatus }
  run.state.node_resume = { ...flow.nodeResume }
  run.state.loops = { ...flow.loops }
  run.state.stage_status = { ...flow.stageStatus }
  run.state.current_scope_key = flow.currentScopeKey
  run.state.deferred_goto = flow.deferredGoto ? { ...flow.deferredGoto } : null
  run.state.idea_scopes = Object.values(flow.scopes).map((scope) => ({
    ...scope,
    loops: { ...scope.loops },
  }))
}

// ---------------------------------------------------------------------------
// computeReady（纯函数，§3.6 第 5 点）
// ---------------------------------------------------------------------------

function scopeActive(flow: InterpreterFlow, scopeKey: string): boolean {
  if (scopeKey === RUN_SCOPE_KEY) return true
  const scope = flow.scopes[scopeKey]
  return Boolean(scope) && scope.status !== 'eliminated'
}

function requiresSatisfied(flow: InterpreterFlow, nodeId: string, scopeKey: string): boolean {
  const spec = WORKFLOW.nodes[nodeId]
  if (!spec?.requires) return true
  for (const req of spec.requires) {
    if (req.startsWith('idea_scope.')) {
      const allowed = IDEA_SCOPE_READY[req]
      const scope = flow.scopes[scopeKey]
      if (!scope) return false
      if (!allowed) continue
      if (!allowed.includes(scope.status)) return false
      continue
    }
    const producer = PRODUCER_OF[req]
    if (!producer) continue
    if (flow.nodeStatus[nodeKey(producer, RUN_SCOPE_KEY)] !== 'completed') return false
  }
  return true
}

/**
 * 从零重算 ready 列表（**唯一**的 ready 语义定义）。
 * 顺序：声明顺序 → 同一节点的多个作用域按 `scope_key` 升序（串行遍历确定性）。
 */
export function computeReady(flow: InterpreterFlow, spec: WorkflowSpec = WORKFLOW): ReadyNode[] {
  const out: ReadyNode[] = []
  for (const key of Object.keys(flow.nodeStatus)) {
    if (flow.nodeStatus[key] !== 'pending') continue
    const { node_id, scope_key } = parseNodeKey(key)
    const node = spec.nodes[node_id]
    if (!node) continue
    if (node.scope === 'run' && scope_key !== RUN_SCOPE_KEY) continue
    if (node.scope === 'idea' && scope_key === RUN_SCOPE_KEY) continue
    if (!scopeActive(flow, scope_key)) continue
    if (!requiresSatisfied(flow, node_id, scope_key)) continue
    out.push({ key, node_id, scope_key, stage: node.stage, scope: node.scope })
  }
  const rank = (ready: ReadyNode): number => {
    const idx = NODE_ORDER.indexOf(ready.node_id)
    return idx < 0 ? NODE_ORDER.length : idx
  }
  out.sort((a, b) => {
    const byRank = rank(a) - rank(b)
    if (byRank !== 0) return byRank
    return a.scope_key.localeCompare(b.scope_key)
  })
  return out
}

/** 确定性挑一个（声明顺序最先） */
export function pickReady(flow: InterpreterFlow, spec: WorkflowSpec = WORKFLOW): ReadyNode | null {
  return computeReady(flow, spec)[0] ?? null
}

/**
 * 增量维护缓存：保留已有顺序，丢弃不再 ready 的，补入新 ready 的（按 canonical 位置插入）。
 * 结论等价于 `computeReady` —— `computeReady.test.ts` 会逐样本断言两者相等。
 */
export function syncPendingQueue(flow: InterpreterFlow, spec: WorkflowSpec = WORKFLOW): NodeKey[] {
  const ready = computeReady(flow, spec)
  const readyKeys = new Set(ready.map((item) => item.key))
  const kept = flow.pendingQueue.filter((key) => readyKeys.has(key))
  const merged: NodeKey[] = []
  const remaining = new Set(kept)
  for (const item of ready) {
    if (remaining.has(item.key)) {
      merged.push(item.key)
      remaining.delete(item.key)
      continue
    }
    if (!kept.includes(item.key)) merged.push(item.key)
  }
  // 顺序以 canonical 为准（`kept` 只是「哪些已经在缓存里」的标记）
  flow.pendingQueue = merged
  return flow.pendingQueue
}

// ---------------------------------------------------------------------------
// 作用域扩展
// ---------------------------------------------------------------------------

export function ideaScopeKeys(flow: InterpreterFlow, nodeId: string): string[] {
  const spec = WORKFLOW.nodes[nodeId]
  if (!spec || spec.scope === 'run') return [RUN_SCOPE_KEY]
  const requires = spec.requires ?? []
  const onlySelected = requires.includes('idea_scope.selected')
  return Object.keys(flow.scopes)
    .filter((id) => {
      const status = flow.scopes[id]?.status
      if (status === 'eliminated') return false
      if (onlySelected) return status === 'selected' || status === 'ablation' || status === 'documented'
      return true
    })
    .sort()
}

function activate(flow: InterpreterFlow, nodeId: string, force = true): NodeKey[] {
  const keys: NodeKey[] = []
  for (const scopeKey of ideaScopeKeys(flow, nodeId)) {
    const key = nodeKey(nodeId, scopeKey)
    const status = flow.nodeStatus[key]
    if (!force && status && status !== 'pending') continue
    flow.nodeStatus[key] = 'pending'
    keys.push(key)
  }
  return keys
}

// ---------------------------------------------------------------------------
// applyTransition（唯一改流程状态的地方）
// ---------------------------------------------------------------------------

export interface ApplyTransitionOptions {
  /** 手动模式：`goto` 延后到 `advance`（`loop_back` / `eliminate_scope` 立即生效） */
  deferGoto?: boolean
}

export interface AppliedTransition {
  kind: Transition['kind']
  activated: NodeKey[]
  loop?: { loop_id: string; scope_key: string; value: number }
  eliminated?: string
  terminal?: { status: PipelineStatusExt; reason: string }
}

export function applyTransition(
  flow: InterpreterFlow,
  transition: Transition,
  current: { node_id: string; scope_key: string },
  spec: WorkflowSpec = WORKFLOW,
  options: ApplyTransitionOptions = {},
): AppliedTransition {
  const currentKey = nodeKey(current.node_id, current.scope_key)
  if (flow.nodeStatus[currentKey] === 'running' || flow.nodeStatus[currentKey] === 'pending') {
    flow.nodeStatus[currentKey] = 'completed'
  }

  // §3.4：节点访问计数（作用域化；`loop_back` 的计数在下面单独加）
  const visitLoop = LOOP_BUMP_ON_VISIT[current.node_id]
  if (visitLoop) bumpLoop(flow.loops, visitLoop, current.scope_key)
  const scope = flow.scopes[current.scope_key]
  if (scope && current.node_id === 'spec_auditor' && transition.kind === 'goto') {
    scope.status = 'good'
  }
  if (scope && current.node_id === 'ablation_planner') scope.status = 'ablation'
  if (scope && current.node_id === 'result_comparator' && transition.kind === 'goto') {
    scope.status = 'documented'
  }

  const applied: AppliedTransition = { kind: transition.kind, activated: [] }

  // resume_chain 覆盖（`loop_back` 之后「修完还要再审计」）
  const pendingResume = flow.nodeResume[currentKey]
  let successorsOverride: string[] | null = null
  if (pendingResume && pendingResume.length > 0) {
    delete flow.nodeResume[currentKey]
    successorsOverride = pendingResume
  }

  switch (transition.kind) {
    case 'goto': {
      const chain = transition.chain === true
      const nodes =
        successorsOverride && successorsOverride.length > 0
          ? [successorsOverride[0]]
          : transition.nodes
      if (successorsOverride && successorsOverride.length > 1) {
        flow.nodeResume[nodeKey(successorsOverride[0], current.scope_key)] =
          successorsOverride.slice(1)
      }
      if (transition.flags) {
        for (const flag of transition.flags) {
          if (!flow.flags.includes(flag)) flow.flags.push(flag)
        }
      }
      if (transition.rollback) {
        flow.rollbackRequest = { reason: transition.reason, scope_key: current.scope_key }
      }
      if (options.deferGoto) {
        flow.deferredGoto = { nodes, reason: transition.reason, ...(chain ? { chain } : {}) }
        break
      }
      if (chain && nodes.length > 1) {
        applied.activated = activate(flow, nodes[0])
        flow.nodeResume[nodeKey(nodes[0], current.scope_key)] = nodes.slice(1)
      } else {
        for (const nodeId of nodes) {
          for (const key of activate(flow, nodeId)) {
            if (!applied.activated.includes(key)) applied.activated.push(key)
          }
        }
      }
      break
    }
    case 'loop_back': {
      const value = bumpLoop(flow.loops, transition.loop_id, current.scope_key)
      applied.loop = {
        loop_id: transition.loop_id,
        scope_key: current.scope_key,
        value,
      }
      const chain = transition.resume_chain ?? []
      applied.activated = activate(flow, transition.to)
      if (chain.length > 0) {
        flow.nodeResume[nodeKey(transition.to, current.scope_key)] = [...chain]
      }
      if (transition.rollback) {
        flow.rollbackRequest = { reason: transition.reason, scope_key: current.scope_key }
      }
      break
    }
    case 'eliminate_scope': {
      const target = flow.scopes[transition.scope_id]
      if (target) {
        target.status = 'eliminated'
        target.eliminate_reason = transition.reason
      }
      for (const key of Object.keys(flow.nodeStatus)) {
        const parsed = parseNodeKey(key)
        if (parsed.scope_key !== transition.scope_id) continue
        if (flow.nodeStatus[key] === 'pending' || flow.nodeStatus[key] === 'running') {
          flow.nodeStatus[key] = 'eliminated'
        }
      }
      applied.eliminated = transition.scope_id
      if (transition.rollback) {
        flow.rollbackRequest = { reason: transition.reason, scope_key: transition.scope_id }
      }
      break
    }
    case 'end': {
      flow.terminal = { status: transition.status, reason: transition.reason }
      applied.terminal = flow.terminal
      flow.nodeStatus[currentKey] = 'completed'
      break
    }
    case 'block_goal': {
      flow.blocked = { reason: transition.reason, needs: transition.needs }
      break
    }
    default:
      break
  }

  flow.currentRole = current.node_id
  flow.currentScopeKey = current.scope_key
  syncPendingQueue(flow, spec)
  return applied
}

/** 手动模式 `advance`：把延后的 `goto` 真正落地 */
export function resumeDeferred(
  flow: InterpreterFlow,
  spec: WorkflowSpec = WORKFLOW,
): AppliedTransition | null {
  const deferred = flow.deferredGoto
  if (!deferred) return null
  flow.deferredGoto = null
  const current = parseNodeKey(
    Object.keys(flow.nodeStatus).find(
      (key) =>
        flow.nodeStatus[key] === 'completed' &&
        parseNodeKey(key).node_id === flow.currentRole,
    ) ?? nodeKey(flow.currentRole ?? WORKFLOW.entry, flow.currentScopeKey),
  )
  const transition =
    deferred.chain && deferred.nodes.length > 1
      ? ({ kind: 'goto', nodes: deferred.nodes, reason: deferred.reason, chain: true } as Transition)
      : ({ kind: 'goto', nodes: deferred.nodes, reason: deferred.reason } as Transition)
  const activated: NodeKey[] = []
  if (transition.kind === 'goto') {
    if (transition.chain && transition.nodes.length > 1) {
      activated.push(...activate(flow, transition.nodes[0]))
      flow.nodeResume[nodeKey(transition.nodes[0], current.scope_key)] =
        transition.nodes.slice(1)
    } else {
      for (const nodeId of transition.nodes) {
        for (const key of activate(flow, nodeId)) activated.push(key)
      }
    }
  }
  syncPendingQueue(flow, spec)
  return { kind: 'goto', activated }
}

// ---------------------------------------------------------------------------
// computeStageStatus（§3.9）
// ---------------------------------------------------------------------------

export type StageStatus = 'pending' | 'running' | 'completed' | 'skipped'

/**
 * 阶段契约：**声明**驱动，不再由「上一步 stage 不同」推断。
 * - 该阶段有 pending/running 节点 → `running`
 * - 该阶段一个节点都没进过 → `pending`（run 已终结则 `skipped`）
 * - 该阶段所有声明的节点都已完成（被淘汰的作用域不计）→ `completed`
 */
export function computeStageStatus(
  flow: InterpreterFlow,
  spec: WorkflowSpec = WORKFLOW,
): Record<string, StageStatus> {
  const out: Record<string, StageStatus> = {}
  for (const stage of [1, 2, 3, 4, 5, 6]) {
    const nodes = nodesOfStage(stage)
    const nodeIds = new Set(nodes.map((n) => n.node_id))
    const entries: Array<{ node_id: string; scope_key: string; status: NodeRuntimeStatus }> = []
    for (const [key, status] of Object.entries(flow.nodeStatus)) {
      const parsed = parseNodeKey(key)
      if (!nodeIds.has(parsed.node_id)) continue
      entries.push({ node_id: parsed.node_id, scope_key: parsed.scope_key, status })
    }
    if (entries.some((e) => e.status === 'pending' || e.status === 'running')) {
      out[String(stage)] = 'running'
      continue
    }
    if (entries.length === 0) {
      out[String(stage)] = flow.terminal ? 'skipped' : 'pending'
      continue
    }
    const completedNodes = new Set(
      entries.filter((e) => e.status === 'completed').map((e) => e.node_id),
    )
    out[String(stage)] = completedNodes.size > 0 ? 'completed' : flow.terminal ? 'skipped' : 'pending'
  }
  void spec
  return out
}

// ---------------------------------------------------------------------------
// step（§3.12 的 8 步；IO 通过 host 注入）
// ---------------------------------------------------------------------------

export interface AttemptStart {
  attempt_id: string
  attempt_no: number
}

export interface WorkflowStepHost {
  flow: InterpreterFlow
  beginAttempt(ready: ReadyNode): AttemptStart
  executeNode(ready: ReadyNode, attempt: AttemptStart): Promise<WorkflowNodeExecution>
  gateContext(
    ready: ReadyNode,
    exec: WorkflowNodeExecution,
    attempt: AttemptStart,
  ): GateContext
  /** 步骤落库 / goal 结算 / 日志（在 gate 之前，与 R2B 语义一致） */
  afterNode(ready: ReadyNode, exec: WorkflowNodeExecution): void
  commitAttempt(
    ready: ReadyNode,
    attempt: AttemptStart,
    exec: WorkflowNodeExecution,
    transition: Transition,
  ): void
  onEvent(type: string, payload: Record<string, unknown>): void
  /** 终态（`end`）落地 */
  onTerminal(status: PipelineStatusExt, reason: string): void
  /** 预算检查（返回耗尽的 key 则停止） */
  budgetStop?(): { key: string; limit: number } | null
  /** 手动模式：返回 true 表示本节点结束后等用户 `advance`（`goto` 延后） */
  deferGoto?(): boolean
  /** `block_goal` 落地（R2B goal 置 blocked） */
  onBlocked?(reason: string, needs: string): void
  /** 回滚点（§3.7 只在三处） */
  onRollback?(reason: string, scopeKey: string): void
}

export interface StepOutcome {
  /** 是否应继续调度（false = 停下：等审阅 / 终态 / 预算耗尽） */
  more: boolean
  ready: ReadyNode | null
  transition: Transition | null
  status: PipelineStatusExt | null
}

/**
 * §3.12：
 * 1. goal 门（由 host 决定：goal 非 active 时 host 不调用本函数）
 * 2. computeReady → 3. pickReady → 4. beginAttempt → 5. runNode
 * → 6. evaluateGate → 7. commitAttempt + applyTransition → 8. manual 则延后 goto
 */
export async function stepV2(host: WorkflowStepHost, spec: WorkflowSpec = WORKFLOW): Promise<StepOutcome> {
  const flow = host.flow

  // 状态重算（每次 step 前兜一次，保证崩溃恢复后缓存与状态一致）
  syncPendingQueue(flow, spec)

  // 预算入口统一检查（§3.8 max_total_agent_calls）
  const stop = host.budgetStop?.() ?? null
  if (stop) {
    host.onEvent('pipeline_budget_exhausted', { budget_key: stop.key, limit: stop.limit })
    const status: PipelineStatusExt = 'budget_exhausted'
    flow.terminal = { status, reason: `预算耗尽：${stop.key}=${stop.limit}` }
    host.onTerminal(status, flow.terminal.reason)
    return { more: false, ready: null, transition: null, status }
  }

  const ready = pickReady(flow, spec)
  if (!ready) {
    if (flow.terminal) {
      return { more: false, ready: null, transition: null, status: flow.terminal.status }
    }
    // 没有可执行节点：所有作用域都结束 → completed / no_improvement；否则图不连通
    const anyEliminated = Object.values(flow.scopes).some((s) => s.status === 'eliminated')
    const anyGood = Object.values(flow.scopes).some((s) =>
      s.status === 'good' || s.status === 'documented' || s.status === 'selected',
    )
    const status: PipelineStatusExt = anyGood ? 'completed' : anyEliminated ? 'no_improvement' : 'failed'
    const reason =
      status === 'completed'
        ? '所有子图完成'
        : status === 'no_improvement'
          ? '所有想法作用域均已淘汰'
          : '无可执行节点（图不连通）'
    flow.terminal = { status, reason }
    host.onTerminal(status, reason)
    return { more: false, ready: null, transition: null, status }
  }

  host.onEvent('node_ready', {
    node_id: ready.node_id,
    scope_key: ready.scope_key,
    reason: `stage ${ready.stage} · ${ready.scope}`,
  })

  const attempt = host.beginAttempt(ready)
  host.onEvent('attempt_started', {
    attempt_id: attempt.attempt_id,
    node_id: ready.node_id,
    scope_key: ready.scope_key,
    attempt_no: attempt.attempt_no,
  })
  flow.nodeStatus[ready.key] = 'running'
  flow.currentRole = ready.node_id
  flow.currentScopeKey = ready.scope_key
  flow.stageStatus = computeStageStatus(flow, spec)

  let exec: WorkflowNodeExecution
  try {
    exec = await host.executeNode(ready, attempt)
  } catch (err) {
    flow.nodeStatus[ready.key] = 'pending'
    syncPendingQueue(flow, spec)
    throw err
  }

  host.afterNode(ready, exec)

  const ctx = host.gateContext(ready, exec, attempt)
  const transition = evaluateGate(ctx)
  host.onEvent('gate_evaluated', {
    node_id: ready.node_id,
    verdict: exec.verdict,
    transition_kind: transition.kind,
    reason: transition.reason,
    scope_key: ready.scope_key,
    // R7（§3.3）：把**完整转移**写进事件 —— 投影/回放才能从零重建状态
    transition,
  })

  host.commitAttempt(ready, attempt, exec, transition)

  const defer = host.deferGoto?.() === true
  const applied = applyTransition(flow, transition, ready, spec, { deferGoto: defer })
  flow.stageStatus = computeStageStatus(flow, spec)

  if (applied.eliminated) {
    host.onEvent('scope_eliminated', {
      idea_id: applied.eliminated,
      reason: transition.reason,
    })
  }
  if (flow.rollbackRequest) {
    const req = flow.rollbackRequest
    flow.rollbackRequest = null
    host.onRollback?.(req.reason, req.scope_key)
  }
  if (flow.blocked) {
    host.onBlocked?.(flow.blocked.reason, flow.blocked.needs)
    return { more: false, ready, transition, status: null }
  }
  if (flow.terminal) {
    host.onTerminal(flow.terminal.status, flow.terminal.reason)
    return { more: false, ready, transition, status: flow.terminal.status }
  }
  if (defer && flow.deferredGoto) {
    return { more: false, ready, transition, status: null }
  }
  return { more: true, ready, transition, status: null }
}

/** 引擎侧便捷：构造一个 ctx（测试也用它） */
export function baseGateContext(
  ready: ReadyNode,
  flow: InterpreterFlow,
  exec: WorkflowNodeExecution,
  attempt: AttemptStart,
  extra: Partial<GateContext> = {},
): GateContext {
  const ideas = Object.keys(flow.scopes)
    .sort()
    .map((id) => ({
      idea_id: id,
      title: flow.scopes[id]?.title ?? id,
    }))
  const good = ideas.filter((idea) => flow.scopes[idea.idea_id]?.status === 'good')
  return makeGateContext({
    node_id: ready.node_id,
    scope_key: ready.scope_key,
    verdict: exec.verdict,
    parsed: exec.parsed,
    loops: flow.loops,
    budget: flow.budget,
    metrics: exec.metrics ?? [],
    attempt: {
      attempt_id: attempt.attempt_id,
      attempt_no: attempt.attempt_no,
      tool_call_count: exec.tool_call_count,
    },
    scopes: flow.scopes,
    done: Object.keys(flow.nodeStatus).filter((key) => flow.nodeStatus[key] === 'completed'),
    ideas,
    good_ideas: good,
    h_best_list: [],
    ...(exec.block_request ? { block_request: exec.block_request } : {}),
    ...(typeof exec.consecutive_failures === 'number'
      ? { consecutive_failures: exec.consecutive_failures }
      : {}),
    ...extra,
  })
}

/** 读某个 loop 在当前作用域的轮数（UI / 日志用） */
export function loopProgress(
  flow: InterpreterFlow,
  loopId: string,
  scopeKey: string,
): number {
  return readLoop(flow.loops, loopId, scopeKey)
}

export { loopKey, loopOf }
