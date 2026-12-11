/**
 * R3 · 可复现性块（§3.8）
 *
 * 每个「产生过 metric 的步骤」结束时写 `artifacts/<step_id>/repro.json`。
 * 来源**只用宿主已知信息**：`tool_calls`（exec_command 的 cmd / task_id）、
 * `session.effective_config`（image / gpu_ids / env）、`state.metric_ledger`（sha / config_hash / seed）。
 * 不向 LLM 索取任何字段。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { ToolCallRecord } from '../agent/types'
import type { MetricRecord } from './types'

export interface ReproDoc {
  step_id: string
  role: string
  code_git_sha: string
  config_hash: string
  seed: number | null
  command: string | null
  task_id: string | null
  image: string | null
  gpu_ids: string[]
  started_at: string
  duration_sec: number
  env_subset: Record<string, string>
}

export interface ReproSessionLike {
  effective_config?: {
    image?: string | null
    gpu_ids?: string[]
    env?: Record<string, string>
  } | null
}

export interface ReproInput {
  step_id: string
  role: string
  /** 本步产出的台账条目（至少一条） */
  metrics: MetricRecord[]
  toolCalls: ToolCallRecord[]
  startedAt: string
  durationMs: number
  session?: ReproSessionLike | null
}

/** 只保留与数值可复现强相关的环境变量（不写整份 env，避免泄密与噪声） */
const ENV_KEY_RE = /^(CUDA|PYTORCH|TORCH|NCCL|CUBLAS|MKL|OMP|HF_|TRANSFORMERS|XLA|TF_)/i
const ENV_MAX_KEYS = 12

export function envSubset(env: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!env) return out
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY_RE.test(key)) continue
    if (typeof value !== 'string' || !value) continue
    out[key] = value
    if (Object.keys(out).length >= ENV_MAX_KEYS) break
  }
  return out
}

function execCalls(toolCalls: ToolCallRecord[]): Array<{ cmd: string; task_id: string | null }> {
  const out: Array<{ cmd: string; task_id: string | null }> = []
  for (const call of toolCalls) {
    if (call.name !== 'exec_command') continue
    const args = (call.arguments ?? {}) as Record<string, unknown>
    const cmd = typeof args.cmd === 'string' ? args.cmd : ''
    const data = (call.data ?? {}) as Record<string, unknown>
    const taskId = typeof data.task_id === 'string' && data.task_id ? data.task_id : null
    out.push({ cmd, task_id: taskId })
  }
  return out
}

/** 构造 repro 文档（纯函数，便于单测） */
export function buildRepro(input: ReproInput): ReproDoc {
  const metrics = input.metrics ?? []
  const last = metrics.length > 0 ? metrics[metrics.length - 1] : null
  const calls = execCalls(input.toolCalls ?? [])
  const matched = last ? calls.find((call) => call.task_id === last.source_ref) : undefined
  const chosen = matched ?? calls[calls.length - 1]
  const effective = input.session?.effective_config ?? null
  return {
    step_id: input.step_id,
    role: input.role,
    code_git_sha: last?.code_git_sha ?? '',
    config_hash: last?.config_hash ?? '',
    seed: last?.seed ?? null,
    command: chosen?.cmd ?? null,
    task_id: chosen?.task_id ?? (last?.source === 'stdout_marker' ? last.source_ref : null),
    image: effective?.image ?? null,
    gpu_ids: Array.isArray(effective?.gpu_ids) ? [...effective.gpu_ids] : [],
    started_at: input.startedAt,
    duration_sec: Math.max(0, Math.round(input.durationMs / 1000)),
    env_subset: envSubset(effective?.env),
  }
}

/** 工作区相对路径（与容器内 `/workspace/<rel>` 一致） */
export function reproRelPath(stepId: string): string {
  return `artifacts/${stepId}/repro.json`
}

/** 写文件（宿主侧写工作区；失败只返回 null，不阻断步骤） */
export function writeReproFile(rootDir: string, doc: ReproDoc): string | null {
  const rel = reproRelPath(doc.step_id)
  try {
    const abs = path.resolve(rootDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, `${JSON.stringify(doc, null, 2)}\n`, 'utf-8')
    return rel
  } catch {
    return null
  }
}
