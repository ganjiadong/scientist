/**
 * R6 · 网络策略 L2：DNS 白名单过滤（规格 §3.6 / §4.7）
 *
 * **别误会 HTTPS_PROXY**：那只是"守规矩的客户端"遵守的约定，容器里程序可以忽略它直连。
 * 真正的 L2 是让容器把 DNS 指向宿主这个过滤解析器（`--dns <bridge 网关>`）：
 * 白名单外的域名**在解析阶段就 NXDOMAIN**，连 IP 都拿不到。
 *
 * - 白名单：`server/policy/networkAllowlist.json`（按档位分区）
 * - 关闭开关：`PAPER_FACTORY_DNS_FILTER=0`（部署侧兜底，见 `.env.example`）
 * - 被拒域名会记 `policy_decisions`（kind=network），是高价值告警
 * - 诚实边界：这是"防手滑 + 提高门槛"，不是防恶意代码（容器仍可直连 IP / 自建 DNS）
 */
import dgram from 'node:dgram'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PermissionProfileName } from './profiles'

export interface NetworkAllowlist {
  /** 所有档位都可解析的基础域（上游 DNS、包索引等） */
  base: string[]
  by_profile: Record<PermissionProfileName, string[]>
}

export const NETWORK_ALLOWLIST_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'networkAllowlist.json',
)

let cachedAllowlist: NetworkAllowlist | null = null

export function loadNetworkAllowlist(file: string = NETWORK_ALLOWLIST_FILE): NetworkAllowlist {
  if (cachedAllowlist && file === NETWORK_ALLOWLIST_FILE) return cachedAllowlist
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as NetworkAllowlist
  const merged: NetworkAllowlist = {
    base: Array.isArray(raw.base) ? raw.base.map((item) => item.toLowerCase()) : [],
    by_profile: {
      read_only: (raw.by_profile?.read_only ?? []).map((item) => item.toLowerCase()),
      workspace_write: (raw.by_profile?.workspace_write ?? []).map((item) => item.toLowerCase()),
      danger_full_access: (raw.by_profile?.danger_full_access ?? []).map((item) => item.toLowerCase()),
    },
  }
  if (file === NETWORK_ALLOWLIST_FILE) cachedAllowlist = merged
  return merged
}

/** 某档位的完整白名单（base + 档位专属） */
export function allowlistForProfile(
  profile: PermissionProfileName,
  allowlist: NetworkAllowlist = loadNetworkAllowlist(),
): string[] {
  return [...allowlist.base, ...(allowlist.by_profile[profile] ?? [])]
}

/** 后缀匹配：`cdn-lfs.huggingface.co` 命中 `huggingface.co` */
export function isDomainAllowed(domain: string, allowlist: string[]): boolean {
  const clean = domain.trim().toLowerCase().replace(/\.$/, '')
  if (!clean) return false
  return allowlist.some((entry) => clean === entry || clean.endsWith(`.${entry}`))
}

// ---------------------------------------------------------------------------
// 极简 DNS 报文（只支持单问题查询 + A 记录应答，够用即可）
// ---------------------------------------------------------------------------

export interface DnsQuestion {
  id: number
  name: string
  type: number
  /** 原始 question 段（应答里原样带回） */
  raw: Buffer
}

export function parseDnsQuery(message: Buffer): DnsQuestion | null {
  if (message.length < 12) return null
  const id = message.readUInt16BE(0)
  const qdcount = message.readUInt16BE(4)
  if (qdcount < 1) return null
  const labels: string[] = []
  let offset = 12
  while (offset < message.length) {
    const length = message[offset]
    if (length === 0) {
      offset += 1
      break
    }
    if ((length & 0xc0) !== 0) return null // 不支持压缩指针（查询里不该出现）
    labels.push(message.toString('utf8', offset + 1, offset + 1 + length))
    offset += 1 + length
  }
  const type = message.length >= offset + 2 ? message.readUInt16BE(offset) : 1
  const raw = message.subarray(12, Math.min(message.length, offset + 4))
  return { id, name: labels.join('.'), type, raw: Buffer.from(raw) }
}

function buildHeader(id: number, rcode: number, answerCount: number): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(id, 0)
  // QR=1, Opcode=0, AA=0, TC=0, RD=1, RA=1, Z=0, RCODE
  header.writeUInt16BE(0x8180 | (rcode & 0x0f), 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(answerCount, 6)
  header.writeUInt16BE(0, 8)
  header.writeUInt16BE(0, 10)
  return header
}

/** 构造应答：`addresses` 为空 → NXDOMAIN（rcode=3） */
export function buildDnsResponse(question: DnsQuestion, addresses: string[]): Buffer {
  const answers = addresses.filter((ip) => /^\d{1,3}(\.\d{1,3}){3}$/.test(ip))
  const header = buildHeader(question.id, answers.length > 0 ? 0 : 3, answers.length)
  const parts: Buffer[] = [header, question.raw]
  for (const ip of answers) {
    const record = Buffer.alloc(16)
    record.writeUInt16BE(0xc00c, 0) // 指向 question 的域名
    record.writeUInt16BE(1, 2) // A
    record.writeUInt16BE(1, 4) // IN
    record.writeUInt32BE(60, 6) // TTL 60s（白名单变更能快速生效）
    record.writeUInt16BE(4, 10)
    for (const [index, octet] of ip.split('.').entries()) {
      record[12 + index] = Number(octet)
    }
    parts.push(record)
  }
  return Buffer.concat(parts)
}

export interface DnsFilterOptions {
  /** 监听端口（0 = 随机；默认 5353） */
  port?: number
  host?: string
  /** 固定白名单（给了就不用 networkAllowlist.json） */
  allowlist?: string[]
  /** 按档位取白名单（与 allowlist 二选一） */
  profile?: PermissionProfileName
  /** 上游解析（缺省转发到 upstream 里的系统 DNS） */
  upstream?: { host: string; port: number }
  /** 测试注入：直接返回 IP 列表（不真的发上游查询） */
  resolveUpstream?: (name: string) => Promise<string[]>
  /** 被拒域名的记录回调（→ policy_decisions） */
  onRejected?: (event: { domain: string; at: string }) => void
}

export interface DnsFilterStats {
  queries: number
  allowed: number
  rejected: number
  rejected_domains: string[]
}

export class DnsFilter {
  private readonly options: DnsFilterOptions
  private socket: dgram.Socket | null = null
  private readonly stats: DnsFilterStats = {
    queries: 0,
    allowed: 0,
    rejected: 0,
    rejected_domains: [],
  }
  private allowlist: string[]

  constructor(options: DnsFilterOptions = {}) {
    this.options = options
    this.allowlist =
      options.allowlist ??
      (options.profile ? allowlistForProfile(options.profile) : loadNetworkAllowlist().base)
  }

  getStats(): DnsFilterStats {
    return { ...this.stats, rejected_domains: [...this.stats.rejected_domains] }
  }

  /** 处理一条原始查询（单测直接调，不需要真的开 socket） */
  async handleQuery(message: Buffer): Promise<Buffer> {
    const question = parseDnsQuery(message)
    if (!question) {
      const header = buildHeader(0, 1, 0)
      return header
    }
    this.stats.queries += 1
    if (!isDomainAllowed(question.name, this.allowlist)) {
      this.stats.rejected += 1
      if (this.stats.rejected_domains.length < 200) this.stats.rejected_domains.push(question.name)
      try {
        this.options.onRejected?.({ domain: question.name, at: new Date().toISOString() })
      } catch {
        /* 记录失败不影响解析 */
      }
      return buildDnsResponse(question, [])
    }
    this.stats.allowed += 1
    const resolved = await this.resolveAddresses(question.name)
    return buildDnsResponse(question, resolved)
  }

  private async resolveAddresses(name: string): Promise<string[]> {
    if (this.options.resolveUpstream) {
      try {
        return await this.options.resolveUpstream(name)
      } catch {
        return []
      }
    }
    const upstream = this.options.upstream ?? { host: '127.0.0.1', port: 53 }
    return new Promise<string[]>((resolve) => {
      const probe = dgram.createSocket('udp4')
      const timer = setTimeout(() => {
        try {
          probe.close()
        } catch {
          /* ignore */
        }
        resolve([])
      }, 2000)
      timer.unref?.()
      probe.on('message', (response) => {
        clearTimeout(timer)
        try {
          probe.close()
        } catch {
          /* ignore */
        }
        resolve(extractAnswers(response))
      })
      probe.on('error', () => {
        clearTimeout(timer)
        resolve([])
      })
      const query = Buffer.alloc(12 + 1 + name.length + 4)
      query.writeUInt16BE(0x1234, 0)
      query.writeUInt16BE(0x0100, 2)
      query.writeUInt16BE(1, 4)
      let offset = 12
      for (const label of name.split('.')) {
        query[offset] = label.length
        query.write(label, offset + 1, 'utf8')
        offset += 1 + label.length
      }
      query[offset] = 0
      offset += 1
      query.writeUInt16BE(1, offset)
      query.writeUInt16BE(1, offset + 2)
      probe.send(query, upstream.port, upstream.host)
    })
  }

  async start(): Promise<{ address: string; port: number }> {
    if (this.socket) {
      const address = this.socket.address()
      return { address: address.address, port: address.port }
    }
    const socket = dgram.createSocket('udp4')
    this.socket = socket
    socket.on('message', (message, remote) => {
      void this.handleQuery(message)
        .then((response) => socket.send(response, remote.port, remote.address))
        .catch(() => undefined)
    })
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      socket.bind(this.options.port ?? 5353, this.options.host ?? '0.0.0.0', () => resolve())
    })
    const address = socket.address()
    return { address: address.address, port: address.port }
  }

  async stop(): Promise<void> {
    const socket = this.socket
    this.socket = null
    if (!socket) return
    await new Promise<void>((resolve) => socket.close(() => resolve()))
  }
}

function extractAnswers(response: Buffer): string[] {
  if (response.length < 12) return []
  const rcode = response.readUInt16BE(2) & 0x0f
  if (rcode !== 0) return []
  const ancount = response.readUInt16BE(6)
  if (ancount === 0) return []
  let offset = 12
  // 跳过 question
  while (offset < response.length && response[offset] !== 0) offset += response[offset] + 1
  offset += 5
  const out: string[] = []
  for (let index = 0; index < ancount && offset + 12 <= response.length; index += 1) {
    const type = response.readUInt16BE(offset + 2)
    const rdlength = response.readUInt16BE(offset + 10)
    const rdata = response.subarray(offset + 12, offset + 12 + rdlength)
    if (type === 1 && rdlength === 4) out.push(Array.from(rdata).join('.'))
    offset += 12 + rdlength
  }
  return out
}

/**
 * DNS 过滤**默认关闭**，必须显式置 `1|true|on|yes` 才启用。
 *
 * 为什么默认关而不是默认开：开启后容器会拿到 `--dns <bridge 网关>`（`dockerRuntime.ts`），
 * 而宿主侧的解析器目前**还没在服务启动时拉起**（见 `docs/agent-optimization/known-limits.md`）。
 * 指向一个没人监听 53 端口的地址会让容器内 DNS 整体失效（pip / HF / git 全挂）。
 * 因此这里取"失败安全"的默认值：没显式开启就保留 Docker 默认 DNS。
 */
export function dnsFilterEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env.PAPER_FACTORY_DNS_FILTER ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes'
}

export const DNS_FILTER_ENV = 'PAPER_FACTORY_DNS_FILTER'
export const DNS_FILTER_PORT_ENV = 'PAPER_FACTORY_DNS_PORT'
