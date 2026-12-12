/**
 * R2 · 任务容器内交互式终端：Docker Engine API over unix socket 的最小客户端。
 *
 * 为什么不复用 `dockerRuntime.execInContainer`（`server/dockerRuntime.ts:454`）：
 * 那条路径是 CLI + `stdio:['ignore','pipe','pipe']`（`:488`）且没有 `-t`，
 * stdin 无法注入；`docker exec -it` 在 stdin 为 pipe 时直接报
 * `input device is not a TTY`；`docker attach` 会挂到 keepalive PID1（`:414-419`）可能连带停容器。
 *
 * 零新依赖：只用 `node:http` 的 `socketPath` + `request` 的 `upgrade` 事件取裸 socket
 * （`Tty:true` 时 exec 流是裸字节，无需 8 字节复用帧头解复用）。
 *
 * 可测性：所有「创建 http 请求」都走构造参数注入的 `requestImpl`（默认 `http.request`）。
 */
import http from 'node:http'
import type { Duplex } from 'node:stream'

export type DockerSocketErrorCode =
  | 'DOCKER_SOCKET_UNAVAILABLE'
  | 'CONTAINER_NOT_FOUND'
  | 'EXEC_NOT_FOUND'
  | 'BAD_RESPONSE'
  | 'TIMEOUT'
  | 'HTTP_ERROR'

/** 归一化后的 Docker socket 错误：`code` 供上层（路由/前端）分流，`status` 为 HTTP 状态码。 */
export class DockerSocketError extends Error {
  readonly code: DockerSocketErrorCode
  readonly status: number | null
  readonly path: string | null

  constructor(
    code: DockerSocketErrorCode,
    message: string,
    options: { status?: number | null; path?: string | null; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DockerSocketError'
    this.code = code
    this.status = options.status ?? null
    this.path = options.path ?? null
  }
}

export const DOCKER_SOCKET_ENV = 'PAPER_FACTORY_DOCKER_SOCKET'
export const DEFAULT_DOCKER_SOCKET_PATH = '/var/run/docker.sock'

export function resolveDockerSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env[DOCKER_SOCKET_ENV] ?? '').trim()
  return raw || DEFAULT_DOCKER_SOCKET_PATH
}

export interface DockerRequestOptions {
  socketPath: string
  path: string
  method: string
  headers: Record<string, string>
}

/** 「创建 http 请求」的注入点：默认 `http.request`，测试里可换成假 UDS 或桩。 */
export type DockerRequestFactory = (options: DockerRequestOptions) => http.ClientRequest

export interface DockerExecCreateOptions {
  cmd: string[]
  cols?: number
  rows?: number
  env?: string[]
  user?: string
  workdir?: string
}

export interface DockerExecInspectResult {
  ID?: string
  Running?: boolean
  ExitCode?: number | null
  Pid?: number
}

export interface DockerSocketClientOptions {
  socketPath?: string
  requestImpl?: DockerRequestFactory
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  log?: (message: string) => void
}

function unrefTimer(timer: unknown): void {
  const candidate = timer as { unref?: () => void } | null
  try {
    candidate?.unref?.()
  } catch {
    /* ignore */
  }
}

function clampPositiveInt(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.max(1, Math.trunc(parsed))
}

export class DockerSocketClient {
  readonly socketPath: string
  private readonly requestImpl: DockerRequestFactory
  private readonly timeoutMs: number
  private readonly log: (message: string) => void

  constructor(options: DockerSocketClientOptions = {}) {
    this.socketPath = options.socketPath ?? resolveDockerSocketPath(options.env)
    this.requestImpl = options.requestImpl ?? ((req) => http.request(req))
    this.timeoutMs = clampPositiveInt(options.timeoutMs, 10_000)
    this.log = options.log ?? (() => undefined)
  }

  // ------------------------------------------------------------------ 基础请求
  /** 读全量 JSON；`>=400` 归一成 `DockerSocketError`，空 body 返回 `{}`。 */
  async dockerJson<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const { status, text } = await this.requestText(method, path, body)
    if (status >= 400) throw this.toHttpError(status, text, path)
    if (!text.trim()) return {} as T
    try {
      return JSON.parse(text) as T
    } catch (err) {
      throw new DockerSocketError('BAD_RESPONSE', `Docker API 返回非 JSON（${path}）`, {
        status,
        path,
        cause: err,
      })
    }
  }

  // ------------------------------------------------------------------ exec 生命周期
  /** `POST /containers/{id}/exec` → `{Id}`；`cols/rows` 进 `Env`（COLUMNS/LINES）。 */
  async createExec(containerId: string, options: DockerExecCreateOptions): Promise<string> {
    const env = [...(options.env ?? [])]
    if (typeof options.cols === 'number') env.push(`COLUMNS=${clampPositiveInt(options.cols, 80)}`)
    if (typeof options.rows === 'number') env.push(`LINES=${clampPositiveInt(options.rows, 24)}`)
    const payload: Record<string, unknown> = {
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: options.cmd,
    }
    if (env.length > 0) payload.Env = env
    if (options.user) payload.User = options.user
    if (options.workdir) payload.WorkingDir = options.workdir

    const path = `/containers/${encodeURIComponent(containerId)}/exec`
    const res = await this.dockerJson<{ Id?: string }>('POST', path, payload)
    const execId = typeof res?.Id === 'string' ? res.Id : ''
    if (!execId) {
      throw new DockerSocketError('BAD_RESPONSE', `创建 exec 未返回 Id（container=${containerId}）`, {
        path,
      })
    }
    return execId
  }

  /**
   * `POST /exec/{id}/start`，带 `Connection: Upgrade` / `Upgrade: tcp`。
   * 用 client 的 `upgrade` 事件取裸 socket（`Tty:true` 时是裸字节双向流）。
   */
  startExec(execId: string): Promise<Duplex> {
    const path = `/exec/${encodeURIComponent(execId)}/start`
    const payload = JSON.stringify({ Detach: false, Tty: true })
    return new Promise<Duplex>((resolve, reject) => {
      let settled = false
      let req: http.ClientRequest | null = null
      try {
        req = this.requestImpl({
          socketPath: this.socketPath,
          path,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(Buffer.byteLength(payload)),
            Connection: 'Upgrade',
            Upgrade: 'tcp',
          },
        })
      } catch (err) {
        reject(this.normalize(err, path))
        return
      }
      const client = req
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          client.destroy()
        } catch {
          /* ignore */
        }
        reject(
          new DockerSocketError('TIMEOUT', `exec 握手超时（${path}，${this.timeoutMs}ms）`, { path }),
        )
      }, this.timeoutMs)
      unrefTimer(timer)

      client.on('upgrade', (res: http.IncomingMessage, socket: Duplex) => {
        if (settled) {
          try {
            socket.destroy()
          } catch {
            /* ignore */
          }
          return
        }
        settled = true
        clearTimeout(timer)
        const raw = socket as Duplex & { setNoDelay?: (flag: boolean) => void }
        try {
          raw.setNoDelay?.(true)
        } catch {
          /* ignore */
        }
        this.log(`[terminal] exec 已连接（${execId}，HTTP ${res.statusCode ?? 0}）`)
        resolve(raw)
      })
      client.on('response', (res: http.IncomingMessage) => {
        if (settled) return
        const status = Number(res.statusCode ?? 0)
        this.readBody(res)
          .then((text) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            reject(this.toHttpError(status, text, path))
          })
          .catch((err: unknown) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            reject(this.normalize(err, path))
          })
      })
      client.on('error', (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(this.normalize(err, path))
      })
      client.end(payload)
    })
  }

  /** `POST /exec/{id}/resize?w=<cols>&h=<rows>`（Docker 返回 200 空 body）。 */
  async resizeExec(execId: string, cols: number, rows: number): Promise<void> {
    const w = clampPositiveInt(cols, 80)
    const h = clampPositiveInt(rows, 24)
    await this.dockerJson(
      'POST',
      `/exec/${encodeURIComponent(execId)}/resize?w=${w}&h=${h}`,
      undefined,
    )
  }

  /** `GET /exec/{id}/json` → `{Running, ExitCode}`。 */
  async inspectExec(execId: string): Promise<DockerExecInspectResult> {
    return this.dockerJson<DockerExecInspectResult>('GET', `/exec/${encodeURIComponent(execId)}/json`)
  }

  /** 探测 socket 是否可用（R2.0 判定路线 A / B 用；失败只返回 false，不抛）。 */
  async isAvailable(): Promise<boolean> {
    try {
      await this.dockerJson('GET', '/version')
      return true
    } catch (err) {
      this.log(`[terminal] Docker socket 不可用（${this.socketPath}）：${errorText(err)}`)
      return false
    }
  }

  // ------------------------------------------------------------------ 内部
  private requestText(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; text: string }> {
    const payload = body === undefined ? null : JSON.stringify(body)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (payload !== null) headers['Content-Length'] = String(Buffer.byteLength(payload))

    return new Promise((resolve, reject) => {
      let settled = false
      let req: http.ClientRequest | null = null
      try {
        req = this.requestImpl({ socketPath: this.socketPath, path, method, headers })
      } catch (err) {
        reject(this.normalize(err, path))
        return
      }
      const client = req
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          client.destroy()
        } catch {
          /* ignore */
        }
        reject(
          new DockerSocketError('TIMEOUT', `Docker API 超时（${path}，${this.timeoutMs}ms）`, { path }),
        )
      }, this.timeoutMs)
      unrefTimer(timer)

      client.on('error', (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(this.normalize(err, path))
      })
      client.on('response', (res: http.IncomingMessage) => {
        const status = Number(res.statusCode ?? 0)
        this.readBody(res)
          .then((text) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve({ status, text })
          })
          .catch((err: unknown) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            reject(this.normalize(err, path))
          })
      })
      client.end(payload ?? undefined)
    })
  }

  private readBody(res: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      })
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
      res.on('error', (err: Error) => reject(err))
    })
  }

  private toHttpError(status: number, text: string, path: string): DockerSocketError {
    const snippet = text.trim().slice(0, 400)
    let code: DockerSocketErrorCode = 'HTTP_ERROR'
    if (status === 404) {
      code = path.startsWith('/exec/') ? 'EXEC_NOT_FOUND' : 'CONTAINER_NOT_FOUND'
    }
    return new DockerSocketError(code, `Docker API ${status}（${path}）：${snippet || '无响应体'}`, {
      status,
      path,
    })
  }

  private normalize(err: unknown, path: string): DockerSocketError {
    if (err instanceof DockerSocketError) return err
    const typed = err as NodeJS.ErrnoException | undefined
    const code = typed?.code
    const message = typed?.message ?? String(err)
    if (
      code === 'ENOENT' ||
      code === 'EACCES' ||
      code === 'EPERM' ||
      code === 'ECONNREFUSED' ||
      code === 'ENOTSOCK' ||
      code === 'ENOTSUP'
    ) {
      return new DockerSocketError(
        'DOCKER_SOCKET_UNAVAILABLE',
        `Docker socket 不可用（${this.socketPath}）：${message}`,
        { path, cause: err },
      )
    }
    return new DockerSocketError('HTTP_ERROR', `Docker API 调用失败（${path}）：${message}`, {
      path,
      cause: err,
    })
  }
}

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
