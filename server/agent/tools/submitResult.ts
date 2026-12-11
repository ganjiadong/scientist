/**
 * R2 · `submit_result`（§3.1 / §3.2）：最可靠的结构化交付路径。
 * 参数 schema 直接复用角色的输出 schema（R1 `getRoleOutputSchema`）。
 * 注意：agentLoop 在分派前拦截本工具，但 registry 仍注册它（用于 tools 列表与记录）。
 */
import { formatValidationIssues } from '../../llm/errors'
import { validateJsonSchema } from '../../llm/structured'
import type { RegisteredTool, RoleManifest, ToolSpec } from '../types'

export const SUBMIT_RESULT_NAME = 'submit_result'

export interface PayloadValidation {
  ok: boolean
  issues?: string
  payload?: Record<string, unknown>
}

/** 角色 payload 校验（agentLoop 与 handler 共用，保证"最终 payload 过 schema"只有一处实现） */
export function validateRolePayload(value: unknown, schema: Record<string, unknown>): PayloadValidation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, issues: 'root: 期望一个 JSON 对象' }
  }
  const validation = validateJsonSchema(value, schema)
  if (!validation.valid) {
    return { ok: false, issues: formatValidationIssues(validation.issues) }
  }
  return { ok: true, payload: value as Record<string, unknown> }
}

export function buildSubmitResultTool(role: RoleManifest): RegisteredTool {
  const spec: ToolSpec = {
    name: SUBMIT_RESULT_NAME,
    description:
      '提交本步骤的结构化结果并结束本步。参数必须符合该角色输出 schema（见 parameters）。' +
      '当你已经完成工作、且能给出符合 schema 的结果时调用它；调用成功即结束本步。',
    parameters: role.output_schema,
    parallelSafe: false,
  }
  return {
    spec,
    terminal: 'submit_result',
    handler: (args) => {
      const validation = validateRolePayload(args, role.output_schema)
      if (!validation.ok) {
        return {
          ok: false,
          content: `submit_result 参数未通过 schema 校验：${validation.issues ?? ''}`,
          error_kind: 'invalid_payload',
          hint: '按提示里的字段路径补齐/改正后再提交；仍未确定时先继续调用工具收集信息。',
        }
      }
      return { ok: true, content: 'submit_result 已接受，本步结束。' }
    },
  }
}

export default buildSubmitResultTool
