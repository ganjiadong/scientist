/**
 * R2 · 终端会话注册表：把 Docker exec 流 + 审计行 + 上限 + 空闲超时收在一处。
 *
 * 设计要点：
 * - 依赖全部通过构造参数注入（`docker` / `insertRow` / `updateRow` / `now` / `log` / timer / id），
 *   因此测试不需要真实 docker、也不需要真等 30 分钟。
 * - 背压策略与文档 §6 一致：socket → ws 直写，不做队列；只累计 `bytes_in` / `bytes_out`。
 * - 关闭只针对 exec（先温和送 `exit\n` 再关流），**绝不触碰容器**。
 */
import type { Duplex } from 'node:stream'

import type { TerminalSessionDbRow } from '../db'

/** 只依赖注册表真正用到的那几个方法，便于测试注入假实现。 */
export interface TerminalDockerPort {
  createExec(
    containerId: string,
    options: { cmd: string[]; cols?: number; rows?: number; env?: string[] },
  ): Promise<string>
  startExec(execId: string): Promise<Duplex>
  resizeExec(execId: string, cols: number, rows: number): Promise<void>
  inspectExec(execId: string): Promise<{ Running?: boolean; ExitCode?: number | null }>
}

export type TerminalSetTimer = (fn: () => void, ms: number) => unknown
export type TerminalClearTimer = (handle: unknown) => void
export type TerminalLog = (message: string) => void

export const TERMINAL_LIMITS = {
  /** 每容器并发上限 */
  maxPerContainer: 5,
  /** 全局并发上限 */
  maxGlobal: 20,
  /** 空闲超时（30 分钟无客户端输入即关闭） */
  idleMs: 30 * 60 * 1000,
  /** 容器内 shell 探测结果缓存时长 */
  shellProbeCacheMs: 60 * 1000,
  /** 送 `exit\n` 后等待 shell 自行退出的宽限时间 */
  closeGraceMs: 1000,
  /** shell 探测 exec 的读取上限时间 */
  shellProbeTimeoutMs: 2000,
} as const

const DEFAULT_COLS = 80
const DEFAULT_ROWS = 24
const MAX_DIM = 1000

export function clampDim(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(MAX_DIM, Math.max(1, Math.trunc(parsed)))
}

export type TerminalErrorCode =
  | 'TERMINAL_DISABLED'
  | 'LIMIT_CONTAINER'
  | 'LIMIT_GLOBAL'
  | 'OPEN_FAILED'

export class TerminalError extends Error {
  readonly code: TerminalErrorCode

  constructor(code: TerminalErrorCode, message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'TerminalError'
    this.code = code
  }
}

export interface TerminalRegistryDeps {
  docker: TerminalDockerPort
  insertRow: (row: TerminalSessionDbRow) => void
  updateRow: (row: TerminalSessionDbRow) => void
  now?: () => number
  log?: TerminalLog
  setTimer?: TerminalSetTimer
  clearTimer?: TerminalClearTimer
  newId?: () => string
  idleMs?: number
  maxPerContainer?: number
  maxGlobal?: number
  shellProbeCacheMs?: number
  closeGraceMs?: number
  shellProbeTimeoutMs?: number
}

export interface OpenTerminalInput {
  /**
   * 自定义 argv（Phase 3 · CLI 原生 TUI 接管）：给了就用它，不再探测登录 shell。
   * 例：`['sh','-c','export PATH=...; exec codex resume thr_1']`
   */
  cmd?: string[]
  /** 附加容器环境（`KEY=VALUE`；TUI 接管用来注入 CLI Home 与网关令牌） */
  env?: string[]
  sessionId: string
  containerId: string
  cols?: number
  rows?: number
  clientIp?: string | null
}

export interface OpenTerminalResult {
  termId: string
  execId: string
  shell: string
  cols: number
  rows: number
  stream: Duplex
}

export interface TerminalDetail {
  termId: string
  sessionId: string
  containerId: string
  execId: string
  shell: string
  cols: number
  rows: number
  bytesIn: number
  bytesOut: number
  openedAtMs: number
  closed: boolean
}

interface LiveTerminal {
  termId: string
  sessionId: string
  containerId: string
  execId: string
  shell: string
  cols: number
  rows: number
  stream: Duplex
  clientIp: string | null
  openedAtMs: number
  bytesIn: number
  bytesOut: number
  row: TerminalSessionDbRow
  closed: boolean
  idleTimer: unknown
}

function unrefTimer(timer: unknown): void {
  const candidate = timer as { unref?: () => void } | null
  try {
    candidate?.unref?.()
  } catch {
    /* ignore */
  }
}

const defaultSetTimer: TerminalSetTimer = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  unrefTimer(timer)
  return timer
}

const defaultClearTimer: TerminalClearTimer = (handle) => {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

function defaultNewId(): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `term_${Date.now().toString(36)}_${rand}`
}

function pickShellFromProbe(output: string): string | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('/'))
  if (lines.length === 0) return null
  return lines[lines.length - 1] ?? null
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

export class TerminalRegistry {
  private readonly docker: TerminalDockerPort
  private readonly insertRow: (row: TerminalSessionDbRow) => void
  private readonly updateRow: (row: TerminalSessionDbRow) => void
  private readonly now: () => number
  private readonly log: TerminalLog
  private readonly setTimer: TerminalSetTimer
  private readonly clearTimer: TerminalClearTimer
  private readonly newId: () => string
  private readonly idleMs: number
  private readonly maxPerContainer: number
  private readonly maxGlobal: number
  private readonly shellProbeCacheMs: number
  private readonly closeGraceMs: number
  private readonly shellProbeTimeoutMs: number

  private readonly live = new Map<string, LiveTerminal>()
  private readonly shellCache = new Map<string, { shell: string; expiresAt: number }>()
  private shuttingDown = false

  constructor(deps: TerminalRegistryDeps) {
    this.docker = deps.docker
    this.insertRow = deps.insertRow
    this.updateRow = deps.updateRow
    this.now = deps.now ?? (() => Date.now())
    this.log = deps.log ?? (() => undefined)
    this.setTimer = deps.setTimer ?? defaultSetTimer
    this.clearTimer = deps.clearTimer ?? defaultClearTimer
    this.newId = deps.newId ?? defaultNewId
    this.idleMs = deps.idleMs ?? TERMINAL_LIMITS.idleMs
    this.maxPerContainer = deps.maxPerContainer ?? TERMINAL_LIMITS.maxPerContainer
    this.maxGlobal = deps.maxGlobal ?? TERMINAL_LIMITS.maxGlobal
    this.shellProbeCacheMs = deps.shellProbeCacheMs ?? TERMINAL_LIMITS.shellProbeCacheMs
    this.closeGraceMs = deps.closeGraceMs ?? TERMINAL_LIMITS.closeGraceMs
    this.shellProbeTimeoutMs = deps.shellProbeTimeoutMs ?? TERMINAL_LIMITS.shellProbeTimeoutMs
  }

  get size(): number {
    return this.live.size
  }

  countForContainer(containerId: string): number {
    let count = 0
    for (const entry of this.live.values()) {
      if (entry.containerId === containerId) count += 1
    }
    return count
  }

  list(): TerminalDetail[] {
    return Array.from(this.live.values()).map((entry) => this.toDetail(entry))
  }

  detail(termId: string): TerminalDetail | null {
    const entry = this.live.get(termId)
    return entry ? this.toDetail(entry) : null
  }

  // ------------------------------------------------------------------ 打开
  async open(input: OpenTerminalInput): Promise<OpenTerminalResult> {
    if (this.shuttingDown) {
      throw new TerminalError('TERMINAL_DISABLED', '终端注册表已关闭（服务正在退出）')
    }
    const containerId = String(input.containerId ?? '')
    if (!containerId) {
      throw new TerminalError('OPEN_FAILED', '容器 ID 为空，无法打开终端')
    }
    if (this.live.size >= this.maxGlobal) {
      throw new TerminalError(
        'LIMIT_GLOBAL',
        `全局终端会话已达上限（${this.maxGlobal}），请先关闭空闲标签`,
      )
    }
    if (this.countForContainer(containerId) >= this.maxPerContainer) {
      throw new TerminalError(
        'LIMIT_CONTAINER',
        `该容器终端会话已达上限（${this.maxPerContainer}）`,
      )
    }

    const cols = clampDim(input.cols, DEFAULT_COLS)
    const rows = clampDim(input.rows, DEFAULT_ROWS)
    // Phase 3：给了 cmd 就是「接管某个 CLI 的原生 TUI」，不再探测登录 shell
    const customCmd = Array.isArray(input.cmd) && input.cmd.length > 0 ? input.cmd.map(String) : null
    const shell = customCmd ? customCmd[0]! : await this.resolveShell(containerId)
    const cmd = customCmd ?? [shell, '-l']

    let execId = ''
    try {
      execId = await this.docker.createExec(containerId, {
        cmd,
        cols,
        rows,
        ...(input.env && input.env.length > 0 ? { env: input.env } : {}),
      })
    } catch (err) {
      throw new TerminalError('OPEN_FAILED', `创建终端进程失败：${errorText(err)}`, { cause: err })
    }
    let stream: Duplex
    try {
      stream = await this.docker.startExec(execId)
    } catch (err) {
      throw new TerminalError('OPEN_FAILED', `启动终端进程失败：${errorText(err)}`, { cause: err })
    }

    const openedAtMs = this.now()
    const termId = this.newId()
    const row: TerminalSessionDbRow = {
      id: termId,
      session_id: input.sessionId,
      container_id: containerId,
      exec_id: execId,
      client_ip: input.clientIp ?? null,
      cols,
      rows,
      bytes_in: 0,
      bytes_out: 0,
      opened_at: new Date(openedAtMs).toISOString(),
      closed_at: null,
      close_reason: null,
    }
    const entry: LiveTerminal = {
      termId,
      sessionId: input.sessionId,
      containerId,
      execId,
      shell,
      cols,
      rows,
      stream,
      clientIp: input.clientIp ?? null,
      openedAtMs,
      bytesIn: 0,
      bytesOut: 0,
      row,
      closed: false,
      idleTimer: null,
    }
    this.live.set(termId, entry)
    this.armIdle(entry)
    try {
      this.insertRow({ ...row })
    } catch (err) {
      this.log(`[terminal] 审计写入失败 term=${termId}: ${errorText(err)}`)
    }
    this.log(
      `[terminal] open term=${termId} session=${input.sessionId} container=${containerId} ` +
        `shell=${shell} cols=${cols} rows=${rows} ip=${input.clientIp ?? 'n/a'}`,
    )
    return { termId, execId, shell, cols, rows, stream }
  }

  // ------------------------------------------------------------------ 流量记账
  noteInput(termId: string, byteLength: number): void {
    const entry = this.live.get(termId)
    if (!entry) return
    entry.bytesIn += Math.max(0, Math.trunc(Number(byteLength) || 0))
    this.armIdle(entry)
  }

  noteOutput(termId: string, byteLength: number): void {
    const entry = this.live.get(termId)
    if (!entry) return
    entry.bytesOut += Math.max(0, Math.trunc(Number(byteLength) || 0))
  }

  /** 重置空闲计时（`ping` / `resize` 也算活跃）。 */
  touch(termId: string): void {
    const entry = this.live.get(termId)
    if (!entry) return
    this.armIdle(entry)
  }

  async resize(termId: string, cols: number, rows: number): Promise<boolean> {
    const entry = this.live.get(termId)
    if (!entry) return false
    const nextCols = clampDim(cols, entry.cols)
    const nextRows = clampDim(rows, entry.rows)
    entry.cols = nextCols
    entry.rows = nextRows
    entry.row.cols = nextCols
    entry.row.rows = nextRows
    this.armIdle(entry)
    try {
      await this.docker.resizeExec(entry.execId, nextCols, nextRows)
      return true
    } catch (err) {
      this.log(`[terminal] resize 失败 term=${termId}（${nextCols}x${nextRows}）: ${errorText(err)}`)
      return false
    }
  }

  /** shell 退出码（`GET /exec/{id}/json`）；拿不到返回 null。 */
  async exitCode(termId: string): Promise<number | null> {
    const entry = this.live.get(termId)
    if (!entry) return null
    try {
      const info = await this.docker.inspectExec(entry.execId)
      return typeof info.ExitCode === 'number' ? info.ExitCode : null
    } catch (err) {
      this.log(`[terminal] 读取退出码失败 term=${termId}: ${errorText(err)}`)
      return null
    }
  }

  // ------------------------------------------------------------------ 关闭
  /** 幂等：第一次返回 true，之后（含未知 termId）返回 false。 */
  close(termId: string, reason: string): boolean {
    const entry = this.live.get(termId)
    if (!entry || entry.closed) return false
    entry.closed = true
    this.live.delete(termId)
    if (entry.idleTimer !== null) {
      this.clearTimer(entry.idleTimer)
      entry.idleTimer = null
    }

    const row: TerminalSessionDbRow = {
      ...entry.row,
      bytes_in: entry.bytesIn,
      bytes_out: entry.bytesOut,
      closed_at: new Date(this.now()).toISOString(),
      close_reason: reason,
    }
    entry.row = row
    try {
      this.updateRow(row)
    } catch (err) {
      this.log(`[terminal] 审计更新失败 term=${termId}: ${errorText(err)}`)
    }

    const stream = entry.stream
    // 温和退出：先给 shell 送 exit\n，宽限期内不自己退出再 destroy；不触碰容器。
    try {
      if (stream.writable) stream.write('exit\n')
    } catch {
      /* ignore */
    }
    let grace: unknown = null
    try {
      grace = this.setTimer(() => {
        try {
          stream.destroy()
        } catch {
          /* ignore */
        }
      }, this.closeGraceMs)
    } catch {
      /* ignore */
    }
    try {
      stream.once('close', () => {
        if (grace !== null) this.clearTimer(grace)
      })
    } catch {
      /* ignore */
    }

    this.log(
      `[terminal] close term=${termId} reason=${reason} ` +
        `bytes_in=${entry.bytesIn} bytes_out=${entry.bytesOut}`,
    )
    return true
  }

  /** `server.ts` 关闭钩子：一次性关掉所有会话，返回关闭数量。 */
  shutdownAll(reason = 'server_shutdown'): number {
    this.shuttingDown = true
    const ids = Array.from(this.live.keys())
    for (const termId of ids) this.close(termId, reason)
    this.shellCache.clear()
    if (ids.length > 0) {
      this.log(`[terminal] shutdown ${ids.length} 个终端会话（reason=${reason}）`)
    }
    return ids.length
  }

  // ------------------------------------------------------------------ 内部
  private toDetail(entry: LiveTerminal): TerminalDetail {
    return {
      termId: entry.termId,
      sessionId: entry.sessionId,
      containerId: entry.containerId,
      execId: entry.execId,
      shell: entry.shell,
      cols: entry.cols,
      rows: entry.rows,
      bytesIn: entry.bytesIn,
      bytesOut: entry.bytesOut,
      openedAtMs: entry.openedAtMs,
      closed: entry.closed,
    }
  }

  private armIdle(entry: LiveTerminal): void {
    if (entry.idleTimer !== null) {
      this.clearTimer(entry.idleTimer)
      entry.idleTimer = null
    }
    entry.idleTimer = this.setTimer(() => {
      entry.idleTimer = null
      this.log(
        `[terminal] 空闲超时关闭 term=${entry.termId}（${Math.round(this.idleMs / 60000)} 分钟无输入）`,
      )
      this.close(entry.termId, 'idle_timeout')
    }, this.idleMs)
  }

  /** 探测容器内 bash（`command -v bash`），结果按容器缓存 60s；失败回退 `/bin/sh`。 */
  private async resolveShell(containerId: string): Promise<string> {
    const nowMs = this.now()
    const cached = this.shellCache.get(containerId)
    if (cached && cached.expiresAt > nowMs) return cached.shell

    let shell = '/bin/sh'
    try {
      const execId = await this.docker.createExec(containerId, {
        cmd: ['/bin/sh', '-c', 'command -v bash 2>/dev/null || command -v sh 2>/dev/null'],
      })
      const probeStream = await this.docker.startExec(execId)
      const output = await this.readShortLived(probeStream, this.shellProbeTimeoutMs)
      const candidate = pickShellFromProbe(output)
      if (candidate) shell = candidate
    } catch (err) {
      this.log(`[terminal] shell 探测失败 container=${containerId}，回退 ${shell}: ${errorText(err)}`)
    }
    this.shellCache.set(containerId, { shell, expiresAt: nowMs + this.shellProbeCacheMs })
    return shell
  }

  private readShortLived(stream: Duplex, timeoutMs: number): Promise<string> {
    return new Promise<string>((resolve) => {
      const chunks: Buffer[] = []
      let done = false
      let timer: unknown = null
      const finish = () => {
        if (done) return
        done = true
        if (timer !== null) this.clearTimer(timer)
        resolve(Buffer.concat(chunks).toString('utf-8'))
      }
      stream.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      })
      stream.on('end', finish)
      stream.on('close', finish)
      stream.on('error', finish)
      timer = this.setTimer(() => {
        try {
          stream.destroy()
        } catch {
          /* ignore */
        }
        finish()
      }, timeoutMs)
    })
  }
}
