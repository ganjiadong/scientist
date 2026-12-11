/**
 * R8 · 受控派生（规格 §3.3）
 *
 * 宿主侧职责（按规格顺序）：
 * 1. **模板校验**：`role_id` ∈ 父角色 `can_spawn`；`budget_overrides` ≤ 父级剩余 50%；
 * 2. **作用域分配**：`scope_id` 决定 workspace 分支目录与事件 `scope_key`；
 * 3. **独立上下文**：子 Agent **不继承**父 transcript（只拿 manifest + AGENTS.md + task + inputs）；
 * 4. **并发闸门**：由调用方用 `concurrency.ts` 的信号量包住；
 * 5. **结果回传**：只回结构化摘要（≤ 240 字符），不回 transcript；
 * 6. R2B §8.3：`acceptance` 必填（否则子 Agent 无法判定“做完没有”）。
 */
import { getRolePrompt } from '../../roles/registry'
import { canSpawnRole, CHILD_BUDGET_SHARE, isDepthAllowed, MAX_SPAWN_DEPTH, spawnableRolesOf } from './registry'
import { allocateChildBudget, childCostCapUsd, type BudgetOverrideVerdict } from './budget'
import type {
  ParentBudgetRemaining,
  SpawnSubagentRequest,
  SubagentStatus,
  SubagentSummary,
} from './types'
import type { AgentBudget } from '../types'

/** 回传摘要的字符上限（§3.3 第 5 点） */
export const SUBAGENT_SUMMARY_MAX_CHARS = 240

export interface SpawnValidationInput {
  parent_role_id: string
  request: unknown
  remaining: ParentBudgetRemaining
  /** 子 Agent 自己的深度（父 = 1 → 子 = 2） */
  depth: number
  /** 父角色组的默认预算（子 Agent 同组时用） */
  base_budget: AgentBudget
  /** 已在运行的 scope（同一 scope 不允许重复派生） */
  active_scopes?: string[]
}

export interface SpawnValidation {
  ok: boolean
  errors: string[]
  request: SpawnSubagentRequest | null
  budget: BudgetOverrideVerdict | null
  /** 子 Agent 的美元上限（父级剩余 50%） */
  cost_cap_usd: number | null
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 只接受结构化的 `acceptance`（§4.2 `AcceptanceCriterion` 的壳） */
function normalizeAcceptance(raw: unknown): SpawnSubagentRequest['acceptance'] {
  if (!Array.isArray(raw)) return undefined
  const out: NonNullable<SpawnSubagentRequest['acceptance']> = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const kind = asString(record.kind)
    if (!kind) continue
    out.push({
      ...(asString(record.id) ? { id: asString(record.id) } : {}),
      kind,
      ...(record.spec && typeof record.spec === 'object'
        ? { spec: record.spec as Record<string, unknown> }
        : {}),
    })
  }
  return out.length > 0 ? out : undefined
}

/** 派生前校验（纯函数：不 spawn、不写事件） */
export function validateSpawnRequest(input: SpawnValidationInput): SpawnValidation {
  const errors: string[] = []
  const raw = (input.request ?? {}) as Record<string, unknown>
  const roleId = asString(raw.role_id)
  const scopeId = asString(raw.scope_id)
  const task = asString(raw.task)
  const acceptance = normalizeAcceptance(raw.acceptance)
  const inputs = Array.isArray(raw.inputs)
    ? raw.inputs.map((item) => asString(item)).filter(Boolean)
    : []
  const budgetOverrides =
    raw.budget_overrides && typeof raw.budget_overrides === 'object'
      ? (raw.budget_overrides as SpawnSubagentRequest['budget_overrides'])
      : undefined

  // 1) 白名单（`can_spawn` 是唯一判据，硬编码调用一样被拒）
  if (!roleId) {
    errors.push('role_id 必填')
  } else if (!getRolePrompt(roleId)) {
    errors.push(`未知角色：${roleId}`)
  } else if (!canSpawnRole(input.parent_role_id, roleId)) {
    const allowed = spawnableRolesOf(input.parent_role_id)
    errors.push(
      `角色 ${input.parent_role_id} 不可派生 ${roleId}` +
        (allowed.length > 0 ? `（可派生：${allowed.join(', ')}）` : '（该角色 can_spawn 为空）'),
    )
  }
  // 2) 深度（§3.1：嵌套 ≤ 2 层）
  if (!isDepthAllowed(input.depth)) {
    errors.push(`嵌套深度 ${input.depth} 超过上限 ${MAX_SPAWN_DEPTH}（父 run → 子 → 孙为止）`)
  }
  // 3) 作用域 / 任务
  if (!scopeId) errors.push('scope_id 必填（决定分支目录与事件 scope_key）')
  if (!task) errors.push('task 必填（子 Agent 不继承父对话，只能靠它知道要做什么）')
  if (task.length > 4000) errors.push('task 超过 4000 字符，请拆小或写进文件让子 Agent 自己读')
  for (const input_path of inputs) {
    if (input_path.includes('..')) errors.push(`inputs 含越界路径：${input_path}`)
  }
  // 4) R2B §8.3：acceptance 必填
  if (!acceptance) {
    errors.push('acceptance 必填（子 Agent 需要可判定的完成条件，如 {kind:"metric_at_least",spec:{...}}）')
  }
  // 5) 作用域去重
  if (scopeId && (input.active_scopes ?? []).includes(scopeId)) {
    errors.push(`scope ${scopeId} 已有子 Agent 在运行（同一分支不重复派生）`)
  }

  let budget: BudgetOverrideVerdict | null = null
  if (errors.length === 0) {
    budget = allocateChildBudget({
      base: input.base_budget,
      ...(budgetOverrides ? { overrides: budgetOverrides } : {}),
      remaining: input.remaining,
    })
    if (!budget.ok) errors.push(...budget.errors)
  }

  return {
    ok: errors.length === 0,
    errors,
    request:
      errors.length === 0
        ? {
            role_id: roleId,
            scope_id: scopeId,
            task,
            ...(inputs.length > 0 ? { inputs } : {}),
            ...(acceptance ? { acceptance } : {}),
            ...(budgetOverrides ? { budget_overrides: budgetOverrides } : {}),
          }
        : null,
    budget,
    cost_cap_usd: childCostCapUsd(input.remaining),
  }
}

export interface SubagentRunOutcome {
  verdict?: string
  summary?: string
  metrics?: Array<{ name: string; value: number; metric_id?: string }>
  files_touched?: string[]
  cost_usd?: number
  steps?: number
  acceptance_met?: boolean
  error?: string
  status?: SubagentStatus
}

/**
 * 子 Agent 运行结果 → 回传父 Agent 的结构化摘要。
 * **不含 transcript**：父 Agent 需要细节就自己 `read_file` / `grep`。
 */
export function buildSubagentSummary(input: {
  subagent_id: string
  role_id: string
  scope_id: string
  depth: number
  outcome: SubagentRunOutcome
}): SubagentSummary {
  const outcome = input.outcome
  const summary = (outcome.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, SUBAGENT_SUMMARY_MAX_CHARS)
  const cost = Number(outcome.cost_usd)
  return {
    scope_id: input.scope_id,
    subagent_id: input.subagent_id,
    role_id: input.role_id,
    status: outcome.status ?? (outcome.error ? 'failed' : 'succeeded'),
    verdict: (outcome.verdict ?? '').trim(),
    summary,
    metrics: (outcome.metrics ?? []).slice(0, 20),
    files_touched: [...new Set(outcome.files_touched ?? [])].slice(0, 40),
    cost_usd: Number.isFinite(cost) && cost > 0 ? Math.round(cost * 1e6) / 1e6 : 0,
    steps: Math.max(0, Math.floor(Number(outcome.steps) || 0)),
    acceptance_met: outcome.acceptance_met === true,
    ...(outcome.error ? { error: outcome.error.slice(0, 400) } : {}),
    depth: input.depth,
  }
}

/** 滚动提示：写进 `spawn_subagent` 工具说明（模型侧可读，不进 prompt 正文） */
export const SPAWN_TOOL_DESCRIPTION = [
  '派生一个子 Agent 在当前分支（scope）里独立完成任务，并阻塞到它自停为止。',
  `- role_id 必须在你的 can_spawn 白名单内；acceptance 必填；嵌套深度 ≤ ${MAX_SPAWN_DEPTH}。`,
  `- 子 Agent 不继承你的对话历史；budget_overrides 不得超过你剩余预算的 ${CHILD_BUDGET_SHARE * 100}%。`,
  '- 拿回的是结构化摘要（status/verdict/metrics/files_touched/cost_usd/steps），不是它的 transcript。',
].join('\n')
