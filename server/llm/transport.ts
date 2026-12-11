/**
 * R1 · transport：URL 校验 / 代理 / 超时 / AbortSignal 合并 / SSE 读取（规格 §3.4）
 */
import net from 'node:net'
import { ProxyAgent, fetch as undiciFetch, type RequestInit as UndiciRequestInit } from 'undici'
import {
  abortedError,
  networkError,
  streamInterruptedError,
  timeoutError,
} from './errors'

export function isBlockedMetadataHost(hostname: string): boolean {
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

export function joinUrl(base: string, suffix: string): string {
  const cleanBase = base.replace(/\/+$/, '')
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`
  return `${cleanBase}${cleanSuffix}`
}

export function buildAnthropicMessagesUrl(parsed: URL): string {
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  if (cleanPath.endsWith('/v1')) {
    return joinUrl(parsed.toString(), '/messages')
  }
  return joinUrl(parsed.toString(), '/v1/messages')
}

export function resolveProxyDispatcher(httpProxy?: string): ProxyAgent | undefined {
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

export interface TransportOptions {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
  timeoutMs: number
  httpProxy?: string
}

export interface TransportResponse {
  status: number
  ok: boolean
  header(name: string): string | null
  body: ReadableStream<Uint8Array> | null
  dispose(): Promise<void>
}

/**
 * 统一 fetch 封装：外部 signal 与本地超时 signal 合并（AbortSignal.any），
 * 便于上层区分「用户取消」与「本地超时」。
 */
export async function performFetch(url: string, opts: TransportOptions): Promise<TransportResponse> {
  const dispatcher = resolveProxyDispatcher(opts.httpProxy)
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(), Math.max(1, opts.timeoutMs))
  const signals = [timeoutController.signal]
  if (opts.signal) signals.push(opts.signal)
  const merged = signals.length > 1 ? AbortSignal.any(signals) : signals[0]

  const dispose = async (): Promise<void> => {
    clearTimeout(timer)
    await dispatcher?.close().catch(() => undefined)
  }

  const init: UndiciRequestInit = {
    method: opts.method ?? 'POST',
    headers: opts.headers,
    body: opts.body,
    signal: merged,
  }
  if (dispatcher) {
    ;(init as Record<string, unknown>).dispatcher = dispatcher
  }

  try {
    const resp = await undiciFetch(url, init)
    return {
      status: resp.status,
      ok: resp.ok,
      header: (name: string) => resp.headers.get(name),
      body: (resp.body ?? null) as ReadableStream<Uint8Array> | null,
      dispose,
    }
  } catch (err) {
    await dispose()
    if (opts.signal?.aborted) throw abortedError(opts.signal.reason)
    if (timeoutController.signal.aborted) throw timeoutError(opts.timeoutMs)
    throw networkError(err)
  }
}

export interface SseReadOptions {
  signal?: AbortSignal
  /** 是否已收到终止标记（[DONE] / finish_reason / message_stop） */
  isComplete: () => boolean
  onData: (data: string) => void
}

/**
 * 读取 SSE 流。未收到终止标记即断流时抛 retryable 错误（丢弃已收到内容）。
 */
export async function readSseStream(
  body: ReadableStream<Uint8Array> | null,
  opts: SseReadOptions,
): Promise<void> {
  if (!body) throw streamInterruptedError(0)
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let bytes = 0
  try {
    while (true) {
      if (opts.signal?.aborted) throw abortedError(opts.signal.reason)
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '')
        if (!line.startsWith('data:')) continue
        const dataPart = line.slice(5).trim()
        if (!dataPart) continue
        if (dataPart === '[DONE]') {
          opts.onData('[DONE]')
          continue
        }
        opts.onData(dataPart)
      }
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail.startsWith('data:')) {
      const dataPart = tail.slice(5).trim()
      if (dataPart) opts.onData(dataPart)
    }
  } catch (err) {
    if (opts.signal?.aborted) throw abortedError(opts.signal.reason)
    throw networkError(err)
  } finally {
    reader.releaseLock?.()
  }
  if (!opts.isComplete()) throw streamInterruptedError(bytes)
}
export interface RequestSignal {
  signal: AbortSignal
  timedOut: () => boolean
  abortedByCaller: () => boolean
  dispose: () => void
}

/**
 * 把「调用方 signal」与「本地超时」合并成一个 signal，并暴露原因判定，
 * 供 provider 在 catch 中区分 aborted / timeout 两种失败。
 */
export function createRequestSignal(source?: AbortSignal, timeoutMs?: number): RequestSignal {
  const timeoutController = new AbortController()
  const timer =
    timeoutMs && timeoutMs > 0
      ? setTimeout(() => timeoutController.abort(), Math.max(1, timeoutMs))
      : null
  const signals = [timeoutController.signal]
  if (source) signals.push(source)
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
  return {
    signal,
    timedOut: () => timeoutController.signal.aborted,
    abortedByCaller: () => Boolean(source?.aborted),
    dispose: () => {
      if (timer) clearTimeout(timer)
    },
  }
}

/** 读完整个响应体（非流式 JSON / 错误体） */
export async function readAllText(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder('utf-8')
  let out = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) out += decoder.decode(value, { stream: true })
    }
    out += decoder.decode()
  } finally {
    reader.releaseLock?.()
  }
  return out
}