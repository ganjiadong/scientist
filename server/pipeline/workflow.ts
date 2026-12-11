/**
 * R4 · 声明式流程规格（§3.2）
 *
 * 把「21 元素数组 + 200 行 switch + 前插分支」换成**可声明**的图：
 * - 节点 = 角色（`node_id === role_id`，`pipeline_steps.role_id` 语义不变）
 * - 转移 = 纯函数（`gates.ts`），解释器 `interpreter.ts` 是唯一改流程状态的地方
 *
 * 本文件是**纯数据 + 纯函数**：不 import 任何运行时依赖，便于表驱动单测。
 */
import type { PipelineBudgetConfig, PipelineMetricView } from '../../frontend/src/api/types'

// ---------------------------------------------------------------------------
// 类型（规格 §3.2 原样 + 允许的只增扩展）
// ---------------------------------------------------------------------------

/** run 级终态扩展（`PipelineStatus` 的超集；`blocked`/`budget_exhausted` 由 goal 侧映射） */
export type PipelineStatusExt =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'no_improvement'
  | 'budget_exhausted'

export type GateKey = string

export interface WorkflowNodeSpec {
  /** 唯一；历史兼容下等于 `role_id` */
  node_id: string
  role_id: string
  stage: number
  /** 作用域决定循环计数与产物隔离 */
  scope: 'run' | 'idea'
  /** GateRegistry 中的 key；无 gate 则默认走 `next` */
  gate?: string
  loop?: { id: string; max_rounds_budget: keyof PipelineBudgetConfig }
  /** 声明产出（inputs 校验与 UI 用） */
  produces?: string[]
  /** 需要哪些上游产出，缺失则不 ready（`idea_scope.<status>` 形式表示作用域状态） */
  requires?: string[]
}

export interface WorkflowSpec {
  version: 2
  entry: string
  nodes: Record<string, WorkflowNodeSpec>
  /** 静态后继；带 gate 的节点由 gate 决定，这里仅作 gate 缺省 */
  next: Record<string, string[]>
  gates: Record<string, GateKey>
  /** 汇合节点：多个上游完成后才 ready */
  joins: Record<string, { from: string[]; mode: 'all' | 'any' }>
}

/**
 * 转移（唯一会改变流程的 5 种动作）。
 * - `goto`：前向（`nodes` 可空 = 「无强制后继，交给 computeReady 重算」）
 * - `loop_back`：回跳并自增 `loop_id` 计数器；`resume_chain` 指明回跳到目标完成后要继续的节点链
 *   （避免「修完不知道还要再审计」）
 * - `eliminate_scope`：只淘汰该 idea 作用域
 * - `end`：run 级终态
 * - `block_goal`：R2B 的阻塞声明（必须经宿主 `validateBlockRequest` 校验）
 *
 * 只增字段：`rollback`（§3.7 三处回滚）、`flags`（如 `low_score`）。
 */
export type Transition =
  | {
      kind: 'goto'
      nodes: string[]
      reason: string
      rollback?: boolean
      flags?: string[]
      /** `true` = 多个 nodes 表示**链式**后继（逐节点执行）；默认并行 ready */
      chain?: boolean
    }
  | {
      kind: 'loop_back'
      to: string
      loop_id: string
      reason: string
      resume_chain?: string[]
      rollback?: boolean
    }
  | { kind: 'eliminate_scope'; scope_id: string; reason: string; rollback?: boolean }
  | { kind: 'end'; status: PipelineStatusExt; reason: string }
  | { kind: 'block_goal'; reason: string; needs: string }

// ---------------------------------------------------------------------------
// 作用域（§3.4 / §3.5）
// ---------------------------------------------------------------------------

/** `__run__` = run 级作用域；其余为 idea_id */
export const RUN_SCOPE_KEY = '__run__'

/** key = `${loop_id}::${scope_key}`（§3.4） */
export interface LoopCounters {
  [key: string]: number
}

export type IdeaScopeStatus =
  | 'seed'
  | 'coding'
  | 'good'
  | 'ablation'
  | 'selected'
  | 'eliminated'
  | 'documented'

/** 每个想法一个作用域单元（R8 并行分支的单元） */
export interface IdeaScopeState {
  idea_id: string
  title: string
  status: IdeaScopeStatus
  eliminate_reason?: string
  best_git_sha?: string
  best_metrics?: PipelineMetricView[]
  /** per-idea 循环计数（key = `${loop_id}::${idea_id}`） */
  loops: LoopCounters
}

export interface IdeaRef {
  idea_id?: string
  title?: string
  novelty_score?: number
}

export function loopKey(loopId: string, scopeKey: string): string {
  return `${loopId}::${scopeKey}`
}

/**
 * 读循环计数：优先精确 `loop_id::scope`，其次旧扁平 key（`subset_eng` 等）。
 * 旧扁平值只在 `__run__` 作用域下作为兜底（迁移期兼容）。
 */
export function readLoop(
  loops: LoopCounters | undefined,
  loopId: string,
  scopeKey: string = RUN_SCOPE_KEY,
): number {
  if (!loops) return 0
  const scoped = loops[loopKey(loopId, scopeKey)]
  if (typeof scoped === 'number' && Number.isFinite(scoped)) return scoped
  if (scopeKey === RUN_SCOPE_KEY) {
    const flat = loops[loopId]
    if (typeof flat === 'number' && Number.isFinite(flat)) return flat
  }
  return 0
}

/** 自增（返回新值） */
export function bumpLoop(
  loops: LoopCounters,
  loopId: string,
  scopeKey: string = RUN_SCOPE_KEY,
  by = 1,
): number {
  const key = loopKey(loopId, scopeKey)
  const next = readLoop(loops, loopId, scopeKey) + by
  loops[key] = next
  if (scopeKey === RUN_SCOPE_KEY && typeof loops[loopId] === 'number') {
    // 迁移期双写：旧前端仍读扁平 key
    loops[loopId] = next
  }
  return next
}

/**
 * §3.4 迁移：旧 run 的扁平 `state.loops` → `limitation::__run__` 等。
 * 幂等：已带 `::` 的 key 原样保留（同时保留扁平副本，避免旧前端展示突然变空）。
 */
export function migrateLegacyLoops(loops: Record<string, number> | undefined): LoopCounters {
  const out: LoopCounters = {}
  for (const [key, value] of Object.entries(loops ?? {})) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    if (key.includes('::')) {
      out[key] = value
      continue
    }
    out[loopKey(key, RUN_SCOPE_KEY)] = value
    out[key] = value
  }
  return out
}

// ---------------------------------------------------------------------------
// 26 个角色的声明式图
// ---------------------------------------------------------------------------

function node(
  role_id: string,
  stage: number,
  scope: 'run' | 'idea',
  gate: string,
  extra: Partial<WorkflowNodeSpec> = {},
): WorkflowNodeSpec {
  return { node_id: role_id, role_id, stage, scope, gate, ...extra }
}

/**
 * 26 个节点全部声明（含只能经分支到达的 5 个：`subset_engineer`、`fullset_engineer`、
 * `rebuttal_planner`、`rebuttal_coder`、`paper_enhancer`）。
 */
const NODES: WorkflowNodeSpec[] = [
  // Stage 1（run）
  node('limitation_extractor', 1, 'run', 'limitation_extractor', {
    produces: ['limitations'],
  }),
  node('limitation_verifier', 1, 'run', 'limitation_verifier', {
    loop: { id: 'limitation', max_rounds_budget: 'max_limitation_rounds' },
    requires: ['limitations'],
  }),
  node('idea_generator', 1, 'run', 'idea_generator', { produces: ['ideas'] }),
  node('novelty_checker', 1, 'run', 'novelty_checker', {
    produces: ['seed_ideas'],
    requires: ['ideas'],
  }),
  // Stage 2（baseline 是 run；其余 idea）
  node('baseline_coder', 2, 'run', 'baseline_coder', { requires: ['seed_ideas'] }),
  node('subset_coder', 2, 'idea', 'subset_coder', { produces: ['idea_scope.coding'] }),
  node('subset_critic', 2, 'idea', 'subset_critic', {
    loop: { id: 'eng_subset', max_rounds_budget: 'n_eng' },
    requires: ['idea_scope.coding'],
  }),
  node('subset_engineer', 2, 'idea', 'subset_engineer'),
  node('fullset_coder', 2, 'idea', 'fullset_coder', { requires: ['idea_scope.coding'] }),
  node('fullset_critic', 2, 'idea', 'fullset_critic', {
    loop: { id: 'eng_full', max_rounds_budget: 'n_eng' },
  }),
  node('fullset_engineer', 2, 'idea', 'fullset_engineer'),
  node('spec_auditor', 2, 'idea', 'spec_auditor', {
    loop: { id: 'eng_spec', max_rounds_budget: 'n_eng' },
  }),
  // Stage 3（run）
  node('idea_evolver', 3, 'run', 'idea_evolver', {
    loop: { id: 'evolve', max_rounds_budget: 'max_evolve_rounds' },
  }),
  node('idea_selector', 3, 'run', 'idea_selector'),
  // Stage 4（idea）
  node('ablation_planner', 4, 'idea', 'ablation_planner', {
    requires: ['idea_scope.selected'],
  }),
  node('ablation_coder', 4, 'idea', 'ablation_coder'),
  node('ablation_critic', 4, 'idea', 'ablation_critic', {
    loop: { id: 'ablation_refine', max_rounds_budget: 'max_evolve_rounds' },
  }),
  node('result_comparator', 4, 'idea', 'result_comparator', {
    loop: { id: 'protocol_retry', max_rounds_budget: 'n_eng' },
  }),
  // Stage 5（run）
  node('initial_drafter', 5, 'run', 'initial_drafter', { produces: ['sections'] }),
  node('peer_reviewer', 5, 'run', 'peer_reviewer', {
    loop: { id: 'peer_review', max_rounds_budget: 'n_peer' },
  }),
  node('rebuttal_planner', 5, 'run', 'rebuttal_planner'),
  node('rebuttal_coder', 5, 'run', 'rebuttal_coder'),
  node('paper_enhancer', 5, 'run', 'paper_enhancer'),
  // Stage 6（run）
  node('meta_reviewer', 6, 'run', 'meta_reviewer', {
    loop: { id: 'meta_review', max_rounds_budget: 'n_meta' },
  }),
  node('ref_verifier', 6, 'run', 'ref_verifier', {
    loop: { id: 'ref_retry', max_rounds_budget: 'n_meta' },
  }),
  node('method_code_auditor', 6, 'run', 'method_code_auditor', {
    loop: { id: 'integrity_retry', max_rounds_budget: 'n_eng' },
  }),
]

/** 声明顺序（`pickReady` 的确定性来源，也是 UI 展示顺序） */
export const NODE_ORDER: string[] = NODES.map((n) => n.node_id)

const NEXT: Record<string, string[]> = {
  limitation_extractor: ['limitation_verifier'],
  limitation_verifier: ['idea_generator'],
  idea_generator: ['novelty_checker'],
  novelty_checker: ['baseline_coder'],
  baseline_coder: ['subset_coder'],
  subset_coder: ['subset_critic'],
  subset_critic: ['fullset_coder', 'subset_engineer'],
  subset_engineer: ['subset_critic'],
  fullset_coder: ['fullset_critic'],
  fullset_critic: ['spec_auditor', 'fullset_engineer'],
  fullset_engineer: ['fullset_critic'],
  spec_auditor: ['idea_evolver'],
  idea_evolver: ['subset_coder', 'idea_selector'],
  idea_selector: ['ablation_planner'],
  ablation_planner: ['ablation_coder'],
  ablation_coder: ['ablation_critic'],
  ablation_critic: ['result_comparator', 'fullset_engineer'],
  result_comparator: ['initial_drafter'],
  initial_drafter: ['peer_reviewer'],
  peer_reviewer: ['meta_reviewer', 'rebuttal_planner'],
  rebuttal_planner: ['rebuttal_coder'],
  rebuttal_coder: ['paper_enhancer'],
  paper_enhancer: ['peer_reviewer'],
  meta_reviewer: ['ref_verifier', 'method_code_auditor', 'paper_enhancer'],
  ref_verifier: [],
  method_code_auditor: [],
}

const GATES: Record<string, GateKey> = Object.fromEntries(
  NODES.map((n) => [n.node_id, n.gate ?? n.node_id]),
)

/** 汇合点（§3.2 `joins`）：`__final__` 是 Stage 6 的两节点合流 */
const JOINS: WorkflowSpec['joins'] = {
  idea_evolver: { from: ['spec_auditor'], mode: 'all' },
  idea_selector: { from: ['idea_evolver'], mode: 'all' },
  initial_drafter: { from: ['result_comparator'], mode: 'all' },
  __final__: { from: ['ref_verifier', 'method_code_auditor'], mode: 'all' },
}

export const WORKFLOW_SPEC: WorkflowSpec = {
  version: 2,
  entry: 'limitation_extractor',
  nodes: Object.fromEntries(NODES.map((n) => [n.node_id, n])),
  next: NEXT,
  gates: GATES,
  joins: JOINS,
}

/** 别名：默认（也是唯一）v2 规格 */
export const WORKFLOW = WORKFLOW_SPEC

export function nodeSpec(nodeId: string): WorkflowNodeSpec | null {
  return WORKFLOW_SPEC.nodes[nodeId] ?? null
}

/** 静态前驱（由 `next` 反推） */
export function predecessorsOf(nodeId: string): string[] {
  const out: string[] = []
  for (const [from, tos] of Object.entries(WORKFLOW_SPEC.next)) {
    if (tos.includes(nodeId)) out.push(from)
  }
  return out
}

export function stageOf(nodeId: string): number {
  return WORKFLOW_SPEC.nodes[nodeId]?.stage ?? 0
}

/** 某阶段声明的节点（UI 的 stage × idea 状态格用） */
export function nodesOfStage(stage: number): WorkflowNodeSpec[] {
  return NODE_ORDER.map((id) => WORKFLOW_SPEC.nodes[id]).filter((n) => n.stage === stage)
}
