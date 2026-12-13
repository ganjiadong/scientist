/**
 * 流水线的纯投影 / 格式化辅助（从 `server/pipelineEngine.ts` 抽出）。
 *
 * 这里只放**无状态**、不碰调度与状态迁移的函数：
 * - 进度与阶段投影（`buildStageViews` / `buildProgressView`，前端 StageBar 的数据来源）；
 * - steer 队列的兼容视图（`pendingInput` getter、按 session 分组、清空）；
 * - 指标台账 / 工作区 HEAD 的读取；
 * - 角色 schema 声明字段注入、取消错误构造、时间与 ID 生成。
 *
 * 入参用「结构宿主」（`ProgressHost` / `SteerQueueHost` 等），引擎的 `PipelineRecord` 天然满足，
 * 因此本模块不需要反向 import 引擎（避免循环依赖）。
 */
import crypto from 'node:crypto'
import type {
  AgentRoleBindingView,
  PipelineBudgetConfig,
  PipelineMetricView,
  PipelineProgressView,
  PipelineStageProgressView,
  PipelineStateSnapshot,
  PipelineStatus,
} from '../../frontend/src/api/types'
import type { AgentWorkspaceLike, RoleManifest, TurnInput } from '../agent/types'
import type { MetricRecord } from '../evidence/types'
import { getRoleOutputHint, getRoleOutputSchema } from '../llm'
import { ALL_STAGES, STAGE_LABELS } from '../roles'

// ---------------------------------------------------------------------------
// 时间 / ID
// ---------------------------------------------------------------------------
export function nowIso(): string {
  return new Date().toISOString()
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`
}

// ---------------------------------------------------------------------------
// R3（§8）：steer 队列（按 session 分组 + `run.pendingInput` 兼容 getter）
// ---------------------------------------------------------------------------

/** 只依赖 steer 队列字段的最小宿主（`PipelineRecord` 结构满足） */
export interface SteerQueueHost {
  pendingInputBySession: Map<string, TurnInput[]>
  fallbackPendingInput?: TurnInput[]
  activeSessionId: string | null
}

/** 取（必要时建）某个 session 的内存 steer 队列 */
export function sessionQueueOf(run: SteerQueueHost, sessionId: string): TurnInput[] {
  const existing = run.pendingInputBySession.get(sessionId)
  if (existing) return existing
  const created: TurnInput[] = []
  run.pendingInputBySession.set(sessionId, created)
  return created
}

/**
 * `run.pendingInput` 的取值规则（旧代码的兼容视图）：
 * 有 active session → 该 session 的队列；否则 → run 级兜底队列。
 * 返回的都是**数组本体**（`push` / `splice` 语义与旧代码一致）。
 */
export function currentPendingInput(run: SteerQueueHost): TurnInput[] {
  const active = run.activeSessionId
  if (active) return sessionQueueOf(run, active)
  if (!Array.isArray(run.fallbackPendingInput)) run.fallbackPendingInput = []
  return run.fallbackPendingInput
}

/** 给 `run` 挂上 `pendingInput` getter（不可枚举：`{...run}` 不会把它带进序列化） */
export function attachPendingInputView(run: SteerQueueHost): void {
  Object.defineProperty(run, 'pendingInput', {
    configurable: true,
    enumerable: false,
    get(): TurnInput[] {
      return currentPendingInput(run)
    },
  })
}

/** 清空全部 steer 队列（restart / 换 goal 时用；等价于旧的 `run.pendingInput = []`） */
export function clearPendingInputs(run: SteerQueueHost): void {
  run.pendingInputBySession.clear()
  run.fallbackPendingInput = []
  run.activeSessionId = null
}

// ---------------------------------------------------------------------------
// 证据 / 工作区
// ---------------------------------------------------------------------------

/** 只依赖台账字段的最小宿主 */
export interface MetricLedgerHost {
  id: string
  state: PipelineStateSnapshot
}

/** R3：`state.metric_ledger`（只增字段）→ `MetricRecord[]`（缺省字段补全，旧记录兼容） */
export function ledgerOf(run: MetricLedgerHost): MetricRecord[] {
  const views: PipelineMetricView[] = run.state.metric_ledger ?? []
  return views.map((view) => ({
    metric_id: view.metric_id,
    pipeline_id: view.pipeline_id ?? run.id,
    idea_id: view.idea_id ?? null,
    attempt_id: view.attempt_id,
    name: view.name,
    value: view.value,
    higher_is_better: view.higher_is_better,
    split: view.split,
    seed: view.seed,
    config_hash: view.config_hash,
    code_git_sha: view.code_git_sha,
    protocol_hash: view.protocol_hash,
    source: view.source,
    source_ref: view.source_ref,
    created_at: view.created_at,
  }))
}

/** R3：工作区 HEAD（DiskFileWorkspace 结构满足；不可用时返回 null，不编造） */
export function headShaOf(workspace: AgentWorkspaceLike | null | undefined): string | null {
  if (!workspace) return null
  const probe = workspace as unknown as { getHeadSha?: () => string | null }
  if (typeof probe.getHeadSha !== 'function') return null
  try {
    return probe.getHeadSha() ?? null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 角色 schema（单一真相：server/llm/schemas/roleOutputs.ts）
// ---------------------------------------------------------------------------

export const CODING_ROLES = new Set([
  'baseline_coder',
  'subset_coder',
  'subset_engineer',
  'fullset_coder',
  'fullset_engineer',
  'ablation_coder',
])

/** 角色结构化输出提示（单一真相：server/llm/schemas/roleOutputs.ts） */
export function roleJsonSchemaHint(roleId: string): string {
  return getRoleOutputHint(roleId)
}

/**
 * R3（§3.4）：编码类角色的 submit_result 增加**声明**字段（只增不改）。
 * - `primary_metric_name`：声明的主指标名
 * - `metric_source_task_id`：它认为这个数字来自哪次 exec_command
 * - `verdict_evidence`：可选，引用了哪些台账条目（met_...）
 * 字段是「可选」的：旧 payload 仍能通过 schema，但声明校验会把「缺来源」的声明的数字判为不可入账。
 */
export function withClaimFields(
  roleId: string,
  schema: Record<string, unknown>,
): Record<string, unknown> {
  if (!CODING_ROLES.has(roleId)) return schema
  const properties =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, unknown>)
      : {}
  const extra: Record<string, unknown> = {
    primary_metric_name: {
      type: 'string',
      description: '声明的主指标名（必须与 [PF_METRIC] / metrics.json 里的 name 一致）',
    },
    metric_source_task_id: {
      type: 'string',
      description: '该数字来自哪次 exec_command 的 task_id（宿主用它核对台账实测值）',
    },
    verdict_evidence: {
      type: 'array',
      items: { type: 'string' },
      description: '可选：引用了哪些台账条目（met_...）',
    },
    code_git_sha: {
      type: 'string',
      description: '可选：产生该指标的 git commit（宿主会与当前 HEAD 核对；不一致会要求重跑）',
    },
  }
  return { ...schema, properties: { ...properties, ...extra } }
}

/**
 * R2 B 波：`AgentRoleBindingView` → `RoleManifest`（B 波的 `buildRoleManifest`）。
 * 只读绑定字段，schema 仍以 `server/llm/schemas/roleOutputs.ts` 为单一真相。
 */
export function buildRoleManifest(roleId: string, binding: AgentRoleBindingView): RoleManifest {
  return {
    role_id: roleId,
    display_name: binding.display_name,
    group: binding.group,
    system_prompt: binding.system_prompt,
    output_schema: withClaimFields(roleId, getRoleOutputSchema(roleId)),
    output_schema_hint: roleJsonSchemaHint(roleId),
    temperature: binding.temperature,
    max_tokens: binding.max_tokens,
  }
}

/** 把本地取消信号转成与 LLM 层一致的 aborted 错误（不走 pauseOnFailure） */
export function abortErrorOf(signal: AbortSignal): Error {
  const reason = signal.reason
  const message =
    reason instanceof Error && reason.message ? `已取消：${reason.message}` : '流水线已取消'
  return Object.assign(new Error(message), {
    name: 'AbortError',
    kind: 'aborted',
    retryable: false,
  })
}

// ---------------------------------------------------------------------------
// 进度 / 阶段投影（前端 StageBar 与 Telemetry 条的数据来源）
// ---------------------------------------------------------------------------

/** 只依赖进度字段的最小宿主（`PipelineRecord` 结构满足） */
export interface ProgressHost {
  status: PipelineStatus
  current_stage: number
  current_role: string | null
  stageEntered: Record<number, number>
  budget: PipelineBudgetConfig
  state: PipelineStateSnapshot
}

/** 六阶段状态投影（每阶段一行：status / active / entered / detail） */
export function buildStageViews(run: ProgressHost): PipelineStageProgressView[] {
  return ALL_STAGES.map((stage) => {
    const status = run.state.stage_status[String(stage)] ?? 'pending'
    const active =
      (run.status === 'running' || run.status === 'paused' || run.status === 'awaiting_review') &&
      run.current_stage === stage
    let detail = '等待进入'
    if (stage === 1) {
      detail = `局限 ${run.state.limitations?.limitations?.length ?? 0} · 种子 ${run.state.seed_ideas.length}`
    } else if (stage === 2) {
      detail = `Good ${run.state.good_ideas.length} · 淘汰 ${run.state.eliminated_ideas.length}`
    } else if (stage === 3) {
      detail = run.state.h_best
        ? `h_best: ${run.state.h_best.idea_id ?? run.state.h_best.title}`
        : '待选择最优想法'
    } else if (stage === 4) {
      detail = run.state.comparison ? `Δ=${run.state.comparison.delta?.toFixed(3) ?? '0'}` : '待消融比较'
    } else if (stage === 5) {
      const bestScore = run.state.peer_reviews.reduce(
        (acc, item) => Math.max(acc, item.score ?? 0),
        0,
      )
      detail = bestScore > 0 ? `最高审稿分 ${bestScore.toFixed(1)}` : '待初稿与评审'
    } else if (stage === 6) {
      detail = run.state.integrity?.passed ? '完整性审计通过' : '待终审'
    }
    return {
      stage,
      label: STAGE_LABELS[stage],
      status,
      active,
      entered: run.stageEntered[stage] ?? 0,
      active_role: active ? run.current_role : null,
      detail,
    }
  })
}

/** 进度汇总（`PipelineProgressView`：阶段 + 计数 + 预算用量 + h_best + 结因） */
export function buildProgressView(run: ProgressHost): PipelineProgressView {
  const stages = buildStageViews(run)
  const scores = run.state.peer_reviews
    .map((r) => r.score)
    .filter((v): v is number => typeof v === 'number')
  return {
    stages,
    current_stage: run.current_stage,
    limitations: run.state.limitations?.limitations?.length ?? 0,
    seed_ideas: run.state.seed_ideas.length,
    good_ideas: run.state.good_ideas.length,
    eliminated_ideas: run.state.eliminated_ideas.length,
    best_review_score: scores.length > 0 ? Math.max(...scores) : null,
    agent_calls: run.state.total_agent_calls,
    total_agent_budget: run.budget.max_total_agent_calls,
    loop_counters: { ...run.state.loops },
    h_best_id: run.state.h_best?.idea_id ?? null,
    h_best_title: run.state.h_best?.title ?? null,
    finished_reason: run.state.finished_reason,
  }
}
