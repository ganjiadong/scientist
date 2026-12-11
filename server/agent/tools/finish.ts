/**
 * R2 · `finish`（§3.2）：显式自停声明（对齐 Codex self-stop）。
 * `deliver` 可选：给了就必须符合角色输出 schema；不给表示"本步没有结构化产出"。
 */
import type { RegisteredTool, RoleManifest, ToolSpec } from '../types'
import { validateRolePayload } from './submitResult'

export const FINISH_NAME = 'finish'

export function buildFinishTool(role: RoleManifest): RegisteredTool {
  const spec: ToolSpec = {
    name: FINISH_NAME,
    description:
      '显式声明本步自停（不再继续调用工具）。reason 用一句话说明你为什么停下来（做完了 / 阻塞 / 需要别的角色）。' +
      'deliver 可选：若本步有结构化产出，把符合角色 schema 的对象放在这里，宿主会当作正式产出。',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '停机原因，例如 "已完成修改并通过测试"' },
        deliver: { type: 'object', description: '可选：符合角色输出 schema 的结构化产出' },
      },
      required: ['reason'],
      additionalProperties: false,
    },
    parallelSafe: false,
  }
  return {
    spec,
    terminal: 'finish',
    handler: (args) => {
      const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
      if (!reason) {
        return {
          ok: false,
          content: 'finish 需要参数 reason（一句话说明为什么停）',
          error_kind: 'invalid_arguments',
        }
      }
      if (args.deliver !== undefined && args.deliver !== null) {
        const validation = validateRolePayload(args.deliver, role.output_schema)
        if (!validation.ok) {
          return {
            ok: false,
            content: `finish.deliver 未通过 schema 校验：${validation.issues ?? ''}`,
            error_kind: 'invalid_payload',
            hint: '按字段路径修正 deliver，或改用 submit_result 提交。',
          }
        }
      }
      return { ok: true, content: `finish: ${reason}` }
    },
  }
}

export default buildFinishTool
