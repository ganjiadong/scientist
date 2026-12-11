/**
 * R1 · 重试退避（规格 §3.3）：指数退避 + 抖动 + 总预算 + Retry-After
 */
import type { LlmLogLevel } from './types'
import {
  budgetExhaustedError,
  isAbortError,
  isFirstShotLocalTimeout,
  isLlmError,
  abortedError,
  type LlmClientError,
} from './errors'

export interface RetryPolicy {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
  jitterMs: number
  totalBudgetMs: number
  respectRetryAfter: boolean
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  jitterMs: 500,
  totalBudgetMs: 10 * 60 * 1000,
  respectRetryAfter: true,
}

export interface RetryAttemptInfo {
  attempt: number
  maxAttempts: number
  delayMs: number
  error: LlmClientError
  retryAfterMs?: number
}

export interface RetryHooks {
  signal?: AbortSignal
  onRetry?: (info: RetryAttemptInfo) => void
  onLog?: (level: LlmLogLevel, message: string) => void
  /** 注入随机源（测试用） */
  random?: () => number
  /** 注入 sleep（测试用，默认可中断 sleep） */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 注入时钟（测试用） */
  now?: () => number
  /** 绝对截止时间（epoch ms），用于跨端点共享总预算 */
  deadline?: number
}

/** 第 n 次重试延迟 = min(base * 2^(n-1), maxDelay) + rand(0, jitter) */
export function computeBackoffMs(
  attempt: number,
  policy: RetryPolicy,
  random: () => number = Math.random,
): number {
  const exp = policy.baseDelayMs * Math.pow(2, Math.max(0, attempt - 1))
  const capped = Math.min(exp, policy.maxDelayMs)
  const jitter = Math.max(0, Math.floor(random() * policy.jitterMs))
  return capped + jitter
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError(signal.reason))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(abortedError(signal?.reason))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function formatSeconds(ms: number): string {
  return `${Math.round(ms / 100) / 10}s`
}

export function formatRetryLog(info: RetryAttemptInfo): string {
  const status = info.error.status ? `${info.error.status}` : (info.error.code ?? info.error.kind)
  const retryAfter =
    info.retryAfterMs !== undefined ? ` Retry-After=${formatSeconds(info.retryAfterMs)}` : ''
  return `[LLM 重试 ${info.attempt + 1}/${info.maxAttempts}] ${status}${retryAfter}, 等待 ${formatSeconds(info.delayMs)}${
    info.error.provider_message ? ` · ${info.error.provider_message.slice(0, 160)}` : ''
  }`
}

/**
 * 把可重试错误重试到成功或耗尽。非重试错误、取消、预算耗尽直接抛出。
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  policyInput: Partial<RetryPolicy> = {},
  hooks: RetryHooks = {},
): Promise<T> {
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY, ...policyInput }
  const maxAttempts = Math.max(1, policy.maxAttempts)
  const now = hooks.now ?? (() => Date.now())
  const random = hooks.random ?? Math.random
  const sleep = hooks.sleep ?? sleepAbortable
  const startedAt = now()
  const deadline = Math.min(
    hooks.deadline ?? Number.POSITIVE_INFINITY,
    startedAt + policy.totalBudgetMs,
  )

  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (hooks.signal?.aborted) throw abortedError(hooks.signal.reason)
    try {
      return await fn(attempt)
    } catch (err) {
      lastError = err
      if (hooks.signal?.aborted || isAbortError(err)) throw err
      const localized = isLlmError(err) ? (err as LlmClientError) : undefined
      const retryable = localized ? localized.retryable : true
      // 本地超时：第 1 次可重试，第 2 次起视为 terminal
      const timeoutLocked = localized?.code === 'LOCAL_TIMEOUT' && !isFirstShotLocalTimeout(err, attempt)
      if (!retryable || timeoutLocked) throw err
      if (attempt >= maxAttempts) throw err

      let delayMs = computeBackoffMs(attempt, policy, random)
      const retryAfterMs = localized?.retry_after_ms
      if (policy.respectRetryAfter && retryAfterMs !== undefined) {
        delayMs = Math.max(delayMs, retryAfterMs)
      }
      const remaining = deadline - now()
      if (remaining <= 0 || delayMs > remaining) {
        throw budgetExhaustedError(
          `LLM 重试总预算耗尽（重试等待 ${formatSeconds(delayMs)} > 剩余 ${formatSeconds(
            Math.max(0, remaining),
          )}），停止重试：${(err as Error).message}`,
          err,
        )
      }
      const info: RetryAttemptInfo = {
        attempt,
        maxAttempts,
        delayMs,
        error: localized ?? {
          name: 'Error',
          message: (err as Error)?.message ?? String(err),
          kind: 'retryable',
          retryable: true,
        } as unknown as LlmClientError,
        retryAfterMs,
      }
      hooks.onRetry?.(info)
      hooks.onLog?.('warn', formatRetryLog(info))
      await sleep(delayMs, hooks.signal)
    }
  }
  throw lastError ?? new Error('withRetry 未执行任何尝试')
}
