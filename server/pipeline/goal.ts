/**
 * R2B · Goal 模型（规格 §4.2）—— 对齐 Codex `ThreadGoal` / `ThreadGoalStatus`：
 *
 * - goal 是**线程级持久对象**：目标文本 + 状态机 + token/时间预算与用量；
 * - `objective` ≤ 4000 字符（`MAX_THREAD_GOAL_OBJECTIVE_CHARS`），超限**拒绝创建**而不是静默截断；
 * - **acceptance 由宿主判定**（不采信模型自述）：复用 step 结果 / R3 metric ledger / gate 结果；
 * - 状态迁移只发生在宿主侧，模型只能「声明」（`report_blocked` / `finish`）。
 *
 * 本文件是纯函数 + 纯数据，便于表驱动单测（`goalState.test.ts`）。
 */
import crypto from 'node:crypto'
import type { PipelineStateSnapshot, PipelineStepArtifact } from '../../frontend/src/api/types'

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export type GoalStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'budget_limited'
  | 'complete'

export type AcceptanceKind =
  | 'node_succeeded'
  | 'metric_at_least'
  | 'integrity_passed'
  | 'user_approved'

export interface AcceptanceCriterion {
  id: string
  kind: AcceptanceKind
  /** 例如 `{ node: 'method_code_auditor' }` 或 `{ metric: 'val_score', min: 0.8 }` */
  spec: Record<string, unknown>
  satisfied: boolean
  /** 事件 id / metric_id / step_id（宿主侧证据，模型无法伪造） */
  satisfied_by?: string
}

export interface PipelineGoal {
  goal_id: string
  pipeline_id: string
  /** ≤ 4000 字符（对齐 `MAX_THREAD_GOAL_OBJECTIVE_CHARS`） */
  objective: string
  status: GoalStatus
  acceptance: AcceptanceCriterion[]
  token_budget: number | null
  tokens_used: number
  time_budget_sec: number | null
  time_used_seconds: number
  created_at: string
  updated_at: string
}

/** `createGoalFromRun` 的输入（只取需要的字段，避免与 PipelineRecord 耦合） */
export interface GoalSourceRun {
  pipeline_id: string
  title: string
  problem_statement?: string
  /** 用户可选补充（拼接后仍受 4000 字符限制） */
  extra?: string
  token_budget?: number | null
  time_budget_sec?: number | null
  acceptance?: AcceptanceCriterion[]
}

/** 对齐 `MAX_THREAD_GOAL_OBJECTIVE_CHARS`（codex protocol.rs:4638） */
export const MAX_GOAL_OBJECTIVE_CHARS = 4000

/** objective 超限时拒绝创建（不截断：截断可能把限制条件切掉） */
export class GoalObjectiveTooLongError extends Error {
  readonly length: number
  readonly limit: number
  constructor(length: number, limit = MAX_GOAL_OBJECTIVE_CHARS) {
    super(
      `目标描述（objective）过长：${length} 字符 > 上限 ${limit}；请精简任务标题/问题描述/补充说明后再创建。`,
    )
    this.name = 'GoalObjectiveTooLongError'
    this.length = length
    this.limit = limit
    Object.assign(this, { status: 422 })
  }
}

/** 角色判决里代表「未达成」的取值（与 pipelineEngine 的 verdict 词表一致） */
export const FAILED_VERDICTS = new Set([
  'Failed',
  'Rejected',
  'Reject',
  'Bad',
  'NotBetter',
  'NeedsRevision',
])

function nowIso(): string {
  return new Date().toISOString()
}

function newGoalId(): string {
  return `goal_${crypto.randomBytes(6).toString('hex')}`
}

function newCriterionId(kind: AcceptanceKind, index: number): string {
  return `ac_${kind}_${index}`
}

// ---------------------------------------------------------------------------
// 创建
// ---------------------------------------------------------------------------

/** objective = title + problem_statement（+ 可选补充）；默认模板见 §4.2 */
export function buildObjective(run: GoalSourceRun): string {
  const parts = [run.title.trim(), (run.problem_statement ?? '').trim(), (run.extra ?? '').trim()]
  return parts.filter((part) => part.length > 0).join('\n\n')
}

/**
 * 默认 acceptance 模板（§4.2）：
 * - `node_succeeded: method_code_auditor`（完整性审计通过）
 * - `integrity_passed`（CoE 计算值为 true）
 */
export function defaultAcceptance(): AcceptanceCriterion[] {
  return [
    {
      id: newCriterionId('node_succeeded', 0),
      kind: 'node_succeeded',
      spec: { node: 'method_code_auditor' },
      satisfied: false,
    },
    {
      id: newCriterionId('integrity_passed', 1),
      kind: 'integrity_passed',
      spec: {},
      satisfied: false,
    },
  ]
}

export function createCriterion(
  kind: AcceptanceKind,
  spec: Record<string, unknown>,
  index = 0,
): AcceptanceCriterion {
  return { id: newCriterionId(kind, index), kind, spec, satisfied: false }
}

/**
 * 从 run 创建 goal。objective > 4000 字符 → **抛错拒绝创建**（不是截断）。
 */
export function createGoalFromRun(run: GoalSourceRun, at: string = nowIso()): PipelineGoal {
  const objective = buildObjective(run)
  if (objective.length > MAX_GOAL_OBJECTIVE_CHARS) {
    throw new GoalObjectiveTooLongError(objective.length)
  }
  return {
    goal_id: newGoalId(),
    pipeline_id: run.pipeline_id,
    objective,
    status: 'active',
    acceptance: run.acceptance ? run.acceptance.map((item) => ({ ...item })) : defaultAcceptance(),
    token_budget:
      typeof run.token_budget === 'number' && Number.isFinite(run.token_budget)
        ? run.token_budget
        : null,
    tokens_used: 0,
    time_budget_sec:
      typeof run.time_budget_sec === 'number' && Number.isFinite(run.time_budget_sec)
        ? run.time_budget_sec
        : null,
    time_used_seconds: 0,
    created_at: at,
    updated_at: at,
  }
}

// ---------------------------------------------------------------------------
// acceptance 判定（宿主侧，纯函数）
// ---------------------------------------------------------------------------

export interface GoalMetricLike {
  metric_id: string
  name: string
  value: number
}

export interface GoalEvaluationContext {
  steps?: Array<Pick<PipelineStepArtifact, 'step_id' | 'role_id' | 'verdict' | 'output'>> | undefined
  state?: Pick<
    PipelineStateSnapshot,
    'integrity' | 'coe_audit' | 'best_artifact' | 'comparison'
  > | null
  /** R3 metric ledger（未落地时留空，判定退化为 state 里的宿主计算值） */
  metrics?: GoalMetricLike[]
  /** 宿主记录的显式用户批准（step_id / role_id / '*'） */
  approvals?: string[]
}

export interface AcceptanceEvaluation {
  acceptance: AcceptanceCriterion[]
  allSatisfied: boolean
}

function resolveMetric(
  spec: Record<string, unknown>,
  ctx: GoalEvaluationContext,
): { value: number; evidence: string } | null {
  const name = typeof spec.metric === 'string' && spec.metric.trim() ? spec.metric.trim() : ''
  if (!name) return null
  for (const record of ctx.metrics ?? []) {
    if (record.name === name) return { value: record.value, evidence: record.metric_id }
  }
  const best = ctx.state?.best_artifact?.primary_metric_value
  const comparison = ctx.state?.comparison
  if (name === 'delta') {
    if (typeof comparison?.delta === 'number') {
      return { value: comparison.delta, evidence: 'state:comparison.delta' }
    }
    return null
  }
  if (
    (name === 'primary_metric' || name === 'primary_metric_value' || name === 'val_score') &&
    typeof best === 'number'
  ) {
    return { value: best, evidence: 'state:best_artifact.primary_metric_value' }
  }
  if (name === 'baseline_metric_value' && typeof comparison?.baseline_metric_value === 'number') {
    return { value: comparison.baseline_metric_value, evidence: 'state:comparison.baseline' }
  }
  if (name === 'candidate_metric_value' && typeof comparison?.candidate_metric_value === 'number') {
    return { value: comparison.candidate_metric_value, evidence: 'state:comparison.candidate' }
  }
  return null
}

function evaluateCriterion(
  criterion: AcceptanceCriterion,
  ctx: GoalEvaluationContext,
): AcceptanceCriterion {
  switch (criterion.kind) {
    case 'node_succeeded': {
      const node = typeof criterion.spec.node === 'string' ? criterion.spec.node : ''
      if (!node) return { ...criterion, satisfied: false }
      const hit = (ctx.steps ?? []).find(
        (step) => step.role_id === node && !FAILED_VERDICTS.has(String(step.verdict ?? '')),
      )
      return hit
        ? { ...criterion, satisfied: true, satisfied_by: hit.step_id }
        : { ...criterion, satisfied: false }
    }
    case 'integrity_passed': {
      const passed =
        ctx.state?.integrity?.passed === true || ctx.state?.coe_audit?.integrity_passed === true
      return passed
        ? { ...criterion, satisfied: true, satisfied_by: 'state:integrity' }
        : { ...criterion, satisfied: false }
    }
    case 'metric_at_least': {
      const resolved = resolveMetric(criterion.spec, ctx)
      const min = Number(criterion.spec.min)
      if (!resolved || !Number.isFinite(min)) return { ...criterion, satisfied: false }
      return resolved.value >= min
        ? { ...criterion, satisfied: true, satisfied_by: resolved.evidence }
        : { ...criterion, satisfied: false }
    }
    case 'user_approved': {
      const approvals = ctx.approvals ?? []
      const wanted =
        typeof criterion.spec.step_id === 'string'
          ? criterion.spec.step_id
          : typeof criterion.spec.role === 'string'
            ? criterion.spec.role
            : '*'
      const hit = approvals.find((item) => item === wanted || item === '*')
      return hit
        ? { ...criterion, satisfied: true, satisfied_by: `approval:${hit}` }
        : { ...criterion, satisfied: false }
    }
    default:
      return { ...criterion, satisfied: false }
  }
}

/**
 * 重新计算全部 acceptance（**不采信模型自述**：只看 step 结果 / host state / approvals）。
 */
export function evaluateAcceptance(
  goal: PipelineGoal,
  ctx: GoalEvaluationContext,
): AcceptanceEvaluation {
  const acceptance = goal.acceptance.map((criterion) => evaluateCriterion(criterion, ctx))
  return {
    acceptance,
    allSatisfied: acceptance.length > 0 && acceptance.every((item) => item.satisfied),
  }
}

/** 未满足项（注入 continuation 用） */
export function unmetCriteria(goal: PipelineGoal): AcceptanceCriterion[] {
  return goal.acceptance.filter((item) => !item.satisfied)
}

/** 人读的单条 acceptance（`metric_at_least: val_score >= 0.8`） */
export function describeCriterion(criterion: AcceptanceCriterion): string {
  switch (criterion.kind) {
    case 'node_succeeded':
      return `${criterion.kind}: ${String(criterion.spec.node ?? '?')}`
    case 'metric_at_least': {
      const metric = String(criterion.spec.metric ?? '?')
      const min = criterion.spec.min
      return `${criterion.kind}: ${metric} >= ${min === undefined ? '?' : String(min)}`
    }
    case 'integrity_passed':
      return criterion.kind
    case 'user_approved': {
      const target = criterion.spec.step_id ?? criterion.spec.role ?? 'any'
      return `${criterion.kind}: ${String(target)}`
    }
    default:
      return criterion.kind
  }
}

// ---------------------------------------------------------------------------
// 状态机
// ---------------------------------------------------------------------------

export const GOAL_TERMINAL_STATUSES = new Set<GoalStatus>([
  'complete',
  'blocked',
  'usage_limited',
  'budget_limited',
])

export function isGoalTerminal(status: GoalStatus): boolean {
  return GOAL_TERMINAL_STATUSES.has(status)
}

/** 允许的迁移（§4.2 表；非法迁移直接拒绝并抛错，便于测试发现状态机漏洞） */
const GOAL_TRANSITIONS: Record<GoalStatus, GoalStatus[]> = {
  active: ['complete', 'blocked', 'paused', 'usage_limited', 'budget_limited'],
  paused: ['active'],
  blocked: ['active'],
  usage_limited: ['active'],
  budget_limited: ['active'],
  complete: [],
}

export interface TransitionOptions {
  reason?: string
  acceptance?: AcceptanceCriterion[]
  at?: string
  tokensUsed?: number
  timeUsedSeconds?: number
}

/** 纯状态迁移（返回新对象；不修改入参） */
export function transitionGoal(
  goal: PipelineGoal,
  to: GoalStatus,
  options: TransitionOptions = {},
): PipelineGoal {
  const allowed = GOAL_TRANSITIONS[goal.status] ?? []
  if (goal.status !== to && !allowed.includes(to)) {
    throw new Error(`非法 goal 状态迁移：${goal.status} → ${to}（goal_id=${goal.goal_id}）`)
  }
  const at = options.at ?? nowIso()
  const next: PipelineGoal = {
    ...goal,
    status: to,
    acceptance: (options.acceptance ?? goal.acceptance).map((item) => ({ ...item })),
    tokens_used:
      typeof options.tokensUsed === 'number' ? options.tokensUsed : goal.tokens_used,
    time_used_seconds:
      typeof options.timeUsedSeconds === 'number'
        ? options.timeUsedSeconds
        : goal.time_used_seconds,
    updated_at: at,
  }
  return next
}

/**
 * 宿主侧一次结算：先按 acceptance 重算，再决定是否 `active → complete`。
 * 模型声明的「完成」不会直接改变状态，只有 acceptance 全满足才会。
 */
export function settleGoal(
  goal: PipelineGoal,
  ctx: GoalEvaluationContext,
  usage?: { tokensUsed?: number; timeUsedSeconds?: number },
): { goal: PipelineGoal; changed: boolean; allSatisfied: boolean } {
  const evaluation = evaluateAcceptance(goal, ctx)
  const withUsage: PipelineGoal = {
    ...goal,
    acceptance: evaluation.acceptance,
    tokens_used:
      typeof usage?.tokensUsed === 'number' ? usage.tokensUsed : goal.tokens_used,
    time_used_seconds:
      typeof usage?.timeUsedSeconds === 'number' ? usage.timeUsedSeconds : goal.time_used_seconds,
  }
  if (goal.status === 'active' && evaluation.allSatisfied) {
    const completed = transitionGoal(withUsage, 'complete', { acceptance: evaluation.acceptance })
    return { goal: completed, changed: true, allSatisfied: true }
  }
  const changed =
    JSON.stringify(withUsage.acceptance) !== JSON.stringify(goal.acceptance) ||
    withUsage.tokens_used !== goal.tokens_used ||
    withUsage.time_used_seconds !== goal.time_used_seconds
  return { goal: changed ? { ...withUsage, updated_at: nowIso() } : goal, changed, allSatisfied: evaluation.allSatisfied }
}

/** goal 终态 → run 终态（§4.2 / §4.6） */
export function goalRunStatus(
  status: GoalStatus,
): 'running' | 'paused' | 'blocked' | 'budget_exhausted' | 'completed' {
  switch (status) {
    case 'complete':
      return 'completed'
    case 'blocked':
      return 'blocked'
    case 'usage_limited':
    case 'budget_limited':
      return 'budget_exhausted'
    case 'paused':
      return 'paused'
    case 'active':
    default:
      return 'running'
  }
}

// ---------------------------------------------------------------------------
// 阻塞声明（模型只能声明，宿主校验）
// ---------------------------------------------------------------------------

export interface BlockRequest {
  reason: string
  needs: string
}

/** 宿主接受阻塞声明的默认门槛：同一节点连续失败 ≥ N 次 */
export const DEFAULT_BLOCK_MIN_FAILURES = 2

/** 「缺少外部资源」的可识别关键词（宿主侧白名单，模型不能靠措辞强行通过） */
export const EXTERNAL_RESOURCE_PATTERN =
  /(gpu|显存|显卡|cuda|数据|dataset|数据集|下载|网络|墙|代理|凭据|credential|token|api\s*key|权限|permission|额度|quota|磁盘|disk|内存|oom|license|授权|环境|镜像|image)/i

export interface BlockValidationContext {
  /** 该角色最近连续失败次数（宿主从 steps 统计） */
  consecutiveFailures?: number
  minFailures?: number
}

export interface BlockValidation {
  accepted: boolean
  detail: string
}

/**
 * 宿主校验 `report_blocked`：**模型不能单方面宣布阻塞**。
 * 接受条件（满足任一）：
 * 1. 同一节点连续失败 ≥ `minFailures`（默认 2）——宿主从 `pipeline_steps` 统计；
 * 2. `needs` 明确指向缺失的外部资源（GPU / 数据 / 网络 / 凭据 / 磁盘 …）。
 */
export function validateBlockRequest(
  request: BlockRequest,
  ctx: BlockValidationContext = {},
): BlockValidation {
  const reason = (request.reason ?? '').trim()
  const needs = (request.needs ?? '').trim()
  if (!reason) {
    return { accepted: false, detail: 'report_blocked 需要 reason（一句话说明为什么推进不下去）' }
  }
  const minFailures = ctx.minFailures ?? DEFAULT_BLOCK_MIN_FAILURES
  const failures = ctx.consecutiveFailures ?? 0
  if (failures >= minFailures) {
    return {
      accepted: true,
      detail: `同一节点已连续失败 ${failures} 次（≥ ${minFailures}），宿主接受阻塞声明`,
    }
  }
  if (needs && EXTERNAL_RESOURCE_PATTERN.test(needs)) {
    return { accepted: true, detail: `阻塞原因指向缺失的外部资源：${needs}` }
  }
  return {
    accepted: false,
    detail:
      '宿主未接受阻塞声明：同一节点尚未连续失败到阈值，且 needs 未指向缺失的外部资源。' +
      '请继续尝试其他做法（换命令/换依赖/缩小范围），确实无法推进时再报告。',
  }
}

/** 统计某角色最近连续失败次数 */
export function consecutiveFailures(
  steps: Array<Pick<PipelineStepArtifact, 'role_id' | 'verdict'>>,
  roleId: string,
): number {
  let count = 0
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]
    if (step.role_id !== roleId) continue
    if (FAILED_VERDICTS.has(String(step.verdict ?? ''))) count += 1
    else break
  }
  return count
}
