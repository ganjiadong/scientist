/**
 * 平台级常驻「统一本地 LLM 网关」（Unified LLM Gateway）
 *
 * 解决三件事：
 * 1. **容器零密钥暴露**：容器内 / CLI 子进程只拿到一次性 `pf_gw_<random>` 令牌，
 *    真实上游 `api_key` 永远留在宿主进程内（`docker exec -e` 里再也看不到明文 key）；
 * 2. **全协议转发**：同时提供 OpenAI 兼容入口（`/v1/chat/completions`、`/v1/responses`、`/v1/models`）
 *    与 Anthropic 入口（`/v1/messages`）。上游是 OpenAI 兼容而调用方说 Anthropic 时，
 *    复用 `anthropicBridge.ts` 里的纯函数做协议转换（不重写转换逻辑）；
 * 3. **单一真相计量**：从上游响应（含 SSE 流尾部 usage chunk）精确统计
 *    `input_tokens / output_tokens / cached_input_tokens / requests_count / latency_ms`，
 *    按 token 聚合；配置了 `maxTokensBudget` 时超限直接 `429`，实现跨所有 CLI 的统一预算熔断。
 *
 * 实现约束：
 * - 零新增 npm 依赖：只用 `node:http` / `node:https`；
 * - 日志 / 错误消息里**绝不出现**真实上游 key（统一走 `scrubSecrets`）；
 * - 单例：`ensureLlmGateway()` 懒启动（服务启动时也可显式 `startLlmGateway()`）。
 */
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { LlmCallConfig } from './types'
import {
  AnthropicSseTranslator,
  anthropicRequestToOpenAi,
  formatSse,
  joinOpenAiChatPath,
  openAiResponseToAnthropic,
  type AnthropicMessagesBody,
  type AnthropicSseEvent,
  type OpenAiChatResponse,
} from '../agent/runners/anthropicBridge'
import { handleMcpHttpBody, MCP_PROTOCOL_VERSION, type McpContext, type McpHostHooks } from '../mcp/server'
import { isMcpEnabled } from '../agent/runners/mcpConfig'

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 单个令牌（= 一次 step / turn）的网关计量 */
export interface GatewayUsage {
  input_tokens: number
  output_tokens: number
  cached_input_tokens: number
  /** 该令牌产生的上游请求数（一次 CLI turn 可能打多轮） */
  requests_count: number
  /** 上游请求累计耗时（毫秒） */
  latency_ms: number
}

export function emptyGatewayUsage(): GatewayUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cached_input_tokens: 0,
    requests_count: 0,
    latency_ms: 0,
  }
}

/** 签发令牌时登记的「这次是谁在用」 */
export interface GatewayLease {
  sessionId?: string | null
  runId?: string | null
  stepId?: string | null
  /** 真实上游端点（**只存在网关内存里**，不下发给 CLI） */
  profile: LlmCallConfig
  /** 该令牌允许消耗的 token 上限（input+output）；缺省不限 */
  maxTokensBudget?: number | null
  // -------------------------------------------------------------------------
  // Phase 4 · MCP（`POST /mcp`）用的步骤上下文
  //
  // CLI 调 MCP 工具时**不传**任何内部 ID：`pf_submit_result` 该写哪个 result.json、
  // 用哪个角色的 schema 校验、是不是只读角色，全部从这里取 —— 令牌即身份，
  // 模型既伪造不了别人的上下文，也看不到宿主的其它路径。
  // -------------------------------------------------------------------------
  roleId?: string | null
  roleDisplayName?: string | null
  stage?: number | null
  /** 工作区根目录（**宿主**绝对路径） */
  workspacePath?: string | null
  /** 该步骤的 `result.json` 宿主绝对路径；只读角色为 null（不落盘） */
  resultPath?: string | null
  /** 该角色输出 JSON Schema（`pf_submit_result` 校验用） */
  outputSchema?: Record<string, unknown> | null
  /** 只读角色：结果只在内存确认，不写工作区 */
  readOnly?: boolean
  model?: string | null
}

export interface GatewayUsageEvent {
  token: string
  lease: Pick<GatewayLease, 'sessionId' | 'runId' | 'stepId'>
  /** 累计用量 */
  usage: GatewayUsage
  /** 本次增量 */
  delta: GatewayUsage
}

export interface GatewayTokenHandle {
  /** `pf_gw_<random>`：给 CLI 当 api_key / ANTHROPIC_AUTH_TOKEN 用 */
  token: string
  /** 当前累计计量（快照） */
  usage: () => GatewayUsage
  /** 吊销（幂等）：之后的请求一律 401 */
  revoke: () => void
  /** 是否已吊销 */
  revoked: () => boolean
  /**
   * Phase 5：CLI 通过 `POST /mcp` 的 `pf_submit_result` 提交、且**已过 schema 校验**的 payload。
   *
   * 只读角色不许写工作区，所以这是它们唯一的交付通道：Runner 收尾时优先采信它
   * （`finalizeCliStep` 的最高优先档），再退回 `result.json` / stdout JSON / 纠错。
   * 未提交时返回 `null`。
   */
  submittedResult: () => Record<string, unknown> | null
}

/** 网关最近事件（环形缓冲，最多 30 条；不含令牌 / 密钥 / 请求体） */
export interface LlmGatewayStatsEvent {
  at: string
  kind: 'llm' | 'mcp'
  /** 模型名或 MCP 工具名（多个工具时逗号连接） */
  target: string
  status: number
  latency_ms: number
  session_id?: string | null
}

export interface LlmGatewayLlmStats {
  total_requests: number
  success_requests: number
  error_requests: number
  rate_limited_429: number
  total_input_tokens: number
  total_output_tokens: number
}

export interface LlmGatewayMcpStats {
  total_calls: number
  error_calls: number
  /** 5 个平台工具各自的调用次数 */
  by_tool: Record<string, number>
}

export interface LlmGatewayStats {
  running: boolean
  host: string
  port: number
  started_at: string
  uptime_ms: number
  /** 当前有效（未吊销）会话令牌的**数量**（不含令牌内容） */
  active_tokens: number
  llm: LlmGatewayLlmStats
  mcp: LlmGatewayMcpStats
  recent_events: LlmGatewayStatsEvent[]
}

/** 最近事件环上限 */
export const GATEWAY_RECENT_EVENTS_MAX = 30

/** 从 MCP 原始请求体里提取 `tools/call` 的工具名（响应体里没有 name） */
export function collectMcpToolCalls(rawBody: string): string[] {
  try {
    const parsed: unknown = JSON.parse(String(rawBody ?? '').trim() || '{}')
    const batch = Array.isArray(parsed) ? parsed : [parsed]
    const names: string[] = []
    for (const item of batch) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      if (record['method'] !== 'tools/call') continue
      const params = record['params']
      const name =
        params && typeof params === 'object' ? String((params as Record<string, unknown>)['name'] ?? '').trim() : ''
      if (name) names.push(name)
    }
    return names
  } catch {
    return []
  }
}

/** MCP 响应里是否有工具级错误 / JSON-RPC 错误 */
export function mcpResponseHadError(body: unknown): boolean {
  const items = Array.isArray(body) ? body : body ? [body] : []
  return items.some((item) => {
    if (!item || typeof item !== 'object') return false
    const record = item as Record<string, unknown>
    if (record['error']) return true
    const result = record['result']
    return Boolean(result && typeof result === 'object' && (result as Record<string, unknown>)['isError'])
  })
}

export interface LlmGatewayOptions {
  /** 监听端口；`0`（默认）= 随机可用端口，或由 `PAPER_FACTORY_GATEWAY_PORT` 指定 */
  port?: number
  /** 监听地址；默认 `PAPER_FACTORY_GATEWAY_HOST` 或 `0.0.0.0`（容器要能访问） */
  host?: string
  /** 每次上游调用结束后的计量回调（宿主把这些数字写进 usage / 预算） */
  onUsage?: (event: GatewayUsageEvent) => void
  /**
   * Phase 4 · MCP 宿主钩子（`POST /mcp` 的 `pf_get_stage_context` / `pf_share_pull` /
   * `pf_report_blocked` 落到平台侧的动作；不接线时这三个工具返回「不可用」而
   * `pf_submit_result` 照常工作）。
   */
  mcp?: Partial<McpHostHooks>
  log?: (message: string) => void
}

export interface LlmGateway {
  readonly port: number
  readonly host: string
  /** CLI 视角的 base url（`in_container` → `host.docker.internal`） */
  baseUrl: (inContainer?: boolean) => string
  issueSessionToken: (lease: GatewayLease) => GatewayTokenHandle
  getUsage: (token: string) => GatewayUsage | null
  /** 该令牌的上游请求数（诊断用） */
  stats: () => { tokens: number; requests: number; rejected: number }
  /**
   * Phase 7 · 只读运行指标（计数 + 最近事件环）。
   *
   * **安全约束**：只返回数量与名称，**绝不**包含任何 `pf_gw_*` 令牌原文、上游 `api_key`
   * 或完整请求体 —— 这个结构会原样透出到 `GET /api/v1/system/cli-runtime`。
   */
  getStats: () => LlmGatewayStats
  close: () => Promise<void>
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const TOKEN_PREFIX = 'pf_gw_'

export function isGatewayToken(value: unknown): boolean {
  return typeof value === 'string' && value.trim().startsWith(TOKEN_PREFIX)
}

function randomToken(): string {
  return `${TOKEN_PREFIX}${crypto.randomBytes(18).toString('hex')}`
}

function bearerOf(req: http.IncomingMessage): string {
  const header = String(req.headers['authorization'] ?? '')
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim()
  const apiKey = req.headers['x-api-key']
  return String(apiKey ?? '').trim()
}

/**
 * 租约 → MCP 上下文。
 *
 * CLI 侧**没有**也不该有内部 ID：`pf_submit_result` 写哪个 `result.json`、
 * 用哪个 schema 校验、能不能落盘，全看签令牌时登记的这份上下文。
 */
export function mcpContextOf(lease: GatewayLease): McpContext {
  return {
    sessionId: lease.sessionId ?? null,
    runId: lease.runId ?? null,
    stepId: lease.stepId ?? null,
    roleId: lease.roleId ?? null,
    roleDisplayName: lease.roleDisplayName ?? null,
    stage: lease.stage ?? null,
    workspacePath: lease.workspacePath ?? null,
    resultPath: lease.resultPath ?? null,
    outputSchema: lease.outputSchema ?? null,
    readOnly: lease.readOnly === true,
    model: lease.model ?? lease.profile?.model ?? null,
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

interface GatewayErrorBody {
  error: { type: string; message: string; code?: string }
}

function sendError(
  res: http.ServerResponse,
  status: number,
  type: string,
  message: string,
  code?: string,
): void {
  const body: GatewayErrorBody = { error: { type, message, ...(code ? { code } : {}) } }
  sendJson(res, status, body)
}

/** 上游端点是否是 Anthropic 原生 Messages（`provider` 含 anthropic） */
export function isAnthropicUpstream(profile: Pick<LlmCallConfig, 'provider'>): boolean {
  return String(profile.provider ?? '')
    .trim()
    .toLowerCase()
    .includes('anthropic')
}

/** 上游 URL：按路径拼到 `base_url` 上（`base_url` 已带 `/v1` 时不再重复） */
export function upstreamUrlFor(baseUrl: string, path: string): string {
  const raw = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  const cleanPath = String(path ?? '').trim()
  if (!raw) return cleanPath || '/'
  return /\/v\d+$/.test(raw) ? `${raw}${cleanPath.replace(/^\/v\d+/, '')}` : `${raw}${cleanPath}`
}

// ---------------------------------------------------------------------------
// 计量扫描器（OpenAI JSON / OpenAI SSE / Anthropic JSON / Anthropic SSE）
// ---------------------------------------------------------------------------

interface MutableUsage {
  input_tokens: number
  output_tokens: number
  cached_input_tokens: number
}

function takeCached(source: Record<string, unknown> | null | undefined): number {
  if (!source || typeof source !== 'object') return 0
  const details = source.prompt_tokens_details as Record<string, unknown> | undefined
  const cached =
    (details?.cached_tokens as number | undefined) ??
    (source.cache_read_input_tokens as number | undefined) ??
    (source.cached_tokens as number | undefined)
  return Number(cached ?? 0) || 0
}

/** OpenAI 响应（含流式 chunk）里的 usage → 累加器 */
export function observeOpenAiUsage(target: MutableUsage, body: unknown): void {
  if (!body || typeof body !== 'object') return
  const usage = (body as { usage?: Record<string, unknown> | null }).usage
  if (!usage || typeof usage !== 'object') return
  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0
  const output = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0
  const cached = takeCached(usage)
  // 流式 chunk 的 usage 通常是「最终值」而不是增量 → 用 max 合并，避免多块重复累加
  target.input_tokens = Math.max(target.input_tokens, input)
  target.output_tokens = Math.max(target.output_tokens, output)
  target.cached_input_tokens = Math.max(target.cached_input_tokens, cached)
}

/** Anthropic 响应（`message_start` / `message_delta` / 非流式）里的 usage → 累加器 */
export function observeAnthropicUsage(target: MutableUsage, body: unknown): void {
  if (!body || typeof body !== 'object') return
  const outer = body as Record<string, unknown>
  const candidates: Array<Record<string, unknown>> = []
  const direct = outer.usage
  if (direct && typeof direct === 'object') candidates.push(direct as Record<string, unknown>)
  const message = outer.message as Record<string, unknown> | undefined
  if (message && typeof message.usage === 'object' && message.usage) {
    candidates.push(message.usage as Record<string, unknown>)
  }
  for (const usage of candidates) {
    const input = Number(usage.input_tokens ?? 0) || 0
    const output = Number(usage.output_tokens ?? 0) || 0
    const cached = takeCached(usage)
    target.input_tokens = Math.max(target.input_tokens, input)
    target.output_tokens = Math.max(target.output_tokens, output)
    target.cached_input_tokens = Math.max(target.cached_input_tokens, cached)
  }
}

/** 从一个 SSE 文本块里抽出所有 `data:` JSON（跳过 `[DONE]`） */
function sseDataObjects(chunk: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const rawLine of chunk.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try {
      const parsed = JSON.parse(data) as unknown
      if (parsed && typeof parsed === 'object') out.push(parsed as Record<string, unknown>)
    } catch {
      /* 跳过无法解析的分片 */
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 网关实现
// ---------------------------------------------------------------------------

interface TokenEntry {
  token: string
  lease: GatewayLease
  usage: GatewayUsage
  revoked: boolean
  /** Phase 5：`pf_submit_result` 校验通过的 payload（只读角色唯一交付通道） */
  submittedResult: Record<string, unknown> | null
}
export async function startLlmGateway(options: LlmGatewayOptions = {}): Promise<LlmGateway> {
  const entries = new Map<string, TokenEntry>()
  const log = options.log ?? (() => undefined)
  const stats = { tokens: 0, requests: 0, rejected: 0 }
  const startedAtMs = Date.now()
  /** Phase 7 · 只读运行指标（计数只有数字 + 名称，绝不含令牌 / 密钥 / 请求体） */
  const llmStats: LlmGatewayLlmStats = {
    total_requests: 0,
    success_requests: 0,
    error_requests: 0,
    rate_limited_429: 0,
    total_input_tokens: 0,
    total_output_tokens: 0,
  }
  const mcpStats: LlmGatewayMcpStats = { total_calls: 0, error_calls: 0, by_tool: {} }
  const recentEvents: LlmGatewayStatsEvent[] = []
  const pushGatewayEvent = (event: LlmGatewayStatsEvent): void => {
    recentEvents.push(event)
    if (recentEvents.length > GATEWAY_RECENT_EVENTS_MAX) {
      recentEvents.splice(0, recentEvents.length - GATEWAY_RECENT_EVENTS_MAX)
    }
  }

  const usageOf = (entry: TokenEntry): GatewayUsage => ({ ...entry.usage })

  const record = (entry: TokenEntry, delta: MutableUsage, latencyMs: number): void => {
    const before = { ...entry.usage }
    entry.usage.input_tokens += delta.input_tokens
    entry.usage.output_tokens += delta.output_tokens
    entry.usage.cached_input_tokens += delta.cached_input_tokens
    entry.usage.requests_count += 1
    entry.usage.latency_ms += Math.max(0, Math.round(latencyMs))
    try {
      options.onUsage?.({
        token: entry.token,
        lease: {
          sessionId: entry.lease.sessionId ?? null,
          runId: entry.lease.runId ?? null,
          stepId: entry.lease.stepId ?? null,
        },
        usage: usageOf(entry),
        delta: {
          input_tokens: entry.usage.input_tokens - before.input_tokens,
          output_tokens: entry.usage.output_tokens - before.output_tokens,
          cached_input_tokens: entry.usage.cached_input_tokens - before.cached_input_tokens,
          requests_count: 1,
          latency_ms: entry.usage.latency_ms - before.latency_ms,
        },
      })
    } catch {
      /* 计量回调抛错不影响转发 */
    }
  }

  /**
   * Phase 7 · LLM 请求收口：计量 + 指标 + 最近事件。
   *
   * 只记「模型名 + HTTP 状态 + 耗时」，**不记**请求体 / 响应体 / 令牌（那些会进
   * `GET /api/v1/system/cli-runtime`，绝不能带出去）。
   */
  const finishLlm = (
    entry: TokenEntry,
    model: string,
    status: number,
    startedAt: number,
    delta: MutableUsage,
  ): void => {
    const latencyMs = Math.max(0, Date.now() - startedAt)
    record(entry, delta, latencyMs)
    llmStats.total_input_tokens += delta.input_tokens
    llmStats.total_output_tokens += delta.output_tokens
    if (status >= 400) llmStats.error_requests += 1
    else llmStats.success_requests += 1
    pushGatewayEvent({
      at: new Date().toISOString(),
      kind: 'llm',
      target: model || 'unknown',
      status,
      latency_ms: latencyMs,
      session_id: entry.lease.sessionId ?? null,
    })
  }

  const overBudget = (entry: TokenEntry): boolean => {
    const budget = Number(entry.lease.maxTokensBudget ?? 0)
    if (!Number.isFinite(budget) || budget <= 0) return false
    return entry.usage.input_tokens + entry.usage.output_tokens >= budget
  }

  /** 上游请求（返回 promise，流式则由调用方接管响应流） */
  const openUpstream = (
    url: string,
    payload: string,
    entry: TokenEntry,
    wantsStream: boolean,
  ): Promise<http.IncomingMessage> =>
    new Promise((resolve, reject) => {
      let target: URL
      try {
        target = new URL(url)
      } catch {
        reject(new Error(`上游 base_url 非法：${url}`))
        return
      }
      const transport = target.protocol === 'https:' ? https : http
      const apiKey = String(entry.lease.profile.api_key ?? '').trim() || 'local-no-key'
      const request = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: target.pathname + target.search,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            authorization: `Bearer ${apiKey}`,
            ...(wantsStream ? { accept: 'text/event-stream' } : {}),
          },
        },
        (res) => resolve(res),
      )
      const timeoutMs = Number(entry.lease.profile.timeout_sec ?? 0) * 1000 || 600_000
      request.setTimeout(timeoutMs, () => {
        request.destroy(new Error('网关：上游请求超时'))
      })
      request.on('error', reject)
      request.write(payload)
      request.end()
    })

  const collect = (res: http.IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      res.on('error', reject)
    })

  const resolveEntry = (req: http.IncomingMessage): TokenEntry | null => {
    const token = bearerOf(req)
    if (!token) return null
    const entry = entries.get(token)
    if (!entry || entry.revoked) return null
    return entry
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const startedAt = Date.now()
      try {
        const url = String(req.url ?? '')
        const path = url.split('?')[0] ?? ''
        const entry = resolveEntry(req)
        if (!entry) {
          stats.rejected += 1
          sendError(res, 401, 'authentication_error', '网关：缺少或无效的会话令牌（pf_gw_…）', 'invalid_token')
          return
        }
        if (overBudget(entry)) {
          // Phase 8 · 429 也走统一口径（`total_requests === success_requests + error_requests`）
          // 并且进事件环 —— 否则前端时间线上看不到「预算在哪里被打爆」。
          // 只记模型名 / 状态 / 耗时 / 会话 id，令牌与密钥一律不出网关。
          const overBudgetLatencyMs = Math.max(0, Date.now() - startedAt)
          llmStats.total_requests += 1
          llmStats.error_requests += 1
          llmStats.rate_limited_429 += 1
          pushGatewayEvent({
            at: new Date().toISOString(),
            kind: 'llm',
            target: entry.lease.profile.model || 'unknown',
            status: 429,
            latency_ms: overBudgetLatencyMs,
            session_id: entry.lease.sessionId ?? null,
          })
          sendError(
            res,
            429,
            'budget_exceeded',
            `网关：该步骤的 token 预算已用尽（${entry.usage.input_tokens + entry.usage.output_tokens}/${entry.lease.maxTokensBudget}）`,
            'budget_exceeded',
          )
          return
        }


        // -------------------------------------------------------------------
        // Phase 4 · MCP（Streamable HTTP）：`POST /mcp`
        //
        // 同一个 `pf_gw_` 令牌既是 LLM 凭证也是 MCP 凭证 —— 令牌即身份，
        // 上下文（role / 交付物路径 / schema / 只读标记）全部从租约解析。
        // -------------------------------------------------------------------
        if (path === '/mcp') {
          if (!isMcpEnabled()) {
            sendError(res, 404, 'not_found_error', '网关：MCP 已被 PAPER_FACTORY_MCP_ENABLED 关闭')
            return
          }
          if (req.method !== 'POST') {
            sendError(res, 405, 'invalid_request_error', '网关：MCP 端点只接受 POST')
            return
          }
          const rawMcp = await readBody(req)
          const hostMcpHooks = options.mcp ?? {}
          const mcpResult = await handleMcpHttpBody(rawMcp, {
            context: mcpContextOf(entry.lease),
            hooks: {
              ...hostMcpHooks,
              log,
              // Phase 5 闭环：`pf_submit_result` 校验通过后把 payload 记到**本令牌的租约**上。
              // 只读角色不许写工作区，Runner 收尾时会用 `token.submittedResult()` 取走它，
              // 所以这里必须记在 entry 上而不是只转发给宿主钩子。
              onResultSubmitted: (context, payload, meta) => {
                entry.submittedResult = payload
                log(
                  `[gateway] MCP 结果已登记（step=${context.stepId ?? '-'} stored=${meta.stored}）`,
                )
                try {
                  hostMcpHooks.onResultSubmitted?.(context, payload, meta)
                } catch (err) {
                  log(`[gateway] onResultSubmitted 宿主钩子抛错（已忽略）：${(err as Error)?.message ?? String(err)}`)
                }
              },
            },
          })
          // Phase 7 · 只读指标：工具名只能从**原始请求体**里取（响应体里没有 name）
          const mcpToolNames = collectMcpToolCalls(rawMcp)
          mcpStats.total_calls += mcpToolNames.length
          for (const toolName of mcpToolNames) {
            mcpStats.by_tool[toolName] = (mcpStats.by_tool[toolName] ?? 0) + 1
          }
          const mcpFailed = mcpResponseHadError(mcpResult.body)
          if (mcpFailed) mcpStats.error_calls += 1
          pushGatewayEvent({
            at: new Date().toISOString(),
            kind: 'mcp',
            target: mcpToolNames.length > 0 ? mcpToolNames.join(',') : 'protocol',
            status: mcpResult.status,
            latency_ms: Math.max(0, Date.now() - startedAt),
            session_id: entry.lease.sessionId ?? null,
          })
          res.setHeader('mcp-protocol-version', MCP_PROTOCOL_VERSION)
          if (mcpResult.body === null) {
            res.writeHead(202, { 'content-length': 0 })
            res.end()
            return
          }
          sendJson(res, mcpResult.status, mcpResult.body)
          return
        }
        if (req.method === 'GET' && path === '/v1/models') {
          const profile = entry.lease.profile
          const upstream = upstreamUrlFor(profile.base_url, '/v1/models')
          const upstreamRes = await openUpstreamCompat(upstream, '', entry, false, 'GET')
          const text = await collect(upstreamRes)
          const status = upstreamRes.statusCode ?? 502
          if (status >= 400) {
            // 上游不支持 /models：给一个只含当前模型的兜底列表（CLI 只需要知道模型存在）
            sendJson(res, 200, {
              object: 'list',
              data: [{ id: profile.model, object: 'model', created: 0, owned_by: 'paper-factory' }],
            })
            return
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(text)
          return
        }

        if (req.method !== 'POST') {
          sendError(res, 404, 'not_found_error', `网关：不支持 ${req.method} ${path}`)
          return
        }

        const raw = await readBody(req)
        let body: Record<string, unknown>
        try {
          body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {}
        } catch {
          sendError(res, 400, 'invalid_request_error', '网关：请求体不是合法 JSON')
          return
        }

        const profile = entry.lease.profile
        stats.requests += 1
        llmStats.total_requests += 1
        const delta: MutableUsage = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 }

        if (path === '/v1/messages') {
          await handleAnthropicMessages({ req, res, entry, body: body as AnthropicMessagesBody, profile, delta, startedAt })
          finishLlm(entry, profile.model, res.statusCode ?? 0, startedAt, delta)
          return
        }

        if (path === '/v1/chat/completions' || path === '/v1/responses' || path === '/v1/completions') {
          await handleOpenAiPassThrough({ res, entry, body, path, delta, startedAt })
          finishLlm(entry, profile.model, res.statusCode ?? 0, startedAt, delta)
          return
        }

        sendError(res, 404, 'not_found_error', `网关：未知路径 ${path}`)
      } catch (err) {
        if (!res.headersSent) {
          sendError(res, 500, 'api_error', `网关：${(err as Error)?.message ?? String(err)}`)
        } else {
          res.end()
        }
      }
    })()
  })

  /** GET / 空 body 的上游请求（只给 `/v1/models` 用） */
  async function openUpstreamCompat(
    url: string,
    payload: string,
    entry: TokenEntry,
    wantsStream: boolean,
    method: 'GET' | 'POST',
  ): Promise<http.IncomingMessage> {
    let target: URL
    try {
      target = new URL(url)
    } catch {
      throw new Error(`上游 base_url 非法：${url}`)
    }
    const transport = target.protocol === 'https:' ? https : http
    return await new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: target.pathname + target.search,
          method,
          headers: {
            authorization: `Bearer ${String(entry.lease.profile.api_key ?? '').trim() || 'local-no-key'}`,
            ...(method === 'POST'
              ? {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        (res) => resolve(res),
      )
      request.setTimeout(15_000, () => request.destroy(new Error('网关：上游请求超时')))
      request.on('error', reject)
      if (method === 'POST') request.write(payload)
      request.end()
    })
  }

  /** OpenAI 直通（`/v1/chat/completions`、`/v1/responses`） */
  async function handleOpenAiPassThrough(args: {
    res: http.ServerResponse
    entry: TokenEntry
    body: Record<string, unknown>
    path: string
    delta: MutableUsage
    startedAt: number
  }): Promise<void> {
    const { res, entry, body, path, delta } = args
    const profile = entry.lease.profile
    if (isAnthropicUpstream(profile)) {
      sendError(
        res,
        502,
        'api_error',
        '网关：当前上游是 Anthropic Messages 端点，请改用 /v1/messages（OpenAI 入口需要 OpenAI 兼容上游）',
        'protocol_mismatch',
      )
      return
    }
    const payload: Record<string, unknown> = { ...body }
    if (typeof payload.model !== 'string' || !String(payload.model).trim()) {
      payload.model = profile.model
    }
    // 上游端点级 extra_params（vLLM 的 top_k / repetition_penalty 等）只在调用方没给时补
    for (const [key, value] of Object.entries(profile.extra_params ?? {})) {
      if (key && payload[key] === undefined) payload[key] = value
    }
    const wantsStream = payload.stream === true
    if (wantsStream && payload.stream_options === undefined) {
      // OpenAI / vLLM / Ollama / SGLang 都支持；拿不到 usage 时下游会退回 CLI 估算
      payload.stream_options = { include_usage: true }
    }

    const url = upstreamUrlFor(profile.base_url, path)
    let upstreamRes: http.IncomingMessage
    try {
      upstreamRes = await openUpstream(url, JSON.stringify(payload), entry, wantsStream)
    } catch (err) {
      sendError(res, 502, 'api_error', `网关：上游不可达（${(err as Error)?.message ?? String(err)}）`)
      return
    }
    const status = upstreamRes.statusCode ?? 502

    if (!wantsStream) {
      const text = await collect(upstreamRes)
      if (status >= 400) {
        sendError(res, 502, 'api_error', `网关：上游 ${status}：${text.slice(0, 500)}`)
        return
      }
      try {
        observeOpenAiUsage(delta, JSON.parse(text) as unknown)
      } catch {
        /* 上游返回非 JSON：原样转发 */
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(text)
      return
    }

    if (status >= 400) {
      const text = await collect(upstreamRes)
      sendError(res, 502, 'api_error', `网关：上游 ${status}：${text.slice(0, 500)}`)
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    upstreamRes.setEncoding('utf8')
    await new Promise<void>((resolve) => {
      upstreamRes.on('data', (chunk: string) => {
        for (const item of sseDataObjects(chunk)) observeOpenAiUsage(delta, item)
        res.write(chunk)
      })
      upstreamRes.on('end', () => {
        res.end()
        resolve()
      })
      upstreamRes.on('error', () => {
        res.end()
        resolve()
      })
    })
  }

  /** Anthropic 入口（上游 Anthropic 直通 / 上游 OpenAI 走桥接转换） */
  async function handleAnthropicMessages(args: {
    req: http.IncomingMessage
    res: http.ServerResponse
    entry: TokenEntry
    body: AnthropicMessagesBody
    profile: LlmCallConfig
    delta: MutableUsage
    startedAt: number
  }): Promise<void> {
    const { res, entry, body, profile, delta } = args

    if (isAnthropicUpstream(profile)) {
      // 原生 Anthropic 端点：**直通**（只换 base_url / api_key）
      const url = upstreamUrlFor(profile.base_url, '/v1/messages')
      const payload = { ...body, ...(body.model ? {} : { model: profile.model }) }
      let upstreamRes: http.IncomingMessage
      try {
        upstreamRes = await openUpstream(url, JSON.stringify(payload), entry, body.stream === true)
      } catch (err) {
        sendError(res, 502, 'api_error', `网关：上游不可达（${(err as Error)?.message ?? String(err)}）`)
        return
      }
      const status = upstreamRes.statusCode ?? 502
      if (status >= 400) {
        const text = await collect(upstreamRes)
        sendError(res, 502, 'api_error', `网关：上游 ${status}：${text.slice(0, 500)}`)
        return
      }
      if (body.stream !== true) {
        const text = await collect(upstreamRes)
        try {
          observeAnthropicUsage(delta, JSON.parse(text) as unknown)
        } catch {
          /* ignore */
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(text)
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      upstreamRes.setEncoding('utf8')
      await new Promise<void>((resolve) => {
        upstreamRes.on('data', (chunk: string) => {
          for (const item of sseDataObjects(chunk)) observeAnthropicUsage(delta, item)
          res.write(chunk)
        })
        upstreamRes.on('end', () => {
          res.end()
          resolve()
        })
        upstreamRes.on('error', () => {
          res.end()
          resolve()
        })
      })
      return
    }

    // 上游是 OpenAI 兼容：复用 anthropicBridge 的转换纯函数做协议桥接
    const openAiRequest = anthropicRequestToOpenAi(body, profile.model, profile.extra_params ?? {})
    if (openAiRequest.stream === true && openAiRequest.stream_options === undefined) {
      ;(openAiRequest as Record<string, unknown>).stream_options = { include_usage: true }
    }
    const url = joinOpenAiChatPath(profile.base_url)
    let upstreamRes: http.IncomingMessage
    try {
      upstreamRes = await openUpstream(url, JSON.stringify(openAiRequest), entry, openAiRequest.stream === true)
    } catch (err) {
      sendError(res, 502, 'api_error', `网关：上游不可达（${(err as Error)?.message ?? String(err)}）`)
      return
    }
    const status = upstreamRes.statusCode ?? 502
    if (status >= 400) {
      const text = await collect(upstreamRes)
      sendError(res, 502, 'api_error', `网关：上游 ${status}：${text.slice(0, 500)}`)
      return
    }

    if (openAiRequest.stream !== true) {
      const text = await collect(upstreamRes)
      let parsed: OpenAiChatResponse
      try {
        parsed = JSON.parse(text) as OpenAiChatResponse
      } catch {
        sendError(res, 502, 'api_error', '网关：上游返回非 JSON 响应体')
        return
      }
      observeOpenAiUsage(delta, parsed)
      sendJson(res, 200, openAiResponseToAnthropic(parsed, profile.model))
      return
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })
    const translator = new AnthropicSseTranslator(profile.model)
    const flush = (events: AnthropicSseEvent[]) => {
      if (events.length > 0) res.write(formatSse(events))
    }
    let buffer = ''
    upstreamRes.setEncoding('utf8')
    upstreamRes.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (!data || data === '[DONE]') continue
        try {
          const item = JSON.parse(data) as OpenAiChatResponse
          observeOpenAiUsage(delta, item)
          flush(translator.push(item))
        } catch {
          /* 跳过无法解析的分片 */
        }
      }
    })
    await new Promise<void>((resolve) => {
      upstreamRes.on('end', () => {
        flush(translator.finish())
        res.end()
        resolve()
      })
      upstreamRes.on('error', () => {
        flush(translator.finish())
        res.end()
        resolve()
      })
    })
  }

  const requestedPort = Number(options.port ?? process.env.PAPER_FACTORY_GATEWAY_PORT ?? 0) || 0
  const host = String(options.host ?? process.env.PAPER_FACTORY_GATEWAY_HOST ?? '0.0.0.0').trim() || '0.0.0.0'
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo | string | null
  const port = typeof address === 'object' && address ? address.port : requestedPort

  const gateway: LlmGateway = {
    port,
    host,
    baseUrl: (inContainer = false) =>
      inContainer ? `http://host.docker.internal:${port}` : `http://127.0.0.1:${port}`,
    issueSessionToken: (lease: GatewayLease): GatewayTokenHandle => {
      const token = randomToken()
      const entry: TokenEntry = {
        token,
        lease,
        usage: emptyGatewayUsage(),
        revoked: false,
        submittedResult: null,
      }
      entries.set(token, entry)
      stats.tokens += 1
      log(`[gateway] 签发会话令牌（session=${lease.sessionId ?? '-'} step=${lease.stepId ?? '-'}）`)
      return {
        token,
        usage: () => usageOf(entry),
        revoke: () => {
          entry.revoked = true
          entries.delete(token)
        },
        revoked: () => entry.revoked,
        submittedResult: () => entry.submittedResult,
      }
    },
    getUsage: (token: string) => {
      const entry = entries.get(token)
      return entry ? usageOf(entry) : null
    },
    stats: () => ({ ...stats }),
    getStats: (): LlmGatewayStats => {
      const active = [...entries.values()].filter((item) => !item.revoked).length
      return {
        running: true,
        host,
        port,
        started_at: new Date(startedAtMs).toISOString(),
        uptime_ms: Math.max(0, Date.now() - startedAtMs),
        // 只回数量：令牌原文 / 上游密钥一律不出网关
        active_tokens: active,
        llm: { ...llmStats },
        mcp: { ...mcpStats, by_tool: { ...mcpStats.by_tool } },
        recent_events: recentEvents.map((item) => ({ ...item })),
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const entry of entries.values()) entry.revoked = true
        entries.clear()
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
  return gateway
}

// ---------------------------------------------------------------------------
// 单例（服务级常驻）
// ---------------------------------------------------------------------------

let activeGateway: LlmGateway | null = null
let starting: Promise<LlmGateway> | null = null

/** 当前生效的网关（未启动 = null；Runner 据此决定是否走网关） */
export function getActiveGateway(): LlmGateway | null {
  return activeGateway
}

/** 显式设置 / 清空单例（测试用；传 `null` = 未接线） */
export function setActiveGateway(gateway: LlmGateway | null): void {
  activeGateway = gateway
}

/**
 * 懒启动单例网关：并发调用共享同一个启动 promise。
 * 端口由 `PAPER_FACTORY_GATEWAY_PORT`（默认 `0` = 随机）决定。
 */
export async function ensureLlmGateway(
  options: LlmGatewayOptions = {},
): Promise<LlmGateway> {
  if (activeGateway) return activeGateway
  if (!starting) {
    starting = startLlmGateway(options).then(
      (gateway) => {
        activeGateway = gateway
        starting = null
        return gateway
      },
      (err) => {
        starting = null
        throw err
      },
    )
  }
  return starting
}

/** 关闭并清空单例（服务退出 / 测试收尾） */
export async function shutdownLlmGateway(): Promise<void> {
  const gateway = activeGateway
  activeGateway = null
  starting = null
  if (!gateway) return
  try {
    await gateway.close()
  } catch {
    /* 关闭失败不影响退出 */
  }
}
