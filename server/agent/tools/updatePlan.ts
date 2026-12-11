/**
 * R2 · `update_plan`（§3.2）：进度载体。
 * R2 只提供工具本身并记事件；R2B 用它做收敛判定（"停之前 plan 必须 completed"）。
 */
import type { PlanItem, RegisteredTool, ToolSpec } from '../types'

export const UPDATE_PLAN_NAME = 'update_plan'

const STATUSES: PlanItem['status'][] = ['pending', 'in_progress', 'completed']

const spec: ToolSpec = {
  name: UPDATE_PLAN_NAME,
  description:
    '更新本步的任务计划（进度载体）。step 用短句描述一个可验证的动作，status ∈ pending / in_progress / completed。' +
    '建议一开始就列出计划，每完成一项就更新一次；同一时刻最多一个 in_progress。',
  parameters: {
    type: 'object',
    properties: {
      explanation: { type: 'string', description: '可选：为什么调整计划' },
      plan: {
        type: 'array',
        description: '完整计划（覆盖式更新，不是增量）',
        items: {
          type: 'object',
          properties: {
            step: { type: 'string', description: '一步动作' },
            status: { type: 'string', enum: STATUSES, description: '状态' },
          },
          required: ['step', 'status'],
          additionalProperties: false,
        },
      },
    },
    required: ['plan'],
    additionalProperties: false,
  },
  parallelSafe: false,
}

export function parsePlanItems(raw: unknown): { ok: true; plan: PlanItem[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: 'plan 必须是数组' }
  const plan: PlanItem[] = []
  for (const [index, item] of raw.entries()) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: `plan[${index}] 必须是对象` }
    }
    const record = item as { step?: unknown; status?: unknown }
    const step = typeof record.step === 'string' ? record.step.trim() : ''
    if (!step) return { ok: false, error: `plan[${index}].step 必须是非空字符串` }
    const status = record.status
    if (typeof status !== 'string' || !STATUSES.includes(status as PlanItem['status'])) {
      return { ok: false, error: `plan[${index}].status 必须是 ${STATUSES.join(' / ')}` }
    }
    plan.push({ step, status: status as PlanItem['status'] })
  }
  return { ok: true, plan }
}

export const updatePlanTool: RegisteredTool = {
  spec,
  handler: (args, ctx) => {
    const parsed = parsePlanItems(args.plan)
    if (!parsed.ok) {
      return {
        ok: false,
        content: `update_plan 参数不合法：${parsed.error}`,
        error_kind: 'invalid_arguments',
        hint: 'plan 是数组，每项 {step, status}；status ∈ pending / in_progress / completed。',
      }
    }
    const explanation =
      typeof args.explanation === 'string' && args.explanation.trim()
        ? args.explanation.trim()
        : undefined
    ctx.state.plan = parsed.plan
    if (explanation) ctx.state.plan_explanation = explanation
    ctx.emit?.({
      type: 'plan_updated',
      ...(explanation ? { explanation } : {}),
      plan: parsed.plan,
    })
    return {
      ok: true,
      content: 'Plan updated',
      data: { plan: parsed.plan, ...(explanation ? { explanation } : {}) },
    }
  },
}

export default updatePlanTool
