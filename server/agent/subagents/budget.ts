/**
 * R8 · 分层预算（规格 §3.3 第 1 点 / §3.9：`run → branch(scope) → step`）
 *
 * 铁律：**子 Agent 的 `budget_overrides` 不得超过父级剩余预算的 50%**
 * （防止一个子 Agent 吃掉全部额度）。超限 → 拒绝派生，而不是静默截断。
 */
import type { AgentBudget } from '../types'
import type { ParentBudgetRemaining, SpawnSubagentRequest } from './types'
import { CHILD_BUDGET_SHARE } from './registry'

export interface BudgetOverrideVerdict {
  ok: boolean
  errors: string[]
  /** 通过校验后的子 Agent 预算（ok=false 时为 null） */
  allocated: AgentBudget | null
  /** 每个维度的父级剩余额度与本次分配（审计 / 事件用） */
  breakdown: Array<{ key: string; remaining: number | null; requested: number | null; cap: number | null }>
}

type Overrides = NonNullable<SpawnSubagentRequest['budget_overrides']>

/** 父级剩余预算（`used` 由调用方从 run 级用量算出） */
export function parentRemainingOf(
  budget: AgentBudget,
  used: { turns?: number; toolCalls?: number; wallClockMs?: number; costUsd?: number },
  costCapUsd: number | null,
): ParentBudgetRemaining {
  const left = (limit: number, spent = 0): number => Math.max(0, limit - Math.max(0, spent))
  return {
    turns: left(budget.maxTurns, used.turns ?? 0),
    tool_calls: left(budget.maxToolCalls, used.toolCalls ?? 0),
    wall_clock_ms: left(budget.maxWallClockMs, used.wallClockMs ?? 0),
    cost_usd: costCapUsd === null ? null : left(costCapUsd, used.costUsd ?? 0),
  }
}

function capOf(remaining: number | null): number | null {
  if (remaining === null) return null
  return Math.floor(remaining * CHILD_BUDGET_SHARE)
}

/**
 * 校验 `budget_overrides` 并算出子 Agent 的最终预算。
 * 未给 overrides 的维度 → 子 Agent 用角色默认预算，但同样受 50% 上限约束。
 */
export function allocateChildBudget(input: {
  base: AgentBudget
  overrides?: Overrides
  remaining: ParentBudgetRemaining
  roleBudget?: Partial<AgentBudget>
}): BudgetOverrideVerdict {
  const errors: string[] = []
  const breakdown: BudgetOverrideVerdict['breakdown'] = []
  const overrides = input.overrides ?? {}

  const pick = (
    key: 'maxTurns' | 'maxToolCalls' | 'maxWallClockMs',
    remaining: number,
    requested: number | undefined,
  ): number => {
    const cap = capOf(remaining)
    const want = typeof requested === 'number' && Number.isFinite(requested) ? requested : null
    breakdown.push({ key, remaining, requested: want, cap })
    if (cap !== null && want !== null && want > cap) {
      errors.push(`${key}=${want} 超过父级剩余 ${remaining} 的 ${CHILD_BUDGET_SHARE * 100}%（上限 ${cap}）`)
    }
    return Math.max(1, Math.min(want ?? cap ?? remaining, cap ?? Number.MAX_SAFE_INTEGER))
  }

  const maxTurns = pick('maxTurns', input.remaining.turns, overrides.max_turns)
  const maxToolCalls = pick('maxToolCalls', input.remaining.tool_calls, overrides.max_tool_calls)
  const maxWallClockMs = pick('maxWallClockMs', input.remaining.wall_clock_ms, overrides.max_wall_clock_ms)

  let costUsd: number | null = null
  if (input.remaining.cost_usd !== null) {
    const cap = capOf(input.remaining.cost_usd)
    const want =
      typeof overrides.max_cost_usd === 'number' && Number.isFinite(overrides.max_cost_usd)
        ? overrides.max_cost_usd
        : null
    breakdown.push({ key: 'max_cost_usd', remaining: input.remaining.cost_usd, requested: want, cap })
    if (cap !== null && want !== null && want > cap) {
      errors.push(
        `max_cost_usd=${want} 超过父级剩余 $${input.remaining.cost_usd} 的 ${CHILD_BUDGET_SHARE * 100}%（上限 $${cap}）`,
      )
    }
    costUsd = cap === null ? want : Math.min(want ?? cap, cap)
  }

  if (errors.length > 0) {
    return { ok: false, errors, allocated: null, breakdown }
  }

  return {
    ok: true,
    errors: [],
    allocated: {
      ...input.base,
      ...(input.roleBudget ?? {}),
      maxTurns,
      maxToolCalls,
      maxWallClockMs,
    },
    breakdown,
  }
}

/** 子 Agent 的美元上限（`AgentBudget` 没有 cost 维度，单独带出来） */
export function childCostCapUsd(remaining: ParentBudgetRemaining): number | null {
  return capOf(remaining.cost_usd)
}
