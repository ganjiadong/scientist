/**
 * R5 · StepDigest（规格 §3.7）—— **确定性生成，不花 LLM 调用**
 *
 * 取代旧的 `prevStepsSummary`（「上 4 步 JSON 截 600 字符」：既丢信息又是无结构噪声）。
 *
 * 注入方式：全部历史 digest 进 `run_state` 层，但**只完整渲染最近 6 个**；
 * 更早的渲染为单行（`[Stage2/subset_coder/idea_1/Good] val_score=0.812 (met_a1b2)`）。
 */
import type { PipelineStepArtifact, PipelineToolCallView } from '../../frontend/src/api/types'

export interface StepDigestMetric {
  name: string
  value: number
  metric_id: string
}

export interface StepDigestFile {
  path: string
  change: 'add' | 'update' | 'delete'
}

export interface StepDigestCommand {
  cmd: string
  exit_code: number | null
}

export interface StepDigest {
  step_id: string
  role_id: string
  role_display_name: string
  stage: number
  scope_key: string
  verdict: string
  /** ≤ 240 字符（来自 submit_result.summary） */
  summary: string
  metrics: StepDigestMetric[]
  files_touched: StepDigestFile[]
  /** 只留最后 3 条 */
  commands: StepDigestCommand[]
  open_issues: string[]
  /** spill 路径 / repro.json 路径 */
  key_artifacts: string[]
}

/** 完整渲染的最近 digest 个数 */
export const DIGEST_FULL_RENDER = 6
/** summary 上限（字符） */
export const DIGEST_SUMMARY_CHARS = 240
/** commands 保留条数 */
export const DIGEST_COMMAND_LIMIT = 3

export interface StepDigestMetricInput {
  metric_id: string
  name: string
  value: number
}

export interface BuildStepDigestInput {
  step: PipelineStepArtifact
  /** 本步台账（R3 metric ledger 中 `attempt_id === step_id` 的记录） */
  metrics?: StepDigestMetricInput[]
  /** 覆盖 scope_key（`PipelineStepArtifact.scope_key` 缺省时由调用方给） */
  scope_key?: string
  /** submit_result 之外的额外 open_issues（宿主侧已知未解决项） */
  open_issues?: string[]
}

function cleanText(value: unknown, limit: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, limit)
}

function toolCallsOf(step: PipelineStepArtifact): PipelineToolCallView[] {
  return Array.isArray(step.tool_calls) ? step.tool_calls : []
}

function fileChangeOf(name: string, args: Record<string, unknown>): StepDigestFile | null {
  const path =
    typeof args.path === 'string'
      ? args.path
      : typeof args.rel_path === 'string'
        ? args.rel_path
        : typeof args.file === 'string'
          ? args.file
          : ''
  if (!path) return null
  if (name === 'write_file') {
    return { path, change: args.create_if_missing === false ? 'update' : 'update' }
  }
  if (name === 'apply_patch') {
    return { path, change: args.create_if_missing === true ? 'add' : 'update' }
  }
  return null
}

function collectMetrics(
  step: PipelineStepArtifact,
  provided: StepDigestMetricInput[] | undefined,
): StepDigestMetric[] {
  if (provided && provided.length > 0) {
    return provided.map((metric) => ({
      name: metric.name,
      value: metric.value,
      metric_id: metric.metric_id,
    }))
  }
  // 兜底：output_summary 里的 verdict/指标形态（旧记录没有台账时也要有结构）
  const out: StepDigestMetric[] = []
  const summary = step.output_summary ?? {}
  const name = typeof summary.primary_metric_name === 'string' ? summary.primary_metric_name : ''
  const value = Number(summary.primary_metric_value)
  if (name && Number.isFinite(value)) {
    out.push({ name, value, metric_id: '' })
  }
  return out
}

function collectOpenIssues(step: PipelineStepArtifact, extra?: string[]): string[] {
  const issues: string[] = []
  const output = step.output ?? {}
  const fromOutput = Array.isArray(output.open_issues)
    ? (output.open_issues as unknown[])
    : Array.isArray(output.issues)
      ? (output.issues as unknown[])
      : []
  for (const item of fromOutput) {
    const text = typeof item === 'string' ? item : JSON.stringify(item)
    const clean = cleanText(text, 200)
    if (clean && !issues.includes(clean)) issues.push(clean)
  }
  for (const item of extra ?? []) {
    const clean = cleanText(item, 200)
    if (clean && !issues.includes(clean)) issues.push(clean)
  }
  return issues
}

/** 由 step 事实确定性地生成 digest（纯函数；无 IO、无时钟、无 LLM） */
export function buildStepDigest(input: BuildStepDigestInput): StepDigest {
  const step = input.step
  const calls = toolCallsOf(step)
  const files: StepDigestFile[] = []
  const commands: StepDigestCommand[] = []
  const artifacts: string[] = []
  for (const call of calls) {
    const args = call.arguments ?? {}
    const file = fileChangeOf(call.name, args)
    if (file && !files.some((item) => item.path === file.path)) files.push(file)
    if (call.name === 'exec_command') {
      const cmd = cleanText(args.cmd, 160)
      if (cmd) {
        commands.push({
          cmd,
          exit_code: typeof call.exit_code === 'number' ? call.exit_code : null,
        })
      }
    }
    if (call.spill_path && !artifacts.includes(call.spill_path)) artifacts.push(call.spill_path)
  }
  const reproPath = typeof step.output?.repro_path === 'string' ? step.output.repro_path : ''
  if (reproPath && !artifacts.includes(reproPath)) artifacts.push(reproPath)
  const output = step.output ?? {}
  const summaryText =
    typeof output.summary === 'string' ? output.summary : (step.output_summary?.text as string | undefined)
  return {
    step_id: step.step_id,
    role_id: step.role_id,
    role_display_name: step.role_display_name,
    stage: step.stage,
    scope_key: input.scope_key ?? step.scope_key ?? '__run__',
    verdict: String(step.verdict ?? ''),
    summary: cleanText(summaryText, DIGEST_SUMMARY_CHARS),
    metrics: collectMetrics(step, input.metrics),
    files_touched: files.slice(0, 12),
    commands: commands.slice(-DIGEST_COMMAND_LIMIT),
    open_issues: collectOpenIssues(step, input.open_issues),
    key_artifacts: artifacts.slice(0, 8),
  }
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)))
}

/** 单行渲染（更早的历史）：`[Stage2/subset_coder/idea_1/Good] val_score=0.812 (met_a1b2)` */
export function renderDigestLine(digest: StepDigest): string {
  const meters = digest.metrics
    .map((metric) => `${metric.name}=${formatNumber(metric.value)}${metric.metric_id ? ` (${metric.metric_id})` : ''}`)
    .join(' ')
  const head = `[Stage${digest.stage}/${digest.role_id}/${digest.scope_key}/${digest.verdict || '-'}]`
  const issues = digest.open_issues.length > 0 ? ` !open=${digest.open_issues.length}` : ''
  return `${head} ${meters}${issues}`.replace(/\s+/g, ' ').trim()
}

/** 完整渲染（最近 6 个） */
export function renderDigestFull(digest: StepDigest): string {
  const lines: string[] = [
    `- ${digest.step_id} · Stage${digest.stage} · ${digest.role_display_name}(${digest.role_id}) · 作用域 ${digest.scope_key}`
      + (digest.verdict ? ` · 判决 ${digest.verdict}` : ''),
  ]
  if (digest.summary) lines.push(`  摘要：${digest.summary}`)
  if (digest.metrics.length > 0) {
    lines.push(
      `  指标：${digest.metrics
        .map((metric) => `${metric.name}=${formatNumber(metric.value)}${metric.metric_id ? ` (${metric.metric_id})` : ''}`)
        .join(', ')}`,
    )
  }
  if (digest.files_touched.length > 0) {
    lines.push(`  改动：${digest.files_touched.map((file) => `${file.path}[${file.change}]`).join(', ')}`)
  }
  if (digest.commands.length > 0) {
    lines.push(
      `  命令：${digest.commands
        .map((cmd) => `${cmd.cmd} (exit=${cmd.exit_code === null ? 'n/a' : cmd.exit_code})`)
        .join(' ; ')}`,
    )
  }
  if (digest.open_issues.length > 0) lines.push(`  未解决：${digest.open_issues.join(' | ')}`)
  if (digest.key_artifacts.length > 0) lines.push(`  产物：${digest.key_artifacts.join(', ')}`)
  return lines.join('\n')
}

export interface RenderDigestsOptions {
  /** 完整渲染最近几个（默认 6） */
  full?: number
}

/**
 * 渲染全部历史 digest：最近 `full` 个完整、更早的单行。
 * 100 步历史在默认参数下总量可控（`digest.test.ts` 断言 < 8k token）。
 */
export function renderStepDigests(digests: StepDigest[], options: RenderDigestsOptions = {}): string {
  if (digests.length === 0) return ''
  const full = Math.max(0, options.full ?? DIGEST_FULL_RENDER)
  const splitAt = Math.max(0, digests.length - full)
  const earlier = digests.slice(0, splitAt)
  const recent = digests.slice(splitAt)
  const parts: string[] = []
  if (earlier.length > 0) {
    parts.push(`## 更早的 ${earlier.length} 步（单行摘要）`)
    parts.push(earlier.map((digest) => renderDigestLine(digest)).join('\n'))
  }
  if (recent.length > 0) {
    parts.push(`## 最近 ${recent.length} 步（结构化）`)
    parts.push(recent.map((digest) => renderDigestFull(digest)).join('\n'))
  }
  return parts.join('\n\n')
}
