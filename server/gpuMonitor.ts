import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { GpuDeviceView, GpuExternalProcess, GpuLeaseView } from '../frontend/src/api/types'

const execFileAsync = promisify(execFile)

export interface RawGpuDevice {
  id: string
  uuid: string
  name: string
  memory_total_mb: number
  memory_used_mb: number
  utilization_pct: number | null
  temperature_c: number | null
  driver_version: string | null
}

export interface RawGpuComputeApp {
  gpu_uuid: string
  pid: number
  process_name: string
  used_memory_mb: number
}

export interface GpuProbeSnapshot {
  nvidia_available: boolean
  probe_error: string | null
  driver_version: string | null
  cuda_version: string | null
  devices: RawGpuDevice[]
  compute_apps: RawGpuComputeApp[]
  checked_at: string
}

function parseOptionalNumber(raw: string | undefined): number | null {
  if (!raw) return null
  const cleaned = raw.trim()
  if (!cleaned || /^\[?(?:n\/a|not supported)\]?$/i.test(cleaned)) return null
  const num = Number(cleaned)
  return Number.isFinite(num) ? num : null
}

function splitCsvLine(line: string): string[] {
  return line.split(',').map((part) => part.trim())
}

export class GpuMonitor {
  private readonly cacheTtlMs: number
  private readonly externalBusyThresholdMb: number
  private cached: { expiresAt: number; data: GpuProbeSnapshot } | null = null
  private inflight: Promise<GpuProbeSnapshot> | null = null
  private cudaCache: { expiresAt: number; version: string | null } | null = null

  constructor(cacheTtlMs = 2000) {
    this.cacheTtlMs = cacheTtlMs
    const rawThreshold = Number(process.env.GPU_EXTERNAL_BUSY_MIB ?? 512)
    this.externalBusyThresholdMb =
      Number.isFinite(rawThreshold) && rawThreshold >= 0 ? rawThreshold : 512
  }

  get thresholdMb(): number {
    return this.externalBusyThresholdMb
  }

  private async detectCudaVersion(): Promise<string | null> {
    if (this.cudaCache && Date.now() < this.cudaCache.expiresAt) {
      return this.cudaCache.version
    }
    try {
      const { stdout } = await execFileAsync('nvidia-smi', [], { timeout: 3000 })
      const match = /CUDA Version:\s*([0-9.]+)/i.exec(stdout)
      const version = match ? match[1] : null
      this.cudaCache = { expiresAt: Date.now() + 60_000, version }
      return version
    } catch {
      this.cudaCache = { expiresAt: Date.now() + 15_000, version: null }
      return null
    }
  }

  private async runProbe(): Promise<GpuProbeSnapshot> {
    const checkedAt = new Date().toISOString()
    try {
      const { stdout: gpuOut } = await execFileAsync(
        'nvidia-smi',
        [
          '--query-gpu=index,uuid,name,memory.total,memory.used,utilization.gpu,temperature.gpu,driver_version',
          '--format=csv,noheader,nounits',
        ],
        { timeout: 3500 },
      )

      const devices: RawGpuDevice[] = []
      let driverVersion: string | null = null

      for (const rawLine of gpuOut.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        const cols = splitCsvLine(line)
        if (cols.length < 5) continue
        const id = cols[0]
        const uuid = cols[1]
        const name = cols[2] || `NVIDIA GPU ${id}`
        const memTotal = parseOptionalNumber(cols[3]) ?? 0
        const memUsed = parseOptionalNumber(cols[4]) ?? 0
        const util = parseOptionalNumber(cols[5])
        const temp = parseOptionalNumber(cols[6])
        const drv = cols[7] && !/^\[?(?:n\/a|not supported)\]?$/i.test(cols[7]) ? cols[7] : null
        if (!driverVersion && drv) driverVersion = drv
        devices.push({
          id,
          uuid,
          name,
          memory_total_mb: Math.round(memTotal),
          memory_used_mb: Math.round(memUsed),
          utilization_pct: util !== null ? Math.round(util) : null,
          temperature_c: temp !== null ? Math.round(temp) : null,
          driver_version: drv,
        })
      }

      let computeApps: RawGpuComputeApp[] = []
      try {
        const { stdout: appOut } = await execFileAsync(
          'nvidia-smi',
          [
            '--query-compute-apps=gpu_uuid,pid,process_name,used_gpu_memory',
            '--format=csv,noheader,nounits',
          ],
          { timeout: 3000 },
        )
        for (const rawLine of appOut.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line) continue
          const cols = splitCsvLine(line)
          if (cols.length < 4) continue
          const pid = Number(cols[1])
          if (!Number.isFinite(pid) || pid <= 0) continue
          computeApps.push({
            gpu_uuid: cols[0],
            pid,
            process_name: cols[2] || 'unknown',
            used_memory_mb: Math.round(parseOptionalNumber(cols[3]) ?? 0),
          })
        }
      } catch {
        computeApps = []
      }

      const cudaVersion = await this.detectCudaVersion()
      return {
        nvidia_available: true,
        probe_error: null,
        driver_version: driverVersion,
        cuda_version: cudaVersion,
        devices,
        compute_apps: computeApps,
        checked_at: checkedAt,
      }
    } catch (err) {
      const typed = err as NodeJS.ErrnoException & { stderr?: string }
      const detail =
        typed.code === 'ENOENT'
          ? '未检测到 nvidia-smi 命令，请确认宿主机已安装 NVIDIA 显卡驱动'
          : (typed.stderr || typed.message || 'nvidia-smi 执行失败').trim()
      return {
        nvidia_available: false,
        probe_error: detail,
        driver_version: null,
        cuda_version: null,
        devices: [],
        compute_apps: [],
        checked_at: checkedAt,
      }
    }
  }

  async probe(forceRefresh = false): Promise<GpuProbeSnapshot> {
    if (!forceRefresh && this.cached && Date.now() < this.cached.expiresAt) {
      return this.cached.data
    }
    if (!forceRefresh && this.inflight) {
      return this.inflight
    }
    const promise = this.runProbe().then((snapshot) => {
      this.cached = { expiresAt: Date.now() + this.cacheTtlMs, data: snapshot }
      this.inflight = null
      return snapshot
    })
    this.inflight = promise
    return promise
  }

  async buildLeaseView(params: {
    owners: Record<string, string>
    ownerPipelines: Record<string, string | null>
    leases: Record<string, string[]>
    managedContainerPids: Set<number>
    forceRefresh?: boolean
  }): Promise<GpuLeaseView> {
    const snap = await this.probe(Boolean(params.forceRefresh))
    const appsByUuid = new Map<string, GpuExternalProcess[]>()

    for (const app of snap.compute_apps) {
      if (params.managedContainerPids.has(app.pid)) {
        continue
      }
      const list = appsByUuid.get(app.gpu_uuid) ?? []
      list.push({
        pid: app.pid,
        process_name: app.process_name,
        used_memory_mb: app.used_memory_mb,
      })
      appsByUuid.set(app.gpu_uuid, list)
    }

    const devices: GpuDeviceView[] = snap.devices.map((dev) => {
      const ownerSessionId = params.owners[dev.id] ?? null
      const ownerPipelineId = params.ownerPipelines[dev.id] ?? null
      const externalProcs = appsByUuid.get(dev.uuid) ?? []
      const hasExternalProc = externalProcs.length > 0
      const hasHighUnownedVram =
        !ownerSessionId && dev.memory_used_mb >= this.externalBusyThresholdMb
      const externalBusy = hasExternalProc || hasHighUnownedVram
      const busy = Boolean(ownerSessionId) || externalBusy
      const busyReason: 'platform' | 'external' | null = ownerSessionId
        ? 'platform'
        : externalBusy
          ? 'external'
          : null

      return {
        id: dev.id,
        uuid: dev.uuid,
        name: dev.name,
        memory_gb: Math.max(1, Math.round(dev.memory_total_mb / 1024)),
        memory_total_mb: dev.memory_total_mb,
        memory_used_mb: dev.memory_used_mb,
        utilization_pct: dev.utilization_pct,
        temperature_c: dev.temperature_c,
        busy,
        busy_reason: busyReason,
        external_busy: externalBusy,
        external_processes: externalProcs,
        owner_session_id: ownerSessionId,
        owner_pipeline_id: ownerPipelineId,
      }
    })

    return {
      enabled: true,
      nvidia_available: snap.nvidia_available,
      probe_error: snap.probe_error,
      driver_version: snap.driver_version,
      cuda_version: snap.cuda_version,
      external_busy_threshold_mb: this.externalBusyThresholdMb,
      owners: params.owners,
      leases: params.leases,
      devices,
      device_count: devices.length,
      checked_at: snap.checked_at,
    }
  }
}
