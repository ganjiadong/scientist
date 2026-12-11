/**
 * R2 · 策略接缝（§3.8）—— 给 R6 的唯一入口
 *
 * 铁律（README §5 红线）：**所有工具调用必须先过 `policy.check`**。
 * 本轮的 `allowAllPolicy` 只是"默认放行"，不是"不检查"；R6 只替换实现，不改调用点。
 */
import type { PolicyDecision, RoleManifest, ToolCallRequest, ToolPolicy } from './types'

export type { PolicyDecision, ToolPolicy }

/** R2 默认策略：全部放行（yolo 档的前身） */
export const allowAllPolicy: ToolPolicy = {
  check: () => ({ decision: 'allow' }),
}

/**
 * 把任意返回（含异常/畸形对象）归一化成三态决策。
 * - 抛出异常 → 视为 forbidden（fail-closed：策略坏了不允许直通 exec）
 * - `prompt` 在 R2 降级为 allow，但调用方要记 `policy_pending` 事件（§3.8）
 */
export async function safePolicyCheck(
  policy: ToolPolicy,
  call: ToolCallRequest,
  ctx: { role: RoleManifest; cwd: string },
): Promise<PolicyDecision> {
  try {
    const raw = await policy.check(call, ctx)
    return normalizeDecision(raw)
  } catch (err) {
    return {
      decision: 'forbidden',
      justification: `策略检查失败（${(err as Error)?.message ?? String(err)}），按 fail-closed 处理`,
    }
  }
}

export function normalizeDecision(raw: unknown): PolicyDecision {
  if (!raw || typeof raw !== 'object') return { decision: 'allow' }
  const value = raw as { decision?: unknown; justification?: unknown }
  const decision = value.decision
  if (decision === 'forbidden') {
    return {
      decision: 'forbidden',
      justification:
        typeof value.justification === 'string' && value.justification.trim()
          ? value.justification.trim()
          : '策略禁止该操作（未提供 justification）',
    }
  }
  if (decision === 'prompt') {
    return {
      decision: 'prompt',
      justification:
        typeof value.justification === 'string' && value.justification.trim()
          ? value.justification.trim()
          : '需要人工确认（R2 阶段自动放行）',
    }
  }
  return { decision: 'allow' }
}

/** R2：`prompt` 降级为 allow，但仍返回原始决策以便记事件 */
export function effectivelyAllowed(decision: PolicyDecision): boolean {
  return decision.decision !== 'forbidden'
}

/** 给模型看的禁止原因（作为工具错误内容的一部分） */
export function forbiddenMessage(call: ToolCallRequest, decision: PolicyDecision): string {
  const justification =
    decision.decision === 'forbidden' || decision.decision === 'prompt'
      ? decision.justification
      : ''
  return `工具 ${call.name} 被策略拒绝执行：${justification}`
}
