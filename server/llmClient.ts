/**
 * R1 · 薄兼容层（规格 §3.1）
 *
 * 旧调用点（pipelineEngine / store / server.ts）保持不动即可编译：
 * 这里只保留 `callLlmChat` / `testLlmConnectivity` / `extractJsonObject` 三个导出，
 * 内部全部委托到 `server/llm/*` 新实现（重试 / 取消 / usage / 结构化）。
 */
import { callLlm, testLlmConnectivity } from './llm'
import type { ChatMessageInput, LlmCallConfig, LlmResult } from './llm/types'

export type { ChatMessageInput, LlmCallConfig, LlmResult }
export type { LlmUsage, ToolCallRequest, ToolSpec, LlmCallOptions } from './llm/types'
export { testLlmConnectivity }
export { extractJsonObject, validateEndpointUrl, resolveProxyDispatcher } from './llm'

export interface LegacyCallOptions {
  temperature?: number
  maxTokens?: number
  onToken?: (chunk: string) => void
  signal?: AbortSignal
}

/**
 * 旧签名兼容：返回纯文本。新代码请直接用 `callLlm()` 拿 LlmResult（含 usage / finish_reason）。
 */
export async function callLlmChat(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LegacyCallOptions = {},
): Promise<string> {
  const result: LlmResult = await callLlm(cfg, messages, {
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    onToken: options.onToken,
    signal: options.signal,
    stream: Boolean(options.onToken),
  })
  return result.text
}