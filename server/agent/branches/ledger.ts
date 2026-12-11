/**
 * R8 · 分支记账（规格 §3.4 / §3.9）
 *
 * 一个 idea 分支 = 一个 `scope_key`。记账口径：
 * - **成本 / token**：`pipeline_steps` 的 `cost_usd` / `prompt_tokens` / `completion_tokens`（每步已落库）；
 * - **attempt 数**：`pipeline_attempts`（R4），`usage_json` 作为缺 step 行时的兜底来源；
 * - **状态**：`IdeaScopeState.status`（seed / coding / good / waiting_gpu / eliminated …）。
 *
 * 这样 UI 的「分支看板」与 `idea_selector` 的成本输入**共用同一份纯函数**，不会两份口径打架。
 */
import { RUN_SCOPE_KEY } from '../../pipeline/workflow'

export interface BranchStepLike {
  scope_key?: string | null
  stage?: number | null
  cost_usd?: number | null
  prompt_tokens?: number | null
  completion_tokens?: number | null
  role_id?: string
}

export interface BranchAttemptLike {
  scope_key?: string | null
  node_id?: string | null
  status?: string | null
  usage_json?: string | null
}

export interface BranchUsage {
  scope_id: string
  cost_usd: number
  tokens: number
  steps: number
  attempts: number
  /** `IdeaScopeState.status`；缺省 `unknown` */
  status: string
  /** 该分支跑过的角色（去重，UI 展示“走到哪个 stage”） */
  roles: string[]
}

function round(value: number, digits = 6): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function usageCostOf(usageJson: string | null | undefined): { cost: number; tokens: number } {
  if (!usageJson) return { cost: 0, tokens: 0 }
  try {
    const parsed = JSON.parse(usageJson) as Record<string, unknown>
    const cost = Number(parsed.cost_usd)
    const input = Number(parsed.input_tokens ?? parsed.prompt_tokens)
    const output = Number(parsed.output_tokens ?? parsed.completion_tokens)
    return {
      cost: Number.isFinite(cost) && cost > 0 ? cost : 0,
      tokens:
        (Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0),
    }
  } catch {
    return { cost: 0, tokens: 0 }
  }
}

/**
 * 按 `scope_key` 汇总每个分支的成本 / token / 尝试次数。
 * `status` 来自调用方传入的 `scope_status`（`IdeaScopeState.status`）。
 */
export function branchUsageOf(input: {
  steps: BranchStepLike[]
  attempts?: BranchAttemptLike[]
  scope_status?: Record<string, string>
}): BranchUsage[] {
  const map = new Map<string, BranchUsage>()
  const ensure = (scopeId: string): BranchUsage => {
    let item = map.get(scopeId)
    if (!item) {
      item = {
        scope_id: scopeId,
        cost_usd: 0,
        tokens: 0,
        steps: 0,
        attempts: 0,
        status: input.scope_status?.[scopeId] ?? 'unknown',
        roles: [],
      }
      map.set(scopeId, item)
    }
    return item
  }

  for (const step of input.steps) {
    const scopeId = (step.scope_key ?? RUN_SCOPE_KEY) || RUN_SCOPE_KEY
    const item = ensure(scopeId)
    item.steps += 1
    const cost = Number(step.cost_usd)
    if (Number.isFinite(cost) && cost > 0) item.cost_usd += cost
    const tokens =
      (Number.isFinite(Number(step.prompt_tokens)) ? Number(step.prompt_tokens) : 0) +
      (Number.isFinite(Number(step.completion_tokens)) ? Number(step.completion_tokens) : 0)
    item.tokens += tokens
    const role = typeof step.role_id === 'string' ? step.role_id : ''
    if (role && !item.roles.includes(role)) item.roles.push(role)
  }

  for (const attempt of input.attempts ?? []) {
    const scopeId = (attempt.scope_key ?? RUN_SCOPE_KEY) || RUN_SCOPE_KEY
    const item = ensure(scopeId)
    item.attempts += 1
    // 兜底：没有任何 step 行（例如中断在 attempt 内）时，仍能记到成本
    if (item.steps === 0) {
      const { cost, tokens } = usageCostOf(attempt.usage_json)
      item.cost_usd += cost
      item.tokens += tokens
    }
  }

  return [...map.values()]
    .map((item) => ({ ...item, cost_usd: round(item.cost_usd) }))
    .sort((a, b) => a.scope_id.localeCompare(b.scope_id))
}

/**
 * `idea_selector` 的成本输入（§3.9：选择器必须在“性能提升”和“成本”之间权衡）。
 * 只列出 idea 作用域（`__run__` 是公共开销，不参与比较，但单独报一行）。
 */
export function renderBranchCosts(usage: BranchUsage[]): string {
  const ideas = usage.filter((item) => item.scope_id !== RUN_SCOPE_KEY)
  const shared = usage.find((item) => item.scope_id === RUN_SCOPE_KEY)
  const lines: string[] = ['## 各 idea 分支成本（宿主记账：pipeline_steps + pipeline_attempts）']
  if (shared) {
    lines.push(`- 公共开销（${RUN_SCOPE_KEY}，不参与比较）：$${shared.cost_usd} · ${shared.tokens} tokens · ${shared.steps} 步`)
  }
  if (ideas.length === 0) {
    lines.push('- （尚无 idea 分支记账）')
    return lines.join('\n')
  }
  for (const item of ideas) {
    lines.push(
      `- ${item.scope_id}：cost_usd=$${item.cost_usd} · tokens=${item.tokens} · steps=${item.steps}` +
        ` · attempts=${item.attempts} · status=${item.status}`,
    )
  }
  const cheapest = [...ideas].sort((a, b) => a.cost_usd - b.cost_usd)[0]
  const priciest = [...ideas].sort((a, b) => b.cost_usd - a.cost_usd)[0]
  if (cheapest && priciest && priciest.cost_usd > 0) {
    lines.push(
      `- 成本极差：最便宜 ${cheapest.scope_id}=$${cheapest.cost_usd} ↔ 最贵 ${priciest.scope_id}=$${priciest.cost_usd}`,
    )
  }
  lines.push(
    '选择规则：增益相同时选成本更低者；成本更高者必须给出可核对的多余增益（metric_id + 差值）。',
  )
  return lines.join('\n')
}

/** 预算分层：分支可用额 = run 预算按分支数均分（剩余部分，不预支已花掉的） */
export function branchBudgetShare(
  remainingCostUsd: number | null,
  branchCount: number,
): number | null {
  if (remainingCostUsd === null || !Number.isFinite(remainingCostUsd)) return null
  const count = Math.max(1, Math.floor(branchCount))
  return round(Math.max(0, remainingCostUsd) / count)
}
