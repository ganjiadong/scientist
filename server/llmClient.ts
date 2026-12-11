import net from 'node:net'
import { ProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici'
import type { LlmTestResponse } from '../frontend/src/api/types'

export interface LlmCallConfig {
  provider: string
  base_url: string
  api_key: string
  model: string
  http_proxy?: string
  timeout_sec: number
  extra_params?: Record<string, unknown>
}

export interface ChatMessageInput {
  role: 'system' | 'user' | 'assistant'
  content: string
}

function isBlockedMetadataHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  if (lower === '169.254.169.254' || lower === 'metadata.google.internal') return true
  if (net.isIPv4(lower) && lower.startsWith('169.254.')) return true
  return false
}

export function validateEndpointUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new Error('base_url 不能为空')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`非法的 URL 格式: ${trimmed}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 协议，当前为 ${parsed.protocol}`)
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw new Error(`出于安全策略限制，禁止访问云元数据地址: ${parsed.hostname}`)
  }
  return parsed
}

function joinUrl(base: string, suffix: string): string {
  const cleanBase = base.replace(/\/+$/, '')
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`
  return `${cleanBase}${cleanSuffix}`
}

function buildAnthropicMessagesUrl(parsed: URL): string {
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  if (cleanPath.endsWith('/v1')) {
    return joinUrl(parsed.toString(), '/messages')
  }
  return joinUrl(parsed.toString(), '/v1/messages')
}

function resolveProxyDispatcher(httpProxy?: string): ProxyAgent | undefined {
  const raw = (
    httpProxy?.trim() ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ''
  ).trim()
  if (!raw) return undefined
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Proxy 仅支持 http/https 协议: ${raw}`)
    }
    return new ProxyAgent(raw)
  } catch (err) {
    throw new Error(`http_proxy 格式非法 (${raw}): ${(err as Error).message}`)
  }
}

async function fetchWithOptionalProxy(
  url: string,
  init: UndiciRequestInit,
  dispatcher?: ProxyAgent,
) {
  if (dispatcher) {
    return undiciFetch(url, { ...init, dispatcher })
  }
  return undiciFetch(url, init)
}

export async function testLlmConnectivity(cfg: LlmCallConfig): Promise<LlmTestResponse> {
  const start = Date.now()
  let parsed: URL
  let dispatcher: ProxyAgent | undefined
  try {
    parsed = validateEndpointUrl(cfg.base_url)
    dispatcher = resolveProxyDispatcher(cfg.http_proxy)
  } catch (err) {
    return {
      ok: false,
      status_code: null,
      latency_ms: Date.now() - start,
      model_echo: null,
      message: (err as Error).message,
    }
  }

  const controller = new AbortController()
  const timeoutMs = Math.min(Math.max((cfg.timeout_sec || 15) * 1000, 3000), 30000)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const apiKey = (cfg.api_key ?? '').trim()

  try {
    const provider = cfg.provider.toLowerCase()
    if (provider === 'anthropic') {
      const target = buildAnthropicMessagesUrl(parsed)
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
      }
      if (apiKey) headers['x-api-key'] = apiKey

      const resp = await fetchWithOptionalProxy(
        target,
        {
          method: 'POST',
          signal: controller.signal,
          headers,
          body: JSON.stringify({
            model: cfg.model,
            max_tokens: 8,
            messages: [{ role: 'user', content: 'ping' }],
          }),
        },
        dispatcher,
      )
      const latency = Date.now() - start
      const text = await resp.text()
      if (!resp.ok) {
        return {
          ok: false,
          status_code: resp.status,
          latency_ms: latency,
          model_echo: null,
          message: `HTTP ${resp.status}: ${text.slice(0, 240)}`,
        }
      }
      return {
        ok: true,
        status_code: resp.status,
        latency_ms: latency,
        model_echo: cfg.model,
        message: `Anthropic 端点连通正常 (${latency} ms)`,
      }
    }

    const chatUrl = joinUrl(parsed.toString(), '/chat/completions')
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    const resp = await fetchWithOptionalProxy(
      chatUrl,
      {
        method: 'POST',
        signal: controller.signal,
        headers,
        body: JSON.stringify({
          model: cfg.model,
          messages: [{ role: 'user', content: 'Reply OK' }],
          max_tokens: 8,
          temperature: 0,
          stream: false,
        }),
      },
      dispatcher,
    )
    const latency = Date.now() - start
    const raw = await resp.text()
    if (resp.ok) {
      let modelEcho = cfg.model
      try {
        const parsedJson = JSON.parse(raw) as { model?: string }
        if (parsedJson.model) modelEcho = parsedJson.model
      } catch {
        /* ignore */
      }
      return {
        ok: true,
        status_code: resp.status,
        latency_ms: latency,
        model_echo: modelEcho,
        message: `端点连通正常，模型响应成功 (${latency} ms)`,
      }
    }

    return {
      ok: false,
      status_code: resp.status,
      latency_ms: latency,
      model_echo: null,
      message: `HTTP ${resp.status}: ${raw.slice(0, 260) || resp.statusText}`,
    }
  } catch (err) {
    const latency = Date.now() - start
    const msg =
      (err as Error).name === 'AbortError'
        ? `请求超时 (${timeoutMs} ms)`
        : `网络不可达: ${(err as Error).message}`
    return {
      ok: false,
      status_code: null,
      latency_ms: latency,
      model_echo: null,
      message: msg,
    }
  } finally {
    clearTimeout(timer)
    await dispatcher?.close().catch(() => undefined)
  }
}

export async function callLlmChat(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: {
    temperature?: number
    maxTokens?: number
    onToken?: (chunk: string) => void
  } = {},
): Promise<string> {
  const parsed = validateEndpointUrl(cfg.base_url)
  const dispatcher = resolveProxyDispatcher(cfg.http_proxy)
  const controller = new AbortController()
  const timeoutMs = Math.min(Math.max((cfg.timeout_sec || 120) * 1000, 5000), 600000)
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const apiKey = (cfg.api_key ?? '').trim()

  try {
    const provider = cfg.provider.toLowerCase()
    if (provider === 'anthropic') {
      const systemMsg = messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n')
      const nonSystem = messages.filter((m) => m.role !== 'system')
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
      }
      if (apiKey) headers['x-api-key'] = apiKey

      const resp = await fetchWithOptionalProxy(
        buildAnthropicMessagesUrl(parsed),
        {
          method: 'POST',
          signal: controller.signal,
          headers,
          body: JSON.stringify({
            model: cfg.model,
            system: systemMsg || undefined,
            max_tokens: options.maxTokens ?? 2048,
            temperature: options.temperature ?? 0.2,
            messages: nonSystem,
          }),
        },
        dispatcher,
      )
      const raw = await resp.text()
      if (!resp.ok) {
        throw new Error(`Anthropic HTTP ${resp.status}: ${raw.slice(0, 300)}`)
      }
      const data = JSON.parse(raw) as { content?: Array<{ text?: string }> }
      const text = data.content?.map((c) => c.text ?? '').join('') ?? ''
      if (options.onToken && text) options.onToken(text)
      return text
    }

    const stream = Boolean(options.onToken)
    const bodyPayload: Record<string, unknown> = {
      ...(cfg.extra_params ?? {}),
      model: cfg.model,
      messages,
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens ?? 2048,
      stream,
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    const resp = await fetchWithOptionalProxy(
      joinUrl(parsed.toString(), '/chat/completions'),
      {
        method: 'POST',
        signal: controller.signal,
        headers,
        body: JSON.stringify(bodyPayload),
      },
      dispatcher,
    )

    if (!resp.ok) {
      const errText = await resp.text()
      throw new Error(`LLM HTTP ${resp.status}: ${errText.slice(0, 300)}`)
    }

    if (!stream || !resp.body) {
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>
      }
      const content = data.choices?.[0]?.message?.content ?? ''
      if (options.onToken && content) options.onToken(content)
      return content
    }

    const reader = resp.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let fullText = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line || !line.startsWith('data:')) continue
        const dataPart = line.slice(5).trim()
        if (dataPart === '[DONE]') continue
        try {
          const parsedChunk = JSON.parse(dataPart) as {
            choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>
          }
          const piece =
            parsedChunk.choices?.[0]?.delta?.content ??
            parsedChunk.choices?.[0]?.message?.content ??
            ''
          if (piece) {
            fullText += piece
            options.onToken?.(piece)
          }
        } catch {
          /* ignore partial JSON SSE frames */
        }
      }
    }
    return fullText
  } finally {
    clearTimeout(timer)
    await dispatcher?.close().catch(() => undefined)
  }
}

export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed
  try {
    const parsed = JSON.parse(candidate)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>
        }
      } catch {
        return null
      }
    }
  }
  return null
}
