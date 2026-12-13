/**
 * 子进程执行底座（Codex / Claude Code / Custom CLI 共用）
 *
 * 只做三件事，别的不做：
 * 1. spawn（`shell` 由调用方决定：`custom_cli` 的命令模板需要 shell，其余用 argv 直传）；
 * 2. 逐块 / 逐行把 stdout、stderr 转给回调（流式转发）；
 * 3. 统一的终止语义：`AbortSignal` 或墙钟超时 → SIGTERM →（宽限期后）SIGKILL / `taskkill`。
 *
 * 注意：本文件**不**解析任何 CLI 专有格式，也不碰 api_key。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'

export interface ChildRunOptions {
  /** argv 直传（与 `command` 二选一） */
  argv?: string[]
  /** 交给 shell 的整条命令（与 `argv` 二选一；用在 `custom_cli` 的 command_template） */
  command?: string
  cwd: string
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** 墙钟上限（毫秒）；超时 → SIGTERM → SIGKILL */
  timeoutMs?: number
  /** SIGTERM 到 SIGKILL 的宽限期（默认 5s） */
  killGraceMs?: number
  /** 写进子进程 stdin 的内容（Prompt 走 stdin，避免命令行长度上限） */
  stdin?: string
  onStdoutChunk?: (chunk: string) => void
  onStderrChunk?: (chunk: string) => void
  onStdoutLine?: (line: string) => void
  onStderrLine?: (line: string) => void
  /** 内存里最多保留多少字节 stdout/stderr（超出只留尾巴） */
  maxCaptureBytes?: number
}

export interface ChildRunResult {
  ok: boolean
  exit_code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timed_out: boolean
  aborted: boolean
  /** spawn 本身失败（ENOENT 等）时的错误消息 */
  error?: string
  duration_ms: number
}

const DEFAULT_MAX_CAPTURE = 4 * 1024 * 1024

function appendBounded(current: string, chunk: string, limit: number): string {
  if (chunk.length === 0) return current
  const next = current + chunk
  if (next.length <= limit) return next
  return next.slice(next.length - limit)
}

/** 行切分器：保留未闭合的尾巴，`flush()` 时补发 */
function lineSplitter(emit: (line: string) => void): { push: (chunk: string) => void; flush: () => void } {
  let buffer = ''
  return {
    push(chunk: string) {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '')
        buffer = buffer.slice(index + 1)
        if (line.length > 0) emit(line)
        index = buffer.indexOf('\n')
      }
    },
    flush() {
      const rest = buffer.replace(/\r$/, '')
      buffer = ''
      if (rest.trim().length > 0) emit(rest)
    },
  }
}

/** Windows 上 SIGKILL 不生效，兜底用 `taskkill /T /F` 杀掉整棵进程树 */
function forceKillTree(child: ChildProcess): void {
  if (!child.pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    } catch {
      /* 进程可能已经退出 */
    }
    return
  }
  try {
    child.kill('SIGKILL')
  } catch {
    /* ignore */
  }
}

/**
 * 执行一次子进程并等待结束（**永不 reject**：失败信息放在返回值里，
 * 这样 Runner 才能把 spawn 失败折算成标准 `AgentStepResult.error`）。
 */
export function runChildProcess(options: ChildRunOptions): Promise<ChildRunResult> {
  const started = Date.now()
  const maxCapture = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE
  const killGraceMs = options.killGraceMs ?? 5000

  return new Promise<ChildRunResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let aborted = false
    let spawnError: string | undefined
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null

    const stdoutLines = options.onStdoutLine ? lineSplitter(options.onStdoutLine) : null
    const stderrLines = options.onStderrLine ? lineSplitter(options.onStderrLine) : null

    let child: ChildProcess
    try {
      child = options.command
        ? spawn(options.command, {
            cwd: options.cwd,
            env: options.env,
            shell: true,
            windowsHide: true,
          })
        : spawn(options.argv?.[0] ?? '', options.argv?.slice(1) ?? [], {
            cwd: options.cwd,
            env: options.env,
            shell: false,
            windowsHide: true,
          })
    } catch (err) {
      resolve({
        ok: false,
        exit_code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timed_out: false,
        aborted: false,
        error: (err as Error)?.message ?? String(err),
        duration_ms: Date.now() - started,
      })
      return
    }

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (killTimer) clearTimeout(killTimer)
      timeoutTimer = null
      killTimer = null
      options.signal?.removeEventListener('abort', onAbort)
    }

    const finish = (result: Omit<ChildRunResult, 'duration_ms'>) => {
      if (settled) return
      settled = true
      cleanup()
      stdoutLines?.flush()
      stderrLines?.flush()
      resolve({ ...result, duration_ms: Date.now() - started })
    }

    const terminate = (reason: 'abort' | 'timeout') => {
      if (reason === 'abort') aborted = true
      else timedOut = true
      if (settled) return
      try {
        child.kill('SIGTERM')
      } catch {
        /* 已退出 */
      }
      if (killTimer) return
      killTimer = setTimeout(() => {
        forceKillTree(child)
      }, killGraceMs)
      // 定时器不能把测试进程吊住
      ;(killTimer as unknown as { unref?: () => void }).unref?.()
    }

    const onAbort = () => terminate('abort')

    if (options.signal) {
      if (options.signal.aborted) {
        // spawn 已经发出，直接进终止流程（下面 close 会正常收尾）
        terminate('abort')
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => terminate('timeout'), options.timeoutMs)
      ;(timeoutTimer as unknown as { unref?: () => void }).unref?.()
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')

    child.stdout?.on('data', (chunk: string) => {
      stdout = appendBounded(stdout, chunk, maxCapture)
      options.onStdoutChunk?.(chunk)
      stdoutLines?.push(chunk)
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendBounded(stderr, chunk, maxCapture)
      options.onStderrChunk?.(chunk)
      stderrLines?.push(chunk)
    })

    child.on('error', (err: Error) => {
      spawnError = err.message
      finish({
        ok: false,
        exit_code: null,
        signal: null,
        stdout,
        stderr,
        timed_out: timedOut,
        aborted,
        error: spawnError,
      })
    })

    child.on('close', (code, signal) => {
      finish({
        ok: !spawnError && code === 0 && !timedOut && !aborted,
        exit_code: code ?? null,
        signal: (signal as NodeJS.Signals | null) ?? null,
        stdout,
        stderr,
        timed_out: timedOut,
        aborted,
        ...(spawnError ? { error: spawnError } : {}),
      })
    })

    if (typeof options.stdin === 'string') {
      try {
        child.stdin?.end(options.stdin)
      } catch {
        /* 子进程可能立刻退出 */
      }
    } else {
      try {
        child.stdin?.end()
      } catch {
        /* ignore */
      }
    }
  })
}

/** 探测某个可执行文件：`<binary> --version`（同步、超时 4s、永不抛） */
export function probeBinaryVersion(
  binary: string,
  options: { args?: string[]; timeoutMs?: number } = {},
): { available: boolean; version: string | null; message?: string; binary: string } {
  const args = options.args ?? ['--version']
  const timeout = options.timeoutMs ?? 4000
  // Windows 上 `codex`/`claude` 通常是 .cmd 包装，非 shell 方式 spawn 会 ENOENT
  const needsShell = process.platform === 'win32'
  const result = spawnSync(binary, args, {
    shell: needsShell,
    windowsHide: true,
    timeout,
    encoding: 'utf8',
    env: process.env,
  })
  if (result.error) {
    return {
      available: false,
      version: null,
      message: `无法执行 ${binary}：${result.error.message}`,
      binary,
    }
  }
  const stdout = String(result.stdout ?? '').trim()
  const stderr = String(result.stderr ?? '').trim()
  const text = stdout || stderr
  if (result.status !== 0) {
    return {
      available: false,
      version: null,
      message:
        `执行 ${binary} 失败（exit=${String(result.status ?? 'null')}）：` +
        (text.split('\n')[0] ?? '').slice(0, 200),
      binary,
    }
  }
  const versionMatch = text.match(/\d+\.\d+(?:\.\d+)?(?:[-+][\w.]+)?/)
  return {
    available: true,
    version: versionMatch ? versionMatch[0] : text.split('\n')[0]?.slice(0, 80) || null,
    binary,
  }
}
/**
 * 把 `binary` 拆成 argv 前缀。
 * 允许写成包装命令（如 `"C:\\Program Files\\nodejs\\node.exe" /opt/mock-codex.js`），
 * 测试与「CLI 未进 PATH」的部署都靠这个；反斜杠按字面处理（Windows 路径）。
 */
export function splitBinaryArgs(binary: string | null | undefined, fallback: string): string[] {
  const raw = String(binary ?? '').trim() || fallback
  const out: string[] = []
  let current = ''
  let inQuotes = false
  let touched = false
  for (const char of raw) {
    if (char === '"') {
      inQuotes = !inQuotes
      touched = true
      continue
    }
    if (!inQuotes && /\s/.test(char)) {
      if (touched || current.length > 0) {
        out.push(current)
        current = ''
        touched = false
      }
      continue
    }
    current += char
    touched = true
  }
  if (touched || current.length > 0) out.push(current)
  return out.length > 0 ? out : [raw]
}
