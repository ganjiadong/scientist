/**
 * R7（§3.8）· `/metrics` Prometheus 文本序列化（手写，**零依赖**）
 *
 * 序列名（§3.8 原样）：
 *   pf_pipeline_steps_total{pipeline,role,verdict}
 *   pf_tool_calls_total{name,ok}
 *   pf_tool_call_duration_ms_sum{name}
 *   pf_llm_tokens_total{model,kind}
 *   pf_llm_cost_usd_total{pipeline}
 *   pf_context_compactions_total{pipeline}
 *   pf_approvals_pending
 */
import type { PaperFactoryDb } from '../db'

export interface MetricsSnapshot {
  steps: Array<{ pipeline_id: string; role_id: string; verdict: string; count: number }>
  tools: Array<{ name: string; ok: number; count: number }>
  toolDurations: Array<{ name: string; duration_sum: number }>
  tokens: Array<{ model: string; prompt_tokens: number; completion_tokens: number }>
  costs: Array<{ pipeline_id: string; cost_usd: number }>
  compactions: Array<{ pipeline_id: string; count: number }>
  approvals_pending: number
}

export const METRIC_NAMES = [
  'pf_pipeline_steps_total',
  'pf_tool_calls_total',
  'pf_tool_call_duration_ms_sum',
  'pf_llm_tokens_total',
  'pf_llm_cost_usd_total',
  'pf_context_compactions_total',
  'pf_approvals_pending',
] as const

/** Prometheus label value 转义（反斜杠、双引号、换行） */
export function escapeLabelValue(value: string): string {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
}

function labels(pairs: Array<[string, string]>): string {
  if (pairs.length === 0) return ''
  return `{${pairs.map(([k, v]) => `${k}="${escapeLabelValue(v)}"`).join(',')}}`
}

/** 数字序列化：整数原样，浮点最多 6 位并去掉尾随 0（Prometheus 可解析） */
export function formatMetricValue(value: number): string {
  const n = Number(value)
  if (!Number.isFinite(n)) return '0'
  if (Number.isInteger(n)) return String(n)
  return n
    .toFixed(6)
    .replace(/0+$/, '')
    .replace(/\.$/, '')
}

interface Sample {
  name: string
  labels: Array<[string, string]>
  value: number
}

function samplesOf(snapshot: MetricsSnapshot): Sample[] {
  const out: Sample[] = []
  for (const step of snapshot.steps) {
    out.push({
      name: 'pf_pipeline_steps_total',
      labels: [
        ['pipeline', step.pipeline_id],
        ['role', step.role_id],
        ['verdict', step.verdict],
      ],
      value: step.count,
    })
  }
  for (const tool of snapshot.tools) {
    out.push({
      name: 'pf_tool_calls_total',
      labels: [
        ['name', tool.name],
        ['ok', tool.ok ? 'true' : 'false'],
      ],
      value: tool.count,
    })
  }
  for (const duration of snapshot.toolDurations ?? []) {
    out.push({
      name: 'pf_tool_call_duration_ms_sum',
      labels: [['name', duration.name]],
      value: duration.duration_sum,
    })
  }
  for (const token of snapshot.tokens) {
    out.push({
      name: 'pf_llm_tokens_total',
      labels: [
        ['model', token.model],
        ['kind', 'input'],
      ],
      value: token.prompt_tokens,
    })
    out.push({
      name: 'pf_llm_tokens_total',
      labels: [
        ['model', token.model],
        ['kind', 'output'],
      ],
      value: token.completion_tokens,
    })
  }
  for (const cost of snapshot.costs) {
    out.push({
      name: 'pf_llm_cost_usd_total',
      labels: [['pipeline', cost.pipeline_id]],
      value: cost.cost_usd,
    })
  }
  for (const compaction of snapshot.compactions) {
    out.push({
      name: 'pf_context_compactions_total',
      labels: [['pipeline', compaction.pipeline_id]],
      value: compaction.count,
    })
  }
  out.push({ name: 'pf_approvals_pending', labels: [], value: snapshot.approvals_pending })
  return out
}

const HELP: Record<string, { type: 'counter' | 'gauge'; help: string }> = {
  pf_pipeline_steps_total: { type: 'counter', help: 'pipeline 步骤数（按 pipeline/role/verdict）' },
  pf_tool_calls_total: { type: 'counter', help: '工具调用次数（按 name/ok）' },
  pf_tool_call_duration_ms_sum: { type: 'counter', help: '工具调用累计耗时（毫秒）' },
  pf_llm_tokens_total: { type: 'counter', help: 'LLM token 用量（按 model/kind）' },
  pf_llm_cost_usd_total: { type: 'counter', help: 'LLM 累计成本（美元）' },
  pf_context_compactions_total: { type: 'counter', help: '上下文压缩次数' },
  pf_approvals_pending: { type: 'gauge', help: '待决策审批数（>0 超过 10 分钟应告警）' },
}

/** 纯函数：快照 → Prometheus 文本（末尾带换行） */
export function renderMetrics(snapshot: MetricsSnapshot): string {
  const samples = samplesOf(snapshot)
  const byName = new Map<string, Sample[]>()
  for (const sample of samples) {
    const list = byName.get(sample.name) ?? []
    list.push(sample)
    byName.set(sample.name, list)
  }
  const lines: string[] = []
  for (const name of METRIC_NAMES) {
    const list = byName.get(name) ?? []
    const meta = HELP[name]
    if (meta) {
      lines.push(`# HELP ${name} ${meta.help}`)
      lines.push(`# TYPE ${name} ${meta.type}`)
    }
    if (list.length === 0) {
      // 没有样本时也输出 0（Prometheus 便于做「突增」报警的基线）
      lines.push(`${name}${labels([])} 0`)
      continue
    }
    for (const sample of list) {
      lines.push(`${sample.name}${labels(sample.labels)} ${formatMetricValue(sample.value)}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** 从 DB 聚合（只读） */
export function collectMetricsSnapshot(db: PaperFactoryDb): MetricsSnapshot {
  const raw = db.metricAggregates()
  return {
    steps: raw.steps,
    tools: raw.tools,
    toolDurations: raw.tool_durations ?? [],
    tokens: raw.tokens,
    costs: raw.costs,
    compactions: raw.compactions,
    approvals_pending: raw.approvals_pending,
  }
}