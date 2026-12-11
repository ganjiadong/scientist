/**
 * R4 · 门禁注册表（§3.3 真值表的**唯一**实现）
 *
 * 每个 gate 是一个**纯函数** `(ctx: GateContext) => Transition`：
 * - 不改任何状态（转移副作用由解释器的 `applyTransition` 执行）
 * - 表里每一行都有对应的 `gates.test.ts` 测试行（`GATE_TABLE_ROW_COUNT` 守门）
 *
 * 约定（与规格一致）：`n_eng = budget.n_eng`，`L(loop_id)` = 该 loop 在当前作用域的已用轮数。
 */
import { validateBlockRequest, type BlockRequest } from './goal'
import {
  RUN_SCOPE_KEY,
  readLoop,
  type IdeaRef,
  type IdeaScopeState,
  type LoopCounters,
  type Transition,
  type WorkflowNodeSpec,
} from './workflow'
import type { PipelineBudgetConfig, PipelineMetricView } from '../../frontend/src/api/types'

// #region budget-defaults
/**
 * 门禁/解释器的预算兜底值（与 `pipelineEngine.DEFAULT_BUDGET` 一致；
 * `budgetCoverage.test.ts` 会断言两者 deepEqual，且本区块不计入「引用」统计）。
 */
export const GATE_BUDGET_DEFAULTS: PipelineBudgetConfig = {
  max_limitation_rounds: 3,
  n_seed: 3,
  n_eng: 2,
  n_0: 2,
  max_evolve_rounds: 2,
  n_k: 2,
  n_e: 2,
  target_good_ideas: 2,
  h_best: 1,
  n_abl: 2,
  review_accept_threshold: 8,
  n_peer: 2,
  n_meta: 1,
  max_total_agent_calls: 400,
  // R5（§3.8）：成本 / token / 墙钟闸门（0 = 不限；`PAPER_FACTORY_MAX_COST_USD` 可覆盖）
  max_cost_usd: 0,
  max_tokens_per_step: 0,
  max_tokens_total: 0,
  max_wall_clock_sec: 0,
}
// #endregion

/** §3.3 表共 48 行（缺一行 `gates.test.ts` 就失败） */
export const GATE_TABLE_ROW_COUNT = 48

/** novelty 门禁的默认阈值（规格表未给 budget 字段，用常数 + payload 覆盖） */
export const NOVELTY_THRESHOLD = 0.5

/** `result_comparator` 的协议重试上限（§3.3：`L.protocol_retry < 2`） */
export const PROTOCOL_RETRY_LIMIT = 2

/** `ablation_critic` 的 Refine 上限（§3.3：`L.ablation_refine < 1`） */
export const ABLATION_REFINE_LIMIT = 1

// ---------------------------------------------------------------------------
// GateContext
// ---------------------------------------------------------------------------

export interface GateAttemptRef {
  attempt_id: string
  attempt_no: number
  tool_call_count: number
}

/**
 * 门禁的唯一输入（可 JSON 序列化 → 便于表驱动测试与 R7 事件回放）。
 * `loops` 是**已按作用域分区**的计数（key = `${loop_id}::${scope_key}`）。
 */
export interface GateContext {
  node_id: string
  /** idea_id 或 `__run__` */
  scope_key: string
  verdict: string
  parsed: Record<string, unknown> | null
  loops: LoopCounters
  budget: PipelineBudgetConfig
  /** R3 台账（只读） */
  metrics: PipelineMetricView[]
  attempt: GateAttemptRef
  /** idea 作用域状态（key = idea_id） */
  scopes: Record<string, IdeaScopeState>
  /** 已完成的 `${node_id}::${scope_key}` */
  done: string[]
  /** 想法池（seed + evolved） */
  ideas: IdeaRef[]
  good_ideas: IdeaRef[]
  h_best_list: IdeaRef[]
  total_agent_calls: number
  /** R2B：模型声明的阻塞（未校验；`evaluateGate` 会走 `validateBlockRequest`） */
  block_request?: BlockRequest | null
  consecutive_failures?: number
}

export function doneKey(nodeId: string, scopeKey: string): string {
  return `${nodeId}::${scopeKey}`
}

/** 该 loop 在**当前作用域**已用轮数 */
export function L(ctx: GateContext, loopId: string): number {
  return readLoop(ctx.loops, loopId, ctx.scope_key)
}

export function isDone(ctx: GateContext, nodeId: string, scopeKey?: string): boolean {
  return ctx.done.includes(doneKey(nodeId, scopeKey ?? RUN_SCOPE_KEY))
}

function scopeOf(ctx: GateContext): IdeaScopeState | null {
  return ctx.scopes[ctx.scope_key] ?? null
}

function num(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function ideaRefList(value: unknown): IdeaRef[] {
  return arr(value).map((item) => {
    const raw = (item ?? {}) as Record<string, unknown>
    const ref: IdeaRef = {}
    if (typeof raw.idea_id === 'string') ref.idea_id = raw.idea_id
    if (typeof raw.title === 'string') ref.title = raw.title
    if (Number.isFinite(Number(raw.novelty_score))) ref.novelty_score = Number(raw.novelty_score)
    return ref
  })
}

/** `makeGateContext` 的入参：budget 允许只给要覆盖的字段 */
export type GateContextPatch = Omit<Partial<GateContext>, 'budget'> & {
  node_id: string
  budget?: Partial<PipelineBudgetConfig>
}

/** 测试/引擎共用的 ctx 构造器（缺省值只在这里出现一次） */
export function makeGateContext(patch: GateContextPatch): GateContext {
  return {
    node_id: patch.node_id,
    scope_key: patch.scope_key ?? RUN_SCOPE_KEY,
    verdict: patch.verdict ?? '',
    parsed: patch.parsed ?? null,
    loops: patch.loops ?? {},
    budget: { ...GATE_BUDGET_DEFAULTS, ...(patch.budget ?? {}) },
    metrics: patch.metrics ?? [],
    attempt: patch.attempt ?? { attempt_id: 'att_test', attempt_no: 1, tool_call_count: 0 },
    scopes: patch.scopes ?? {},
    done: patch.done ?? [],
    ideas: patch.ideas ?? [],
    good_ideas: patch.good_ideas ?? [],
    h_best_list: patch.h_best_list ?? [],
    total_agent_calls: patch.total_agent_calls ?? 0,
    ...(patch.block_request ? { block_request: patch.block_request } : {}),
    ...(typeof patch.consecutive_failures === 'number'
      ? { consecutive_failures: patch.consecutive_failures }
      : {}),
  }
}

/** 测试便利：构造 `loop_id::scope` 形态的计数 */
export function scopedLoops(scopeKey: string, values: Record<string, number>): LoopCounters {
  const out: LoopCounters = {}
  for (const [loopId, value] of Object.entries(values)) {
    out[`${loopId}::${scopeKey}`] = value
  }
  return out
}

// ---------------------------------------------------------------------------
// 纯辅助（引擎写 state 时复用同一套选择逻辑，避免「门禁与状态各算一套」）
// ---------------------------------------------------------------------------

/**
 * §3.3 `novelty_checker`：按分数降序取 `n_seed` 个达到阈值的想法。
 * 全是低分 → 返回空数组（门禁据此判 `no_improvement`）。
 */
export function selectSeedIdeas(
  ideas: IdeaRef[],
  threshold: number,
  nSeed: number,
): IdeaRef[] {
  return ideas
    .filter((idea) => num(idea.novelty_score, 0) >= threshold)
    .sort((a, b) => num(b.novelty_score, 0) - num(a.novelty_score, 0))
    .slice(0, Math.max(0, nSeed))
}

/** §3.3 `idea_selector`：取前 `budget.h_best` 个（本轮 h_best 是**数量**） */
export function selectHBest(goodIdeas: IdeaRef[], count: number): IdeaRef[] {
  return goodIdeas.slice(0, Math.max(0, count))
}

/** `idea_id` 缺失时用序号兜底（旧 run 的 seed_ideas 可能只有 title） */
export function ideaKeyOf(idea: IdeaRef, index: number): string {
  return idea.idea_id && idea.idea_id.trim() ? idea.idea_id.trim() : `idea_${index + 1}`
}

function activeIdeaIds(ctx: GateContext): string[] {
  return Object.keys(ctx.scopes)
    .filter((id) => (ctx.scopes[id]?.status ?? 'eliminated') !== 'eliminated')
    .sort()
}

function goto(nodes: string[], reason: string, extra: Partial<Transition> = {}): Transition {
  return { kind: 'goto', nodes, reason, ...extra } as Transition
}

// ---------------------------------------------------------------------------
// GateRegistry
// ---------------------------------------------------------------------------

export type GateFn = (ctx: GateContext) => Transition

export const GateRegistry: Record<string, GateFn> = {
  // ---- Stage 1 ------------------------------------------------------------
  limitation_extractor: () =>
    goto(['limitation_verifier'], '局限提取完成'),

  limitation_verifier: (ctx) => {
    const verdict =
      ctx.verdict || (ctx.parsed?.verified === false ? 'NeedsRevision' : 'Verified')
    if (verdict === 'Verified') return goto(['idea_generator'], '局限校验通过')
    if (L(ctx, 'limitation') < ctx.budget.max_limitation_rounds) {
      return {
        kind: 'loop_back',
        to: 'limitation_extractor',
        loop_id: 'limitation',
        reason: `局限需修订（${L(ctx, 'limitation')}/${ctx.budget.max_limitation_rounds}）`,
        resume_chain: ['limitation_verifier'],
      }
    }
    return { kind: 'end', status: 'failed', reason: '局限未通过校验' }
  },

  idea_generator: (ctx) => {
    const ideas = arr(ctx.parsed?.ideas)
    if (ideas.length > 0) return goto(['novelty_checker'], `生成 ${ideas.length} 个候选想法`)
    return { kind: 'end', status: 'failed', reason: '未生成候选想法' }
  },

  novelty_checker: (ctx) => {
    const threshold = num(ctx.parsed?.threshold, NOVELTY_THRESHOLD)
    const ideas = ideaRefList(ctx.parsed?.ideas ?? ctx.ideas)
    const seeds = selectSeedIdeas(ideas, threshold, ctx.budget.n_seed)
    if (seeds.length === 0) {
      return { kind: 'end', status: 'no_improvement', reason: '无足够新颖的种子想法' }
    }
    return goto(
      ['baseline_coder'],
      `截取 ${seeds.length} 个种子想法（阈值 ${threshold}）`,
    )
  },

  // ---- Stage 2 ------------------------------------------------------------
  baseline_coder: (ctx) => {
    const metricPresent =
      ctx.metrics.length > 0 || Number.isFinite(Number(ctx.parsed?.primary_metric_value))
    if (!metricPresent) return { kind: 'end', status: 'failed', reason: '基线未产出指标' }
    const scopes = activeIdeaIds(ctx)
    if (scopes.length === 0) {
      return { kind: 'end', status: 'failed', reason: '基线未产出指标' }
    }
    return goto(['subset_coder'], `基线就绪，进入 ${scopes.length} 个想法作用域`)
  },

  subset_coder: (ctx) => {
    // §3.8 `n_0`：同一 idea 在 Stage 2 的最大进入次数（超出即淘汰，避免无限重进）
    if (L(ctx, 'enter_subset') >= ctx.budget.n_0) {
      return {
        kind: 'eliminate_scope',
        scope_id: ctx.scope_key,
        reason: `子集编码进入次数超出 n_0=${ctx.budget.n_0}`,
      }
    }
    return goto(['subset_critic'], '子集编码完成')
  },

  subset_critic: (ctx) => {
    const verdict = ctx.verdict || 'Good'
    if (verdict === 'Good') return goto(['fullset_coder'], '子集评审通过')
    if (verdict === 'Engineer') {
      if (L(ctx, 'eng_subset') < ctx.budget.n_eng) {
        return {
          kind: 'loop_back',
          to: 'subset_engineer',
          loop_id: 'eng_subset',
          reason: `子集精修（${L(ctx, 'eng_subset')}/${ctx.budget.n_eng}）`,
          resume_chain: ['subset_critic'],
        }
      }
      // §3.3：用尽视为 Bad
      return {
        kind: 'eliminate_scope',
        scope_id: ctx.scope_key,
        reason: `子集精修轮次用尽（${ctx.budget.n_eng}）`,
        rollback: true,
      }
    }
    return {
      kind: 'eliminate_scope',
      scope_id: ctx.scope_key,
      reason: '子集评审判 Bad',
      rollback: true,
    }
  },

  subset_engineer: () => goto(['subset_critic'], '子集修复完成'),

  fullset_coder: () => goto(['fullset_critic'], '全量编码完成'),

  fullset_critic: (ctx) => {
    const verdict = ctx.verdict || 'Good'
    if (verdict === 'Good') return goto(['spec_auditor'], '全量评审通过')
    if (verdict === 'Engineer' && L(ctx, 'eng_full') < ctx.budget.n_eng) {
      return {
        kind: 'loop_back',
        to: 'fullset_engineer',
        loop_id: 'eng_full',
        reason: `全量精修（${L(ctx, 'eng_full')}/${ctx.budget.n_eng}）`,
        resume_chain: ['fullset_critic'],
      }
    }
    return {
      kind: 'eliminate_scope',
      scope_id: ctx.scope_key,
      reason: verdict === 'Engineer' ? '全量精修轮次用尽' : '全量评审判 Bad',
      rollback: true,
    }
  },

  fullset_engineer: () => goto(['fullset_critic'], '全量修复完成'),

  spec_auditor: (ctx) => {
    const verdict = ctx.verdict || (ctx.parsed?.passed === false ? 'Failed' : 'Passed')
    if (verdict === 'Passed') return goto(['idea_evolver'], '规格审计通过（想法标记 good）')
    if (L(ctx, 'eng_spec') < ctx.budget.n_eng) {
      return {
        kind: 'loop_back',
        to: 'fullset_engineer',
        loop_id: 'eng_spec',
        reason: `规格审计未通过，回到全量修复（${L(ctx, 'eng_spec')}/${ctx.budget.n_eng}）`,
        resume_chain: ['fullset_critic', 'spec_auditor'],
      }
    }
    return {
      kind: 'eliminate_scope',
      scope_id: ctx.scope_key,
      reason: `规格审计轮次用尽（${ctx.budget.n_eng}）`,
      rollback: true,
    }
  },

  // ---- Stage 3 ------------------------------------------------------------
  idea_evolver: (ctx) => {
    const goodCount = Math.max(ctx.good_ideas.length, countGoodScopes(ctx))
    const canEvolve =
      L(ctx, 'evolve') < ctx.budget.max_evolve_rounds &&
      goodCount < ctx.budget.target_good_ideas
    if (canEvolve) {
      return goto(
        ['subset_coder'],
        `演化 ${ctx.budget.n_k} 新想法 + 保留 ${ctx.budget.n_e} 未测种子` +
          `（good ${goodCount}/${ctx.budget.target_good_ideas}，轮 ${L(ctx, 'evolve')}/${ctx.budget.max_evolve_rounds}）`,
      )
    }
    return goto(['idea_selector'], '演化结束，进入最优想法选择')
  },

  idea_selector: (ctx) => {
    const picked = selectHBest(ctx.good_ideas, ctx.budget.h_best)
    if (picked.length === 0) {
      return { kind: 'end', status: 'no_improvement', reason: '没有可进入消融的实验想法' }
    }
    return goto(
      ['ablation_planner'],
      `选出 ${picked.length} 个 h_best（配置 h_best=${ctx.budget.h_best}）`,
    )
  },

  // ---- Stage 4 ------------------------------------------------------------
  ablation_planner: (ctx) => {
    const experiments = arr(ctx.parsed?.experiments)
    if (experiments.length === 0) {
      return goto(
        ['ablation_coder'],
        `消融计划为空（要求 n_abl=${ctx.budget.n_abl} 条），仍进入编码器`,
      )
    }
    return goto(
      ['ablation_coder'],
      `规划 ${experiments.length}/${ctx.budget.n_abl} 条消融实验`,
    )
  },

  ablation_coder: () => goto(['ablation_critic'], '消融编码完成'),

  ablation_critic: (ctx) => {
    const verdict = ctx.verdict || 'Good'
    if (verdict === 'Refine') {
      if (L(ctx, 'ablation_refine') < ABLATION_REFINE_LIMIT) {
        return {
          kind: 'loop_back',
          to: 'fullset_engineer',
          loop_id: 'ablation_refine',
          reason: `消融要求精修（${L(ctx, 'ablation_refine')}/${ABLATION_REFINE_LIMIT}）`,
          resume_chain: ['ablation_coder'],
        }
      }
      return goto(['result_comparator'], '精修轮次用尽，保留原结果（refined=false）')
    }
    return goto(['result_comparator'], '消融评审通过')
  },

  result_comparator: (ctx) => {
    const verdict = ctx.verdict || 'Invalid'
    if (verdict === 'StrictlyBetter') {
      return goto(['initial_drafter'], '严格更优：采纳为新的 best')
    }
    if (verdict === 'NotBetter') {
      return goto(['initial_drafter'], '未超越基线：回滚工作区', { rollback: true })
    }
    if (L(ctx, 'protocol_retry') < PROTOCOL_RETRY_LIMIT) {
      return {
        kind: 'loop_back',
        to: 'ablation_coder',
        loop_id: 'protocol_retry',
        reason: `协议不一致，重跑同协议评测（${L(ctx, 'protocol_retry')}/${PROTOCOL_RETRY_LIMIT}）`,
        resume_chain: ['ablation_critic', 'result_comparator'],
      }
    }
    return {
      kind: 'eliminate_scope',
      scope_id: ctx.scope_key,
      reason: `协议重试用尽（${PROTOCOL_RETRY_LIMIT}）`,
      rollback: true,
    }
  },

  // ---- Stage 5 ------------------------------------------------------------
  initial_drafter: (ctx) => {
    const sections = arr(ctx.parsed?.sections)
    if (sections.length === 0) {
      return goto(['peer_reviewer'], '初稿未产出章节，仍提交评审')
    }
    return goto(['peer_reviewer'], `初稿完成（${sections.length} 节）`)
  },

  peer_reviewer: (ctx) => {
    const score = num(ctx.parsed?.score, 8)
    const exceeded = score >= ctx.budget.review_accept_threshold
    const verdict = ctx.verdict || ''
    if (exceeded && (verdict === 'Accept' || verdict === '')) {
      return goto(['meta_reviewer'], `审稿通过（score ${score}）`)
    }
    if (L(ctx, 'peer_review') < ctx.budget.n_peer) {
      return goto(
        ['rebuttal_planner', 'rebuttal_coder', 'paper_enhancer', 'peer_reviewer'],
        `审稿未过，进入反驳链（${L(ctx, 'peer_review')}/${ctx.budget.n_peer}）`,
        { chain: true },
      )
    }
    return goto(['meta_reviewer'], '审稿轮次用尽，标记 low_score 交元评审', {
      flags: ['low_score'],
    })
  },

  rebuttal_planner: () => goto(['rebuttal_coder'], '反驳计划完成'),
  rebuttal_coder: () => goto(['paper_enhancer'], '反驳稿完成'),
  paper_enhancer: () => goto(['peer_reviewer'], '论文增强完成'),

  // ---- Stage 6 ------------------------------------------------------------
  meta_reviewer: (ctx) => {
    const decision = ctx.verdict || str(ctx.parsed?.decision) || 'Accept'
    if (decision === 'Accept') {
      return goto(['ref_verifier', 'method_code_auditor'], '元评审接受，进入终审汇合')
    }
    if (L(ctx, 'meta_review') < ctx.budget.n_meta) {
      return goto(
        ['paper_enhancer'],
        `元评审要求精修（${L(ctx, 'meta_review')}/${ctx.budget.n_meta}）→ 再评审 → 再元评审`,
      )
    }
    return { kind: 'end', status: 'no_improvement', reason: '元评审持续要求精修' }
  },

  ref_verifier: (ctx) => {
    const passed = ctx.verdict ? ctx.verdict === 'Passed' : true
    if (passed) {
      return goto([], '引用核验通过，等待方法-代码一致性审计汇合')
    }
    if (L(ctx, 'ref_retry') < ctx.budget.n_meta) {
      return {
        kind: 'loop_back',
        to: 'paper_enhancer',
        loop_id: 'ref_retry',
        reason: `引用未通过核验，要求改写引用（${L(ctx, 'ref_retry')}/${ctx.budget.n_meta}）`,
        resume_chain: ['peer_reviewer', 'meta_reviewer', 'ref_verifier'],
      }
    }
    return { kind: 'end', status: 'failed', reason: '引用未通过核验' }
  },

  method_code_auditor: (ctx) => {
    const passed =
      ctx.verdict === 'Passed' ||
      (ctx.verdict === '' && ctx.parsed?.integrity_passed !== false)
    if (passed) {
      if (!isDone(ctx, 'ref_verifier')) {
        return goto([], '完整性审计通过，等待引用核验汇合')
      }
      return { kind: 'end', status: 'completed', reason: '完整性审计与引用核验均通过' }
    }
    if (L(ctx, 'integrity_retry') < ctx.budget.n_eng) {
      return {
        kind: 'loop_back',
        to: 'fullset_engineer',
        loop_id: 'integrity_retry',
        reason: `方法-代码一致性未通过，回到全量修复（${L(ctx, 'integrity_retry')}/${ctx.budget.n_eng}）`,
        resume_chain: ['fullset_critic', 'spec_auditor', 'method_code_auditor'],
      }
    }
    return { kind: 'end', status: 'failed', reason: '方法-代码一致性未通过' }
  },
} satisfies Record<string, GateFn>

function countGoodScopes(ctx: GateContext): number {
  return Object.values(ctx.scopes).filter((scope) => scope.status === 'good').length
}

export function gateFor(node: WorkflowNodeSpec | string): GateFn | null {
  const key = typeof node === 'string' ? node : (node.gate ?? node.node_id)
  return GateRegistry[key] ?? null
}

/**
 * 门禁入口：先看 R2B 的阻塞声明（`block_goal` 必须经 `validateBlockRequest` 校验），
 * 再走该节点的 gate。两者正交：goal 决定「整个 run 何时停」，gate 决定「这一步往哪走」。
 */
export function evaluateGate(ctx: GateContext): Transition {
  if (ctx.block_request) {
    const check = validateBlockRequest(ctx.block_request, {
      ...(typeof ctx.consecutive_failures === 'number'
        ? { consecutiveFailures: ctx.consecutive_failures }
        : {}),
    })
    if (check.accepted) {
      return {
        kind: 'block_goal',
        reason: ctx.block_request.reason,
        needs: ctx.block_request.needs,
      }
    }
  }
  const gate = gateFor(ctx.node_id)
  if (!gate) {
    return { kind: 'goto', nodes: [], reason: `节点 ${ctx.node_id} 未声明 gate` }
  }
  return gate(ctx)
}

/** `Transition` 的 kind 列表（事件载荷 `transition_kind` 用） */
export function transitionKind(transition: Transition): Transition['kind'] {
  return transition.kind
}
