/**
 * 角色 payload 的 Schema 校验（**唯一实现**）
 *
 * 历史：这段逻辑原本住在 `server/agent/tools/submitResult.ts`（内置 Agent 循环的自研工具），
 * Phase 4 内置循环已删除，但「最终 payload 必须过 `role.output_schema`」这条验收标准是
 * 平台级契约，仍被三条路径共用：
 *
 * 1. `server/agent/runners/promptContract.ts` —— 从 `result.json` / stdout JSON 提取后验收；
 * 2. `server/agent/runners/payloadRepair.ts` —— 单次纠错后**再过一遍**才能写回；
 * 3. `server/mcp/server.ts` —— `pf_submit_result` 当场校验并回字段级错误。
 *
 * 所以它被抽成一个不依赖工具注册表、不依赖 Agent 循环的轻模块。
 */
import { formatValidationIssues } from '../llm/errors'
import { validateJsonSchema } from '../llm/structured'
import type { JsonSchema } from '../llm/types'

/** 单个字段级校验错误（`path` 是 `root.xxx.yyy[0]` 形式的定位串） */
export interface PayloadValidationIssue {
  path: string
  message: string
}

export interface PayloadValidation {
  ok: boolean
  /** 一行可读错误（日志 / 回灌用；字段级列表见 `validateRolePayloadDetailed`） */
  issues?: string
  payload?: Record<string, unknown>
}

export interface PayloadValidationDetailed {
  ok: boolean
  payload?: Record<string, unknown>
  /** 字段级错误列表（空 = 通过） */
  issues: PayloadValidationIssue[]
  /** 一行可读错误（等价于老 `issues` 字段） */
  issuesText?: string
}

/**
 * 字段级校验：`pf_submit_result` 用它把「哪个字段错了、错在哪」原样回给模型，
 * 模型可以在同一回合内改正后重试（而不是等宿主事后补救）。
 */
export function validateRolePayloadDetailed(
  value: unknown,
  schema: Record<string, unknown> | null | undefined,
): PayloadValidationDetailed {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      ok: false,
      issues: [{ path: 'root', message: '期望一个 JSON 对象' }],
      issuesText: 'root: 期望一个 JSON 对象',
    }
  }
  const target = (schema ?? {}) as JsonSchema
  if (!schema || Object.keys(schema).length === 0) {
    // 角色没声明 schema：只要求「是个对象」（与 R1 之前的行为一致）
    return { ok: true, payload: value as Record<string, unknown>, issues: [] }
  }
  const validation = validateJsonSchema(value, target)
  if (!validation.valid) {
    const issues = validation.issues.map((issue) => ({ path: issue.path, message: issue.message }))
    return { ok: false, issues, issuesText: formatValidationIssues(validation.issues) }
  }
  return { ok: true, payload: value as Record<string, unknown>, issues: [] }
}

/** 扁平版（老签名，三处调用点通用）：`issues` 是「path: message; …」一行串 */
export function validateRolePayload(
  value: unknown,
  schema: Record<string, unknown>,
): PayloadValidation {
  const detailed = validateRolePayloadDetailed(value, schema)
  if (detailed.ok) {
    return detailed.payload ? { ok: true, payload: detailed.payload } : { ok: true }
  }
  return { ok: false, issues: detailed.issuesText ?? 'payload 未通过 schema 校验' }
}
