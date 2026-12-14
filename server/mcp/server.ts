/**
 * Paper Factory MCP Server（零新增依赖 · JSON-RPC 2.0 over Streamable HTTP）
 *
 * 挂载点：常驻统一 LLM 网关的 `POST /mcp`（见 `server/llm/gateway.ts`）。
 * 鉴权：复用网关的 `pf_gw_<random>` Bearer Token —— 令牌本身就是「租约」（`GatewayLease`），
 * 所以 CLI **不需要**也不**不允许**传任何内部 ID；`sessionId` / `runId` / `stepId` /
 * `roleId` / 工作区与交付物路径全部由网关从租约里解析后塞进 `McpContext`。
 *
 * 这解决了 Phase 1–3 的两个老问题：
 * 1. Prompt 里写「把结构化结果写进 result.json」依赖模型守规矩（正则替换 + 事后 JSON 补救）；
 * 2. 模型拿不到平台能力（阶段上下文、共享目录拉取、阻塞上报），只能靠 Prompt 复述。
 *
 * 只实现 MCP 的**工具**子集（`initialize` / `notifications/initialized` / `ping` /
 * `tools/list` / `tools/call`）；不实现 resources / prompts / sampling / 服务器主动通知。
 */
import fs from 'node:fs'
import path from 'node:path'

import { validateRolePayloadDetailed } from '../agent/schemaValidate'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------
/** 我们支持的 MCP 协议版本（客户端请求的版本不在这里时回落到最新支持版本） */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
export const MCP_PROTOCOL_VERSION = MCP_SUPPORTED_PROTOCOL_VERSIONS[0]

export const MCP_SERVER_NAME = 'paper-factory'
export const MCP_SERVER_VERSION = '1.0.0'

/** 网关上的固定端点（容器视角由 `baseUrl(inContainer)` 决定主机名） */
export const MCP_ENDPOINT_PATH = '/mcp'

export const MCP_TOOL_NAMES = [
  'pf_submit_result',
  'pf_get_stage_context',
  'pf_share_pull',
  'pf_report_blocked',
  'pf_request_approval',
] as const
export type McpToolName = (typeof MCP_TOOL_NAMES)[number]


export function isMcpToolName(value: unknown): value is McpToolName {
  return typeof value === 'string' && (MCP_TOOL_NAMES as readonly string[]).includes(value)
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 基础类型
// ---------------------------------------------------------------------------

export const JSONRPC_PARSE_ERROR = -32700
export const JSONRPC_INVALID_REQUEST = -32600
export const JSONRPC_METHOD_NOT_FOUND = -32601
export const JSONRPC_INVALID_PARAMS = -32602
export const JSONRPC_INTERNAL_ERROR = -32603

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcSuccess {
  jsonrpc: '2.0'
  id: string | number | null
  result: unknown
}

export interface JsonRpcFailure {
  jsonrpc: '2.0'
  id: string | number | null
  error: { code: number; message: string; data?: unknown }
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure

/** HTTP 层结果：`body === null` 表示「通知，无响应体」（回 202） */
export interface McpHttpResult {
  status: number
  body: JsonRpcResponse | JsonRpcResponse[] | null
}

// ---------------------------------------------------------------------------
// 请求上下文（由网关从令牌租约解析，CLI 不可伪造）
// ---------------------------------------------------------------------------

export interface McpContext {
  /** Agent 会话 id */
  sessionId: string | null
  /** 流水线 run id（独立会话为 `standalone:<sid>`） */
  runId: string | null
  stepId: string | null
  roleId: string | null
  roleDisplayName?: string | null
  stage?: number | null
  /** 工作区根目录（**宿主**绝对路径；绝不回传给模型） */
  workspacePath: string | null
  /** 该步骤约定的交付文件（**宿主**绝对路径）；只读角色为 null */
  resultPath: string | null
  /** 该角色输出 JSON Schema（`tools/call` 校验用） */
  outputSchema?: Record<string, unknown> | null
  /** 只读角色：不落盘，只在内存里确认 */
  readOnly?: boolean
  /** 步骤使用的模型（仅回显给 `pf_get_stage_context`） */
  model?: string | null
}

/** 工具执行结果（内部表示；对外折成 MCP 的 `content` + `isError`） */
export interface McpToolOutcome {
  ok: boolean
  /** 给模型看的一行/多行文本 */
  text: string
  /** 结构化内容（`structuredContent`，新版 MCP 客户端会优先读它） */
  structured?: Record<string, unknown>
}

/**
 * 平台侧动作的宿主钩子。
 *
 * 为什么用钩子而不是把实现塞在这里：`pf_get_stage_context` / `pf_share_pull` /
 * `pf_report_blocked` 都要碰流水线状态、共享目录、事件流，那些都在 `store` / `pipelineEngine`
 * 里；MCP 层只负责**协议 + 校验 + 鉴权上下文**，业务动作由宿主注入（单测也能整体替换）。
 */
/** `pf_request_approval` 的入参（协议层容错解析后传给宿主钩子） */
export interface RequestApprovalArgs {
  kind: 'shell' | 'file'
  summary: string
  detail: string | null
  command: string | null
  path: string | null
}

export interface McpHostHooks {
  stageContext: (context: McpContext, args: { section: string }) => Promise<McpToolOutcome> | McpToolOutcome
  sharePull: (
    context: McpContext,
    args: { assetPath: string; targetSubdir: string | null },
  ) => Promise<McpToolOutcome> | McpToolOutcome
  reportBlocked: (
    context: McpContext,
    args: { reason: string; category: string | null; suggestedAction: string | null },
  ) => Promise<McpToolOutcome> | McpToolOutcome
  /**
   * Phase 6 · `pf_request_approval`：**挂起**当前 CLI 请求，等前端行内审批栏的人工结论。
   *
   * 宿主钩子负责：yolo / 已放行缓存 → 秒回；否则落库 pending + 发 `cli.approval.requested`
   * → 等用户点击 → 回 `{approved, decision, feedback?}` 唤醒 CLI。
   */
  requestApproval?: (
    context: McpContext,
    args: RequestApprovalArgs,
  ) => Promise<McpToolOutcome> | McpToolOutcome
  /** 结果已通过校验并落盘（宿主用它发事件 / 记账；抛错不影响工具返回） */
  onResultSubmitted?: (
    context: McpContext,
    payload: Record<string, unknown>,
    meta: { stored: 'result_file' | 'memory'; resultPath: string | null },
  ) => void
  log?: (message: string) => void
}

// ---------------------------------------------------------------------------
// 工具清单（`tools/list`）
// ---------------------------------------------------------------------------

export interface McpToolSpec {
  name: McpToolName
  title: string
  description: string
  inputSchema: Record<string, unknown>
}

const OBJECT_ARG = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

export const MCP_TOOL_SPECS: readonly McpToolSpec[] = [
  {
    name: 'pf_submit_result',
    title: '提交结构化结果',
    description:
      '提交本步骤的结构化结果（payload 必须符合本角色的 output schema）。' +
      '校验不通过时会返回精确的字段级错误列表，请当场修正后重新调用；通过后本步即视为已交付。' +
      '这比「把 JSON 写进 result.json」更可靠：宿主直接收到对象，不接受自由文本。',
    inputSchema: OBJECT_ARG(
      {
        payload: {
          type: 'object',
          description: '满足本角色 output schema 的结果对象（字段定义见任务包里的 JSON Schema）',
        },
      },
      ['payload'],
    ),
  },
  {
    name: 'pf_get_stage_context',
    title: '按需获取阶段上下文',
    description:
      '按需拉取当前流水线的上下文：目标（goal）、上游阶段关键产出摘要、CoE 证据要求、约束。' +
      '任务包很长的场合，用它替代一次性塞满首轮 Prompt。',
    inputSchema: OBJECT_ARG({
      section: {
        type: 'string',
        enum: ['all', 'goal', 'upstream', 'coe', 'constraints'],
        description: '要哪一段；缺省 all',
      },
    }),
  },
  {
    name: 'pf_share_pull',
    title: '从共享目录拉取资产',
    description:
      '把只读共享目录 `/share` 下的权重 / 数据集 / 基线文件受控复制到当前工作区' +
      '（默认目标子目录为 `shared/`）。这是唯一被允许的跨项目读取方式，拉取会被记入事件时间线。',
    inputSchema: OBJECT_ARG(
      {
        asset_path: {
          type: 'string',
          description: '共享目录内的相对路径（例如 `models/bert-base-uncased`）',
        },
        target_subdir: {
          type: 'string',
          description: '工作区内的目标子目录（相对路径；缺省 `shared`）',
        },
      },
      ['asset_path'],
    ),
  },
  {
    name: 'pf_report_blocked',
    title: '登记阻塞',
    description:
      '显式登记阻塞原因，让平台在界面上提示人工介入（而不是让模型自己编一个"已完成"）。' +
      '登记后本步会被标记为 blocked，等待用户补充信息 / 修环境 / 换模型。',
    inputSchema: OBJECT_ARG(
      {
        reason: { type: 'string', description: '阻塞原因（具体到卡在哪一步、缺什么）' },
        category: {
          type: 'string',
          enum: ['missing_input', 'environment', 'upstream_error', 'policy', 'unknown'],
          description: '分类；缺省 unknown',
        },
        suggested_action: {
          type: 'string',
          description: '建议人工怎么做（补数据 / 装依赖 / 换端点 …）',
        },
      },
      ['reason'],
    ),
  },
  {
    name: 'pf_request_approval',
    title: '请求人工审批（挂起等待放行）',
    description:
      '在人工审批档位下，发起一次高危操作前用它征求放行：宿主会**挂起这次工具调用**，' +
      '把请求推到界面的行内审批栏，等用户点 `[Y] 允许一次` / `[A] 本会话放行` / `[N] 拒绝并反馈` 后' +
      '把结论回给你（`approved` / `decision` / `feedback`）。yolo 档位（默认）会秒回放行，不会打断。' +
      '被拒绝时请改用别的方案，不要重复提交同一操作。',
    inputSchema: OBJECT_ARG(
      {
        kind: {
          type: 'string',
          enum: ['shell', 'file'],
          description: '操作类型：shell（命令）/ file（写文件）',
        },
        summary: { type: 'string', description: '一句话说明要做什么（会显示在审批栏上）' },
        detail: { type: 'string', description: '补充说明：为什么需要这一步、影响范围' },
        command: { type: 'string', description: 'kind=shell 时的完整命令' },
        path: { type: 'string', description: 'kind=file 时的目标路径（相对工作区）' },
      },
      ['kind', 'summary'],
    ),
  },
]

// ---------------------------------------------------------------------------
// 参数读取小工具（MCP 客户端传什么形状都可能，一律容错）
// ---------------------------------------------------------------------------

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// `pf_submit_result`
// ---------------------------------------------------------------------------

/** 原子写文件（同目录临时文件 + rename，避免 CLI 读到半个 JSON） */
export function writeJsonAtomically(target: string, value: unknown): void {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(temp, target)
}

export interface SubmitResultArgs {
  payload: Record<string, unknown>
}

/**
 * 校验 + 落盘。校验失败返回**字段级** error list（`issues: [{path, message}]`），
 * 让模型在同一回合内自己改正，而不是等宿主事后补救。
 */
export function submitRoleResult(
  context: McpContext,
  args: SubmitResultArgs,
  hooks: Partial<McpHostHooks> = {},
): McpToolOutcome {
  const validation = validateRolePayloadDetailed(args.payload, context.outputSchema ?? null)
  if (!validation.ok) {
    const issues = validation.issues
    return {
      ok: false,
      text:
        'pf_submit_result 未通过 schema 校验，请修正后重新调用：\n' +
        (issues.length > 0
          ? issues.map((issue) => `- ${issue.path}: ${issue.message}`).join('\n')
          : `- ${validation.issuesText ?? 'payload 未通过 schema 校验'}`),
      structured: { validated: false, issues },
    }
  }

  const stored: 'result_file' | 'memory' = context.readOnly || !context.resultPath ? 'memory' : 'result_file'
  if (stored === 'result_file' && context.resultPath) {
    try {
      writeJsonAtomically(context.resultPath, args.payload)
    } catch (err) {
      return {
        ok: false,
        text: `pf_submit_result 写交付文件失败：${(err as Error)?.message ?? String(err)}`,
        structured: { validated: true, stored: 'error' },
      }
    }
  }
  try {
    hooks.onResultSubmitted?.(context, args.payload, {
      stored,
      resultPath: stored === 'result_file' ? context.resultPath : null,
    })
  } catch (err) {
    hooks.log?.(`[mcp] onResultSubmitted 钩子抛错（已忽略）：${(err as Error)?.message ?? String(err)}`)
  }

  return {
    ok: true,
    text:
      stored === 'result_file'
        ? 'pf_submit_result 已接受：payload 通过 schema 校验并写入交付文件。本步结构化结果已交付。'
        : 'pf_submit_result 已接受：payload 通过 schema 校验（只读角色，结果仅存于会话内存，未写入工作区）。',
    structured: { ok: true, validated: true, stored },
  }
}

// ---------------------------------------------------------------------------
// `tools/call` 分发
// ---------------------------------------------------------------------------

export interface McpCallToolResult {
  content: Array<{ type: 'text'; text: string }>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

function toCallToolResult(outcome: McpToolOutcome): McpCallToolResult {
  return {
    content: [{ type: 'text', text: outcome.text }],
    ...(outcome.structured ? { structuredContent: outcome.structured } : {}),
    ...(outcome.ok ? {} : { isError: true }),
  }
}

export async function callMcpTool(
  name: string,
  rawArgs: Record<string, unknown>,
  context: McpContext,
  hooks: Partial<McpHostHooks> = {},
): Promise<McpToolOutcome> {
  switch (name) {
    case 'pf_submit_result': {
      const payload = asRecord(rawArgs.payload)
      if (!payload) {
        return {
          ok: false,
          text: 'pf_submit_result 需要一个对象参数 `payload`（当前缺失或不是 JSON 对象）。',
          structured: { validated: false, issues: [{ path: 'payload', message: '期望一个 JSON 对象' }] },
        }
      }
      return submitRoleResult(context, { payload }, hooks)
    }
    case 'pf_get_stage_context': {
      const section = asString(rawArgs.section) || 'all'
      if (!['all', 'goal', 'upstream', 'coe', 'constraints'].includes(section)) {
        return {
          ok: false,
          text: `pf_get_stage_context 的 section 只能是 all / goal / upstream / coe / constraints（收到 ${section}）。`,
        }
      }
      if (!hooks.stageContext) return { ok: false, text: 'pf_get_stage_context 在当前部署里不可用（宿主未接线）。' }
      return await hooks.stageContext(context, { section })
    }
    case 'pf_share_pull': {
      const assetPath = asString(rawArgs.asset_path)
      if (!assetPath) {
        return { ok: false, text: 'pf_share_pull 需要参数 `asset_path`（共享目录内的相对路径）。' }
      }
      const targetSubdir = asString(rawArgs.target_subdir) || null
      if (!hooks.sharePull) return { ok: false, text: 'pf_share_pull 在当前部署里不可用（宿主未接线）。' }
      return await hooks.sharePull(context, { assetPath, targetSubdir })
    }
    case 'pf_report_blocked': {
      const reason = asString(rawArgs.reason)
      if (!reason) return { ok: false, text: 'pf_report_blocked 需要参数 `reason`（说明卡在哪里、缺什么）。' }
      const category = asString(rawArgs.category) || null
      const suggestedAction = asString(rawArgs.suggested_action) || null
      if (!hooks.reportBlocked) {
        return { ok: false, text: 'pf_report_blocked 在当前部署里不可用（宿主未接线）。' }
      }
      return await hooks.reportBlocked(context, { reason, category, suggestedAction })
    }
    case 'pf_request_approval': {
      const summary = asString(rawArgs.summary)
      if (!summary) {
        return { ok: false, text: 'pf_request_approval 需要参数 `summary`（一句话说明要做什么、为什么）。' }
      }
      const command = asString(rawArgs.command) || null
      const targetPath = asString(rawArgs.path) || null
      const kindRaw = asString(rawArgs.kind).toLowerCase()
      const kind: 'shell' | 'file' = kindRaw === 'file' || (!kindRaw && Boolean(targetPath)) ? 'file' : 'shell'
      const detail = asString(rawArgs.detail) || null
      if (!hooks.requestApproval) {
        return { ok: false, text: 'pf_request_approval 在当前部署里不可用（宿主未接线）。' }
      }
      return await hooks.requestApproval(context, { kind, summary, detail, command, path: targetPath })
    }
    default:
      return { ok: false, text: `未知工具：${name}` }
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC 分发
// ---------------------------------------------------------------------------

export interface McpHandleOptions {
  context: McpContext
  hooks?: Partial<McpHostHooks>
}

function rpcOk(id: string | number | null, result: unknown): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }
}

/** 通知（无 `id`）→ `null`；请求 → 响应对象 */
export async function handleJsonRpcRequest(
  request: JsonRpcRequest,
  options: McpHandleOptions,
): Promise<JsonRpcResponse | null> {
  const id = request.id ?? null
  const isNotification = request.id === undefined
  const hooks = (options.hooks ?? {}) as McpHostHooks
  const params = request.params ?? {}

  const reply = (result: unknown): JsonRpcResponse | null => (isNotification ? null : rpcOk(id, result))

  switch (request.method) {
    case 'initialize': {
      const requested = asString(params.protocolVersion)
      const protocolVersion = (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : MCP_PROTOCOL_VERSION
      return reply({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
        instructions:
          'Paper Factory 平台工具：用 pf_submit_result 交付结构化结果（比写 result.json 更可靠）；' +
          '需要上下文时用 pf_get_stage_context，需要共享资产时用 pf_share_pull，' +
          '卡住时用 pf_report_blocked 登记（不要编造结果）。' +
          '人工审批档位下，高危操作前先调 pf_request_approval（会挂起等用户点击，别自己猜结论）；' +
          '被拒绝就换方案，不要重复提交同一操作。',
      })
    }
    case 'notifications/initialized':
    case 'initialized':
      return null
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({
        tools: MCP_TOOL_SPECS.map((tool) => ({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      })
    case 'tools/call': {
      const name = asString(params.name)
      if (!name) return rpcError(id, JSONRPC_INVALID_PARAMS, 'tools/call 缺少参数 name')
      if (!isMcpToolName(name)) {
        return rpcError(id, JSONRPC_INVALID_PARAMS, `未知工具：${name}（可用：${MCP_TOOL_NAMES.join(' / ')}）`)
      }
      const args = asRecord(params.arguments) ?? {}
      try {
        const outcome = await callMcpTool(name, args, options.context, hooks)
        return reply(toCallToolResult(outcome))
      } catch (err) {
        hooks.log?.(`[mcp] 工具 ${name} 抛错：${(err as Error)?.message ?? String(err)}`)
        return reply(toCallToolResult({ ok: false, text: `工具 ${name} 执行异常：${(err as Error)?.message ?? String(err)}` }))
      }
    }
    default:
      return isNotification ? null : rpcError(id, JSONRPC_METHOD_NOT_FOUND, `不支持的方法：${request.method}`)
  }
}

/**
 * HTTP 入口：网关把 `POST /mcp` 的原始 body 交给这里。
 *
 * - 解析失败 → `400` + JSON-RPC `-32700`；
 * - 通知（无 `id`）→ `202` 空 body（Streamable HTTP 语义）；
 * - 批量（数组）→ 逐个处理后合并（只回非通知的响应）。
 */
export async function handleMcpHttpBody(rawBody: string, options: McpHandleOptions): Promise<McpHttpResult> {
  const text = String(rawBody ?? '').trim()
  if (!text) {
    return { status: 400, body: rpcError(null, JSONRPC_PARSE_ERROR, '空请求体：MCP 需要 JSON-RPC 2.0 消息') }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { status: 400, body: rpcError(null, JSONRPC_PARSE_ERROR, '请求体不是合法 JSON') }
  }

  const batch = Array.isArray(parsed) ? parsed : [parsed]
  const responses: JsonRpcResponse[] = []
  for (const item of batch) {
    const request = asRecord(item)
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      responses.push(rpcError(null, JSONRPC_INVALID_REQUEST, '不是合法的 JSON-RPC 2.0 请求'))
      continue
    }
    const response = await handleJsonRpcRequest(request as unknown as JsonRpcRequest, options)
    if (response) responses.push(response)
  }

  if (responses.length === 0) return { status: 202, body: null }
  const body = Array.isArray(parsed) ? responses : responses[0]!
  return { status: 200, body }
}
