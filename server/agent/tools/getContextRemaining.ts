/**
 * R5 · `get_context_remaining`（规格 §3.4）
 *
 * Codex 有同名工具：让模型**主动**知道还剩多少窗口，从而自己收敛（少读一个文件、早点收尾），
 * 而不是被宿主的硬裁/硬停打断。
 */
import type { RegisteredTool, ToolContext } from '../types'

export const GET_CONTEXT_REMAINING_NAME = 'get_context_remaining'

export interface ContextRemainingInfo {
  remaining: number
  used: number
  window: number
  compactions: number
  ratio: number
  compact_threshold: number | null
}

/** 由宿主流入 `AgentToolState` 的实时值算出「还剩多少」（纯函数，便于单测） */
export function contextRemainingInfo(ctx: ToolContext): ContextRemainingInfo {
  const budget = ctx.state.token_budget
  const window = budget?.window ?? 128000
  const used = Math.max(0, ctx.state.context_tokens ?? 0)
  const remaining = Math.max(0, ctx.state.context_remaining ?? window - used)
  return {
    remaining,
    used,
    window,
    compactions: ctx.state.compactions ?? 0,
    ratio: window > 0 ? Number((used / window).toFixed(3)) : 0,
    compact_threshold: budget?.compact_threshold ?? null,
  }
}

export const getContextRemainingTool: RegisteredTool = {
  spec: {
    name: GET_CONTEXT_REMAINING_NAME,
    description:
      '查询本步上下文剩余 token 与已压缩次数。返回 {remaining, used, window, compactions, ratio}。' +
      '剩余不足时请立即收敛：少读文件、别重复 grep，尽快 submit_result。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    parallelSafe: true,
  },
  handler: (_args, ctx) => {
    const info = contextRemainingInfo(ctx)
    return {
      ok: true,
      content: JSON.stringify(info),
      data: { ...info },
    }
  },
}

export default getContextRemainingTool