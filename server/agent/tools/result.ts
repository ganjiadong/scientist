/**
 * R2 · 把 `ToolResult` 渲染成回灌给模型的消息（§3.4，D04）
 *
 * 核心语义：**工具失败是消息，不是异常**。
 * 失败消息必须自带：调用身份、exit_code/task_id、错误正文、一句 hint、截断与 spill 提示。
 */
import type { ToolCallRequest, ToolResult } from '../types'

/** 单条工具结果的正文上限（防止 patch 回显把上下文打爆） */
export const DEFAULT_RESULT_CONTENT_BYTES = 24 * 1024

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function clipContent(content: string, maxBytes: number): string {
  if (byteLength(content) <= maxBytes) return content
  const buf = Buffer.from(content, 'utf8')
  const head = buf.subarray(0, maxBytes).toString('utf8')
  return `${head}\n... [单条工具结果超过 ${maxBytes} 字节，已截断] ...`
}

export interface RenderOptions {
  /** 单条结果正文上限，默认 24KB */
  maxContentBytes?: number
}

/** 一行头：`[tool_ok] read_file call_id=call_1 (3ms)` */
export function renderResultHeader(result: ToolResult, name: string): string {
  const tag = result.ok ? 'tool_ok' : 'tool_error'
  const parts = [`[${tag}] ${name} call_id=${result.call_id}`]
  if (typeof result.exit_code === 'number') parts.push(`exit_code=${result.exit_code}`)
  if (result.task_id) parts.push(`task=${result.task_id}`)
  if (typeof result.error_kind === 'string') parts.push(`error_kind=${result.error_kind}`)
  parts.push(`(${Math.max(0, Math.round(result.duration_ms))}ms)`)
  return parts.join(' ')
}

/** 单条结果的完整块（头 + 正文 + 截断/spill 提示 + hint） */
export function renderSingleToolResult(
  result: ToolResult,
  name: string,
  options: RenderOptions = {},
): string {
  const maxBytes = options.maxContentBytes ?? DEFAULT_RESULT_CONTENT_BYTES
  const lines: string[] = [renderResultHeader(result, name)]
  const body = clipContent(result.content ?? '', maxBytes)
  lines.push(body === '' ? '(无输出)' : body)

  if (result.truncated?.truncated) {
    lines.push(
      `--- truncated --- 共 ${result.truncated.total_bytes} 字节，已回灌 ${result.truncated.returned_bytes} 字节（头 ${result.truncated.head_bytes} + 尾 ${result.truncated.tail_bytes}）`,
    )
  }
  const spill = result.spill_path ?? result.truncated?.spill_path
  if (spill) {
    lines.push(`--- spill --- 完整输出：${spill}（可用 read_file / grep 查看）`)
  }
  if (result.truncated?.note) {
    lines.push(`--- note --- ${result.truncated.note}`)
  }
  if (!result.ok && result.hint) {
    lines.push('--- hint ---', result.hint)
  }
  if (result.policy && result.policy.decision !== 'allow') {
    lines.push(`--- policy --- ${result.policy.decision}: ${result.policy.justification}`)
  }
  return lines.join('\n')
}

/**
 * 一轮内所有工具结果 → 一条回灌消息。
 * 名称通过 `names` 映射（registry 有 call → name 的对应关系）。
 */
export function renderToolResultMessage(
  results: ToolResult[],
  names: Record<string, string> = {},
  options: RenderOptions = {},
): string {
  if (results.length === 0) return '[tool_results] 本轮没有工具结果'
  const failed = results.filter((r) => !r.ok).length
  const header = `[tool_results] ${results.length} 个调用，${results.length - failed} 成功 / ${failed} 失败`
  const blocks = results.map((r) =>
    renderSingleToolResult(r, names[r.call_id] ?? 'unknown_tool', options),
  )
  return [header, ...blocks].join('\n\n')
}

/** 模型的工具请求 → assistant 消息（让模型看到自己刚才要了什么） */
export function renderToolCallsAsText(
  calls: ToolCallRequest[],
  maxArgChars = 600,
): string {
  if (calls.length === 0) return ''
  const lines = ['[tool_calls]']
  for (const call of calls) {
    let args: string
    try {
      args = JSON.stringify(call.arguments ?? {})
    } catch {
      args = '{"<unserializable>":true}'
    }
    if (args.length > maxArgChars) args = `${args.slice(0, maxArgChars)}...`
    lines.push(`${call.name}(${args})`)
  }
  return lines.join('\n')
}

/** 给 UI / 事件用的参数预览（§3.10 `args_preview(300)`） */
export function argsPreview(call: ToolCallRequest, maxChars = 300): string {
  let text: string
  try {
    text = JSON.stringify(call.arguments ?? {})
  } catch {
    text = '{}'
  }
  return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text
}
