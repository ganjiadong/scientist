import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import type {
  BlockedIpEvent,
  SecurityPolicyUpdate,
  SecurityPolicyView,
} from '../frontend/src/api/types'
import { atomicWriteJson, getDataDir, readJsonSafe } from './persistence'

export interface SecurityPolicyDisk {
  enabled: boolean
  allowed_cidrs: string[]
  trust_proxy_headers: boolean
  trusted_proxies: string[]
}

const DEFAULT_POLICY: SecurityPolicyDisk = {
  enabled: false, // 默认关闭访问白名单，本地开箱可用
  allowed_cidrs: ['127.0.0.1/32', '::1/128', '192.168.0.0/16', '10.0.0.0/8'],
  trust_proxy_headers: false,
  trusted_proxies: ['127.0.0.1/32', '::1/128'],
}

function normalizeIp(raw: string | undefined | null): string | null {
  if (!raw) return null
  let trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[') && trimmed.includes(']')) {
    trimmed = trimmed.slice(1, trimmed.indexOf(']'))
  }
  if (trimmed.startsWith('::ffff:')) {
    const v4 = trimmed.slice(7)
    if (net.isIPv4(v4)) return v4
  }
  if (net.isIP(trimmed)) return trimmed
  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx > 0 && trimmed.indexOf(':') === colonIdx) {
    const host = trimmed.slice(0, colonIdx)
    if (net.isIPv4(host)) return host
  }
  return null
}

function parseCidrEntry(raw: string): { addr: string; prefix: number; family: 4 | 6 } | null {
  const text = raw.trim()
  if (!text) return null
  const slashIdx = text.indexOf('/')
  const ipPart = slashIdx === -1 ? text : text.slice(0, slashIdx)
  const ip = normalizeIp(ipPart)
  if (!ip) return null
  const family = net.isIPv4(ip) ? 4 : 6
  const maxPrefix = family === 4 ? 32 : 128
  if (slashIdx === -1) {
    return { addr: ip, prefix: maxPrefix, family }
  }
  const prefixStr = text.slice(slashIdx + 1)
  if (!/^\d+$/.test(prefixStr)) return null
  const prefix = Number(prefixStr)
  if (prefix < 0 || prefix > maxPrefix) return null
  return { addr: ip, prefix, family }
}

function ipToBigInt(ip: string, family: 4 | 6): bigint {
  if (family === 4) {
    return ip.split('.').reduce((acc, octet) => (acc << 8n) + BigInt(Number(octet)), 0n)
  }
  const parts = ip.split('::')
  const left = parts[0] ? parts[0].split(':').filter(Boolean) : []
  const right = parts.length > 1 && parts[1] ? parts[1].split(':').filter(Boolean) : []
  const missing = 8 - (left.length + right.length)
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right]
  return full.reduce((acc, hex) => (acc << 16n) + BigInt(parseInt(hex || '0', 16)), 0n)
}

function matchCidr(ip: string, cidrRaw: string): boolean {
  const parsed = parseCidrEntry(cidrRaw)
  if (!parsed) return false
  const normIp = normalizeIp(ip)
  if (!normIp) return false
  const ipFamily = net.isIPv4(normIp) ? 4 : 6
  if (ipFamily !== parsed.family) return false
  const totalBits = parsed.family === 4 ? 32 : 128
  const shift = BigInt(totalBits - parsed.prefix)
  const ipVal = ipToBigInt(normIp, parsed.family) >> shift
  const netVal = ipToBigInt(parsed.addr, parsed.family) >> shift
  return ipVal === netVal
}

export function validateCidrList(entries: string[]): string[] {
  const invalid: string[] = []
  for (const item of entries) {
    if (!parseCidrEntry(item)) invalid.push(item)
  }
  return invalid
}

export class DynamicIpFilter {
  readonly configPath: string
  private policy: SecurityPolicyDisk
  private blockedRecent: BlockedIpEvent[] = []
  private lastMtimeMs = 0

  constructor(dataDir = getDataDir()) {
    this.configPath = path.join(dataDir, 'security.json')
    const disk = readJsonSafe<Partial<SecurityPolicyDisk>>(this.configPath)
    if (disk) {
      this.policy = {
        enabled: Boolean(disk.enabled),
        allowed_cidrs: Array.isArray(disk.allowed_cidrs)
          ? disk.allowed_cidrs.map(String)
          : [...DEFAULT_POLICY.allowed_cidrs],
        trust_proxy_headers: Boolean(disk.trust_proxy_headers),
        trusted_proxies: Array.isArray(disk.trusted_proxies)
          ? disk.trusted_proxies.map(String)
          : [...DEFAULT_POLICY.trusted_proxies],
      }
    } else {
      this.policy = { ...DEFAULT_POLICY }
      atomicWriteJson(this.configPath, this.policy)
    }
    this.syncMtime()
    this.startWatcher()
  }

  private syncMtime(): void {
    try {
      if (fs.existsSync(this.configPath)) {
        this.lastMtimeMs = fs.statSync(this.configPath).mtimeMs
      }
    } catch {
      /* ignore */
    }
  }

  private reloadFromDiskIfChanged(): void {
    try {
      if (!fs.existsSync(this.configPath)) return
      const stat = fs.statSync(this.configPath)
      if (stat.mtimeMs <= this.lastMtimeMs) return
      const disk = readJsonSafe<Partial<SecurityPolicyDisk>>(this.configPath)
      if (!disk) return
      const cidrs = Array.isArray(disk.allowed_cidrs)
        ? disk.allowed_cidrs.map(String).filter(Boolean)
        : this.policy.allowed_cidrs
      const invalid = validateCidrList(cidrs)
      if (invalid.length > 0) {
        console.error('[Security] Hot-reload ignored invalid CIDRs:', invalid)
        this.lastMtimeMs = stat.mtimeMs
        return
      }
      this.policy = {
        enabled: Boolean(disk.enabled),
        allowed_cidrs: cidrs,
        trust_proxy_headers: Boolean(disk.trust_proxy_headers),
        trusted_proxies: Array.isArray(disk.trusted_proxies)
          ? disk.trusted_proxies.map(String)
          : this.policy.trusted_proxies,
      }
      this.lastMtimeMs = stat.mtimeMs
      console.log(
        `[Security] Hot-reloaded security.json (enabled=${this.policy.enabled}, cidrs=${this.policy.allowed_cidrs.length})`,
      )
    } catch (err) {
      console.error('[Security] Hot-reload failed, keeping previous valid policy:', err)
    }
  }

  private startWatcher(): void {
    fs.watchFile(this.configPath, { interval: 1500 }, () => {
      this.reloadFromDiskIfChanged()
    })
  }

  stopWatcher(): void {
    fs.unwatchFile(this.configPath)
  }

  resolveClientIp(req: http.IncomingMessage): string {
    const peer = normalizeIp(req.socket?.remoteAddress) ?? '127.0.0.1'
    if (this.policy.trust_proxy_headers) {
      const peerTrusted = this.policy.trusted_proxies.some((cidr) => matchCidr(peer, cidr))
      if (peerTrusted) {
        const xff = req.headers['x-forwarded-for']
        const raw = Array.isArray(xff) ? xff[0] : xff
        if (raw) {
          const first = normalizeIp(raw.split(',')[0])
          if (first) return first
        }
      }
    }
    return peer
  }

  isAllowed(req: http.IncomingMessage): { allowed: boolean; clientIp: string } {
    const clientIp = this.resolveClientIp(req)
    if (!this.policy.enabled) {
      return { allowed: true, clientIp }
    }
    const allowed = this.policy.allowed_cidrs.some((cidr) => matchCidr(clientIp, cidr))
    if (!allowed) {
      this.blockedRecent.unshift({
        ip: clientIp,
        path: req.url ?? '/',
        method: req.method ?? 'GET',
        timestamp: new Date().toISOString(),
      })
      if (this.blockedRecent.length > 50) {
        this.blockedRecent.length = 50
      }
    }
    return { allowed, clientIp }
  }

  getView(clientIp: string): SecurityPolicyView {
    return {
      enabled: this.policy.enabled,
      allowed_cidrs: [...this.policy.allowed_cidrs],
      trust_proxy_headers: this.policy.trust_proxy_headers,
      trusted_proxies: [...this.policy.trusted_proxies],
      client_ip: clientIp,
      config_path: this.configPath,
      blocked_recent: [...this.blockedRecent],
    }
  }

  isIpInList(ip: string, cidrs: string[]): boolean {
    return cidrs.some((cidr) => matchCidr(ip, cidr))
  }

  update(patch: SecurityPolicyUpdate, currentClientIp: string): SecurityPolicyView {
    const nextEnabled =
      patch.enabled !== undefined ? Boolean(patch.enabled) : this.policy.enabled
    const nextCidrs =
      patch.allowed_cidrs !== undefined
        ? patch.allowed_cidrs.map((s) => s.trim()).filter(Boolean)
        : [...this.policy.allowed_cidrs]
    const nextTrustProxy =
      patch.trust_proxy_headers !== undefined
        ? Boolean(patch.trust_proxy_headers)
        : this.policy.trust_proxy_headers
    const nextTrustedProxies =
      patch.trusted_proxies !== undefined
        ? patch.trusted_proxies.map((s) => s.trim()).filter(Boolean)
        : [...this.policy.trusted_proxies]

    const invalidCidrs = validateCidrList(nextCidrs)
    if (invalidCidrs.length > 0) {
      throw Object.assign(new Error(`非法的 IP/CIDR 格式: ${invalidCidrs.join(', ')}`), {
        status: 422,
      })
    }
    const invalidProxies = validateCidrList(nextTrustedProxies)
    if (invalidProxies.length > 0) {
      throw Object.assign(
        new Error(`非法的 trusted_proxies CIDR 格式: ${invalidProxies.join(', ')}`),
        { status: 422 },
      )
    }
    if (nextEnabled && nextCidrs.length === 0) {
      throw Object.assign(new Error('开启白名单时 allowed_cidrs 不能为空，否则将拒绝所有访问'), {
        status: 422,
      })
    }
    if (nextEnabled && !patch.force && !this.isIpInList(currentClientIp, nextCidrs)) {
      throw Object.assign(
        new Error(
          `防误锁保护：当前来源 IP (${currentClientIp}) 不在新的 allowed_cidrs 内，请先将其加入白名单后再开启`,
        ),
        { status: 422 },
      )
    }

    this.policy = {
      enabled: nextEnabled,
      allowed_cidrs: nextCidrs,
      trust_proxy_headers: nextTrustProxy,
      trusted_proxies: nextTrustedProxies,
    }
    atomicWriteJson(this.configPath, this.policy)
    this.syncMtime()
    return this.getView(currentClientIp)
  }
}
