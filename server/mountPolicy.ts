import fs from 'node:fs'
import path from 'node:path'
import type { MountPolicyView, MountRootStatus, MountRule } from '../frontend/src/api/types'
import { atomicWriteJson, getDataDir, readJsonSafe } from './persistence'

interface MountPolicyDisk {
  allowed_roots: string[]
}

function normalizeRootInput(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.includes('\0')) {
    throw Object.assign(new Error(`非法挂载路径（包含空字节）：${raw}`), { status: 422 })
  }
  if (trimmed.split(/[\\/]/).includes('..')) {
    throw Object.assign(new Error(`挂载白名单根目录不允许包含 '..'：${raw}`), { status: 422 })
  }
  const resolved = trimmed.startsWith('.') ? path.resolve(process.cwd(), trimmed) : path.resolve(trimmed)
  if (resolved === '/' && trimmed !== '/') {
    throw Object.assign(new Error(`非法挂载路径：${raw}`), { status: 422 })
  }
  return resolved
}

export class DynamicMountPolicy {
  readonly configPath: string
  readonly projectsRoot: string
  readonly envRoots: string[]
  private allowedRoots: string[]

  constructor(dataDir = getDataDir()) {
    this.configPath = path.join(dataDir, 'mount-policy.json')
    this.projectsRoot = path.resolve(dataDir, 'projects')

    const envRaw = process.env.ALLOWED_MOUNT_ROOTS
    const defaultEnvList = envRaw
      ? envRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : ['/data', './data/projects', '/workspace']

    const normalizedEnv = new Set<string>()
    for (const item of defaultEnvList) {
      try {
        const norm = normalizeRootInput(item)
        if (norm) normalizedEnv.add(norm)
      } catch {
        /* ignore malformed env entry */
      }
    }
    normalizedEnv.add(this.projectsRoot)
    this.envRoots = Array.from(normalizedEnv)

    const disk = readJsonSafe<Partial<MountPolicyDisk>>(this.configPath)
    if (disk && Array.isArray(disk.allowed_roots)) {
      const merged = new Set<string>([this.projectsRoot])
      for (const item of disk.allowed_roots) {
        try {
          const norm = normalizeRootInput(String(item))
          if (norm) merged.add(norm)
        } catch {
          /* ignore invalid persisted entry */
        }
      }
      this.allowedRoots = Array.from(merged)
    } else {
      this.allowedRoots = [...this.envRoots]
      atomicWriteJson(this.configPath, { allowed_roots: this.allowedRoots })
    }
  }

  getAllowedRoots(): string[] {
    return [...this.allowedRoots]
  }

  private checkRootStatus(rootPath: string): MountRootStatus {
    let exists = false
    let writable = false
    try {
      exists = fs.existsSync(rootPath)
      if (exists) {
        fs.accessSync(rootPath, fs.constants.W_OK)
        writable = true
      }
    } catch {
      writable = false
    }
    return {
      path: rootPath,
      exists,
      writable,
      from_env: this.envRoots.includes(rootPath),
      locked: rootPath === this.projectsRoot,
    }
  }

  getView(): MountPolicyView {
    return {
      allowed_roots: [...this.allowedRoots],
      env_roots: [...this.envRoots],
      projects_root: this.projectsRoot,
      config_path: this.configPath,
      root_statuses: this.allowedRoots.map((p) => this.checkRootStatus(p)),
    }
  }

  update(nextRootsRaw: string[]): MountPolicyView {
    if (!Array.isArray(nextRootsRaw)) {
      throw Object.assign(new Error('allowed_roots 必须是字符串数组'), { status: 422 })
    }
    const nextSet = new Set<string>([this.projectsRoot])
    for (const raw of nextRootsRaw) {
      const norm = normalizeRootInput(String(raw))
      if (!norm) continue
      if (norm === '/') {
        throw Object.assign(new Error('出于安全限制，不允许将系统根目录 / 加入挂载白名单'), {
          status: 422,
        })
      }
      nextSet.add(norm)
    }
    this.allowedRoots = Array.from(nextSet)
    atomicWriteJson(this.configPath, { allowed_roots: this.allowedRoots })
    return this.getView()
  }

  validateMounts(templateName: string, mounts: MountRule[]): void {
    const violations: Array<{
      template: string
      host_path: string
      container_path: string
      reason: string
    }> = []

    for (const m of mounts) {
      const rawHost = m.host_path.trim()
      if (!rawHost) continue
      let resolvedHost: string
      try {
        resolvedHost = normalizeRootInput(rawHost)
      } catch (err) {
        violations.push({
          template: templateName,
          host_path: m.host_path,
          container_path: m.container_path,
          reason: (err as Error).message,
        })
        continue
      }

      // If path exists on host, resolve symlinks to prevent symlink escape outside whitelist
      let realHost = resolvedHost
      try {
        if (fs.existsSync(resolvedHost)) {
          realHost = fs.realpathSync(resolvedHost)
        }
      } catch {
        /* ignore */
      }

      const allowed = this.allowedRoots.some((root) => {
        let realRoot = root
        try {
          if (fs.existsSync(root)) realRoot = fs.realpathSync(root)
        } catch {
          /* ignore */
        }
        return (
          realHost === realRoot ||
          realHost.startsWith(`${realRoot}${path.sep}`) ||
          resolvedHost === root ||
          resolvedHost.startsWith(`${root}${path.sep}`)
        )
      })

      if (!allowed) {
        violations.push({
          template: templateName,
          host_path: m.host_path,
          container_path: m.container_path,
          reason: '宿主机路径不在 mount_whitelist 允许范围内',
        })
      }
    }

    if (violations.length > 0) {
      throw Object.assign(new Error('挂载路径越界：存在不在白名单内的宿主机路径'), {
        status: 422,
        detail: {
          message: '挂载路径越界：存在不在白名单内的宿主机路径',
          allowed_roots: this.getAllowedRoots(),
          violations,
        },
      })
    }
  }
}
