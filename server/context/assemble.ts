/**
 * R5 · 八层上下文装配（规格 §3.1）
 *
 * 顺序原则（**不要随意调整**）：
 * - `instruction` 放最后（近因效应：模型对最后一段最敏感）；
 * - `run_state` 在前（全局事实，含判决与指标）；
 * - `tool_results` 在中间（最先被裁）。
 *
 * 优先级：0=永不裁剪 / 1=可摘要 / 2=可丢弃。
 * 超预算时**只裁 1 与 2**，priority 0 层一字不少（`assemble.test.ts` 会断言）。
 */
import {
  estimateTokensWithCalibration,
  type TokenBudget,
} from './tokens'

export type ContextLayerId =
  | 'system'
  | 'role_contract'
  | 'project_instructions'
  | 'run_state'
  | 'references'
  | 'recent'
  | 'tool_results'
  | 'instruction'

export type ContextPriority = 0 | 1 | 2

export interface ContextLayer {
  id: ContextLayerId
  tokens: number
  priority: ContextPriority
  content: string
}

export type DroppedReason = 'trimmed' | 'compacted' | 'reset' | 'budget'

export interface DroppedRecord {
  layer: ContextLayerId
  reason: DroppedReason
  bytes: number
  /** spill 指针（原文留在容器磁盘时填） */
  spill_ref?: string
}

export interface ContextBundle {
  layers: ContextLayer[]
  estimated_tokens: number
  budget: TokenBudget
  dropped: DroppedRecord[]
}

/** 渲染顺序（`instruction` 必须最后） */
export const LAYER_ORDER: ContextLayerId[] = [
  'system',
  'role_contract',
  'project_instructions',
  'run_state',
  'references',
  'recent',
  'tool_results',
  'instruction',
]

export const LAYER_PRIORITY: Record<ContextLayerId, ContextPriority> = {
  system: 0,
  role_contract: 0,
  project_instructions: 0,
  run_state: 0,
  references: 1,
  recent: 1,
  tool_results: 2,
  instruction: 0,
}

export const LAYER_TITLES: Record<ContextLayerId, string> = {
  system: '系统约定（平台铁律）',
  role_contract: '角色契约（工具 / 输出 schema / 预算）',
  project_instructions: '项目指令（AGENTS.md 分层叠加）',
  run_state: '运行状态与历史步骤摘要',
  references: '引用片段',
  recent: '最近对话原文',
  tool_results: '早期工具结果（已截断，原文见 spill 指针）',
  instruction: '本步任务',
}

export interface AssembleContextInput {
  system: string
  role_contract: string
  project_instructions: string
  run_state: string
  instruction: string
  references?: string
  recent?: string
  tool_results?: string
  budget: TokenBudget
  /** 压缩阶段已产生的丢弃记录（装配时透传，保持审计链完整） */
  dropped?: DroppedRecord[]
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function takeTailByBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  const lines = text.split('\n')
  const kept: string[] = []
  let used = 0
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    const cost = estimateTokensWithCalibration(line)
    if (used + cost > maxTokens && kept.length > 0) break
    kept.unshift(line)
    used += cost
    if (used >= maxTokens) break
  }
  return kept.join('\n')
}

function takeHeadByBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  const lines = text.split('\n')
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const cost = estimateTokensWithCalibration(line)
    if (used + cost > maxTokens && kept.length > 0) break
    kept.push(line)
    used += cost
    if (used >= maxTokens) break
  }
  return kept.join('\n')
}

/**
 * 装配 8 层。
 *
 * 裁剪策略（总量 > `compact_threshold` 时）：
 * 1. 先整层丢弃 `tool_results`（priority 2）；
 * 2. 再把 `recent` 截成「保留最后若干行」、`references` 截成「保留开头若干行」；
 * 3. 仍超 `hard_limit` → priority 1 全部清空（只留 0 层 + instruction）。
 * 每一步都写 `DroppedRecord`（可审计）。
 */
export function assembleContext(input: AssembleContextInput): ContextBundle {
  const raw: Record<ContextLayerId, string> = {
    system: input.system ?? '',
    role_contract: input.role_contract ?? '',
    project_instructions: input.project_instructions ?? '',
    run_state: input.run_state ?? '',
    references: input.references ?? '',
    recent: input.recent ?? '',
    tool_results: input.tool_results ?? '',
    instruction: input.instruction ?? '',
  }
  const dropped: DroppedRecord[] = [...(input.dropped ?? [])]
  const layersOf = (values: Record<ContextLayerId, string>): ContextLayer[] =>
    LAYER_ORDER.map((id) => ({
      id,
      priority: LAYER_PRIORITY[id],
      content: values[id],
      tokens: values[id] ? estimateTokensWithCalibration(values[id]) : 0,
    }))
  const total = (layers: ContextLayer[]): number =>
    layers.reduce((sum, layer) => sum + layer.tokens, 0)

  const content: Record<ContextLayerId, string> = { ...raw }
  let layers = layersOf(content)
  let estimated = total(layers)

  const budget = input.budget
  if (estimated <= budget.compact_threshold) {
    return { layers, estimated_tokens: estimated, budget, dropped }
  }

  // ---- 1) priority 2 整层丢弃
  if (content.tool_results) {
    dropped.push({
      layer: 'tool_results',
      reason: 'trimmed',
      bytes: byteLength(content.tool_results),
    })
    content.tool_results = ''
    layers = layersOf(content)
    estimated = total(layers)
  }
  if (estimated <= budget.compact_threshold) {
    return { layers, estimated_tokens: estimated, budget, dropped }
  }

  // ---- 2) priority 1 按预算截断（recent 保尾 / references 保头）
  const room = Math.max(0, budget.compact_threshold - total(layers.filter((l) => l.priority === 0)))
  const halfRoom = Math.floor(room / 2)
  for (const id of ['references', 'recent'] as const) {
    const current = content[id]
    if (!current) continue
    const allowed = id === 'recent' ? room - halfRoom : halfRoom
    const currentTokens = estimateTokensWithCalibration(current)
    if (currentTokens <= allowed) continue
    const next = id === 'recent' ? takeTailByBudget(current, allowed) : takeHeadByBudget(current, allowed)
    content[id] = next
    dropped.push({ layer: id, reason: 'trimmed', bytes: byteLength(current) - byteLength(next) })
  }
  layers = layersOf(content)
  estimated = total(layers)
  if (estimated <= budget.hard_limit) {
    return { layers, estimated_tokens: estimated, budget, dropped }
  }

  // ---- 3) 仍超硬上限：priority 1 全清（priority 0 一字不动）
  for (const id of ['references', 'recent', 'tool_results'] as const) {
    if (!content[id]) continue
    dropped.push({ layer: id, reason: 'reset', bytes: byteLength(content[id]) })
    content[id] = ''
  }
  layers = layersOf(content)
  estimated = total(layers)
  return { layers, estimated_tokens: estimated, budget, dropped }
}

/** 装配结果 → 给模型的单一文本（层标题 + 内容；`instruction` 在最后） */
export function renderContextBundle(bundle: ContextBundle): string {
  const parts: string[] = []
  for (const layer of bundle.layers) {
    const text = layer.content.trim()
    if (!text) continue
    parts.push(`# ${LAYER_TITLES[layer.id]}\n${text}`)
  }
  return parts.join('\n\n')
}

/** 层摘要（`GET /api/v1/pipelines/:id/context/:step_id` 用：只给前 200 字符，不返回全文） */
export interface ContextLayerSummary {
  id: ContextLayerId
  priority: ContextPriority
  tokens: number
  bytes: number
  preview: string
}

export function summarizeLayers(
  bundle: ContextBundle,
  previewChars = 200,
): { layers: ContextLayerSummary[]; estimated_tokens: number; budget: TokenBudget } {
  return {
    layers: bundle.layers.map((layer) => ({
      id: layer.id,
      priority: layer.priority,
      tokens: layer.tokens,
      bytes: byteLength(layer.content),
      preview: layer.content.trim().slice(0, previewChars),
    })),
    estimated_tokens: bundle.estimated_tokens,
    budget: bundle.budget,
  }
}
