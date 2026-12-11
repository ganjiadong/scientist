/**
 * R5 · 成本 / token / 墙钟预算闸门（规格 §3.8 / D28）
 *
 * 纯函数：输入 = `PipelineBudgetConfig` + 当前累计用量，输出 = 命中的预算或告警。
 * 检查点由宿主调用（解释器每个节点开始 + Agent 循环每轮开始），命中 → **优雅停止**。
 */
import type { PipelineBudgetConfig } from '../../frontend/src/api/types'

/** 预警阈值（§3.8：70% / 90% 各推一条） */
export const BUDGET_WARN_RATIOS = [0.7, 0.9] as const

export interface BudgetUsage {
  /** 已累计花费（USD） */
  cost_usd: number
  /** 各阶段累计花费（USD） */
  cost_usd_by_stage: Record<number, number>
  /** run 累计 token（prompt + completion） */
  tokens_total: number
  /** 当前步骤累计 token（步骤间重置） */
  tokens_step: number
  /** 当前阶段（1-6） */
  stage: number
  /** run 累计墙钟（秒，不含人工审阅等待） */
  wall_clock_sec: number
  /** run 累计 agent 调用数 */
  agent_calls: number
}

export interface BudgetStop {
  key: string
  current: number
  limit: number
  message: string
  /** 已产出的最佳结果（写进 finished_reason，便于事后判断「停得值不值」） */
  best_effort?: string
}

export function emptyBudgetUsage(): BudgetUsage {
  return {
    cost_usd: 0,
    cost_usd_by_stage: {},
    tokens_total: 0,
    tokens_step: 0,
    stage: 1,
    wall_clock_sec: 0,
    agent_calls: 0,
  }
}

function limitOf(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function round(value: number, digits = 6): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * 检查全部预算（顺序 = 严重性：花钱 → 单步 token → run token → 墙钟 → 调用数）。
 * 返回第一个命中的预算；全部未命中 → null。
 */
export function budgetStopFor(
  budget: PipelineBudgetConfig,
  usage: BudgetUsage,
): BudgetStop | null {
  const maxCost = limitOf(budget.max_cost_usd)
  if (maxCost > 0 && usage.cost_usd >= maxCost) {
    return {
      key: 'max_cost_usd',
      current: round(usage.cost_usd),
      limit: maxCost,
      message: `达到 max_cost_usd=${maxCost}（当前 $${round(usage.cost_usd, 4)}）`,
    }
  }
  const perStage = budget.max_cost_usd_per_stage ?? {}
  const stageLimit = limitOf(perStage[usage.stage])
  const stageCost = usage.cost_usd_by_stage[usage.stage] ?? 0
  if (stageLimit > 0 && stageCost >= stageLimit) {
    return {
      key: `max_cost_usd_per_stage[${usage.stage}]`,
      current: round(stageCost),
      limit: stageLimit,
      message: `Stage ${usage.stage} 达到 max_cost_usd_per_stage=${stageLimit}（当前 $${round(stageCost, 4)}）`,
    }
  }
  const perStep = limitOf(budget.max_tokens_per_step)
  if (perStep > 0 && usage.tokens_step >= perStep) {
    return {
      key: 'max_tokens_per_step',
      current: usage.tokens_step,
      limit: perStep,
      message: `本步达到 max_tokens_per_step=${perStep}（当前 ${usage.tokens_step}）`,
    }
  }
  const total = limitOf(budget.max_tokens_total)
  if (total > 0 && usage.tokens_total >= total) {
    return {
      key: 'max_tokens_total',
      current: usage.tokens_total,
      limit: total,
      message: `整个 run 达到 max_tokens_total=${total}（当前 ${usage.tokens_total}）`,
    }
  }
  const wallClock = limitOf(budget.max_wall_clock_sec)
  if (wallClock > 0 && usage.wall_clock_sec >= wallClock) {
    return {
      key: 'max_wall_clock_sec',
      current: Math.round(usage.wall_clock_sec),
      limit: wallClock,
      message: `整个 run 达到 max_wall_clock_sec=${wallClock}（当前 ${Math.round(usage.wall_clock_sec)}s）`,
    }
  }
  const calls = limitOf(budget.max_total_agent_calls)
  if (calls > 0 && usage.agent_calls >= calls) {
    return {
      key: 'max_total_agent_calls',
      current: usage.agent_calls,
      limit: calls,
      message: `达到 max_total_agent_calls=${calls}`,
    }
  }
  return null
}

export interface BudgetWarning {
  key: string
  ratio: number
  current: number
  limit: number
}

/** 70% / 90% 预警（只报成本与 run 级 token；单步 token 不告警，避免噪声） */
export function budgetWarnings(
  budget: PipelineBudgetConfig,
  usage: BudgetUsage,
): BudgetWarning[] {
  const out: BudgetWarning[] = []
  const checks: Array<{ key: string; current: number; limit: number }> = [
    { key: 'max_cost_usd', current: usage.cost_usd, limit: limitOf(budget.max_cost_usd) },
    { key: 'max_tokens_total', current: usage.tokens_total, limit: limitOf(budget.max_tokens_total) },
    {
      key: 'max_wall_clock_sec',
      current: usage.wall_clock_sec,
      limit: limitOf(budget.max_wall_clock_sec),
    },
  ]
  for (const check of checks) {
    if (check.limit <= 0) continue
    const ratio = check.current / check.limit
    for (const threshold of BUDGET_WARN_RATIOS) {
      if (ratio >= threshold && ratio < 1) {
        out.push({
          key: check.key,
          ratio: threshold,
          current: round(check.current),
          limit: check.limit,
        })
      }
    }
  }
  return out
}

/** goal 的 token / 时间预算来源（R2B 遗留：`token_budget ← max_tokens_total`） */
export function goalBudgetsFromConfig(budget: PipelineBudgetConfig): {
  token_budget: number | null
  time_budget_sec: number | null
} {
  const token = limitOf(budget.max_tokens_total)
  const time = limitOf(budget.max_wall_clock_sec)
  return {
    token_budget: token > 0 ? token : null,
    time_budget_sec: time > 0 ? time : null,
  }
}

/** `finished_reason` 的人读文案（写清超了哪个预算、当前值/上限、最佳结果） */
export function describeBudgetStop(stop: BudgetStop): string {
  const best = stop.best_effort ? `；已产出的最佳结果：${stop.best_effort}` : '；暂无可用结果'
  return `预算耗尽（${stop.key}）：${stop.message}，上限 ${stop.limit}${best}`
}