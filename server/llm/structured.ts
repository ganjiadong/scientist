/**
 * R1 · 结构化输出（D30 / §3.6）：JSON Schema 校验 + 三级降级 + 单次修复轮
 *
 * A. tool_call（submit_result）
 * B. response_format.json_schema
 * C. 文本提取 + 校验（失败后 1 次修复轮）
 * 全失败 → 抛 StructuredOutputError（fail-closed，禁止静默成功）
 */
import { StructuredOutputError, formatValidationIssues, isLlmError, type StructuredValidationIssue } from './errors'
import type {
  ChatMessageInput,
  JsonSchema,
  LlmCallConfig,
  LlmCallOptions,
  LlmResult,
  LlmUsage,
  ToolSpec,
} from './types'
import { addUsage, emptyUsage } from './usage'

// ---------------------------------------------------------------------------
// 极简 JSON Schema 校验器（零依赖；支持 object/array/string/number/boolean/null/enum/required/additionalProperties）
// ---------------------------------------------------------------------------

export interface SchemaValidationResult {
  valid: boolean
  issues: StructuredValidationIssue[]
}

function typeOfValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function matchesType(value: unknown, expected: string): boolean {
  const actual = typeOfValue(value)
  if (expected === 'number') return actual === 'number' || actual === 'integer'
  if (expected === 'integer') return actual === 'integer'
  if (expected === 'object') return actual === 'object'
  return actual === expected
}

function asSchema(value: unknown): JsonSchema | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonSchema) : null
}

function validateNode(
  value: unknown,
  schema: JsonSchema,
  path: string,
  issues: StructuredValidationIssue[],
  depth: number,
): void {
  if (depth > 24 || issues.length > 24) return
  if (schema.nullable === true && value === null) return

  const declaredType = schema.type
  if (typeof declaredType === 'string') {
    if (!matchesType(value, declaredType)) {
      issues.push({
        path,
        message: `expected ${declaredType}, received ${typeOfValue(value)}`,
      })
      return
    }
  } else if (Array.isArray(declaredType) && declaredType.length > 0) {
    const ok = declaredType.some((t) => typeof t === 'string' && matchesType(value, t))
    if (!ok) {
      issues.push({
        path,
        message: `expected ${declaredType.join('|')}, received ${typeOfValue(value)}`,
      })
      return
    }
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const ok = schema.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value))
    if (!ok) {
      issues.push({
        path,
        message: `expected one of ${JSON.stringify(schema.enum)}, received ${JSON.stringify(value)?.slice(0, 80)}`,
      })
      return
    }
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) {
    issues.push({
      path,
      message: `expected const ${JSON.stringify(schema.const)}, received ${JSON.stringify(value)?.slice(0, 80)}`,
    })
    return
  }

  const anyOf = Array.isArray(schema.anyOf) ? schema.anyOf : null
  if (anyOf && anyOf.length > 0) {
    const branchIssues = anyOf.map((branch) => {
      const sub: StructuredValidationIssue[] = []
      const branchSchema = asSchema(branch)
      if (branchSchema) validateNode(value, branchSchema, path, sub, depth + 1)
      return sub
    })
    if (!branchIssues.some((sub) => sub.length === 0)) {
      const first = branchIssues.find((sub) => sub.length > 0) ?? []
      issues.push({
        path,
        message: `does not match any allowed schema (${first.map((i) => i.message).join(' | ') || 'anyOf'})`,
      })
      return
    }
  }

  const oneOf = Array.isArray(schema.oneOf) ? schema.oneOf : null
  if (oneOf && oneOf.length > 0) {
    const matched = oneOf.filter((branch) => {
      const sub: StructuredValidationIssue[] = []
      const branchSchema = asSchema(branch)
      if (branchSchema) validateNode(value, branchSchema, path, sub, depth + 1)
      return sub.length === 0
    })
    if (matched.length !== 1) {
      issues.push({ path, message: `expected to match exactly one schema, matched ${matched.length}` })
      return
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      issues.push({ path, message: `expected minLength ${schema.minLength}, received ${value.length} chars` })
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      issues.push({ path, message: `expected maxLength ${schema.maxLength}, received ${value.length} chars` })
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          issues.push({ path, message: `expected to match pattern ${schema.pattern}` })
        }
      } catch {
        /* 非法 pattern 忽略 */
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      issues.push({ path, message: `expected >= ${schema.minimum}, received ${value}` })
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      issues.push({ path, message: `expected <= ${schema.maximum}, received ${value}` })
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      issues.push({ path, message: `expected at least ${schema.minItems} items, received ${value.length}` })
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      issues.push({ path, message: `expected at most ${schema.maxItems} items, received ${value.length}` })
    }
    const items = asSchema(schema.items)
    if (items) {
      value.forEach((child, index) => {
        validateNode(child, items, `${path}[${index}]`, issues, depth + 1)
      })
    }
    return
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
    for (const key of required) {
      if (record[key] === undefined) {
        issues.push({ path: `${path}.${key}`, message: 'missing required field' })
      }
    }
    const properties = asSchema(schema.properties) ?? {}
    for (const [key, childSchema] of Object.entries(properties)) {
      if (record[key] === undefined) continue
      const child = asSchema(childSchema)
      if (!child) continue
      validateNode(record[key], child, `${path}.${key}`, issues, depth + 1)
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) {
          issues.push({ path: `${path}.${key}`, message: 'unexpected extra field (additionalProperties=false)' })
        }
      }
    }
  }
}

export function validateJsonSchema(
  value: unknown,
  schema: JsonSchema,
  rootPath = 'root',
): SchemaValidationResult {
  const issues: StructuredValidationIssue[] = []
  validateNode(value, schema, rootPath, issues, 0)
  return { valid: issues.length === 0, issues }
}

/** 从自然语言里抠 JSON 对象（保留旧 llmClient 行为） */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed
  try {
    const parsed = JSON.parse(candidate)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return sliced as Record<string, unknown>
        }
      } catch {
        return null
      }
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// 端点能力探测缓存（key = base_url + model）
// ---------------------------------------------------------------------------

export interface EndpointCapability {
  toolCall: boolean
  jsonSchema: boolean
}

const capabilityCache = new Map<string, EndpointCapability>()

export function resetStructuredCapabilities(): void {
  capabilityCache.clear()
}

export function capabilityKeyOf(cfg: LlmCallConfig): string {
  return `${(cfg.base_url ?? '').trim().replace(/\/+$/, '')}::${cfg.model}`
}

export function getEndpointCapability(cfg: LlmCallConfig): EndpointCapability {
  return capabilityCache.get(capabilityKeyOf(cfg)) ?? { toolCall: true, jsonSchema: true }
}

export function markCapabilityUnsupported(
  cfg: LlmCallConfig,
  capability: 'toolCall' | 'jsonSchema',
): void {
  const key = capabilityKeyOf(cfg)
  const current = getEndpointCapability(cfg)
  capabilityCache.set(key, { ...current, [capability]: false })
}

function isCapabilityRejection(err: unknown, capability: 'toolCall' | 'jsonSchema'): boolean {
  if (!isLlmError(err) || err.status !== 400) return false
  const text = `${err.provider_message ?? ''} ${err.message ?? ''}`.toLowerCase()
  if (capability === 'jsonSchema') {
    return text.includes('response_format') || text.includes('json_schema')
  }
  return text.includes('tool') || text.includes('function_call') || text.includes('functions')
}

// ---------------------------------------------------------------------------
// callLlmStructured
// ---------------------------------------------------------------------------

export type RawCall = (
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LlmCallOptions,
) => Promise<LlmResult>

export interface StructuredCallOptions extends LlmCallOptions {
  schema: JsonSchema
  schemaName?: string
  /** C 模式提示文案（角色 JSON 例子） */
  schemaHint?: string
  /** 修复轮次数上限（规格：最多 1 次） */
  maxRepairRounds?: number
  /** 关闭 A/B 模式（测试或强制文本模式时用） */
  allowToolCall?: boolean
  allowJsonSchema?: boolean
  /** 注入底层调用（默认动态 import index.ts 的 callLlm） */
  rawCall?: RawCall
}

export type StructuredMode = 'tool_call' | 'json_schema' | 'text' | 'text_repair'

export interface StructuredCallResult {
  data: Record<string, unknown>
  text: string
  mode: StructuredMode
  usage: LlmUsage
  usage_known: boolean
  finish_reason: string
  model: string
  truncated: boolean
  repairs: number
  attempts: string[]
  result: LlmResult
}

async function defaultRawCall(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LlmCallOptions,
): Promise<LlmResult> {
  const mod = await import('./index')
  return mod.callLlm(cfg, messages, options)
}

function submitResultTool(schema: JsonSchema, name: string): ToolSpec {
  return {
    name,
    description: '提交本步骤的结构化结果。arguments 必须严格符合给定的 JSON Schema。',
    parameters: schema,
    parallelSafe: false,
  }
}

function appendHint(messages: ChatMessageInput[], hint?: string): ChatMessageInput[] {
  if (!hint) return messages
  const lastUserIndex = [...messages].map((m) => m.role).lastIndexOf('user')
  if (lastUserIndex === -1) {
    return [...messages, { role: 'user', content: `输出 JSON Schema 提示：\n${hint}` }]
  }
  if (messages[lastUserIndex].content.includes(hint)) return messages
  const out = [...messages]
  out[lastUserIndex] = {
    role: 'user',
    content: `${out[lastUserIndex].content}\n\n输出 JSON Schema 提示：\n${hint}`,
  }
  return out
}

function repairMessage(issues: StructuredValidationIssue[], rawText: string): string {
  const detail =
    issues.length > 0
      ? issues.map((i) => `- ${i.path}: ${i.message}`).join('\n')
      : '- 未能在你的回答中提取到 JSON 对象'
  return (
    '上一次输出未通过 JSON Schema 校验：\n' +
    `${detail}\n\n` +
    '请修正上述问题，只输出一个合法的 JSON 对象（不要任何解释、不要多余字段）。' +
    (rawText ? `\n\n上一次输出（供参考）：\n${rawText.slice(0, 2000)}` : '')
  )
}

function truncatedError(result: LlmResult, attempts: string[], hint?: string): StructuredOutputError {
  return new StructuredOutputError({
    reason: 'truncated',
    attempts: [...attempts, `finish_reason=${result.finish_reason}`],
    raw_text: result.text,
    role_hint: hint,
  })
}

export async function callLlmStructured(
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: StructuredCallOptions,
): Promise<StructuredCallResult> {
  const rawCall = options.rawCall ?? defaultRawCall
  const capability = getEndpointCapability(cfg)
  const attempts: string[] = []
  const maxRepair = Math.max(0, options.maxRepairRounds ?? 1)
  let usage = emptyUsage()
  let usageKnown = false
  const log = (message: string) => options.onLog?.('warn', message)

  const track = (result: LlmResult): void => {
    usage = addUsage(usage, result.usage)
    if (result.usage_known) usageKnown = true
  }

  const lastUserText = messages.length > 0 ? messages[messages.length - 1].content : ''

  // ---- A. tool_call -------------------------------------------------------
  const toolName = 'submit_result'
  if (options.allowToolCall !== false && capability.toolCall) {
    try {
      const res = await rawCall(cfg, messages, {
        ...options,
        tools: [submitResultTool(options.schema, toolName)],
        toolChoice: { name: toolName },
        responseSchema: undefined,
      })
      track(res)
      if (res.truncated) throw truncatedError(res, attempts, options.schemaHint)
      const call = res.tool_calls.find((c) => c.name === toolName) ?? res.tool_calls[0]
      if (call) {
        const check = validateJsonSchema(call.arguments, options.schema)
        if (check.valid) {
          return {
            data: call.arguments,
            text: res.text || JSON.stringify(call.arguments),
            mode: 'tool_call',
            usage,
            usage_known: usageKnown,
            finish_reason: res.finish_reason,
            model: res.model,
            truncated: false,
            repairs: 0,
            attempts,
            result: res,
          }
        }
        attempts.push(`tool_call: ${formatValidationIssues(check.issues)}`)
        log(`[LLM 结构化] tool_call 参数校验失败，降级：${formatValidationIssues(check.issues)}`)
      } else {
        // 模型无视 tool_choice 直接吐了 JSON 正文：能通过校验就直接采纳，避免多打一轮请求
        const textParsed = extractJsonObject(res.text)
        const textCheck = textParsed ? validateJsonSchema(textParsed, options.schema) : null
        if (textParsed && textCheck && textCheck.valid) {
          return {
            data: textParsed,
            text: res.text,
            mode: 'text',
            usage,
            usage_known: usageKnown,
            finish_reason: res.finish_reason,
            model: res.model,
            truncated: false,
            repairs: 0,
            attempts,
            result: res,
          }
        }
        attempts.push('tool_call: 模型未返回 submit_result 工具调用')
      }
    } catch (err) {
      if (isCapabilityRejection(err, 'toolCall')) {
        markCapabilityUnsupported(cfg, 'toolCall')
        attempts.push('tool_call: 端点不支持 tools，已缓存降级')
        log('[LLM 结构化] 端点不支持 tool_call，已缓存降级到 json_schema/文本模式')
      } else {
        throw err
      }
    }
  }

  // ---- B. response_format.json_schema ------------------------------------
  if (options.allowJsonSchema !== false && getEndpointCapability(cfg).jsonSchema) {
    try {
      const res = await rawCall(cfg, messages, {
        ...options,
        tools: undefined,
        toolChoice: undefined,
        responseSchema: options.schema,
        responseSchemaName: options.schemaName ?? 'role_output',
      })
      track(res)
      if (res.truncated) throw truncatedError(res, attempts, options.schemaHint)
      const parsed = extractJsonObject(res.text)
      if (!parsed) {
        attempts.push('json_schema: 响应中未提取到 JSON 对象')
      } else {
        const check = validateJsonSchema(parsed, options.schema)
        if (check.valid) {
          return {
            data: parsed,
            text: res.text,
            mode: 'json_schema',
            usage,
            usage_known: usageKnown,
            finish_reason: res.finish_reason,
            model: res.model,
            truncated: false,
            repairs: 0,
            attempts,
            result: res,
          }
        }
        attempts.push(`json_schema: ${formatValidationIssues(check.issues)}`)
        log(`[LLM 结构化] json_schema 校验失败，降级到文本模式：${formatValidationIssues(check.issues)}`)
      }
    } catch (err) {
      if (isCapabilityRejection(err, 'jsonSchema')) {
        markCapabilityUnsupported(cfg, 'jsonSchema')
        attempts.push('json_schema: 端点不支持 response_format，已缓存降级')
        log('[LLM 结构化] 端点不支持 response_format，已缓存降级到文本模式')
      } else {
        throw err
      }
    }
  }

  // ---- C. 文本模式 + 最多 1 次修复轮 --------------------------------------
  const textMessages = appendHint(messages, options.schemaHint)
  let res = await rawCall(cfg, textMessages, {
    ...options,
    tools: undefined,
    toolChoice: undefined,
    responseSchema: undefined,
  })
  track(res)
  if (res.truncated) throw truncatedError(res, attempts, options.schemaHint)

  let parsed = extractJsonObject(res.text)
  let check = parsed ? validateJsonSchema(parsed, options.schema) : null
  let repairs = 0

  if (!parsed || !check || !check.valid) {
    const issues = check?.issues ?? [{ path: 'root', message: 'no JSON object found in response' }]
    attempts.push(`text: ${formatValidationIssues(issues)}`)
    if (maxRepair > 0) {
      repairs += 1
      log(`[LLM 结构化] 文本模式校验失败，进入修复轮（1/${maxRepair}）：${formatValidationIssues(issues)}`)
      const repairHistory: ChatMessageInput[] = [
        ...textMessages,
        { role: 'assistant', content: res.text.slice(0, 4000) },
        { role: 'user', content: repairMessage(issues, res.text) },
      ]
      res = await rawCall(cfg, repairHistory, {
        ...options,
        tools: undefined,
        toolChoice: undefined,
        responseSchema: undefined,
      })
      track(res)
      if (res.truncated) throw truncatedError(res, attempts, options.schemaHint)
      parsed = extractJsonObject(res.text)
      check = parsed ? validateJsonSchema(parsed, options.schema) : null
      if (!parsed || !check || !check.valid) {
        attempts.push(
          `text_repair: ${
            check ? formatValidationIssues(check.issues) : 'no JSON object found in response'
          }`,
        )
      }
    }
  }

  if (parsed && check && check.valid) {
    return {
      data: parsed,
      text: res.text,
      mode: repairs > 0 ? 'text_repair' : 'text',
      usage,
      usage_known: usageKnown,
      finish_reason: res.finish_reason,
      model: res.model,
      truncated: false,
      repairs,
      attempts,
      result: res,
    }
  }

  throw new StructuredOutputError({
    reason: parsed ? 'validation_failed' : 'no_json',
    issues: check?.issues ?? [],
    attempts,
    raw_text: res.text || lastUserText,
    role_hint: options.schemaHint,
  })
}