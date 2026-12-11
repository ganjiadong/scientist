/**
 * R5 · 两级压缩（规格 §3.3 / D24）
 *
 * | 触发 | 动作 |
 * | --- | --- |
 * | `estimated > compact_threshold` | 摘要压缩（recent 除最后 2 轮 + tool_results 换成 CompactionSummary） |
 * | `estimated > hard_limit` | 预算重置（只留 priority 0 层 + 最后 1 轮 + 当前工具结果） |
 * | 摘要失败（LLM 报错/超时） | 重试 ≤1 次后直接进入预算重置（压缩比不压缩更贵） |
 *
 * **保留清单**（verdict / metric_id+数值 / open_issues / git_sha / task_id）不依赖摘要文本：
 * 压缩后另外以结构化形式重新注入 `run_state` 层。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assembleContext,
  type ContextBundle,
  type DroppedRecord,
} from './assemble'
import type { TokenBudget } from './tokens'

/** 摘要请求参数（§3.3：temperature=0、max_tokens=1200） */
export const COMPACT_SUMMARY_MAX_TOKENS = 1200
export const COMPACT_SUMMARY_TEMPERATURE = 0
/** 摘要失败后的重试次数上限（超过直接 reset） */
export const COMPACT_MAX_RETRIES = 1
/** 摘要压缩保留的最近轮数 */
export const COMPACT_KEEP_RECENT_ROUNDS = 2
/** 预算重置保留的最近轮数 */
export const RESET_KEEP_RECENT_ROUNDS = 1

export interface CompactionSummary {
  decisions: string[]
  facts: string[]
  open_issues: string[]
  tool_actions: string[]
}

export interface RetentionMetric {
  metric_id: string
  name: string
  value: number
}

export interface RetentionVerdict {
  step_id: string
  role_id: string
  verdict: string
}

/** 压缩后必须保留的结构化清单（不依赖摘要文本） */
export interface RetentionList {
  verdicts: RetentionVerdict[]
  metrics: RetentionMetric[]
  open_issues: string[]
  git_sha: string | null
  task_ids: string[]
}

export function emptyRetention(): RetentionList {
  return { verdicts: [], metrics: [], open_issues: [], git_sha: null, task_ids: [] }
}

function uniquePush(target: string[], value: string): void {
  const text = value.replace(/\s+/g, ' ').trim()
  if (text && !target.includes(text)) target.push(text)
}

/** 渲染保留清单（注入 `run_state`，模型看到的是**事实**而不是摘要叙述） */
export function renderRetentionList(retention: RetentionList): string {
  const lines: string[] = ['【保留清单（压缩不可丢弃，宿主直接注入）】']
  if (retention.verdicts.length > 0) {
    lines.push(
      `- 判决：${retention.verdicts
        .map((item) => `${item.role_id}(${item.step_id})=${item.verdict}`)
        .join('; ')}`,
    )
  }
  if (retention.metrics.length > 0) {
    lines.push(
      `- 指标：${retention.metrics
        .map((item) => `${item.name}=${item.value} (${item.metric_id})`)
        .join('; ')}`,
    )
  }
  if (retention.open_issues.length > 0) {
    lines.push(`- 未解决：${retention.open_issues.join(' | ')}`)
  }
  if (retention.git_sha) lines.push(`- git_sha：${retention.git_sha}`)
  if (retention.task_ids.length > 0) lines.push(`- task_id：${retention.task_ids.join(', ')}`)
  return lines.join('\n')
}

/** 渲染摘要（合并进 `run_state`） */
export function renderCompactionSummary(summary: CompactionSummary): string {
  const lines: string[] = ['【压缩摘要（CompactionSummary）】']
  const section = (title: string, items: string[]): void => {
    if (items.length === 0) return
    lines.push(`- ${title}：`)
    for (const item of items) lines.push(`  - ${item}`)
  }
  section('已确认判决', summary.decisions)
  section('关键事实', summary.facts)
  section('未解决项', summary.open_issues)
  section('已执行命令', summary.tool_actions)
  return lines.join('\n')
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string') uniquePush(out, item)
    else if (item && typeof item === 'object') uniquePush(out, JSON.stringify(item))
  }
  return out
}

/** 从模型输出里解析 `{decisions,facts,open_issues,tool_actions}`（非法 JSON → null） */
export function parseCompactionSummary(text: string): CompactionSummary | null {
  const raw = (text ?? '').trim()
  if (!raw) return null
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  const candidate = start >= 0 && end > start ? raw.slice(start, end + 1) : raw
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    return {
      decisions: asStringArray(parsed.decisions),
      facts: asStringArray(parsed.facts),
      open_issues: asStringArray(parsed.open_issues),
      tool_actions: asStringArray(parsed.tool_actions),
    }
  } catch {
    return null
  }
}

/** 摘要 prompt（`server/context/prompts/compact.md`） */
export const COMPACT_PROMPT_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'prompts',
  'compact.md',
)

export function loadCompactPrompt(): string {
  try {
    return fs.readFileSync(COMPACT_PROMPT_FILE, 'utf-8')
  } catch {
    return '把下面的历史压缩成 JSON：{"decisions":[],"facts":[],"open_issues":[],"tool_actions":[]}'
  }
}

export interface CompactRequest {
  /** 待压缩的原文（recent + tool_results 的可压缩部分） */
  text: string
  retention: RetentionList
  /** 优先用 `binding.model` 的 `compact_model` 覆盖（缺省 = 绑定模型） */
  model: string | null
  temperature: number
  max_tokens: number
  prompt: string
}

export type CompactSummarizer = (request: CompactRequest) => Promise<CompactionSummary | null>

export type CompactionMode = 'none' | 'summary' | 'reset'

export interface CompactInput {
  bundle: ContextBundle
  budget: TokenBudget
  retention: RetentionList
  /** 摘要生成器（缺省 → 直接走预算重置，测试可注入失败） */
  summarize?: CompactSummarizer
  compact_model?: string | null
  max_retries?: number
  keep_recent_rounds?: number
}

export interface CompactionResult {
  mode: CompactionMode
  bundle: ContextBundle
  summary: CompactionSummary | null
  retained: RetentionList
  dropped: DroppedRecord[]
  /** 摘要尝试次数（0 = 未调用；含重试） */
  attempts: number
  /** 摘要失败原因（降级为 reset 时记录） */
  error?: string
  compact_model: string | null
}

function layerText(bundle: ContextBundle, id: ContextBundle['layers'][number]['id']): string {
  return bundle.layers.find((layer) => layer.id === id)?.content ?? ''
}

/** 取文本最后 N 「段」（空行分隔；用于保留最近 N 轮） */
export function keepLastRounds(text: string, rounds: number): string {
  if (!text.trim()) return ''
  if (rounds <= 0) return ''
  const blocks = text.split(/\n{2,}/).filter((block) => block.trim())
  if (blocks.length <= rounds * 2) return text
  return blocks.slice(-rounds * 2).join('\n\n')
}

function toolResultPointer(droppedText: string): string {
  const bytes = Buffer.byteLength(droppedText, 'utf8')
  return `[... 早期工具结果已压缩（${bytes} 字节）；原文留在容器磁盘，需要时用 read_command_output / read_file 重新读取 ...]`
}

/**
 * 执行一次压缩判定与动作。纯逻辑 + 注入式摘要器（不直接依赖 LLM 客户端）。
 */
export async function compactBundle(input: CompactInput): Promise<CompactionResult> {
  const { bundle, budget, retention } = input
  const compactModel = input.compact_model ?? null
  const baseDropped = [...bundle.dropped]

  if (bundle.estimated_tokens <= budget.compact_threshold) {
    return {
      mode: 'none',
      bundle,
      summary: null,
      retained: retention,
      dropped: baseDropped,
      attempts: 0,
      compact_model: compactModel,
    }
  }

  const rebuild = (
    mode: CompactionMode,
    summary: CompactionSummary | null,
    recent: string,
    toolResults: string,
    extraDropped: DroppedRecord[],
  ): CompactionResult => {
    const runState = layerText(bundle, 'run_state')
    const injected = [
      runState,
      renderRetentionList(retention),
      summary ? renderCompactionSummary(summary) : '',
    ]
      .filter((part) => part.trim())
      .join('\n\n')
    let next = assembleContext({
      system: layerText(bundle, 'system'),
      role_contract: layerText(bundle, 'role_contract'),
      project_instructions: layerText(bundle, 'project_instructions'),
      run_state: injected,
      instruction: layerText(bundle, 'instruction'),
      references: layerText(bundle, 'references'),
      recent,
      tool_results: toolResults,
      budget,
      dropped: [...baseDropped, ...extraDropped],
    })
    // 压缩后仍超硬上限 → 兜底再装配一次（assembleContext 会按优先级继续裁）
    if (next.estimated_tokens > budget.hard_limit) {
      next = assembleContext({
        system: layerText(next, 'system'),
        role_contract: layerText(next, 'role_contract'),
        project_instructions: layerText(next, 'project_instructions'),
        run_state: layerText(next, 'run_state'),
        instruction: layerText(next, 'instruction'),
        budget,
        dropped: [...next.dropped],
      })
    }
    return {
      mode,
      bundle: next,
      summary,
      retained: retention,
      dropped: next.dropped,
      attempts: 0,
      compact_model: compactModel,
    }
  }

  const recentText = layerText(bundle, 'recent')
  const toolText = layerText(bundle, 'tool_results')

  // ---- 1) 硬上限：直接预算重置（摘要也可能失败或超窗，两级兜底是必须的）
  if (bundle.estimated_tokens > budget.hard_limit) {
    const kept = keepLastRounds(recentText, RESET_KEEP_RECENT_ROUNDS)
    const extra: DroppedRecord[] = []
    if (recentText) {
      extra.push({
        layer: 'recent',
        reason: 'reset',
        bytes: Buffer.byteLength(recentText, 'utf8') - Buffer.byteLength(kept, 'utf8'),
      })
    }
    if (toolText) {
      extra.push({ layer: 'tool_results', reason: 'reset', bytes: Buffer.byteLength(toolText, 'utf8') })
    }
    return rebuild('reset', null, kept, toolText ? toolResultPointer(toolText) : '', extra)
  }

  // ---- 2) 摘要压缩
  const attemptsLimit = 1 + Math.max(0, input.max_retries ?? COMPACT_MAX_RETRIES)
  if (!input.summarize) {
    const kept = keepLastRounds(recentText, COMPACT_KEEP_RECENT_ROUNDS)
    return {
      ...rebuild(
        'reset',
        null,
        kept,
        toolText ? toolResultPointer(toolText) : '',
        toolText
          ? [{ layer: 'tool_results', reason: 'reset', bytes: Buffer.byteLength(toolText, 'utf8') }]
          : [],
      ),
      error: '未配置摘要模型（compact_model / summarize），按预算重置处理',
    }
  }

  const source = [recentText, toolText].filter((part) => part.trim()).join('\n\n')
  let lastError = ''
  for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
    try {
      const summary = await input.summarize({
        text: source,
        retention,
        model: compactModel,
        temperature: COMPACT_SUMMARY_TEMPERATURE,
        max_tokens: COMPACT_SUMMARY_MAX_TOKENS,
        prompt: loadCompactPrompt(),
      })
      if (!summary) {
        lastError = '摘要模型返回空结果或非法 JSON'
        continue
      }
      const kept = keepLastRounds(recentText, input.keep_recent_rounds ?? COMPACT_KEEP_RECENT_ROUNDS)
      const extra: DroppedRecord[] = []
      if (recentText) {
        extra.push({
          layer: 'recent',
          reason: 'compacted',
          bytes: Buffer.byteLength(recentText, 'utf8') - Buffer.byteLength(kept, 'utf8'),
        })
      }
      if (toolText) {
        extra.push({
          layer: 'tool_results',
          reason: 'compacted',
          bytes: Buffer.byteLength(toolText, 'utf8'),
        })
      }
      const result = rebuild(
        'summary',
        summary,
        kept,
        toolText ? toolResultPointer(toolText) : '',
        extra,
      )
      return { ...result, attempts: attempt }
    } catch (err) {
      lastError = (err as Error)?.message ?? String(err)
    }
  }

  // ---- 3) 摘要失败 → 直接预算重置（不再继续重试）
  const kept = keepLastRounds(recentText, RESET_KEEP_RECENT_ROUNDS)
  const extra: DroppedRecord[] = []
  if (recentText) {
    extra.push({
      layer: 'recent',
      reason: 'reset',
      bytes: Buffer.byteLength(recentText, 'utf8') - Buffer.byteLength(kept, 'utf8'),
    })
  }
  if (toolText) {
    extra.push({ layer: 'tool_results', reason: 'reset', bytes: Buffer.byteLength(toolText, 'utf8') })
  }
  return {
    ...rebuild('reset', null, kept, toolText ? toolResultPointer(toolText) : '', extra),
    attempts: attemptsLimit,
    error: `摘要失败 ${attemptsLimit} 次，降级为预算重置：${lastError}`,
  }
}