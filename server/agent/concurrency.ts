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
export function withGlobalGate<T>(kind: 'llm' | 'branches' | 'cpu', work: () => Promise<T>): Promise<T> {
  return GLOBAL_GATES[kind].run(work)
}
