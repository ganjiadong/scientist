/**
 * R1 · usage 记账（规格 §3.5）：OpenAI / Anthropic 字段映射，缺失记 0 并标 unknown
 */
import type { LlmUsage } from './types'

export function emptyUsage(): LlmUsage {
  return { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 }
}

function num(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export interface MappedUsage {
  usage: LlmUsage
  known: boolean
}

/**
 * OpenAI: prompt_tokens / completion_tokens / prompt_tokens_details.cached_tokens /
 * completion_tokens_details.reasoning_tokens
 */
export function mapOpenAiUsage(raw: unknown): MappedUsage {
  const usage = asRecord(raw)
  if (!usage) return { usage: emptyUsage(), known: false }
  const promptDetails = asRecord(usage.prompt_tokens_details)
  const completionDetails = asRecord(usage.completion_tokens_details)
  const result: LlmUsage = {
    input_tokens: num(usage.prompt_tokens),
    output_tokens: num(usage.completion_tokens),
    cached_input_tokens: num(promptDetails?.cached_tokens),
  }
  const reasoning = completionDetails?.reasoning_tokens
  if (reasoning !== undefined && reasoning !== null) {
    result.reasoning_tokens = num(reasoning)
  }
  const known =
    usage.prompt_tokens !== undefined ||
    usage.completion_tokens !== undefined ||
    usage.total_tokens !== undefined
  return { usage: result, known }
}

/**
 * Anthropic: input_tokens / output_tokens / cache_read_input_tokens / cache_creation_input_tokens
 */
export function mapAnthropicUsage(raw: unknown): MappedUsage {
  const usage = asRecord(raw)
  if (!usage) return { usage: emptyUsage(), known: false }
  const result: LlmUsage = {
    input_tokens: num(usage.input_tokens),
    output_tokens: num(usage.output_tokens),
    cached_input_tokens: num(usage.cache_read_input_tokens),
    cache_creation_input_tokens: num(usage.cache_creation_input_tokens),
  }
  const known = usage.input_tokens !== undefined || usage.output_tokens !== undefined
  return { usage: result, known }
}

export function addUsage(a: LlmUsage, b: LlmUsage): LlmUsage {
  const out: LlmUsage = {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
  }
  const reasoning = (a.reasoning_tokens ?? 0) + (b.reasoning_tokens ?? 0)
  if (reasoning > 0) out.reasoning_tokens = reasoning
  const creation = (a.cache_creation_input_tokens ?? 0) + (b.cache_creation_input_tokens ?? 0)
  if (creation > 0) out.cache_creation_input_tokens = creation
  return out
}

/** 日志片段：in=1234 out=567 cached=1024 */
export function formatUsage(usage: LlmUsage, known: boolean): string {
  if (!known) return 'usage=unknown in=0 out=0 cached=0'
  return (
    `in=${usage.input_tokens} out=${usage.output_tokens} cached=${usage.cached_input_tokens}` +
    (usage.reasoning_tokens ? ` reasoning=${usage.reasoning_tokens}` : '') +
    (usage.cache_creation_input_tokens ? ` cache_write=${usage.cache_creation_input_tokens}` : '')
  )
}

/** 流式 Anthropic 的 usage 分散在 message_start / message_delta，需要合并 */
export function mergeStreamUsage(current: LlmUsage, next: LlmUsage): LlmUsage {
  const out: LlmUsage = {
    input_tokens: next.input_tokens > 0 ? next.input_tokens : current.input_tokens,
    output_tokens: next.output_tokens > 0 ? next.output_tokens : current.output_tokens,
    cached_input_tokens:
      next.cached_input_tokens > 0 ? next.cached_input_tokens : current.cached_input_tokens,
  }
  const reasoning =
    (next.reasoning_tokens ?? 0) > 0 ? next.reasoning_tokens : current.reasoning_tokens
  if (reasoning !== undefined) out.reasoning_tokens = reasoning
  const creation =
    (next.cache_creation_input_tokens ?? 0) > 0
      ? next.cache_creation_input_tokens
      : current.cache_creation_input_tokens
  if (creation !== undefined) out.cache_creation_input_tokens = creation
  return out
}