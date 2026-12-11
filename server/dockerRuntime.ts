import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { MountRule } from '../frontend/src/api/types'

const execFileAsync = promisify(execFile)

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
}

export interface StartContainerOptions {
  sessionId: string
  projectId: string
  image: string
  gpuIds: string[]
  shmSize: string
  memLimit: string | null
  defaultCwd: string
  workspaceHostPath: string
  mounts: MountRule[]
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

export class DockerRuntime {
  private healthCache: { expiresAt: number; data: DockerHealthInfo } | null = null

  async checkHealth(forceRefresh = false): Promise<DockerHealthInfo> {
    if (!forceRefresh && this.healthCache && Date.now() < this.healthCache.expiresAt) {
      return this.healthCache.data
    }
    try {
      const { stdout: verOut } = await execFileAsync(
        'docker',
        ['version', '--format', '{{.Server.Version}}'],
        { timeout: 3500 },
      )
      const version = verOut.trim() || 'unknown'
      let nvidiaReady = false
      try {
        const { stdout: infoOut } = await execFileAsync(
          'docker',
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
    try {
      const { stdout } = await execFileAsync(
        'docker',
        [
          'ps',
          '-a',
          '--filter',
          'label=scientisttwo.managed=true',
          '--format',
          '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Label "scientisttwo.session_id"}}',
        ],
        { timeout: 5000 },
      )
      const rows: ManagedContainerRow[] = []
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        const [id = '', name = '', state = '', sessionId = ''] = trimmed.split('\t')
        if (id) {
          rows.push({
            id: id.trim(),
            name: name.trim(),
            state: state.trim().toLowerCase(),
            session_id: sessionId.trim(),
          })
        }
      }
      return rows
    } catch {
      return []
    }
  }

  async getContainerPids(containerId: string): Promise<number[]> {
    if (!containerId) return []
    try {
      const { stdout } = await execFileAsync(
        'docker',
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

  async isContainerRunning(containerId: string): Promise<boolean> {
    if (!containerId) return false
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['inspect', '-f', '{{.State.Running}}', containerId],
        { timeout: 3000 },
      )
      return stdout.trim() === 'true'
    } catch {
      return false
    }
  }

  async createAndStartContainer(opts: StartContainerOptions): Promise<string> {
    const health = await this.checkHealth(true)
    if (!health.docker_available) {
      throw new Error(`Docker 不可用：${health.docker_error ?? '请检查 Docker 服务状态'}`)
    }

    const containerName = `scs_${opts.sessionId}`
    const absWorkspace = path.resolve(opts.workspaceHostPath)
    fs.mkdirSync(absWorkspace, { recursive: true })

    const args: string[] = [
      'run',
      '-d',
      '--name',
      containerName,
      '--label',
      'scientisttwo.managed=true',
      '--label',
      `scientisttwo.session_id=${opts.sessionId}`,
      '--label',
      `scientisttwo.project_id=${opts.projectId}`,
      '-w',
      opts.defaultCwd || '/workspace',
      '-v',
      `${absWorkspace}:/workspace:rw`,
    ]

    if (opts.shmSize && opts.shmSize.trim()) {
      args.push('--shm-size', opts.shmSize.trim())
    }
    if (opts.memLimit && opts.memLimit.trim()) {
      args.push('--memory', opts.memLimit.trim())
    }
    if (opts.gpuIds.length > 0) {
      args.push('--gpus', `device=${opts.gpuIds.join(',')}`)
    }

    for (const m of opts.mounts) {
      const hostResolved = m.host_path.startsWith('.')
        ? path.resolve(process.cwd(), m.host_path)
        : path.resolve(m.host_path)
      if (!fs.existsSync(hostResolved)) {
        if (m.mode === 'rw' && m.layer !== 'dataset') {
          fs.mkdirSync(hostResolved, { recursive: true })
        } else {
          throw new Error(`宿主机挂载目录不存在：${hostResolved}`)
        }
      }
      const mode = m.mode === 'ro' ? 'ro' : 'rw'
      args.push('-v', `${hostResolved}:${m.container_path}:${mode}`)
    }

    const mergedEnv: Record<string, string> = {
      ...opts.env,
      ...opts.secretEnv,
      SCIENTIST_SESSION_ID: opts.sessionId,
      SCIENTIST_HOST_GPU_IDS: opts.gpuIds.join(','),
    }
    for (const [k, v] of Object.entries(mergedEnv)) {
      if (!k || v === undefined) continue
      args.push('-e', `${k}=${String(v)}`)
    }

    args.push(
      opts.image,
      '/bin/sh',
      '-c',
      "trap 'exit 0' TERM INT; while true; do sleep 3600 & wait $!; done",
    )

    try {
      const { stdout } = await execFileAsync('docker', args, { timeout: 180_000 })
      const containerId = stdout.trim()
      if (!containerId) {
        throw new Error('docker run 未返回容器 ID')
      }
      return containerId
    } catch (err) {
      const typed = err as Error & { stderr?: string }
      const errMsg = (typed.stderr || typed.message || '未知 Docker 启动错误').trim()
      // Best-effort cleanup if container was created in Created/Error state
      await execFileAsync('docker', ['rm', '-f', containerName], { timeout: 5000 }).catch(
        () => undefined,
      )
      throw new Error(`启动实验容器失败（image=${opts.image}）：${errMsg}`)
    }
  }

  async stopContainer(containerId: string | null, removeContainer: boolean): Promise<void> {
    if (!containerId) return
    try {
      await execFileAsync('docker', ['stop', '-t', '10', containerId], { timeout: 15_000 })
    } catch {
      /* ignore missing or already stopped container */
    }
    if (removeContainer) {
      try {
        await execFileAsync('docker', ['rm', '-f', containerId], { timeout: 10_000 })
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
    const pidFile = `/tmp/.scs_task_${params.taskId}.pid`
    const effectiveCmd = buildEffectiveCommand(params.cmd, params.shellPrefix)

    const args: string[] = ['exec']
    if (params.env) {
      for (const [k, v] of Object.entries(params.env)) {
        if (!k || v === undefined) continue
        args.push('-e', `${k}=${String(v)}`)
      }
    }
    args.push('-e', `SCS_PID_FILE=${pidFile}`)
    args.push('-e', `SCS_CMD=${effectiveCmd}`)
    if (params.cwd && params.cwd.trim()) {
      args.push('-w', params.cwd.trim())
    }
    args.push(
      params.containerId,
      '/bin/sh',
      '-c',
      'if command -v setsid >/dev/null 2>&1; then exec setsid /bin/sh -c \'echo $$ > "$1"; shift; exec /bin/sh -c "$1"\' _ "$SCS_PID_FILE" "$SCS_CMD"; else echo $$ > "$SCS_PID_FILE"; exec /bin/sh -c "$SCS_CMD"; fi',
    )

    const child = spawn('docker', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let settled = false
    let timedOut = false
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null

    const killContainerProcessGroup = async () => {
      try {
        await execFileAsync(
          'docker',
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
      void execFileAsync('docker', ['exec', params.containerId, 'rm', '-f', pidFile], {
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
