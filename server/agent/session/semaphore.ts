/**
 * R4（`round-04` §2 第 3 条）· 会话级并发信号量
 *
 * 语义：
 * - 全局最多 `PAPER_FACTORY_MAX_CONCURRENT_SESSIONS`（默认 3）个会话同时有 in-flight turn；
 * - 超限时 **不排队**：`start` / `input` 立刻返回 `429 {retry_after_ms}`（控制面要可预测，
 *   排队会让 UI 里点一次「开始」看不出任何反馈）；
 * - 同一会话重入不重复占位（`active` 是 `Set<sessionId>`）；
 * - 与 `server/agent/concurrency.ts` 的 `withGlobalGate` 组合时**固定获取顺序**：
 *   先 session 槽 → 再 cpu/gpu 闸门（反过来会死锁：占着 cpu 等 session）。
 *   每层都带超时：拿不到就释放已占的层并返回 `429`。
 */
import { withGlobalGateTimeout, type GateKind } from '../concurrency'

export const MAX_CONCURRENT_SESSIONS_ENV = 'PAPER_FACTORY_MAX_CONCURRENT_SESSIONS'
export const DEFAULT_MAX_CONCURRENT_SESSIONS = 3
/** 拿不到全局闸门（cpu/gpu）时的默认等待上限 */
export const DEFAULT_GATE_TIMEOUT_MS = 30_000
/** 429 响应里给客户端的建议重试间隔 */
export const DEFAULT_RETRY_AFTER_MS = 2_000

export function resolveSessionConcurrencyLimit(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number(env[MAX_CONCURRENT_SESSIONS_ENV])
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_CONCURRENT_SESSIONS
  return Math.floor(raw)
}

/** 并发超限（router 直接 429 + `retry_after_ms`） */
export class SessionOverloadError extends Error {
  readonly status = 429
  readonly code: string
  readonly retry_after_ms: number
  readonly detail: string

  constructor(code: string, detail: string, retryAfterMs = DEFAULT_RETRY_AFTER_MS) {
    super(detail)
    this.name = 'SessionOverloadError'
    this.code = code
    this.detail = detail
    this.retry_after_ms = retryAfterMs
  }
}

export interface SessionLimiterSnapshot {
  limit: number
  active: number
  sessions: string[]
}

export class SessionConcurrencyLimiter {
  readonly limit: number
  private readonly active = new Set<string>()

  constructor(limit: number = resolveSessionConcurrencyLimit()) {
    this.limit = Math.max(1, Math.floor(limit))
  }

  get activeCount(): number {
    return this.active.size
  }

  has(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  snapshot(): SessionLimiterSnapshot {
    return { limit: this.limit, active: this.active.size, sessions: [...this.active] }
  }

  /**
   * 非阻塞占位。
   * - `'acquired'`：刚占到；
   * - `'already'`：本会话已占（重入，不重复计数）；
   * - `null`：已满（调用方抛 429）。
   */
  tryAcquire(sessionId: string): 'acquired' | 'already' | null {
    const key = sessionId || '__default__'
    if (this.active.has(key)) return 'already'
    if (this.active.size >= this.limit) return null
    this.active.add(key)
    return 'acquired'
  }

  /** 占位，超限抛 `SessionOverloadError`（`input` / `start` 用这条） */
  acquire(sessionId: string): void {
    const outcome = this.tryAcquire(sessionId)
    if (outcome === null) {
      throw new SessionOverloadError(
        'too_many_sessions',
        `并发会话已达上限 ${this.limit}（${MAX_CONCURRENT_SESSIONS_ENV}），请稍后重试`,
      )
    }
  }

  release(sessionId: string): void {
    this.active.delete(sessionId || '__default__')
  }

  /** 占位 + 收尾必放（异常路径也放） */
  async run<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    this.acquire(sessionId)
    try {
      return await work()
    } finally {
      this.release(sessionId)
    }
  }

  /**
   * 固定获取顺序：session → cpu/gpu。
   * 拿不到全局闸门时**先释放 session 槽**再抛 429（避免饿死别人）。
   */
  async runLayered<T>(
    sessionId: string,
    kind: GateKind | 'none',
    work: () => Promise<T>,
    timeoutMs = DEFAULT_GATE_TIMEOUT_MS,
  ): Promise<T> {
    this.acquire(sessionId)
    try {
      if (kind === 'none') return await work()
      return await withGlobalGateTimeout(kind, timeoutMs, work)
    } finally {
      this.release(sessionId)
    }
  }
}
