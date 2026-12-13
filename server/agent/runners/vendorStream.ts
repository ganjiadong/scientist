/**
 * 通用「厂商 CLI」输出流解析（DeepSeek Harness / Antigravity 共用）。
 *
 * 这两种 CLI 的协议没有公开稳定规范，所以这里做**宽容解析**：
 * - 一行是 JSON 对象 → 按 `type` 尝试识别文本 / 工具动作 / usage / 结束；
 * - 否则当纯文本 → 直接 `onToken`。
 *
 * 事件形状（任选其一即可，大小写与常见别名都认）：
 * - 文本：`{type:'text'|'delta'|'message'|'output'|'assistant', text|content|delta:'...'}`
 * - 工具：`{type:'tool_use'|'tool_call'|'tool', id, name, input|arguments, status?, ok?, exit_code?}`
 * - 用量：`{type:'usage'|'result', usage|input_tokens|prompt_tokens, output_tokens|completion_tokens}`
 */
import type { LlmUsage } from '../../llm/types'
import type { AgentEvent, ToolCallRecord } from '../types'
import { addUsage, emptyUsage, pickUsageFrom } from './cliOutcome'

export interface VendorAccumulator {
  finalText: string
  usage: LlmUsage
  turns: number
  toolCalls: ToolCallRecord[]
  startedCallIds: Set<string>
  finishedCallIds: Set<string>
}

export function createVendorAccumulator(): VendorAccumulator {
  return {
    finalText: '',
    usage: emptyUsage(),
    turns: 0,
    toolCalls: [],
    startedCallIds: new Set<string>(),
    finishedCallIds: new Set<string>(),
  }
}

const TEXT_TYPES = new Set([
  'text',
  'delta',
  'message',
  'output',
  'assistant',
  'assistant_message',
  'agent_message',
  'content',
  'stdout',
])
const TEXT_END_TYPES = new Set(['done', 'end', 'complete', 'completed', 'result', 'final', 'finish'])
const TOOL_TYPES = new Set(['tool', 'tool_call', 'tool_use', 'tool_result', 'command', 'exec'])
const START_TYPES = new Set(['started', 'start', 'pending', 'running'])

function readText(record: Record<string, unknown>): string {
  for (const key of ['text', 'content', 'delta', 'message', 'output', 'result']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  const delta = record.delta
  if (delta && typeof delta === 'object') {
    const nested = (delta as Record<string, unknown>).text
    if (typeof nested === 'string') return nested
  }
  return ''
}

function readToolArgs(record: Record<string, unknown>): Record<string, unknown> {
  for (const key of ['input', 'arguments', 'args', 'parameters']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) {
      try {
        const parsed = JSON.parse(value)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return { raw: value }
      }
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>
    }
  }
  return {}
}

/** 消费一行输出（导出供测试） */
export function consumeVendorLine(
  line: string,
  acc: VendorAccumulator,
  hooks: { onEvent?: (event: AgentEvent) => void; onToken?: (text: string) => void },
): void {
  const trimmed = String(line ?? '').trim()
  if (!trimmed) return
  if (!trimmed.startsWith('{')) {
    acc.finalText += (acc.finalText ? '\n' : '') + trimmed
    hooks.onToken?.(trimmed + '\n')
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    acc.finalText += (acc.finalText ? '\n' : '') + trimmed
    hooks.onToken?.(trimmed + '\n')
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const record = parsed as Record<string, unknown>
  const type = String(record.type ?? record.event ?? '').toLowerCase()

  if (TOOL_TYPES.has(type)) {
    const callId = String(record.id ?? record.call_id ?? record.tool_call_id ?? `vendor_${acc.toolCalls.length + 1}`)
    const name = String(record.name ?? record.tool ?? record.command ?? 'tool')
    const status = String(record.status ?? '').toLowerCase()
    const isStart = START_TYPES.has(status) || record.done === false
    if (!acc.startedCallIds.has(callId)) {
      acc.startedCallIds.add(callId)
      hooks.onEvent?.({
        type: 'tool_call_started',
        call_id: callId,
        name,
        args_preview: JSON.stringify(readToolArgs(record)).slice(0, 200),
      })
    }
    if (isStart) return
    if (acc.finishedCallIds.has(callId)) return
    acc.finishedCallIds.add(callId)
    const ok = record.ok === undefined ? record.error === undefined : Boolean(record.ok)
    const exitCode = typeof record.exit_code === 'number' ? record.exit_code : ok ? 0 : 1
    hooks.onEvent?.({
      type: 'tool_call_finished',
      call_id: callId,
      name,
      ok,
      exit_code: exitCode,
      duration_ms: 0,
      truncated: false,
    })
    acc.toolCalls.push({
      call_id: callId,
      name,
      arguments: readToolArgs(record),
      ok,
      duration_ms: 0,
      turn: Math.max(1, acc.turns),
      exit_code: exitCode,
    })
    return
  }

  const usage = pickUsageFrom(record)
  if (usage) acc.usage = addUsage(acc.usage, usage)

  if (type === '') {
    // 认不出的 JSON 行：原样保留在 finalText 里，让后面的「最后一个 JSON 对象」兜底解析还能工作
    acc.finalText += (acc.finalText ? '\n' : '') + trimmed
    hooks.onToken?.(trimmed + '\n')
    return
  }

  if (TEXT_TYPES.has(type)) {
    const text = readText(record)
    if (text) {
      if (type === 'delta') acc.finalText += text
      else acc.finalText = text
      hooks.onToken?.(text)
    }
    if (type === 'message' || type === 'assistant') acc.turns += 1
    return
  }

  if (TEXT_END_TYPES.has(type)) {
    const text = readText(record)
    if (text) {
      acc.finalText = text
      hooks.onToken?.(text)
    }
    return
  }

  const fallback = readText(record)
  if (fallback) {
    acc.finalText = fallback
    hooks.onToken?.(fallback)
  }
}
