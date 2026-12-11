/**
 * R1 · 错误分类（规格 §3.2 判定表）
 * 对照 Codex `responses_retry.rs::is_terminal_sampling_outcome`
 */
import type { LlmError, LlmErrorKind } from './types'

export const RETRYABLE_HTTP_STATUS: ReadonlySet<number> = new Set([
  408, 425, 429, 500, 502, 503, 504,
])

export const TERMINAL_HTTP_STATUS: ReadonlySet<number> = new Set([
  400, 401, 403, 404, 413, 415, 422,
])

export const RETRYABLE_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

/** 本地超时：第 1 次可重试，第 2 次起视为 terminal（§3.2 判定表） */
export const LOCAL_TIMEOUT_CODE = 'LOCAL_TIMEOUT'
/** 流式响应中途断开（未收到终止标记且已有内容） */
export const STREAM_INTERRUPTED_CODE = 'STREAM_INTERRUPTED'

const MAX_PROVIDER_MESSAGE = 500

export class LlmClientError extends Error implements LlmError {
  readonly kind: LlmErrorKind
  readonly retryable: boolean
  readonly status?: number
  readonly retry_after_ms?: number
  readonly provider_message?: string
  readonly request_id?: string
  readonly code?: string

  constructor(
    kind: LlmErrorKind,
    message: string,
    extra: {
      status?: number
      retry_after_ms?: number
      provider_message?: string
      request_id?: string
      code?: string
      cause?: unknown
    } = {},
  ) {
    super(message)
    this.name = 'LlmClientError'
    this.kind = kind
    this.retryable = kind === 'retryable'
    this.status = extra.status
    this.retry_after_ms = extra.retry_after_ms
    this.provider_message = extra.provider_message?.slice(0, MAX_PROVIDER_MESSAGE)
    this.request_id = extra.request_id
    this.code = extra.code
    if (extra.cause !== undefined) {
      ;(this as { cause?: unknown }).cause = extra.cause
    }
  }
}

export interface StructuredValidationIssue {
  /** 例如 root.ideas[0].novelty_score */
  path: string
  message: string
}

/**
 * 结构化输出失败（fail-closed）：绝不静默成功。
 * 消息里必须带具体校验路径（规格 §3.6）。
 */
export class StructuredOutputError extends Error {
  readonly reason: 'validation_failed' | 'truncated' | 'empty_output' | 'no_json'
  readonly issues: StructuredValidationIssue[]
  readonly attempts: string[]
  readonly raw_text?: string
  readonly role_hint?: string

  constructor(params: {
    reason: 'validation_failed' | 'truncated' | 'empty_output' | 'no_json'
    issues?: StructuredValidationIssue[]
    attempts?: string[]
    raw_text?: string
    role_hint?: string
  }) {
    const issues = params.issues ?? []
    const detail =
      issues.length > 0
        ? issues.map((i) => `${i.path}: ${i.message}`).join('; ')
        : params.reason === 'truncated'
          ? '模型输出被 max_tokens 截断（finish_reason=length），无法得到完整 JSON，请提高该角色 max_tokens'
          : params.reason === 'empty_output'
            ? '模型返回空内容'
            : '未能从模型输出中提取 JSON 对象'
    const prefix =
      params.reason === 'truncated' ? '结构化输出被截断' : '结构化输出校验失败'
    super(`${prefix} [${params.reason}]: ${detail}`)
    this.name = 'StructuredOutputError'
    this.reason = params.reason
    this.issues = issues
    this.attempts = params.attempts ?? []
    this.raw_text = params.raw_text
    this.role_hint = params.role_hint
  }
}

export function formatValidationIssues(issues: StructuredValidationIssue[]): string {
  return issues.map((i) => `${i.path}: ${i.message}`).join('; ')
}

export function isLlmError(value: unknown): value is LlmError {
  if (!value || typeof value !== 'object') return false
  const kind = (value as { kind?: unknown }).kind
  return (
    kind === 'retryable' ||
    kind === 'terminal' ||
    kind === 'aborted' ||
    kind === 'budget'
  )
}

export function isStructuredOutputError(value: unknown): value is StructuredOutputError {
  return value instanceof StructuredOutputError
}

export function isAbortError(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const candidate = value as { name?: unknown; kind?: unknown; code?: unknown }
  if (candidate.kind === 'aborted') return true
  if (candidate.name === 'AbortError') return true
  if (candidate.code === 'ABORT_ERR') return true
  if (candidate.code === 'UND_ERR_ABORTED') return true
  return false
}

export function classifyHttpStatus(status: number): LlmErrorKind {
  if (RETRYABLE_HTTP_STATUS.has(status)) return 'retryable'
  if (TERMINAL_HTTP_STATUS.has(status)) return 'terminal'
  // 未列举的 5xx 视为可重试，其余 4xx/3xx 视为 terminal
  if (status >= 500) return 'retryable'
  return 'terminal'
}

export function classifyNetworkCode(code: string | undefined): LlmErrorKind {
  if (!code) return 'terminal'
  return RETRYABLE_NETWORK_CODES.has(code) ? 'retryable' : 'terminal'
}

/** Retry-After 支持秒数与 HTTP-date；解析失败返回 undefined */
export function parseRetryAfter(header: string | null | undefined): number | undefined {
  if (!header) return undefined
  const raw = header.trim()
  if (!raw) return undefined
  if (/^\d+(\.\d+)?$/.test(raw)) {
    const seconds = Number(raw)
    if (!Number.isFinite(seconds) || seconds < 0) return undefined
    return Math.round(seconds * 1000)
  }
  const parsed = Date.parse(raw)
  if (Number.isNaN(parsed)) return undefined
  const delta = parsed - Date.now()
  return delta > 0 ? delta : 0
}

export function httpError(params: {
  status: number
  url?: string
  bodyText?: string
  retryAfterHeader?: string | null
  requestId?: string | null
}): LlmClientError {
  const kind = classifyHttpStatus(params.status)
  const body = (params.bodyText ?? '').trim()
  const retryAfter = parseRetryAfter(params.retryAfterHeader)
  const message =
    `LLM HTTP ${params.status}` +
    (params.url ? ` (${params.url})` : '') +
    `: ${body.slice(0, MAX_PROVIDER_MESSAGE) || 'no response body'}` +
    (retryAfter !== undefined ? ` · Retry-After=${Math.round(retryAfter / 100) / 10}s` : '')
  return new LlmClientError(kind, message, {
    status: params.status,
    retry_after_ms: retryAfter,
    provider_message: body,
    request_id: params.requestId ?? undefined,
  })
}

export function networkError(cause: unknown): LlmClientError {
  if (isLlmError(cause)) return cause as LlmClientError
  const err = (cause ?? {}) as { code?: string; message?: string; name?: string }
  const code = typeof err.code === 'string' ? err.code : undefined
  const kind = classifyNetworkCode(code)
  const message = `LLM 网络错误${code ? ` (${code})` : ''}: ${err.message ?? String(cause)}`
  return new LlmClientError(kind, message, { code, cause })
}

export function abortedError(cause?: unknown): LlmClientError {
  const message =
    cause instanceof Error && cause.message ? `LLM 调用已取消: ${cause.message}` : 'LLM 调用已取消'
  return new LlmClientError('aborted', message, { code: 'ABORT_ERR', cause })
}

export function timeoutError(timeoutMs: number): LlmClientError {
  return new LlmClientError(
    'retryable',
    `LLM 请求本地超时 (${Math.round(timeoutMs / 100) / 10}s)`,
    { code: LOCAL_TIMEOUT_CODE },
  )
}

export function streamInterruptedError(receivedBytes: number): LlmClientError {
  return new LlmClientError(
    'retryable',
    `流式响应中途断开：未收到终止标记即断流（已接收 ${receivedBytes} 字节内容将被丢弃并重试）`,
    { code: STREAM_INTERRUPTED_CODE },
  )
}

export function budgetExhaustedError(message: string, cause?: unknown): LlmClientError {
  return new LlmClientError('budget', message, { cause })
}

/** 本地超时：仅第一次可重试 */
export function isFirstShotLocalTimeout(err: unknown, attempt: number): boolean {
  return isLlmError(err) && err.code === LOCAL_TIMEOUT_CODE && attempt <= 1
}
