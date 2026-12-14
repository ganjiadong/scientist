import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ContainerProxyConfig } from '../frontend/src/api/types'
import { dnsFilterEnabled } from './policy/dnsFilter'
import {
  buildToolingMountArg,
  containerToolingEnv,
  resolveHostToolingDir,
  TOOLING_BIN_SUBDIR,
} from './agent/runners/tooling'

const execFileAsync = promisify(execFile)

/** docker 可执行文件（`PAPER_FACTORY_DOCKER_BIN` 可覆盖；默认从 PATH 找 `docker`） */
const DOCKER_BIN = (process.env.PAPER_FACTORY_DOCKER_BIN ?? '').trim() || 'docker'

export interface DockerHealthInfo {
  docker_available: boolean
  docker_version: string | null
  docker_error: string | null
  nvidia_runtime_ready: boolean
}

export interface ManagedContainerRow {
  id: string
  name: string
  state: string
  session_id: string
  project_id: string
}

export interface ContainerSecurityOptions {
  dropAllCaps?: boolean
  noNewPrivileges?: boolean
  pidsLimit?: number
  addHostGateway?: boolean
}

export interface StartContainerOptions {
  sessionId: string
  projectId: string
  containerName?: string
  image: string
  gpuIds: string[]
  shmSize: string
  memLimit: string | null
  defaultCwd: string
  workspaceHostPath: string
  sharedHostPath: string
  proxy?: Partial<ContainerProxyConfig>
  security?: ContainerSecurityOptions
  env: Record<string, string>
  secretEnv: Record<string, string>
}

export interface ContainerExecHandle {
  child: ChildProcess
  kill: () => Promise<void>
}

function buildEffectiveCommand(cmd: string, shellPrefix?: string): string {
  const cleanCmd = cmd.trim()
  const prefix = (shellPrefix ?? '').trim()
  if (!prefix) return cleanCmd
  if (/(?:&&|\|\||;)\s*$/.test(prefix)) {
    return `${prefix} ${cleanCmd}`
  }
  return `${prefix} && ${cleanCmd}`
}

export function buildSecurityFlagsList(sec?: ContainerSecurityOptions): string[] {
  const flags: string[] = ['--init']
  if (sec?.noNewPrivileges !== false) {
    flags.push('--security-opt=no-new-privileges:true')
  }
  if (sec?.dropAllCaps !== false) {
    flags.push('--cap-drop=ALL')
  }
  const pids = Math.max(64, Math.min(8192, Number(sec?.pidsLimit ?? 512) || 512))
  flags.push(`--pids-limit=${pids}`)
  if (sec?.addHostGateway !== false) {
    flags.push('--add-host=host.docker.internal:host-gateway')
  }
  return flags
}

// ---------------------------------------------------------------------------
// R6 · /share 只读 + 网络 DNS 过滤（规格 §3.5 / §3.6）
// ---------------------------------------------------------------------------

export type ShareMountMode = 'ro' | 'rw'
export const SHARE_MODE_ENV = 'PAPER_FACTORY_SHARE_MODE'

/** `PAPER_FACTORY_SHARE_MODE=ro|rw`，默认 `ro`（跨项目污染风险优先） */
export function resolveShareMode(env: Record<string, string | undefined> = process.env): ShareMountMode {
  const raw = String(env[SHARE_MODE_ENV] ?? '').trim().toLowerCase()
  return raw === 'rw' ? 'rw' : 'ro'
}

/** `-v <host>:/share:ro|rw` 的第二个参数 */
export function buildShareMountArg(absShared: string, mode: ShareMountMode): string {
  return `${absShared}:/share:${mode}`
}

/**
 * 容器的 `--dns` 参数（网关地址由 `docker network inspect bridge` 读取，**不硬编码**）。
 * 关掉过滤（`PAPER_FACTORY_DNS_FILTER=0`）或读不到网关 → 空数组（保留 Docker 默认 DNS）。
 */
export function buildDnsArgs(options: { enabled: boolean; gateway: string | null }): string[] {
  if (!options.enabled || !options.gateway) return []
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(options.gateway)) return []
  return ['--dns', options.gateway]
}

/** 只读共享目录时的缓存位置（`HF_HOME` 迁到任务本地，见 §3.5） */
export const WORKSPACE_CACHE_ENV: Record<string, string> = {
  HF_HOME: '/workspace/.cache/huggingface',
  HF_DATASETS_CACHE: '/workspace/.cache/datasets',
  TRANSFORMERS_CACHE: '/workspace/.cache/huggingface/transformers',
  HUGGINGFACE_HUB_CACHE: '/workspace/.cache/huggingface/hub',
  TORCH_HOME: '/workspace/.cache/torch',
}

/** 共享目录可写时沿用旧的 `/share` 缓存布局 */
export const SHARE_CACHE_ENV: Record<string, string> = {
  HF_HOME: '/share/huggingface',
  HF_DATASETS_CACHE: '/share/datasets',
  TRANSFORMERS_CACHE: '/share/huggingface/transformers',
  HUGGINGFACE_HUB_CACHE: '/share/huggingface/hub',
  TORCH_HOME: '/share/models/torch',
}

export function buildExternalCliBridgeCommand(containerName: string, cwd = '/workspace'): string {
  const safeName = containerName.replace(/[^a-zA-Z0-9_.-]/g, '') || 'pf_container'
  const safeCwd = cwd.trim() || '/workspace'
  return `docker exec -i -w ${safeCwd} ${safeName} bash -lc "<agent_cmd>"`
}

export function applyProxyEnv(
  targetEnv: Record<string, string>,
  proxy?: Partial<ContainerProxyConfig>,
): void {
  if (!proxy) return
  const http = (proxy.http_proxy ?? '').trim()
  const https = (proxy.https_proxy ?? '').trim()
  const all = (proxy.all_proxy ?? '').trim()
  const noProxy = (proxy.no_proxy ?? '').trim()

  if (http) {
    targetEnv.HTTP_PROXY = http
    targetEnv.http_proxy = http
  }
  if (https) {
    targetEnv.HTTPS_PROXY = https
    targetEnv.https_proxy = https
  }
  if (all) {
    targetEnv.ALL_PROXY = all
    targetEnv.all_proxy = all
  }
  if (noProxy) {
    targetEnv.NO_PROXY = noProxy
    targetEnv.no_proxy = noProxy
  }
}
// ---------------------------------------------------------------------------
// 项目 1:1 容器启动参数（纯函数，导出供单测断言 —— 尤其是 /opt/pf-tools:ro 挂载）
// ---------------------------------------------------------------------------

export interface ToolingMountResolution {
  /** 宿主机工具链目录（`PAPER_FACTORY_TOOLING_DIR` 或 `<APP_ROOT>/.tooling`） */
  toolingDir: string
  /** `-v <toolingDir>:/opt/pf-tools:ro` 的第二个参数；目录不存在 = `null`（不挂载） */
  mountArg: string | null
  /** 工具链目录是否存在（存在就会被挂载） */
  exists: boolean
  /** `<toolingDir>/bin` 是否存在（false = 挂上去也是空的，启动时打 warn） */
  binReady: boolean
}

/** 解析宿主机工具链的只读挂载参数（只读探测，永不抛） */
export function resolveToolingMountArg(
  env: Record<string, string | undefined> = process.env,
): ToolingMountResolution {
  const toolingDir = resolveHostToolingDir(env)
  let exists = false
  let binReady = false
  try {
    exists = fs.statSync(toolingDir).isDirectory()
    binReady = exists && fs.statSync(path.join(toolingDir, TOOLING_BIN_SUBDIR)).isDirectory()
  } catch {
    exists = false
    binReady = false
  }
  return {
    toolingDir,
    mountArg: exists ? buildToolingMountArg(toolingDir) : null,
    exists,
    binReady,
  }
}

export interface ContainerRunArgsInput {
  containerName: string
  image: string
  defaultCwd: string
  workspaceHostPath: string
  sharedHostPath: string
  shareMode: ShareMountMode
  securityFlags?: string[]
  dnsArgs?: string[]
  shmSize?: string | null
  memLimit?: string | null
  gpuIds?: string[]
  /** 已经合并好的容器环境变量（`-e K=V`） */
  env: Record<string, string>
  /** `-v <toolingDir>:/opt/pf-tools:ro` 的第二个参数（null = 不挂载） */
  toolingMountArg?: string | null
  sessionId: string
  projectId: string
}

/**
 * `docker run -d ...` 的完整参数（纯函数）。
 *
 * 顺序约定（与改动前逐项一致，只多一个工具链挂载）：
 * `run -d --name <name> [security] [labels] -w <cwd> -v <ws>:/workspace:rw -v <share>:<mode>
 *  [-v <tooling>:/opt/pf-tools:ro] [dns] [shm/mem/gpus] [-e K=V ...] <image> /bin/sh -c ...`
 */
export function buildContainerRunArgs(input: ContainerRunArgsInput): string[] {
  const absWorkspace = path.resolve(input.workspaceHostPath)
  const absShared = path.resolve(input.sharedHostPath)
  const args: string[] = [
    'run',
    '-d',
    '--name',
    input.containerName,
    ...(input.securityFlags ?? []),
    '--label',
    'paperfactory.managed=true',
    '--label',
    `paperfactory.session_id=${input.sessionId}`,
    '--label',
    `paperfactory.project_id=${input.projectId}`,
    '-w',
    input.defaultCwd?.trim() || '/workspace',
    '-v',
    `${absWorkspace}:/workspace:rw`,
    '-v',
    buildShareMountArg(absShared, input.shareMode),
  ]
  if (input.toolingMountArg) {
    args.push('-v', input.toolingMountArg)
  }
  args.push(...(input.dnsArgs ?? []))
  if (input.shmSize && input.shmSize.trim()) {
    args.push('--shm-size', input.shmSize.trim())
  }
  if (input.memLimit && input.memLimit.trim()) {
    args.push('--memory', input.memLimit.trim())
  }
  const gpuIds = input.gpuIds ?? []
  if (gpuIds.length > 0) {
    args.push('--gpus', `device=${gpuIds.join(',')}`)
  }
  for (const [key, value] of Object.entries(input.env)) {
    if (!key || value === undefined) continue
    args.push('-e', `${key}=${String(value)}`)
  }
  args.push(
    input.image,
    '/bin/sh',
    '-c',
    "trap 'exit 0' TERM INT; while true; do sleep 3600 & wait $!; done",
  )
  return args
}

export class DockerRuntime {
  private healthCache: { expiresAt: number; data: DockerHealthInfo } | null = null
  /** R6：docker bridge 网关（`--dns` 用；undefined = 还没查过） */
  private bridgeGateway: string | null | undefined

  /**
   * 读 `docker network inspect bridge` 的网关地址（容器 `--dns` 指向它 = 指向宿主 DNS 过滤器）。
   * **不硬编码 172.17.0.1**：自定义 docker 网络/rootless 场景下网关不是这个地址。
   */
  async resolveBridgeGateway(): Promise<string | null> {
    if (this.bridgeGateway !== undefined) return this.bridgeGateway
    try {
      const { stdout } = await execFileAsync(
        DOCKER_BIN,
        ['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}'],
        { timeout: 4000 },
      )
      const value = stdout.trim()
      this.bridgeGateway = /^\d{1,3}(\.\d{1,3}){3}$/.test(value) ? value : null
    } catch {
      this.bridgeGateway = null
    }
    return this.bridgeGateway
  }

  async checkHealth(forceRefresh = false): Promise<DockerHealthInfo> {
    if (!forceRefresh && this.healthCache && Date.now() < this.healthCache.expiresAt) {
      return this.healthCache.data
    }
    try {
      const { stdout: verOut } = await execFileAsync(
        DOCKER_BIN,
        ['version', '--format', '{{.Server.Version}}'],
        { timeout: 3500 },
      )
      const version = verOut.trim() || 'unknown'
      let nvidiaReady = false
      try {
        const { stdout: infoOut } = await execFileAsync(
          DOCKER_BIN,
          ['info', '--format', '{{json .Runtimes}}'],
          { timeout: 3500 },
        )
        nvidiaReady = infoOut.toLowerCase().includes('nvidia')
      } catch {
        nvidiaReady = false
      }
      const data: DockerHealthInfo = {
        docker_available: true,
        docker_version: version,
        docker_error: null,
        nvidia_runtime_ready: nvidiaReady,
      }
      this.healthCache = { expiresAt: Date.now() + 5000, data }
      return data
    } catch (err) {
      const typed = err as NodeJS.ErrnoException & { stderr?: string }
      const detail =
        typed.code === 'ENOENT'
          ? '未检测到 docker 命令，请确认宿主机已安装 Docker Engine'
          : (typed.stderr || typed.message || '无法连接 Docker Daemon').trim()
      const data: DockerHealthInfo = {
        docker_available: false,
        docker_version: null,
        docker_error: detail,
        nvidia_runtime_ready: false,
      }
      this.healthCache = { expiresAt: Date.now() + 3000, data }
      return data
    }
  }

  async listManagedContainers(): Promise<ManagedContainerRow[]> {
    const rows: ManagedContainerRow[] = []
    const seen = new Set<string>()
    for (const labelPrefix of ['paperfactory', 'scientisttwo']) {
      try {
        const { stdout } = await execFileAsync(
          DOCKER_BIN,
          [
            'ps',
            '-a',
            '--filter',
            `label=${labelPrefix}.managed=true`,
            '--format',
            `{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Label "${labelPrefix}.session_id"}}\t{{.Label "${labelPrefix}.project_id"}}`,
          ],
          { timeout: 5000 },
        )
        for (const line of stdout.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed) continue
          const [id = '', name = '', state = '', sessionId = '', projectId = ''] = trimmed.split('\t')
          const cleanId = id.trim()
          if (cleanId && !seen.has(cleanId)) {
            seen.add(cleanId)
            rows.push({
              id: cleanId,
              name: name.trim(),
              state: state.trim().toLowerCase(),
              session_id: sessionId.trim(),
              project_id: projectId.trim(),
            })
          }
        }
      } catch {
        /* ignore query error */
      }
    }
    return rows
  }

  async getContainerPids(containerId: string): Promise<number[]> {
    if (!containerId) return []
    try {
      const { stdout } = await execFileAsync(
        DOCKER_BIN,
        ['top', containerId, '-eo', 'pid'],
        { timeout: 2500 },
      )
      const pids: number[] = []
      for (const line of stdout.split(/\r?\n/).slice(1)) {
        const num = Number(line.trim())
        if (Number.isFinite(num) && num > 0) pids.push(num)
      }
      return pids
    } catch {
      return []
    }
  }

  async collectManagedPids(containerIds: string[]): Promise<Set<number>> {
    const out = new Set<number>()
    if (containerIds.length === 0) return out
    const results = await Promise.all(containerIds.map((cid) => this.getContainerPids(cid)))
    for (const pids of results) {
      for (const pid of pids) out.add(pid)
    }
    return out
  }

  async isContainerRunning(containerIdOrName: string): Promise<boolean> {
    if (!containerIdOrName) return false
    try {
      const { stdout } = await execFileAsync(
        DOCKER_BIN,
        ['inspect', '-f', '{{.State.Running}}', containerIdOrName],
        { timeout: 3000 },
      )
      return stdout.trim() === 'true'
    } catch {
      return false
    }
  }

  async startExistingContainer(containerIdOrName: string): Promise<boolean> {
    if (!containerIdOrName) return false
    try {
      await execFileAsync(DOCKER_BIN, ['start', containerIdOrName], { timeout: 15_000 })
      return true
    } catch {
      return false
    }
  }

  async createAndStartContainer(opts: StartContainerOptions): Promise<string> {
    const health = await this.checkHealth(true)
    if (!health.docker_available) {
      throw new Error(`Docker 不可用：${health.docker_error ?? '请检查 Docker 服务状态'}`)
    }

    const containerName = (opts.containerName || `pf_${opts.projectId}`).replace(/[^a-zA-Z0-9_.-]/g, '_')
    const absWorkspace = path.resolve(opts.workspaceHostPath)
    const absShared = path.resolve(opts.sharedHostPath)
    fs.mkdirSync(absWorkspace, { recursive: true })
    fs.mkdirSync(path.join(absShared, 'huggingface', 'transformers'), { recursive: true })
    fs.mkdirSync(path.join(absShared, 'huggingface', 'hub'), { recursive: true })
    fs.mkdirSync(path.join(absShared, 'datasets'), { recursive: true })
    fs.mkdirSync(path.join(absShared, 'models', 'torch'), { recursive: true })

    // Clean up any stale container using the same 1:1 project container name
    await execFileAsync(DOCKER_BIN, ['rm', '-f', containerName], { timeout: 5000 }).catch(() => undefined)

    const securityFlags = buildSecurityFlagsList(opts.security)
    const shareMode = resolveShareMode()
    if (shareMode === 'rw') {
      console.warn(
        '[Paper Factory] /share 以 rw 挂载：共享目录可写，存在跨项目污染风险（PAPER_FACTORY_SHARE_MODE=rw）',
      )
    }
    const dnsArgs: string[] = []
    if (dnsFilterEnabled()) {
      const gateway = await this.resolveBridgeGateway()
      dnsArgs.push(...buildDnsArgs({ enabled: true, gateway }))
      if (!gateway) {
        console.warn('[Paper Factory] 读取 docker bridge 网关失败，容器 DNS 过滤本轮未生效')
      }
    }

    const mergedEnv: Record<string, string> = {
      ...(shareMode === 'ro' ? WORKSPACE_CACHE_ENV : SHARE_CACHE_ENV),
      PAPER_FACTORY_SHARED_DIR: '/share',
      PAPER_FACTORY_TASK_DIR: '/workspace',
      PAPER_FACTORY_SHARE_MODE: shareMode,
      // 宿主机统一 CLI 工具链：容器内固定指向只读挂载点（见 server/agent/runners/tooling.ts）
      ...containerToolingEnv(),
    }

    applyProxyEnv(mergedEnv, opts.proxy)

    // Never pass host LLM credentials into container env; merge safe container env + template secrets
    for (const [k, v] of Object.entries(opts.env)) {
      if (k && v !== undefined) mergedEnv[k] = String(v)
    }
    for (const [k, v] of Object.entries(opts.secretEnv)) {
      if (k && v !== undefined && v !== '') mergedEnv[k] = String(v)
    }
    mergedEnv.PAPER_FACTORY_SESSION_ID = opts.sessionId
    mergedEnv.PAPER_FACTORY_PROJECT_ID = opts.projectId
    mergedEnv.PAPER_FACTORY_HOST_GPU_IDS = opts.gpuIds.join(',')

    // 宿主机工具链存在 → 自动只读挂载到 /opt/pf-tools（1:1 容器共享同一份，镜像无需装 Node/npm）
    const toolingMount = resolveToolingMountArg()
    if (toolingMount.mountArg) {
      if (!toolingMount.binReady) {
        console.warn(
          `[Paper Factory] 工具链目录 ${toolingMount.toolingDir} 存在但缺少 bin/：` +
            `容器内 /opt/pf-tools 可能是空的，建议先运行 ./scripts/setup-tooling.sh`,
        )
      }
    } else {
      console.info(
        `[Paper Factory] 宿主机工具链未就绪（${toolingMount.toolingDir}）：` +
          `本轮容器不挂载 /opt/pf-tools，in_container 执行需要镜像自带 CLI 或先运行 ./scripts/setup-tooling.sh`,
      )
    }

    const args = buildContainerRunArgs({
      containerName,
      image: opts.image,
      defaultCwd: opts.defaultCwd,
      workspaceHostPath: absWorkspace,
      sharedHostPath: absShared,
      shareMode,
      securityFlags,
      dnsArgs,
      shmSize: opts.shmSize,
      memLimit: opts.memLimit,
      gpuIds: opts.gpuIds,
      env: mergedEnv,
      toolingMountArg: toolingMount.mountArg,
      sessionId: opts.sessionId,
      projectId: opts.projectId,
    })

    try {
      const { stdout } = await execFileAsync(DOCKER_BIN, args, { timeout: 180_000 })
      const containerId = stdout.trim()
      if (!containerId) {
        throw new Error('docker run 未返回容器 ID')
      }
      return containerId
    } catch (err) {
      const typed = err as Error & { stderr?: string }
      const errMsg = (typed.stderr || typed.message || '未知 Docker 启动错误').trim()
      await execFileAsync(DOCKER_BIN, ['rm', '-f', containerName], { timeout: 5000 }).catch(
        () => undefined,
      )
      throw new Error(`启动实验容器失败（image=${opts.image}）：${errMsg}`)
    }
  }

  async stopContainer(containerIdOrName: string | null, removeContainer: boolean): Promise<void> {
    if (!containerIdOrName) return
    try {
      await execFileAsync(DOCKER_BIN, ['stop', '-t', '10', containerIdOrName], { timeout: 15_000 })
    } catch {
      /* ignore missing or already stopped container */
    }
    if (removeContainer) {
      try {
        await execFileAsync(DOCKER_BIN, ['rm', '-f', containerIdOrName], { timeout: 10_000 })
      } catch {
        /* ignore */
      }
    }
  }

  execInContainer(params: {
    containerId: string
    taskId: string
    cmd: string
    cwd: string
    env?: Record<string, string>
    shellPrefix?: string
    timeoutSec?: number
    onChunk: (chunk: string) => void
    onExit: (result: { exitCode: number | null; signal: string | null; timedOut: boolean }) => void
  }): ContainerExecHandle {
    const pidFile = `/tmp/.pf_task_${params.taskId}.pid`
    const effectiveCmd = buildEffectiveCommand(params.cmd, params.shellPrefix)

    const args: string[] = ['exec']
    if (params.env) {
      for (const [k, v] of Object.entries(params.env)) {
        if (!k || v === undefined) continue
        args.push('-e', `${k}=${String(v)}`)
      }
    }
    args.push('-e', `PF_PID_FILE=${pidFile}`)
    args.push('-e', `PF_CMD=${effectiveCmd}`)
    if (params.cwd && params.cwd.trim()) {
      args.push('-w', params.cwd.trim())
    }
    args.push(
      params.containerId,
      '/bin/sh',
      '-c',
      'if command -v setsid >/dev/null 2>&1; then exec setsid /bin/sh -c \'echo $$ > "$1"; shift; exec /bin/sh -c "$1"\' _ "$PF_PID_FILE" "$PF_CMD"; else echo $$ > "$PF_PID_FILE"; exec /bin/sh -c "$PF_CMD"; fi',
    )

    const child = spawn(DOCKER_BIN, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let settled = false
    let timedOut = false
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null

    const killContainerProcessGroup = async () => {
      try {
        await execFileAsync(
          DOCKER_BIN,
          [
            'exec',
            params.containerId,
            '/bin/sh',
            '-c',
            `if [ -f "${pidFile}" ]; then p=$(cat "${pidFile}" 2>/dev/null); if [ -n "$p" ]; then kill -TERM -"$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; sleep 1; kill -KILL -"$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null; fi; rm -f "${pidFile}"; fi`,
          ],
          { timeout: 6000 },
        )
      } catch {
        /* container might already be stopped */
      }
      try {
        if (!child.killed) child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }

    if (params.timeoutSec && params.timeoutSec > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        params.onChunk(`\r\n\x1b[31m[Timeout] Command exceeded ${params.timeoutSec}s, terminating process group...\x1b[0m\r\n`)
        void killContainerProcessGroup()
      }, params.timeoutSec * 1000)
    }

    child.stdout?.on('data', (buf: Buffer) => {
      params.onChunk(buf.toString('utf-8'))
    })
    child.stderr?.on('data', (buf: Buffer) => {
      params.onChunk(buf.toString('utf-8'))
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
      params.onChunk(`\r\n\x1b[31m[Docker Exec Error] ${err.message}\x1b[0m\r\n`)
      params.onExit({ exitCode: 1, signal: null, timedOut })
    })

    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      if (timeoutTimer) clearTimeout(timeoutTimer)
      void execFileAsync(DOCKER_BIN, ['exec', params.containerId, 'rm', '-f', pidFile], {
        timeout: 3000,
      }).catch(() => undefined)
      params.onExit({ exitCode: code, signal: signal ?? null, timedOut })
    })

    return {
      child,
      kill: killContainerProcessGroup,
    }
  }
}
