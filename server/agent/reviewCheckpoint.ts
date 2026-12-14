/**
 * 跨 turn 审阅 checkpoint（R5 §2）
 *
 * 历史：这三个符号原本住在 `agent/agentLoop.ts`（内置 Agent 循环）。Phase 4 删掉了内置循环，
 * 但「manual 模式下自停 → 落 checkpoint → 会话进 `awaiting_input` → 等人工放行」这条业务
 * 不变量与循环无关（它只是 `finish_reason` 的一个取值 + `AgentStepInput` 上的一个开关），
 * 所以抽成这个轻模块，供 `pipelineEngine` 与相关测试共用。
 */
import type { AgentStepInput } from './types'

/** `finish_reason` 的 checkpoint 落点值 */
export const AWAITING_REVIEW = 'awaiting_review' as const

export type AwaitingReviewReason = typeof AWAITING_REVIEW

/**
 * `AgentStepInput` 上的 R5 扩展位。
 *
 * true = 自停且需要人工放行时**落 checkpoint 返回**（不就地 `await reviewGate`），
 * 由宿主持久化成 `awaiting_input`；同一次调用内的多点审批仍由 `reviewGate` 就地等待。
 */
export interface ReviewCheckpointSeam {
  reviewCheckpoint?: boolean
}

/** 打开「跨 turn checkpoint 审阅」（宿主侧调用；幂等） */
export function enableReviewCheckpoint(input: AgentStepInput): AgentStepInput {
  ;(input as AgentStepInput & ReviewCheckpointSeam).reviewCheckpoint = true
  return input
}

/** 该 step 是否走 checkpoint 审阅 */
export function reviewCheckpointOf(input: AgentStepInput): boolean {
  return (input as AgentStepInput & ReviewCheckpointSeam).reviewCheckpoint === true
}

/** `finish_reason` 是否为 R5 的 checkpoint 落点（统一用它判定，避免散落的字面量比较） */
export function isAwaitingReview(result: { finish_reason?: unknown }): boolean {
  return String(result.finish_reason ?? '') === AWAITING_REVIEW
}
