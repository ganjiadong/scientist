/**
 * 内置轻量 **OpenAI Chat Completions → Anthropic Messages** 协议桥接。
 *
 * 背景：实验室本地模型（vLLM / SGLang / LM Studio / 局域网 OpenAI 兼容网关）大多只暴露
 * `/v1/chat/completions`，而 Claude Code CLI 只会请求 Anthropic 的 `/v1/messages`。
 * 这个桥接让「任意 OpenAI 兼容端点」无痛驱动 Claude Code：每个步骤独占一个随机端口 +
 * 一次性随机 Bearer Token，步骤结束（`finally`）立即关闭释放端口。
 *
 * 实现约束：
 * - 零新增 npm 依赖：只用 `node:http` / `node:https`；
 * - 上游 `api_key` 与桥接 token 都**不进日志**（调用方用 `redactSecret`/`scrubSecrets` 收口）；
 * - 只做协议转换，不做任何缓存 / 持久化。
 */
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import type { AddressInfo } from 'node:net'

// ---------------------------------------------------------------------------
// 类型（只覆盖 Claude Code 实际会用到的子集）
// ---------------------------------------------------------------------------

export interface AnthropicTextBlock {
  type: 'text'
  text: string
}
export interface AnthropicToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}
export interface AnthropicToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content?: unknown
  is_error?: boolean
}
export interface AnthropicImageBlock {
  type: 'image'
  source?: unknown
}
export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicImageBlock
  | { type: string; [key: string]: unknown }

export interface AnthropicMessagesBody {
  model?: string
  system?: string | Array<{ type: string; text?: string }>
  messages?: Array<{ role: string; content: string | AnthropicContentBlock[] }>
  tools?: Array<{ name: string; description?: string; input_schema?: Record<string, unknown> }>
  max_tokens?: number
  temperature?: number
  stream?: boolean
  stop_sequences?: string[]
}

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
  tool_call_id?: string
}

export interface OpenAiChatRequest {
  model: string
  messages: OpenAiChatMessage[]
  max_tokens?: number
  temperature?: number
  stop?: string[]
  stream?: boolean
  tools?: Array<{
    type: 'function'
    function: { name: string; description?: string; parameters: Record<string, unknown> }
  }>
  tool_choice?: 'auto' | 'none'
  [key: string]: unknown
}

export interface OpenAiUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export interface OpenAiChatResponse {
  id?: string
  model?: string
  choices?: Array<{
    index?: number
    finish_reason?: string | null
    message?: {
      role?: string
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    delta?: {
      role?: string
      content?: string | null
      reasoning_content?: string | null
      tool_calls?: Array<{
        index?: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
  }>
  usage?: OpenAiUsage
}

// ---------------------------------------------------------------------------
// 请求转换：Anthropic → OpenAI
// ---------------------------------------------------------------------------

function systemToText(system: AnthropicMessagesBody['system']): string {
  if (!system) return ''
  if (typeof system === 'string') return system
  return system
    .map((block) => (typeof block?.text === 'string' ? block.text : ''))
    .filter((text) => text.length > 0)
    .join('\n')
}

function blockText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
          return String((item as { text: string }).text)
        }
        return ''
      })
      .filter((text) => text.length > 0)
      .join('\n')
  }
  if (content && typeof content === 'object' && typeof (content as { text?: unknown }).text === 'string') {
    return String((content as { text: string }).text)
  }
  return ''
}

/** Anthropic `messages` → OpenAI `messages`（含 `tool_use` / `tool_result` 双向映射） */
export function anthropicMessagesToOpenAi(body: AnthropicMessagesBody): OpenAiChatMessage[] {
  const out: OpenAiChatMessage[] = []
  const system = systemToText(body.system).trim()
  if (system) out.push({ role: 'system', content: system })

  for (const message of body.messages ?? []) {
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const content = message.content
    if (typeof content === 'string') {
      out.push({ role, content })
      continue
    }
    const blocks = Array.isArray(content) ? content : []
    const texts: string[] = []
    const toolCalls: NonNullable<OpenAiChatMessage['tool_calls']> = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text') {
        const text = String((block as AnthropicTextBlock).text ?? '')
        if (text.trim()) texts.push(text)
        continue
      }
      if (block.type === 'tool_use') {
        const toolUse = block as AnthropicToolUseBlock
        toolCalls.push({
          id: String(toolUse.id ?? `call_${toolCalls.length}`),
          type: 'function',
          function: {
            name: String(toolUse.name ?? 'tool'),
            arguments: JSON.stringify(toolUse.input ?? {}),
          },
        })
        continue
      }
      if (block.type === 'tool_result') {
        const toolResult = block as AnthropicToolResultBlock
        // OpenAI 的 tool 消息必须紧跟在 assistant.tool_calls 之后
        out.push({
          role: 'tool',
          tool_call_id: String(toolResult.tool_use_id ?? ''),
          content: blockText(toolResult.content) || (toolResult.is_error ? '[tool_error]' : ''),
        })
        continue
      }
      if (block.type === 'image') {
        texts.push('[image omitted by paper-factory bridge]')
        continue
      }
    }
    if (role === 'assistant') {
      const assistant: OpenAiChatMessage = { role: 'assistant', content: texts.join('\n') }
      if (toolCalls.length > 0) assistant.tool_calls = toolCalls
      // tool_result 已经作为独立 tool 消息 push 了；这里只补 assistant 本身
      if (assistant.content || assistant.tool_calls) out.push(assistant)
      continue
    }
    // user：先推文本（如果有），tool_result 消息已经按块顺序 push
    if (texts.join('\n').trim()) out.push({ role: 'user', content: texts.join('\n') })
  }
  return out
}

/** Anthropic 请求体 → OpenAI Chat Completions 请求体 */
export function anthropicRequestToOpenAi(
  body: AnthropicMessagesBody,
  fallbackModel: string,
  extraParams: Record<string, unknown> = {},
): OpenAiChatRequest {
  const request: OpenAiChatRequest = {
    model: String(body.model ?? '').trim() || fallbackModel,
    messages: anthropicMessagesToOpenAi(body),
    stream: body.stream === true,
  }
  if (typeof body.max_tokens === 'number' && body.max_tokens > 0) request.max_tokens = body.max_tokens
  if (typeof body.temperature === 'number') request.temperature = body.temperature
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    request.stop = body.stop_sequences.map((item) => String(item))
  }
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    request.tools = body.tools.map((tool) => ({
      type: 'function' as const,
      function: {
        name: String(tool.name ?? 'tool'),
        ...(tool.description ? { description: String(tool.description) } : {}),
        parameters: (tool.input_schema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
      },
    }))
    request.tool_choice = 'auto'
  }
  // 上游端点的额外参数（如 vLLM 的 top_k / repetition_penalty）放最后，避免被覆盖
  for (const [key, value] of Object.entries(extraParams ?? {})) {
    if (key && request[key] === undefined) request[key] = value
  }
  return request
}

// ---------------------------------------------------------------------------
// 响应转换：OpenAI → Anthropic
// ---------------------------------------------------------------------------

const ANTHROPIC_STOP_REASON: Record<string, string> = {
  stop: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  function_call: 'tool_use',
  content_filter: 'end_turn',
}

export function mapStopReason(finishReason: string | null | undefined): string {
  const key = String(finishReason ?? '').toLowerCase()
  return ANTHROPIC_STOP_REASON[key] ?? 'end_turn'
}

function parseArguments(raw: string | undefined): Record<string, unknown> {
  const text = String(raw ?? '').trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* 上游可能返回不完整 JSON：按原文包一层，避免整条响应报错 */
  }
  return { raw: text }
}

let bridgeMessageSeq = 0

function nextMessageId(): string {
  bridgeMessageSeq += 1
  return `msg_pf_${Date.now().toString(36)}_${bridgeMessageSeq}`
}

export interface AnthropicMessageResponse {
  id: string
  type: 'message'
  role: 'assistant'
  model: string
  content: Array<AnthropicTextBlock | AnthropicToolUseBlock>
  stop_reason: string
  stop_sequence: string | null
  usage: { input_tokens: number; output_tokens: number }
}

/** OpenAI 非流式响应 → Anthropic Messages 响应 */
export function openAiResponseToAnthropic(
  response: OpenAiChatResponse,
  fallbackModel: string,
): AnthropicMessageResponse {
  const choice = response.choices?.[0]
  const message = choice?.message ?? {}
  const content: Array<AnthropicTextBlock | AnthropicToolUseBlock> = []
  const text = String(message.content ?? '').trim()
  if (text) content.push({ type: 'text', text: String(message.content) })
  for (const [index, call] of (message.tool_calls ?? []).entries()) {
    content.push({
      type: 'tool_use',
      id: String(call.id ?? `toolu_pf_${index}`),
      name: String(call.function?.name ?? 'tool'),
      input: parseArguments(call.function?.arguments),
    })
  }
  if (content.length === 0) content.push({ type: 'text', text: '' })
  const usage = response.usage ?? {}
  return {
    id: String(response.id ?? '').trim() || nextMessageId(),
    type: 'message',
    role: 'assistant',
    model: String(response.model ?? '').trim() || fallbackModel,
    content,
    stop_reason: mapStopReason(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: Number(usage.prompt_tokens ?? 0) || 0,
      output_tokens: Number(usage.completion_tokens ?? 0) || 0,
    },
  }
}

// ---------------------------------------------------------------------------
// SSE 翻译：OpenAI 流式 chunk → Anthropic SSE 事件
// ---------------------------------------------------------------------------

export interface AnthropicSseEvent {
  event: string
  data: Record<string, unknown>
}

interface OpenBlockState {
  index: number
  kind: 'text' | 'tool'
  toolIndex?: number
}

/**
 * 有状态翻译器：把 OpenAI 的 `chat.completion.chunk` 逐个喂进来，
 * 产出 Anthropic Messages 的 SSE 事件序列（`message_start` … `message_stop`）。
 */
export class AnthropicSseTranslator {
  private readonly model: string
  private started = false
  private finished = false
  private nextIndex = 0
  private open: OpenBlockState | null = null
  private readonly toolBlockIndex = new Map<number, number>()
  private readonly toolId = new Map<number, string>()
  private outputTokens = 0
  private stopReason = 'end_turn'
  private readonly messageId = nextMessageId()

  constructor(model: string) {
    this.model = model
  }

  private event(name: string, data: Record<string, unknown>): AnthropicSseEvent {
    return { event: name, data: { type: name, ...data } }
  }

  private ensureStart(promptTokens: number): AnthropicSseEvent[] {
    if (this.started) return []
    this.started = true
    return [
      this.event('message_start', {
        message: {
          id: this.messageId,
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: promptTokens, output_tokens: 0 },
        },
      }),
    ]
  }

  private closeOpenBlock(): AnthropicSseEvent[] {
    if (!this.open) return []
    const events = [this.event('content_block_stop', { index: this.open.index })]
    this.open = null
    return events
  }

  /** 消费一个 OpenAI 流式 chunk，返回对应的 Anthropic 事件 */
  push(chunk: OpenAiChatResponse): AnthropicSseEvent[] {
    if (this.finished) return []
    const events: AnthropicSseEvent[] = []
    const choice = chunk.choices?.[0]
    const promptTokens = Number(chunk.usage?.prompt_tokens ?? 0) || 0
    events.push(...this.ensureStart(promptTokens))
    if (chunk.usage?.completion_tokens) {
      this.outputTokens = Number(chunk.usage.completion_tokens) || this.outputTokens
    }

    const delta = choice?.delta ?? {}
    const textDelta = typeof delta.content === 'string' ? delta.content : ''
    if (textDelta.length > 0) {
      if (!this.open || this.open.kind !== 'text') {
        events.push(...this.closeOpenBlock())
        this.open = { index: this.nextIndex, kind: 'text' }
        this.nextIndex += 1
        events.push(
          this.event('content_block_start', {
            index: this.open.index,
            content_block: { type: 'text', text: '' },
          }),
        )
      }
      events.push(
        this.event('content_block_delta', {
          index: this.open.index,
          delta: { type: 'text_delta', text: textDelta },
        }),
      )
    }

    for (const call of delta.tool_calls ?? []) {
      const toolIndex = Number(call.index ?? 0)
      const name = String(call.function?.name ?? '').trim()
      const argsChunk = String(call.function?.arguments ?? '')
      let blockIndex = this.toolBlockIndex.get(toolIndex)
      if (blockIndex === undefined) {
        events.push(...this.closeOpenBlock())
        blockIndex = this.nextIndex
        this.nextIndex += 1
        this.toolBlockIndex.set(toolIndex, blockIndex)
        const id = String(call.id ?? '').trim() || `toolu_pf_${toolIndex}`
        this.toolId.set(toolIndex, id)
        this.open = { index: blockIndex, kind: 'tool', toolIndex }
        events.push(
          this.event('content_block_start', {
            index: blockIndex,
            content_block: { type: 'tool_use', id, name: name || 'tool', input: {} },
          }),
        )
        if (name && argsChunk.length === 0) {
          // 名称可能在后续分片里补齐；Anthropic 要求开始时就给名字，这里已是最好努力
        }
      }
      if (this.open?.kind === 'tool' && this.open.toolIndex !== toolIndex) {
        events.push(...this.closeOpenBlock())
        this.open = { index: blockIndex, kind: 'tool', toolIndex }
        events.push(
          this.event('content_block_start', {
            index: blockIndex,
            content_block: {
              type: 'tool_use',
              id: this.toolId.get(toolIndex) ?? `toolu_pf_${toolIndex}`,
              name: name || 'tool',
              input: {},
            },
          }),
        )
      }
      if (argsChunk.length > 0) {
        events.push(
          this.event('content_block_delta', {
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: argsChunk },
          }),
        )
      }
    }

    if (choice?.finish_reason) {
      this.stopReason = mapStopReason(choice.finish_reason)
    }
    return events
  }

  /** 上游流结束：关闭最后一个块，发 message_delta + message_stop */
  finish(): AnthropicSseEvent[] {
    if (this.finished) return []
    const events: AnthropicSseEvent[] = []
    events.push(...this.ensureStart(0))
    events.push(...this.closeOpenBlock())
    this.finished = true
    events.push(
      this.event('message_delta', {
        delta: { stop_reason: this.stopReason, stop_sequence: null },
        usage: { output_tokens: this.outputTokens },
      }),
    )
    events.push(this.event('message_stop', {}))
    return events
  }
}

/** 把事件序列序列化成 Anthropic SSE 文本 */
export function formatSse(events: AnthropicSseEvent[]): string {
  return events
    .map((item) => `event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`)
    .join('')
}

// ---------------------------------------------------------------------------
// 桥接服务器
// ---------------------------------------------------------------------------

export interface AnthropicBridgeOptions {
  /** 上游 OpenAI 兼容 base_url（如 `http://127.0.0.1:8000/v1`） */
  baseUrl: string
  /** 上游 api_key（为空时用占位值，本地端点一般不看） */
  apiKey: string
  /** 兜底模型名（Anthropic 请求体里的 model 优先） */
  model: string
  /** 监听地址：`host_workspace` → 127.0.0.1；`in_container` → 0.0.0.0 */
  host?: string
  /** 透传给上游的额外参数 */
  extraParams?: Record<string, unknown>
  /** 上游请求超时（毫秒） */
  timeoutMs?: number
  /** 覆盖随机 token（测试用） */
  token?: string
}

export interface AnthropicBridgeHandle {
  port: number
  /** CLI 用的 base URL（Anthropic SDK 会自己拼 `/v1/messages`） */
  url: string
  token: string
  close: () => Promise<void>
  stats: () => { requests: number; rejected: number }
}

/** 上游 URL：`base_url` 已带 `/v1` 时只补 `/chat/completions`，否则补 `/v1/chat/completions` */
export function joinOpenAiChatPath(baseUrl: string): string {
  const raw = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!raw) return '/v1/chat/completions'
  return /\/v\d+$/.test(raw) ? `${raw}/chat/completions` : `${raw}/v1/chat/completions`
}

function randomToken(): string {
  return crypto.randomBytes(24).toString('hex')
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

function sendAnthropicError(res: http.ServerResponse, status: number, type: string, message: string): void {
  sendJson(res, status, { type: 'error', error: { type, message } })
}

function authorized(req: http.IncomingMessage, token: string): boolean {
  const header = String(req.headers['authorization'] ?? '')
  if (header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim() === token
  }
  const apiKey = String(req.headers['x-api-key'] ?? '').trim()
  return apiKey.length > 0 && apiKey === token
}

/** 按需启动一个只服务本次步骤的桥接（随机端口 + 一次性 token） */
export async function startAnthropicBridge(options: AnthropicBridgeOptions): Promise<AnthropicBridgeHandle> {
  const upstreamPath = joinOpenAiChatPath(options.baseUrl)
  const token = String(options.token ?? '').trim() || randomToken()
  const stats = { requests: 0, rejected: 0 }

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const url = String(req.url ?? '')
        if (req.method !== 'POST' || !url.startsWith('/v1/messages')) {
          sendAnthropicError(res, 404, 'not_found_error', `bridge: 不支持 ${req.method} ${url}`)
          return
        }
        if (!authorized(req, token)) {
          stats.rejected += 1
          sendAnthropicError(res, 401, 'authentication_error', 'bridge: invalid bearer token')
          return
        }
        stats.requests += 1
        const raw = await readBody(req)
        let body: AnthropicMessagesBody
        try {
          body = JSON.parse(raw) as AnthropicMessagesBody
        } catch {
          sendAnthropicError(res, 400, 'invalid_request_error', 'bridge: request body is not valid JSON')
          return
        }
        const openAiRequest = anthropicRequestToOpenAi(body, options.model, options.extraParams ?? {})
        const wantsStream = openAiRequest.stream === true
        const target = new URL(upstreamPath)
        const transport = target.protocol === 'https:' ? https : http
        const payload = JSON.stringify(openAiRequest)
        const upstreamReq = transport.request(
          {
            protocol: target.protocol,
            hostname: target.hostname,
            port: target.port || (target.protocol === 'https:' ? 443 : 80),
            path: target.pathname + target.search,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
              authorization: `Bearer ${String(options.apiKey ?? '').trim() || 'local-no-key'}`,
              ...(wantsStream ? { accept: 'text/event-stream' } : {}),
            },
          },
          (upstreamRes) => {
            const status = upstreamRes.statusCode ?? 502
            if (status >= 400) {
              const chunks: Buffer[] = []
              upstreamRes.on('data', (chunk: Buffer) => chunks.push(chunk))
              upstreamRes.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8').slice(0, 2000)
                sendAnthropicError(
                  res,
                  502,
                  'api_error',
                  `bridge: upstream ${status}: ${text || upstreamRes.statusMessage || ''}`,
                )
              })
              return
            }

            if (!wantsStream) {
              const chunks: Buffer[] = []
              upstreamRes.on('data', (chunk: Buffer) => chunks.push(chunk))
              upstreamRes.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8')
                let parsed: OpenAiChatResponse
                try {
                  parsed = JSON.parse(text) as OpenAiChatResponse
                } catch {
                  sendAnthropicError(res, 502, 'api_error', 'bridge: upstream returned non-JSON body')
                  return
                }
                sendJson(res, 200, openAiResponseToAnthropic(parsed, options.model))
              })
              return
            }

            // 流式：把 OpenAI SSE 逐块翻成 Anthropic SSE
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
              connection: 'keep-alive',
            })
            const translator = new AnthropicSseTranslator(options.model)
            let buffer = ''
            const flush = (events: AnthropicSseEvent[]) => {
              if (events.length > 0) res.write(formatSse(events))
            }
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
                  flush(translator.push(JSON.parse(data) as OpenAiChatResponse))
                } catch {
                  /* 跳过无法解析的分片 */
                }
              }
            })
            upstreamRes.on('end', () => {
              flush(translator.finish())
              res.end()
            })
            upstreamRes.on('error', () => {
              flush(translator.finish())
              res.end()
            })
          },
        )
        const timeoutMs = options.timeoutMs ?? 600_000
        upstreamReq.setTimeout(timeoutMs, () => {
          upstreamReq.destroy(new Error('bridge: upstream timeout'))
        })
        upstreamReq.on('error', (err) => {
          if (!res.headersSent) {
            sendAnthropicError(res, 502, 'api_error', `bridge: upstream error: ${err.message}`)
          } else {
            res.end()
          }
        })
        upstreamReq.write(payload)
        upstreamReq.end()
      } catch (err) {
        if (!res.headersSent) {
          sendAnthropicError(res, 500, 'api_error', `bridge: ${(err as Error)?.message ?? String(err)}`)
        } else {
          res.end()
        }
      }
    })()
  })

  const host = options.host ?? '127.0.0.1'
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo | string | null
  const port = typeof address === 'object' && address ? address.port : 0

  return {
    port,
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`,
    token,
    stats: () => ({ ...stats }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
