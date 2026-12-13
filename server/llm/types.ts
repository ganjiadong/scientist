/**
 * R1 · LLM 客户端底座：共享类型契约（README §4.4 命名，只增不改）
 */

/** 极简 JSON Schema 表示（R1 只覆盖结构化输出所需的子集） */
export type JsonSchema = Record<string, unknown>

export interface LlmUsage {
  input_tokens: number
  output_tokens: number
  cached_input_tokens: number
  reasoning_tokens?: number
  /** Anthropic 专有：cache_creation_input_tokens */
  cache_creation_input_tokens?: number
}

export interface ToolCallRequest {
  id: string
  name: string
  arguments: Record<string, unknown>
  /** 仅当 arguments 不是合法 JSON 时填充，便于 R2 诊断 */
  arguments_error?: string
}

export interface ToolSpec {
  name: string
  description: string
  parameters: JsonSchema
  parallelSafe?: boolean
}

export interface LlmResult {
  text: string
  tool_calls: ToolCallRequest[]
  usage: LlmUsage
  finish_reason: string
  model: string
  /** finish_reason === 'length' 时必须为 true（D03 放大器） */
  truncated: boolean
  /** provider 未返回 usage 时为 false（日志标注 usage=unknown） */
  usage_known: boolean
}

export interface LlmCallConfig {
  provider: string
  base_url: string
  api_key: string
  model: string
  http_proxy?: string
  timeout_sec: number
  extra_params?: Record<string, unknown>
  /**
   * 端点级输出上限（`LlmProfile.max_tokens`；`null` = 未设置）。
   * 真正发给服务端前还要按窗口收敛：见 `agent/agentLoop.ts` 的 `clampOutputTokens`。
   */
  max_tokens?: number | null
  /** 端点故障转移候选（默认不启用，见 PAPER_FACTORY_LLM_FALLBACK） */
  fallbacks?: LlmCallConfig[]
}

export interface ChatMessageInput {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type LlmErrorKind = 'retryable' | 'terminal' | 'aborted' | 'budget'

export interface LlmError extends Error {
  kind: LlmErrorKind
  status?: number
  retryable: boolean
  retry_after_ms?: number
  provider_message?: string
  request_id?: string
  /** 底层错误码（网络错误 / LOCAL_TIMEOUT / STREAM_INTERRUPTED ...） */
  code?: string
}

export type LlmLogLevel = 'info' | 'warn' | 'error'

export interface LlmCallOptions {
  signal?: AbortSignal
  tools?: ToolSpec[]
  toolChoice?: 'auto' | 'required' | { name: string }
  responseSchema?: JsonSchema
  responseSchemaName?: string
  temperature?: number
  maxTokens?: number
  onToken?: (chunk: string) => void
  /** 重试/降级/usage 日志出口（默认 console） */
  onLog?: (level: LlmLogLevel, message: string) => void
  /** 端点故障转移时回调（pipelineEngine 用它推 recordModelSwitch） */
  onModelSwitch?: (info: { from: LlmCallConfig; to: LlmCallConfig; reason: string }) => void
  /** 覆盖流式开关，默认 onToken 存在即流式 */
  stream?: boolean
  retryPolicy?: Partial<import('./retry').RetryPolicy>
}
