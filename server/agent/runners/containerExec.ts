/**
 * `in_container` 执行层：用 `docker exec -i` 在项目 1:1 容器里跑外部 CLI。
 *
 * 约定（与 `server/dockerRuntime.ts` 一致）：
 * - 宿主 `<workspaceRoot>` ↔ 容器 `/workspace`（路径映射见 `promptContract.toContainerPath`）；
 * - Prompt 仍走 **stdin**（`docker exec -i` 透传），stdout/stderr 逐块/逐行流式回传；
 * - 本地模型地址在容器内不可用 `localhost`（那是容器自己），统一改写为
 *   `host.docker.internal`（容器创建时已注入 `--add-host=host.docker.internal:host-gateway`）；
 * - API Key 只通过**当次** `docker exec -e` 传入该子进程，绝不写进容器全局环境；日志统一 `scrubSecrets`。
 *
 * 严格失败语义：配置了 `in_container` 但没有「运行中的关联容器」→ 返回明确错误，
 * **不**静默降级到宿主机执行（否则「以为在容器里跑，其实在宿主跑」是更危险的失败）。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { runChildProcess, type ChildRunResult } from './childProcess'
import { toContainerPath, CONTAINER_WORKSPACE_ROOT } from './promptContract'
import type { AgentRunnerExecutionTarget, RunnerContainerRef } from './types'

/** 容器内工作区挂载点（= `dockerRuntime` 的 `WORKSPACE_MOUNT`） */
export const CONTAINER_WORKSPACE = CONTAINER_WORKSPACE_ROOT

const LOOPBACK_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '[::1]',
  '::1',
  '::',
])

/**
 * 本地模型地址自动重写：容器内的 `localhost` 指向容器自身，必须换成 `host.docker.internal`。
 * 公网 / 局域网 IP（如 `10.0.0.5`、`192.168.1.20`）**不改写**（容器能直连）。
 */
export function rewriteBaseUrlForContainer(baseUrl: string): string {
  const raw = String(baseUrl ?? '').trim()
  if (!raw) return raw
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase()
    if (!LOOPBACK_HOSTNAMES.has(host)) return raw
    url.hostname = 'host.docker.internal'
    // `URL` 会给空路径补一个 `/`；把原始路径的尾斜杠语义保持住，避免端点变成 `.../v1/`
    const rebuilt = url.toString()
    return raw.endsWith('/') ? rebuilt : rebuilt.replace(/\/$/, '')
  } catch {
    // 不是合法 URL（例如没写 scheme）：退化成字符串替换，仍然尽量让容器能访问
    return raw.replace(/\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/]|$)/i, '//host.docker.internal')
  }
}

/** 宿主绝对路径 → 容器内路径（`<workspaceRoot>` → `/workspace`） */
export function toContainerWorkspacePath(workspaceRoot: string, absolutePath: string): string {
  return toContainerPath(workspaceRoot, absolutePath)
}

export interface DockerExecArgsInput {
  /** 容器名或 ID */
  ref: string
  /** 容器内 cwd（默认 `/workspace`） */
  cwd?: string
  /** 只作用于本次 exec 的环境变量（`-e KEY=VALUE`） */
  env?: Record<string, string>
  /** 容器内命令（argv） */
  argv: string[]
}

/** 拼 `docker exec -i -w <cwd> [-e K=V ...] <ref> <argv...>`（导出供测试断言） */
export function buildDockerExecArgs(input: DockerExecArgsInput): string[] {
  const args = ['exec', '-i', '-w', input.cwd || CONTAINER_WORKSPACE]
  for (const [key, value] of Object.entries(input.env ?? {})) {
    if (!key) continue
    args.push('-e', `${key}=${value}`)
  }
  args.push(input.ref, ...input.argv)
  return args
}

export interface ContainerExecRequest extends DockerExecArgsInput {
  stdin?: string
  signal?: AbortSignal
  timeoutMs?: number
  killGraceMs?: number
  maxCaptureBytes?: number
  onStdoutChunk?: (chunk: string) => void
  onStderrChunk?: (chunk: string) => void
  onStdoutLine?: (line: string) => void
  onStderrLine?: (line: string) => void
}

/** 容器执行后端（默认 docker CLI；测试可替换，避免依赖真实 Docker） */
export interface ContainerExecBackend {
  /** 探活：容器是否在运行 */
  isRunning(ref: string): Promise<boolean>
  /** 执行并流式回传 */
  exec(request: ContainerExecRequest): Promise<ChildRunResult>
}

function dockerBinary(): string {
  const raw = (process.env.PAPER_FACTORY_DOCKER_BIN ?? '').trim()
  return raw || 'docker'
}

/** 默认后端：宿主 `docker` CLI（`docker exec -i` 直接 spawn，stdin/stdout 全透传） */
export const dockerExecBackend: ContainerExecBackend = {
  async isRunning(ref: string): Promise<boolean> {
    const result = spawnSync(
      dockerBinary(),
      ['inspect', '--format', '{{.State.Running}}', ref],
      { encoding: 'utf8', timeout: 5000, windowsHide: true },
    )
    if (result.error) return false
    if (result.status !== 0) return false
    return String(result.stdout ?? '').trim().toLowerCase() === 'true'
  },

  async exec(request: ContainerExecRequest): Promise<ChildRunResult> {
    return runChildProcess({
      argv: [dockerBinary(), ...buildDockerExecArgs(request)],
      cwd: process.cwd(),
      env: process.env,
      ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.killGraceMs ? { killGraceMs: request.killGraceMs } : {}),
      ...(request.maxCaptureBytes ? { maxCaptureBytes: request.maxCaptureBytes } : {}),
      ...(request.onStdoutChunk ? { onStdoutChunk: request.onStdoutChunk } : {}),
      ...(request.onStderrChunk ? { onStderrChunk: request.onStderrChunk } : {}),
      ...(request.onStdoutLine ? { onStdoutLine: request.onStdoutLine } : {}),
      ...(request.onStderrLine ? { onStderrLine: request.onStderrLine } : {}),
    })
  },
}

let activeBackend: ContainerExecBackend = dockerExecBackend

/** 测试注入（传 `null` 恢复默认 docker 后端） */
export function setContainerExecBackend(backend: ContainerExecBackend | null): void {
  activeBackend = backend ?? dockerExecBackend
}

export function getContainerExecBackend(): ContainerExecBackend {
  return activeBackend
}

/** 构造一个「构造即失败」的结果（保持 `ChildRunResult` 形状，让上层统一折算） */
export function failedChildResult(message: string, durationMs = 0): ChildRunResult {
  return {
    ok: false,
    exit_code: null,
    signal: null,
    stdout: '',
    stderr: '',
    timed_out: false,
    aborted: false,
    error: message,
    duration_ms: durationMs,
  }
}

/** 解析执行位置（缺省 = 宿主机工作区） */
export function resolveExecTarget(
  config: { execution_target?: AgentRunnerExecutionTarget } | null | undefined,
): AgentRunnerExecutionTarget {
  return config?.execution_target === 'in_container' ? 'in_container' : 'host_workspace'
}

/** shell 包装：`custom_cli` 的命令模板需要 shell 语义（管道 / && / 引号） */
export function buildContainerShellArgv(command: string): string[] {
  return ['sh', '-lc', command]
}

export interface CliProcessRequest {
  target: AgentRunnerExecutionTarget
  /** `in_container` 必需；缺失即失败 */
  container?: RunnerContainerRef | null
  /** 宿主机 argv（含 binary 前缀） */
  hostArgv: string[]
  /** 容器内 argv（含命令名） */
  containerArgv: string[]
  hostCwd: string
  containerCwd?: string
  /** 需要注入给 CLI 的环境变量（host 会与 process.env 合并；container 只作为 `-e`） */
  injectedEnv?: Record<string, string>
  hostEnv?: NodeJS.ProcessEnv
  /** 宿主机 shell 命令（`custom_cli` 的命令模板；给了它就不用 `hostArgv`） */
  hostCommand?: string
  /** 容器内 shell 命令（`custom_cli`；会用 `sh -lc` 包一层） */
  containerCommand?: string
  stdin?: string
  signal?: AbortSignal
  timeoutMs?: number
  onStdoutChunk?: (chunk: string) => void
  onStderrChunk?: (chunk: string) => void
  onStdoutLine?: (line: string) => void
  onStderrLine?: (line: string) => void
  /** 容器是否在运行的探活（默认走后端；测试可关掉） */
  verifyContainer?: boolean
}

/**
 * 统一的 CLI 进程执行：`host_workspace` → 直接 spawn；`in_container` → `docker exec -i`。
 * 失败一律折成 `ChildRunResult.error`（不抛），上层再映射成标准 `AgentStepResult`。
 */
export async function runCliProcess(request: CliProcessRequest): Promise<ChildRunResult> {
  if (request.target !== 'in_container') {
    return runChildProcess({
      ...(request.hostCommand ? { command: request.hostCommand } : { argv: request.hostArgv }),
      cwd: request.hostCwd,
      env: { ...(request.hostEnv ?? process.env), ...(request.injectedEnv ?? {}) },
      ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      ...(request.onStdoutChunk ? { onStdoutChunk: request.onStdoutChunk } : {}),
      ...(request.onStderrChunk ? { onStderrChunk: request.onStderrChunk } : {}),
      ...(request.onStdoutLine ? { onStdoutLine: request.onStdoutLine } : {}),
      ...(request.onStderrLine ? { onStderrLine: request.onStderrLine } : {}),
    })
  }

  const ref = String(request.container?.ref ?? '').trim()
  if (!ref) {
    return failedChildResult(
      'in_container 执行需要关联运行中的项目容器：当前流水线没有可用的容器（请先启动项目容器，' +
        '或把该角色的 Runner 改为 host_workspace）',
    )
  }
  if (request.verifyContainer !== false) {
    let running = false
    try {
      running = await activeBackend.isRunning(ref)
    } catch {
      running = false
    }
    if (!running) {
      return failedChildResult(
        `in_container 执行所需的容器 ${ref} 未在运行（已拒绝降级到宿主机执行）；请启动项目容器后重试`,
      )
    }
  }

  return activeBackend.exec({
    ref,
    cwd: request.containerCwd || CONTAINER_WORKSPACE,
    env: request.injectedEnv ?? {},
    argv: request.containerCommand ? buildContainerShellArgv(request.containerCommand) : request.containerArgv,
    ...(request.stdin !== undefined ? { stdin: request.stdin } : {}),
    ...(request.signal ? { signal: request.signal } : {}),
    ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
    ...(request.onStdoutChunk ? { onStdoutChunk: request.onStdoutChunk } : {}),
    ...(request.onStderrChunk ? { onStderrChunk: request.onStderrChunk } : {}),
    ...(request.onStdoutLine ? { onStdoutLine: request.onStdoutLine } : {}),
    ...(request.onStderrLine ? { onStderrLine: request.onStderrLine } : {}),
  })
}

/**
 * 每个步骤在**工作区内**的临时目录（容器内可见，路径一一对应）：
 * `<workspaceRoot>/.pf/tmp/<step_key>` ↔ `/workspace/.pf/tmp/<step_key>`。
 * Codex 的 `CODEX_HOME`、桥接用的临时文件都放这里，跑完在 `finally` 里删。
 */
export function stepTempDir(workspaceRoot: string, stepKey: string, name: string): {
  hostDir: string
  containerDir: string
} {
  const safe = String(stepKey ?? '').replace(/[^\w.-]+/g, '_') || 'step'
  const hostDir = path.join(workspaceRoot, '.pf', 'tmp', safe, name)
  fs.mkdirSync(hostDir, { recursive: true })
  return { hostDir, containerDir: toContainerPath(workspaceRoot, hostDir) }
}

// ---------------------------------------------------------------------------
// 容器内 CLI 探测（`in_container` 执行前的环境确认；只读，不影响运行态）
// ---------------------------------------------------------------------------

/** 单次探测的默认超时（轻量：`command -v` + 一行 `--version`） */
export const CONTAINER_PROBE_TIMEOUT_MS = 4000

export interface ContainerBinaryProbe {
  /** 探测的二进制名（如 `codex`） */
  binary: string
  available: boolean
  /** `command -v` 解析出的容器内路径 */
  path: string | null
  /** `--version` 的首行输出 */
  version: string | null
  /** 面向用户的一行诊断（绝不含密钥） */
  message: string
}

/** POSIX 单引号转义（二进制名可能来自配置，必须安全拼进 `sh -lc`） */
function shellSingleQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * 在项目容器内探测某个 CLI 是否存在 / 是什么版本。
 *
 * 单次轻量 exec（默认 4s 超时），**永不抛异常**：拿不到就当"不可用"，失败原因进 `message`。
 * 复用 `activeBackend`（默认 `docker exec`；测试用 `setContainerExecBackend` 注入假后端）。
 */
export async function probeContainerBinary(
  ref: string,
  binary: string,
  options: { timeoutMs?: number } = {},
): Promise<ContainerBinaryProbe> {
  const target = String(ref ?? '').trim()
  const bin = String(binary ?? '').trim()
  const unavailable = (message: string): ContainerBinaryProbe => ({
    binary: bin,
    available: false,
    path: null,
    version: null,
    message,
  })
  if (!target) return unavailable('没有可用的容器引用（请先启动项目容器）')
  if (!bin) return unavailable('未指定要探测的二进制名')
  const timeoutMs = options.timeoutMs ?? CONTAINER_PROBE_TIMEOUT_MS
  const quoted = shellSingleQuote(bin)
  const command = `command -v ${quoted} && (${quoted} --version 2>&1 | head -n 1)`
  let result: ChildRunResult
  try {
    result = await activeBackend.exec({
      ref: target,
      cwd: CONTAINER_WORKSPACE,
      argv: buildContainerShellArgv(command),
      timeoutMs,
      maxCaptureBytes: 16 * 1024,
    })
  } catch (err) {
    return unavailable(`探测失败：${(err as Error)?.message ?? String(err)}`)
  }
  if (result.timed_out) {
    return unavailable(`探测超时（>${Math.round(timeoutMs / 1000)}s）`)
  }
  const lines = String(result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const resolvedPath = lines[0] ?? null
  if (!resolvedPath) {
    return unavailable(
      result.error ? `探测失败：${result.error}` : `容器内未找到 ${bin}（command -v 无输出）`,
    )
  }
  const version = lines.length > 1 ? (lines[1] ?? '').slice(0, 200) : null
  return {
    binary: bin,
    available: true,
    path: resolvedPath,
    version,
    message: version ? `容器内可用：${resolvedPath}（${version}）` : `容器内可用：${resolvedPath}`,
  }
}
