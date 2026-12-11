/**
 * R1 · OpenAI 兼容 /chat/completions：messages / tools / response_format / usage / SSE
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
  createRequestSignal,
  joinUrl,
  performFetch,
  readAllText,
  readSseStream,
  validateEndpointUrl,
} from './transport'
import type {
  ChatMessageInput,
  JsonSchema,
  LlmCallConfig,
  LlmCallOptions,
  LlmLogLevel,
  LlmResult,
  ToolCallRequest,
} from './types'
import { emptyUsage, mapOpenAiUsage } from './usage'

/** §3.7 载荷净化：非白名单 extra_params 一律忽略 */
export const ALLOWED_EXTRA_PARAMS: readonly string[] = [
  'top_p',
  'top_k',
  'frequency_penalty',
  'presence_penalty',
  'seed',
  'stop',
  'repetition_penalty',
  'logit_bias',
  'reasoning_effort',
]

const warnedExtraKeys = new Set<string>()

export function resetExtraParamWarnings(): void {
  warnedExtraKeys.clear()
}

export function sanitizeExtraParams(
  extra: Record<string, unknown> | undefined,
  onLog?: (level: LlmLogLevel, message: string) => void,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!extra) return out
  for (const [key, value] of Object.entries(extra)) {
    if (!ALLOWED_EXTRA_PARAMS.includes(key)) {
      if (!warnedExtraKeys.has(key)) {
        warnedExtraKeys.add(key)
        const msg = `[LLM 配置] extra_params.${key} 不在白名单内，已忽略（允许：${ALLOWED_EXTRA_PARAMS.join(', ')}）`
        if (onLog) onLog('warn', msg)
        else console.warn(msg)
      }
      continue
    }
    if (value === undefined || value === null) continue
    out[key] = value
  }
  return out
}

export type OpenAiToolSchema = {
  type: 'function'
  function: { name: string; description: string; parameters: JsonSchema }
}

export function buildOpenAiBody(params: {
  cfg: LlmCallConfig
  messages: ChatMessageInput[]
  options: LlmCallOptions
  stream: boolean
}): Record<string, unknown> {
  const { cfg, messages, options, stream } = params
  const body: Record<string, unknown> = {
    ...sanitizeExtraParams(cfg.extra_params, options.onLog),
    model: cfg.model,
    messages,
    temperature: options.temperature ?? 0.2,
    max_tokens: options.maxTokens ?? 2048,
    stream,
  }
  if (stream) {
    // §3.5 流式必须显式要求 usage 汇总
    body.stream_options = { include_usage: true }
  }
  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }))
    if (options.toolChoice) {
      body.tool_choice =
        typeof options.toolChoice === 'string'
          ? options.toolChoice
          : { type: 'function', function: { name: options.toolChoice.name } }
    }
  }
  if (options.responseSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: options.responseSchemaName ?? 'structured_output',
        strict: true,
        schema: options.responseSchema,
      },
    }
  }
  return body
}

function parseToolArguments(
  raw: string,
): { arguments: Record<string, unknown>; arguments_error?: string } {
  const text = (raw ?? '').trim()
  if (!text) return { arguments: {} }
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { arguments: parsed as Record<string, unknown> }
    }
    return { arguments: { value: parsed }, arguments_error: 'tool arguments 不是 JSON 对象' }
  } catch (err) {
    return { arguments: {}, arguments_error: (err as Error).message }
  }
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text
        }
        return ''
      })
      .join('')
  }
  return ''
}

function headers(cfg: LlmCallConfig): Record<string, string> {
  const out: Record<string, string> = { 'Content-Type': 'application/json' }
  const apiKey = (cfg.api_key ?? '').trim()
  if (apiKey) out.Authorization = `Bearer ${apiKey}`
  return out
}

export function openAiChatUrl(baseUrl: string): string {
  return joinUrl(validateEndpointUrl(baseUrl).toString(), '/chat/completions')
}

export async function callOpenAi(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LlmCallOptions = {},
): Promise<LlmResult> {
  const url = openAiChatUrl(cfg.base_url)
  const stream = options.stream ?? Boolean(options.onToken)
  const body = buildOpenAiBody({ cfg, messages, options, stream })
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
        throw httpErrorFromResp(resp, url, errText)
      }
      const contentType = (resp.header('content-type') ?? '').toLowerCase()
      // 部分兼容网关忽略 stream:true 直接回整包 JSON，此时按非流式解析而不是判定断流
      const treatAsStream = Boolean(stream) && Boolean(resp.body) && contentType.includes('event-stream')
      if (!treatAsStream || !resp.body) {
        const raw = await readAllText(resp.body)
        return parseNonStreamResponse(raw, cfg.model)
      }
      return await parseStreamResponse(resp.body, cfg, options)
    } finally {
      await resp.dispose()
    }
  } catch (err) {
    throw normalizeProviderError(err, rs, timeoutMs)
  } finally {
    rs.dispose()
  }
}

function httpErrorFromResp(
  resp: { status: number; header(name: string): string | null },
  url: string,
  bodyText: string,
): LlmClientError {
  return httpError({
    status: resp.status,
    url,
    bodyText,
    retryAfterHeader: resp.header('retry-after'),
    requestId: resp.header('x-request-id'),
  })
}

function normalizeProviderError(
  err: unknown,
  rs: { abortedByCaller: () => boolean; timedOut: () => boolean; signal: AbortSignal },
  timeoutMs: number,
): unknown {
  if (rs.abortedByCaller()) return abortedError(rs.signal.reason)
  if (rs.timedOut()) return timeoutError(timeoutMs)
  if (isLlmError(err)) return err
  return networkError(err)
}

export function parseNonStreamResponse(raw: string, fallbackModel: string): LlmResult {
  let data: Record<string, unknown>
  try {
    data = JSON.parse(raw) as Record<string, unknown>
  } catch (err) {
    throw networkError(Object.assign(new Error(`LLM 响应不是合法 JSON: ${raw.slice(0, 200)}`), {
      code: 'BAD_JSON',
    }))
  }
  const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : []
  const choice = choices[0] ?? {}
  const message = (choice.message ?? {}) as Record<string, unknown>
  const text = contentToText(message.content)
  const toolCalls: ToolCallRequest[] = []
  if (Array.isArray(message.tool_calls)) {
    for (const rawCall of message.tool_calls as Array<Record<string, unknown>>) {
      const fn = (rawCall.function ?? {}) as Record<string, unknown>
      const parsed = parseToolArguments(typeof fn.arguments === 'string' ? fn.arguments : '')
      toolCalls.push({
        id: String(rawCall.id ?? `call_${toolCalls.length}`),
        name: String(fn.name ?? ''),
        arguments: parsed.arguments,
        ...(parsed.arguments_error ? { arguments_error: parsed.arguments_error } : {}),
      })
    }
  }
  const finishReason = String(choice.finish_reason ?? 'stop')
  const mapped = mapOpenAiUsage(data.usage)
  return {
    text,
    tool_calls: toolCalls,
    usage: mapped.usage,
    finish_reason: finishReason,
    model: String(data.model ?? fallbackModel),
    truncated: finishReason === 'length',
    usage_known: mapped.known,
  }
}

async function parseStreamResponse(
  body: ReadableStream<Uint8Array>,
  cfg: LlmCallConfig,
  options: LlmCallOptions,
): Promise<LlmResult> {
  let text = ''
  let finishReason = 'stop'
  let model = cfg.model
  let usage = emptyUsage()
  let usageKnown = false
  let complete = false
  const toolAcc = new Map<number, { id: string; name: string; args: string }>()

  await readSseStream(body, {
    signal: options.signal,
    isComplete: () => complete,
    onData: (data) => {
      if (data === '[DONE]') {
        complete = true
        return
      }
      let chunk: Record<string, unknown>
      try {
        chunk = JSON.parse(data) as Record<string, unknown>
      } catch {
        return
      }
      if (chunk.error) {
        const errObj = chunk.error as Record<string, unknown>
        const msg = String(errObj.message ?? JSON.stringify(errObj))
        const code = typeof errObj.code === 'string' ? errObj.code : undefined
        throw new LlmClientError('terminal', `LLM 流式错误: ${msg}`, { code, provider_message: msg })
      }
      if (typeof chunk.model === 'string' && chunk.model) model = chunk.model
      if (chunk.usage) {
        const mapped = mapOpenAiUsage(chunk.usage)
        if (mapped.known) {
          usage = mapped.usage
          usageKnown = true
        }
      }
      const choices = Array.isArray(chunk.choices)
        ? (chunk.choices as Array<Record<string, unknown>>)
        : []
      for (const choice of choices) {
        const delta = (choice.delta ?? {}) as Record<string, unknown>
        const piece = contentToText(delta.content)
        if (piece) {
          text += piece
          options.onToken?.(piece)
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const rawCall of delta.tool_calls as Array<Record<string, unknown>>) {
            const idx = typeof rawCall.index === 'number' ? rawCall.index : 0
            const cur = toolAcc.get(idx) ?? { id: '', name: '', args: '' }
            if (typeof rawCall.id === 'string' && rawCall.id) cur.id = rawCall.id
            const fn = (rawCall.function ?? {}) as Record<string, unknown>
            if (typeof fn.name === 'string' && fn.name) {
              cur.name = cur.name && cur.name !== fn.name ? cur.name + fn.name : fn.name
            }
            if (typeof fn.arguments === 'string') cur.args += fn.arguments
            toolAcc.set(idx, cur)
          }
        }
        if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
          finishReason = choice.finish_reason
          complete = true
        }
      }
    },
  })

  const toolCalls: ToolCallRequest[] = []
  for (const [, cur] of [...toolAcc.entries()].sort((a, b) => a[0] - b[0])) {
    const parsed = parseToolArguments(cur.args)
    toolCalls.push({
      id: cur.id || `call_${toolCalls.length}`,
      name: cur.name,
      arguments: parsed.arguments,
      ...(parsed.arguments_error ? { arguments_error: parsed.arguments_error } : {}),
    })
  }

  return {
    text,
    tool_calls: toolCalls,
    usage,
    finish_reason: finishReason,
    model,
    truncated: finishReason === 'length',
    usage_known: usageKnown,
  }
}