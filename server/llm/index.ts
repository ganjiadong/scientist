/**
 * R1 · 对外导出面：callLlm() / callLlmStructured() / testLlmConnectivity()
 */
import type { LlmTestResponse } from '../../frontend/src/api/types'
import { callAnthropic } from './anthropic'
import { callOpenAi } from './openai'
import {
  LlmClientError,
  abortedError,
  isAbortError,
  isLlmError,
  networkError,
} from './errors'
import { DEFAULT_RETRY_POLICY, withRetry, type RetryHooks } from './retry'
import {
  createRequestSignal,
  performFetch,
  readAllText,
  validateEndpointUrl,
  joinUrl,
  buildAnthropicMessagesUrl,
} from './transport'
import { formatUsage } from './usage'
import type {
  ChatMessageInput,
  LlmCallConfig,
  LlmCallOptions,
  LlmLogLevel,
  LlmResult,
} from './types'

export * from './types'
export {
  LlmClientError,
  StructuredOutputError,
  isLlmError,
  isAbortError,
  isStructuredOutputError,
  classifyHttpStatus,
  classifyNetworkCode,
  parseRetryAfter,
  formatValidationIssues,
} from './errors'
export {
  DEFAULT_RETRY_POLICY,
  withRetry,
  computeBackoffMs,
  sleepAbortable,
  formatRetryLog,
  type RetryPolicy,
  type RetryAttemptInfo,
} from './retry'
export { validateEndpointUrl, resolveProxyDispatcher } from './transport'
export {
  ALLOWED_EXTRA_PARAMS,
  sanitizeExtraParams,
  buildOpenAiBody,
  parseNonStreamResponse,
} from './openai'
export { buildAnthropicBody, parseAnthropicJson } from './anthropic'
export {
  callLlmStructured,
  validateJsonSchema,
  extractJsonObject,
  getEndpointCapability,
  markCapabilityUnsupported,
  resetStructuredCapabilities,
  capabilityKeyOf,
  type StructuredCallOptions,
  type StructuredCallResult,
  type StructuredMode,
  type RawCall,
} from './structured'
export {
  ROLE_OUTPUT_SCHEMAS,
  ROLE_OUTPUT_HINTS,
  ROLE_OUTPUT_ROLE_IDS,
  getRoleOutputSchema,
  getRoleOutputHint,
  getRoleOutputSchemaName,
} from './schemas/roleOutputs'
export {
  emptyUsage,
  addUsage,
  mapOpenAiUsage,
  mapAnthropicUsage,
  mergeStreamUsage,
  formatUsage,
} from './usage'

/** 端点故障转移默认关闭（§3.8），PAPER_FACTORY_LLM_FALLBACK=1 开启 */
export function isFallbackEnabled(): boolean {
  const raw = (process.env.PAPER_FACTORY_LLM_FALLBACK ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

export function isAnthropicProvider(cfg: LlmCallConfig): boolean {
  return (cfg.provider ?? '').toLowerCase().includes('anthropic')
}

async function callProvider(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LlmCallOptions,
): Promise<LlmResult> {
  if (isAnthropicProvider(cfg)) return callAnthropic(cfg, messages, options)
  return callOpenAi(cfg, messages, options)
}

export function makeLogger(options: LlmCallOptions): (level: LlmLogLevel, message: string) => void {
  if (options.onLog) return options.onLog
  return (level, message) => {
    if (level === 'error') console.error(message)
    else if (level === 'warn') console.warn(message)
    else console.log(message)
  }
}

/**
 * 调用一次 LLM：错误分类 → 重试退避 → （可选）端点故障转移 → usage 记账。
 */
export async function callLlm(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LlmCallOptions = {},
): Promise<LlmResult> {
  const log = makeLogger(options)
  const endpoints: LlmCallConfig[] = [cfg]
  if (isFallbackEnabled() && Array.isArray(cfg.fallbacks)) {
    for (const fb of cfg.fallbacks) {
      if (fb && fb.base_url && fb.model) endpoints.push(fb)
    }
  }
  const totalBudgetMs = options.retryPolicy?.totalBudgetMs ?? DEFAULT_RETRY_POLICY.totalBudgetMs
  const deadline = Date.now() + totalBudgetMs
  let lastError: unknown

  for (let index = 0; index < endpoints.length; index += 1) {
    const endpoint = endpoints[index]
    try {
      const result = await withRetry(
        (attempt) => callProvider(endpoint, messages, { ...options, onLog: log }),
        { ...options.retryPolicy, totalBudgetMs },
        {
          signal: options.signal,
          deadline,
          onLog: log,
        } satisfies RetryHooks,
      )
      log('info', formatUsageLine(result))
      return result
    } catch (err) {
      lastError = err
      if (options.signal?.aborted || isAbortError(err)) throw abortedError(options.signal?.reason)
      const retryable = isLlmError(err) && err.kind === 'retryable'
      const next = endpoints[index + 1]
      if (!retryable || !next) throw err
      log('warn', `[LLM 端点故障转移] ${endpoint.model} (${endpoint.base_url}) 连续失败，切换到 ${next.model} (${next.base_url})：${(err as Error).message}`)
      options.onModelSwitch?.({
        from: endpoint,
        to: next,
        reason: (err as Error).message,
      })
    }
  }
  throw lastError ?? new LlmClientError('terminal', 'LLM 调用未产生任何结果')
}

export function formatUsageLine(result: LlmResult): string {
  return `[真实模型] 调用 ${result.model} · ${formatUsage(result.usage, result.usage_known)} · finish_reason=${result.finish_reason}${result.truncated ? ' · ⚠️ 输出被 max_tokens 截断' : ''}`
}
/**
 * 连通性测试：保留旧 llmClient.testLlmConnectivity 的行为与返回结构。
 */
export async function testLlmConnectivity(cfg: LlmCallConfig): Promise<LlmTestResponse> {
  const start = Date.now()
  let parsed: URL
  try {
    parsed = validateEndpointUrl(cfg.base_url)
  } catch (err) {
    return {
      ok: false,
      status_code: null,
      latency_ms: Date.now() - start,
      model_echo: null,
      message: (err as Error).message,
    }
  }

  const timeoutMs = Math.min(Math.max((cfg.timeout_sec || 15) * 1000, 3000), 30000)
  const rs = createRequestSignal(undefined, timeoutMs)
  const anthropic = isAnthropicProvider(cfg)
  const url = anthropic
    ? buildAnthropicMessagesUrl(parsed)
    : joinUrl(parsed.toString(), '/chat/completions')

  try {
    const body = JSON.stringify(
      anthropic
        ? { model: cfg.model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] }
        : {
            model: cfg.model,
            messages: [{ role: 'user', content: 'Reply OK' }],
            max_tokens: 8,
            temperature: 0,
            stream: false,
          },
    )

    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (anthropic) headers['anthropic-version'] = '2023-06-01'
    const apiKey = (cfg.api_key ?? '').trim()
    if (apiKey) {
      if (anthropic) headers['x-api-key'] = apiKey
      else headers.Authorization = `Bearer ${apiKey}`
    }

    const resp = await performFetch(url, {
      method: 'POST',
      headers,
      body,
      signal: rs.signal,
      timeoutMs,
      httpProxy: cfg.http_proxy,
    })
    const latency = Date.now() - start
    try {
      const raw = await readAllText(resp.body)
      if (!resp.ok) {
        return {
          ok: false,
          status_code: resp.status,
          latency_ms: latency,
          model_echo: null,
          message: `HTTP ${resp.status}: ${raw.slice(0, 260)}`,
        }
      }
      let modelEcho = cfg.model
      try {
        const parsedJson = JSON.parse(raw) as { model?: string }
        if (parsedJson.model) modelEcho = parsedJson.model
      } catch {
        /* ignore */
      }
      return {
        ok: true,
        status_code: resp.status,
        latency_ms: latency,
        model_echo: modelEcho,
        message: anthropic
          ? `Anthropic 端点连通正常 (${latency} ms)`
          : `端点连通正常，模型响应成功 (${latency} ms)`,
      }
    } finally {
      await resp.dispose()
    }
  } catch (err) {
    const latency = Date.now() - start
    const message = rs.timedOut()
      ? `请求超时 (${timeoutMs} ms)`
      : `网络不可达: ${(err as Error).message || networkError(err).message}`
    return {
      ok: false,
      status_code: null,
      latency_ms: latency,
      model_echo: null,
      message,
    }
  } finally {
    rs.dispose()
  }
}