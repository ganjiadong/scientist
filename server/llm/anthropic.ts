/**
 * R1 · Anthropic /v1/messages：system / messages / 流式 / usage（D31）
 */
import {
  LlmClientError,
  abortedError,
  httpError,
  isLlmError,
  networkError,
  timeoutError,
} from './errors'
import {
  buildAnthropicMessagesUrl,
  createRequestSignal,
  performFetch,
  readAllText,
  readSseStream,
  validateEndpointUrl,
} from './transport'
import type {
  ChatMessageInput,
  LlmCallConfig,
  LlmCallOptions,
  LlmResult,
} from './types'
import { emptyUsage, mapAnthropicUsage, mergeStreamUsage } from './usage'

const warnedToolRoles = new Set<string>()

function headers(cfg: LlmCallConfig): Record<string, string> {
  const out: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
  }
  const apiKey = (cfg.api_key ?? '').trim()
  if (apiKey) out['x-api-key'] = apiKey
  return out
}

export function anthropicMessagesUrl(baseUrl: string): string {
  return buildAnthropicMessagesUrl(validateEndpointUrl(baseUrl))
}

export function buildAnthropicBody(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LlmCallOptions,
): Record<string, unknown> {
  const systemMsg = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n')
  const nonSystem = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role, content: m.content }))
  if (options.tools && options.tools.length > 0 && !warnedToolRoles.has(cfg.model)) {
    warnedToolRoles.add(cfg.model)
    const msg =
      '[LLM 配置] Anthropic 端点在 R1 暂不支持 tool_use（R2 统一接入），已忽略 tools 参数，改走文本模式'
    if (options.onLog) options.onLog('warn', msg)
    else console.warn(msg)
  }
  return {
    model: cfg.model,
    ...(systemMsg ? { system: systemMsg } : {}),
    max_tokens: options.maxTokens ?? 2048,
    temperature: options.temperature ?? 0.2,
    messages: nonSystem,
    stream: true,
  }
}

function mapStopReason(stopReason: string | undefined): { finish_reason: string; truncated: boolean } {
  switch (stopReason) {
    case 'max_tokens':
      return { finish_reason: 'length', truncated: true }
    case 'tool_use':
      return { finish_reason: 'tool_calls', truncated: false }
    case 'stop_sequence':
    case 'end_turn':
    case undefined:
    case null:
      return { finish_reason: 'stop', truncated: false }
    default:
      return { finish_reason: String(stopReason), truncated: false }
  }
}

export async function callAnthropic(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LlmCallOptions = {},
): Promise<LlmResult> {
  const url = anthropicMessagesUrl(cfg.base_url)
  const body = buildAnthropicBody(cfg, messages, options)
  const timeoutMs = Math.min(Math.max((cfg.timeout_sec || 120) * 1000, 5000), 600000)
  const rs = createRequestSignal(options.signal, timeoutMs)

  try {
    const resp = await performFetch(url, {
      method: 'POST',
      headers: headers(cfg),
      body: JSON.stringify(body),
      signal: rs.signal,
      timeoutMs,
      httpProxy: cfg.http_proxy,
    })
    try {
      if (!resp.ok) {
        const errText = await readAllText(resp.body)
        throw httpError({
          status: resp.status,
          url,
          bodyText: errText,
          retryAfterHeader: resp.header('retry-after'),
          requestId: resp.header('request-id') ?? resp.header('x-request-id'),
        })
      }
      const contentType = (resp.header('content-type') ?? '').toLowerCase()
      if (!resp.body || !contentType.includes('text/event-stream')) {
        // 少数兼容网关忽略 stream 参数，退回整包解析
        const raw = await readAllText(resp.body)
        return parseAnthropicJson(raw, cfg.model)
      }
      return await parseAnthropicStream(resp.body, cfg, options)
    } finally {
      await resp.dispose()
    }
  } catch (err) {
    throw normalizeError(err, rs, timeoutMs)
  } finally {
    rs.dispose()
  }
}

function normalizeError(
  err: unknown,
  rs: { abortedByCaller: () => boolean; timedOut: () => boolean; signal: AbortSignal },
  timeoutMs: number,
): unknown {
  if (rs.abortedByCaller()) return abortedError(rs.signal.reason)
  if (rs.timedOut()) return timeoutError(timeoutMs)
  if (isLlmError(err)) return err
  return networkError(err)
}

export function parseAnthropicJson(raw: string, fallbackModel: string): LlmResult {
  let data: Record<string, unknown>
  try {
    data = JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw new LlmClientError('retryable', `Anthropic 响应不是合法 JSON: ${raw.slice(0, 200)}`, {
      code: 'STREAM_INTERRUPTED',
    })
  }
  const content = Array.isArray(data.content)
    ? (data.content as Array<Record<string, unknown>>)
    : []
  const text = content
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => String(c.text))
    .join('')
  const mapped = mapAnthropicUsage(data.usage)
  const stop = mapStopReason(
    typeof data.stop_reason === 'string' ? data.stop_reason : undefined,
  )
  return {
    text,
    tool_calls: [],
    usage: mapped.usage,
    finish_reason: stop.finish_reason,
    model: String(data.model ?? fallbackModel),
    truncated: stop.truncated,
    usage_known: mapped.known,
  }
}

async function parseAnthropicStream(
  body: ReadableStream<Uint8Array>,
  cfg: LlmCallConfig,
  options: LlmCallOptions,
): Promise<LlmResult> {
  let text = ''
  let model = cfg.model
  let usage = emptyUsage()
  let usageKnown = false
  let stopReason: string | undefined
  let complete = false

  await readSseStream(body, {
    signal: options.signal,
    isComplete: () => complete,
    onData: (data) => {
      if (data === '[DONE]') {
        complete = true
        return
      }
      let evt: Record<string, unknown>
      try {
        evt = JSON.parse(data) as Record<string, unknown>
      } catch {
        return
      }
      const type = String(evt.type ?? '')
      if (type === 'error') {
        const errObj = (evt.error ?? {}) as Record<string, unknown>
        const msg = String(errObj.message ?? JSON.stringify(errObj))
        throw new LlmClientError('terminal', `Anthropic 流式错误: ${msg}`, {
          code: typeof errObj.type === 'string' ? errObj.type : undefined,
          provider_message: msg,
        })
      }
      if (type === 'message_start') {
        const message = (evt.message ?? {}) as Record<string, unknown>
        if (typeof message.model === 'string' && message.model) model = message.model
        const mapped = mapAnthropicUsage(message.usage)
        if (mapped.known) {
          usage = mergeStreamUsage(usage, mapped.usage)
          usageKnown = true
        }
        return
      }
      if (type === 'content_block_delta') {
        const delta = (evt.delta ?? {}) as Record<string, unknown>
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          text += delta.text
          options.onToken?.(delta.text)
        }
        return
      }
      if (type === 'message_delta') {
        const delta = (evt.delta ?? {}) as Record<string, unknown>
        if (typeof delta.stop_reason === 'string') stopReason = delta.stop_reason
        const mapped = mapAnthropicUsage(evt.usage)
        if (mapped.known) {
          usage = mergeStreamUsage(usage, mapped.usage)
          usageKnown = true
        }
        return
      }
      if (type === 'message_stop') {
        complete = true
      }
    },
  })

  const stop = mapStopReason(stopReason)
  return {
    text,
    tool_calls: [],
    usage,
    finish_reason: stop.finish_reason,
    model,
    truncated: stop.truncated,
    usage_known: usageKnown,
  }
}