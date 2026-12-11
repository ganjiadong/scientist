/**
 * R8 · 子 Agent 的类型契约（§3.3 / R2B §8.3）
 *
 * 纯类型文件（**不 import 任何运行时模块**），避免 `agent/types.ts` ↔ `subagents/*` 循环依赖。
 */

/** 子 Agent 的生命周期状态（§3.5 的 `waiting_gpu` 也是分支状态，不是子 Agent 状态） */
export type SubagentStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'stopped'
  | 'interrupted'

/**
 * 宿主回传给父 Agent 的结构化摘要（§3.3 第 5 点）。
 * **不含子 Agent 的 transcript** —— 那是上下文爆炸的经典原因。
 */
export interface SubagentSummary {
  scope_id: string
  subagent_id: string
  role_id: string
  status: SubagentStatus
  /** 子 goal 的验收判决（`Good` / `Bad` / `Passed` / `Failed` …） */
  verdict: string
  /** ≤ 240 字符 */
  summary: string
  metrics: Array<{ name: string; value: number; metric_id?: string }>
  files_touched: string[]
  cost_usd: number
  steps: number
  /** 子 goal 的 acceptance 是否全部满足（宿主判定，不采信自述） */
  acceptance_met: boolean
  /** 失败 / 停止原因（成功时缺省） */
  error?: string
  /** 派生深度（父 = 1） */
  depth: number
}

/** `spawn_subagent` 的入参（§3.3） */
export interface SpawnSubagentRequest {
  role_id: string
  scope_id: string
  task: string
  inputs?: string[]
  /** R2B §8.3：必填 —— 否则子 Agent 无法判定「做完没有」 */
  acceptance?: Array<{ id?: string; kind: string; spec?: Record<string, unknown> }>
  budget_overrides?: {
    max_turns?: number
    max_tool_calls?: number
    max_wall_clock_ms?: number
    max_cost_usd?: number
  }
}

/** 父级剩余预算（用于 50% 上限校验；`null` = 该维度无上限） */
export interface ParentBudgetRemaining {
  turns: number
  tool_calls: number
  wall_clock_ms: number
  cost_usd: number | null
}

/** 结构化消息（父 → 子，§3.3 第 6 点：只允许结构化消息，不做自由聊天） */
export interface SubagentMessage {
  kind: 'task' | 'nudge' | 'stop'
  text: string
  created_at?: string
}
