/**
 * R8 · 并发闸门（规格 §3.5）
 *
 * 单 GPU 的现实：并行必须分层。
 * - LLM 调用：`PAPER_FACTORY_MAX_CONCURRENT_LLM`（默认 8）
 * - 并行分支：`PAPER_FACTORY_MAX_CONCURRENT_BRANCHES`（默认 2；规格 §6 明确默认 2）
 * - CPU 类（预处理 / 绘图）：`PAPER_FACTORY_MAX_CONCURRENT_CPU_TASKS`（默认 4）
 * - GPU 类：1 per GPU（`gpuLease.ts`，本轮 DEFERRED）
 */
export interface SemaphoreSnapshot {
  limit: number
  active: number
  queued: number
}

/** 进程级闸门种类（GPU 类在 `concurrency.ts` 头注释里仍是 DEFERRED，会话层用 `cpu` 代偿） */
export type GateKind = 'llm' | 'branches' | 'cpu'

export class Semaphore {
  readonly limit: number
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(limit: number) {
    this.limit = Math.max(1, Math.floor(limit))
  }

  get activeCount(): number {
    return this.active
  }

  get queuedCount(): number {
    return this.waiters.length
  }

  snapshot(): SemaphoreSnapshot {
    return { limit: this.limit, active: this.active, queued: this.waiters.length }
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1
      return () => this.release()
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve))
    this.active += 1
    return () => this.release()
  }

  /**
   * R4：带超时的占位（会话层用）。
   * 超时后把已排到的槽**转交**给下一个等待者，自己不占位（否则会漏一个槽）。
   */
  acquireWithTimeout(timeoutMs: number, kind: GateKind = 'cpu'): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1
      return Promise.resolve(() => this.release())
    }
    return new Promise<() => void>((resolve, reject) => {
      let settled = false
      const grant = (): void => {
        if (settled) {
          // 迟到的槽：转交下一个等待者（`release()` 已经把 active 减过了）
          const next = this.waiters.shift()
          if (next) next()
          return
        }
        settled = true
        clearTimeout(timer)
        this.active += 1
        resolve(() => this.release())
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        const index = this.waiters.indexOf(grant)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new GateTimeoutError(kind, timeoutMs))
      }, Math.max(1, timeoutMs))
      timer.unref?.()
      this.waiters.push(grant)
    })
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiters.shift()
    if (next) next()
  }
  /** 用信号量包住一段异步工作（无论成功失败都释放） */
  async run<T>(work: () => Promise<T>): Promise<T> {
    const release = await this.acquire()
    try {
      return await work()
    } finally {
      release()
    }
  }
}

export const MAX_CONCURRENT_LLM_ENV = 'PAPER_FACTORY_MAX_CONCURRENT_LLM'
export const MAX_CONCURRENT_BRANCHES_ENV = 'PAPER_FACTORY_MAX_CONCURRENT_BRANCHES'
export const MAX_CONCURRENT_CPU_TASKS_ENV = 'PAPER_FACTORY_MAX_CONCURRENT_CPU_TASKS'

export const DEFAULT_MAX_CONCURRENT_LLM = 8
export const DEFAULT_MAX_CONCURRENT_BRANCHES = 2
export const DEFAULT_MAX_CONCURRENT_CPU_TASKS = 4

function resolveLimit(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = Number(env[key])
  if (!Number.isFinite(raw) || raw <= 0) return fallback
  return Math.floor(raw)
}

export function resolveConcurrencyLimits(env: Record<string, string | undefined> = process.env): {
  llm: number
  branches: number
  cpu: number
} {
  return {
    llm: resolveLimit(env, MAX_CONCURRENT_LLM_ENV, DEFAULT_MAX_CONCURRENT_LLM),
    branches: resolveLimit(env, MAX_CONCURRENT_BRANCHES_ENV, DEFAULT_MAX_CONCURRENT_BRANCHES),
    cpu: resolveLimit(env, MAX_CONCURRENT_CPU_TASKS_ENV, DEFAULT_MAX_CONCURRENT_CPU_TASKS),
  }
}

/** 进程级闸门（全部 run 共享：模型端点的配额是全局的） */
export const GLOBAL_GATES: {
  llm: Semaphore
  branches: Semaphore
  cpu: Semaphore
  limits: { llm: number; branches: number; cpu: number }
} = {
  llm: new Semaphore(0),
  branches: new Semaphore(0),
  cpu: new Semaphore(0),
  limits: { llm: 0, branches: 0, cpu: 0 },
}

/**
 * 重建全局闸门（启动时一次；测试用它把上限压到 1 来验证“真的串行了”）。
 * **默认语义不变**：不传参 = 读 env，缺省仍是 8 / 2 / 4。
 */
export function configureGlobalGates(
  overrides: Partial<{ llm: number; branches: number; cpu: number }> = {},
  env: Record<string, string | undefined> = process.env,
): void {
  const base = resolveConcurrencyLimits(env)
  const limits = {
    llm: Math.max(1, Math.floor(overrides.llm ?? base.llm)),
    branches: Math.max(1, Math.floor(overrides.branches ?? base.branches)),
    cpu: Math.max(1, Math.floor(overrides.cpu ?? base.cpu)),
  }
  GLOBAL_GATES.llm = new Semaphore(limits.llm)
  GLOBAL_GATES.branches = new Semaphore(limits.branches)
  GLOBAL_GATES.cpu = new Semaphore(limits.cpu)
  GLOBAL_GATES.limits = limits
}

configureGlobalGates()

/** 统一入口：按类型过闸（agentLoop / exec_command / spawn 各用一条） */
export function withGlobalGate<T>(kind: GateKind, work: () => Promise<T>): Promise<T> {
  return GLOBAL_GATES[kind].run(work)
}

/**
 * R4（`round-04` §2）：会话层的信号量要**带超时**地拿全局闸门 ——
 * 否则一个卡住的 cpu 槽会被无限期占用，控制面的 429 也无从给出重试钩子。
 */
export class GateTimeoutError extends Error {
  readonly status = 429
  readonly code = 'gate_timeout'
  readonly retry_after_ms: number
  readonly kind: GateKind

  constructor(kind: GateKind, timeoutMs: number) {
    super(`等待 ${kind} 闸门超时（${timeoutMs}ms）`)
    this.name = 'GateTimeoutError'
    this.kind = kind
    this.retry_after_ms = Math.max(1000, Math.min(30_000, Math.round(timeoutMs / 2)))
  }
}

/** 带超时的 `withGlobalGate`（超时抛 `GateTimeoutError`，槽位不会被泄漏） */
export function withGlobalGateTimeout<T>(
  kind: GateKind,
  timeoutMs: number,
  work: () => Promise<T>,
): Promise<T> {
  const gate = GLOBAL_GATES[kind]
  return gate.acquireWithTimeout(timeoutMs, kind).then(async (release) => {
    try {
      return await work()
    } finally {
      release()
    }
  })
}
