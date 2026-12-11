/**
 * R2B · `report_blocked`（规格 §4.3 工具表）：声明阻塞。
 *
 * **模型不能单方面宣布阻塞**：本工具只做两件事——
 * 1. 把声明写进 `state.blocked_request`（供 agentLoop 交给宿主校验）；
 * 2. 返回固定文案。
 * goal 是否切 `blocked` 由宿主（`validateBlockRequest` + pipelineEngine）决定。
 */
import type { RegisteredTool, ToolSpec } from '../types'
import type { BlockRequest } from '../../pipeline/goal'

export const REPORT_BLOCKED_NAME = 'report_blocked'

const spec: ToolSpec = {
  name: REPORT_BLOCKED_NAME,
  description:
    '声明本步无法推进（阻塞）。reason 用一句话说明卡在哪；needs 说明缺什么外部资源（GPU/数据/网络/凭据/磁盘…）。' +
    '宿主会核验：只有同一节点确实连续失败，或缺的确实是外部资源，才会把目标置为 blocked；否则你会收到"未接受"的回复，需要继续尝试别的做法。',
  parameters: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: '为什么推进不下去（一句话）' },
      needs: { type: 'string', description: '需要什么外部资源/人工干预才能继续' },
    },
    required: ['reason'],
    additionalProperties: false,
  },
  parallelSafe: false,
}

export function parseBlockRequest(
  args: Record<string, unknown>,
): { ok: true; request: BlockRequest } | { ok: false; error: string } {
  const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
  if (!reason) return { ok: false, error: 'reason 必须是非空字符串' }
  const needs = typeof args.needs === 'string' ? args.needs.trim() : ''
  return { ok: true, request: { reason, needs } }
}

export function buildReportBlockedTool(): RegisteredTool {
  return {
    spec,
    handler: (args, ctx) => {
      const parsed = parseBlockRequest(args)
      if (!parsed.ok) {
        return {
          ok: false,
          content: `report_blocked 参数不合法：${parsed.error}`,
          error_kind: 'invalid_arguments',
          hint: '参数形如 { reason: "…", needs: "…" }。',
        }
      }
      ctx.state.blocked_request = parsed.request
      ctx.emit?.({
        type: 'blocked_requested',
        reason: parsed.request.reason,
        needs: parsed.request.needs,
      })
      return {
        ok: true,
        content: `report_blocked 已登记（reason=${parsed.request.reason}${parsed.request.needs ? `; needs=${parsed.request.needs}` : ''}），等待宿主校验。`,
        data: { ...parsed.request },
      }
    },
  }
}

export const reportBlockedTool: RegisteredTool = buildReportBlockedTool()

export default reportBlockedTool
