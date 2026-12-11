/**
 * R7（§3.2）· 事件信封 + 追加写入口
 *
 * 唯一真相 = `pipeline_events`（追加写，不可变）。其余（`pipelines.state_json`、
 * `pipeline_steps`、内存里的 `PipelineRecord`）全部是投影。
 *
 * 写入规则（§3.2）：
 * 1. 每个事件**单条 INSERT 即提交**（不再整块 blob 覆盖）。
 * 2. `seq` 由 `pipeline_seq` 表 `UPDATE ... RETURNING` 原子自增（per pipeline；
 *    **不用时间戳排序** —— 同毫秒内的顺序不可靠）。
 * 3. 敏感字段（API key / 完整 env）不入事件；env 只记 `env_keys`。
 * 4. 大载荷只入 spill 文件并记 `{omitted, bytes, sha256, spill_path}`。
 *
 * 兼容：旧 run 没有事件流 → `syntheticEventsFromRecord()` 在读取时合成事件
 * （`synthetic: true`），**不写库**，避免污染真相。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { PaperFactoryDb } from '../db'

export const EVENT_SCHEMA_VERSION = 1 as const

/** 敏感字段（值一律替换为 `***REDACTED***`） */
const SECRET_KEY = /(^|_)(api_?key|raw_api_key|secret|raw_secret|password|passwd|credential|private_key|authorization|auth)($|_)/i
/** token 类字段只匹配「授权型」token，避免误伤 prompt_tokens / cached_tokens */
const SECRET_TOKEN_KEY = /(^|_)(auth_token|access_token|refresh_token|id_token|bearer|session_key)($|_)/i
/** 整包 env：只保留 key 名 */
const ENV_KEY = /^(env|envs|env_vars|environment|secret_env|raw_secret_env)$/i

export const REDACTED = '***REDACTED***'

/** 事件类型（§3.2 表格）+ 既有事件名（只增不改；未列出的自定义类型也允许） */
export type PipelineEventType =
  | 'pipeline_created'
  | 'pipeline_started'
  | 'pipeline_paused'
  | 'pipeline_resumed'
  | 'pipeline_finished'
  | 'pipeline_cancelled'
  | 'pipeline_restarted'
  | 'pipeline_updated'
  | 'budget_exhausted'
  | 'pipeline_budget_exhausted'
  | 'node_ready'
  | 'attempt_started'
  | 'attempt_finished'
  | 'attempt_interrupted'
  | 'attempt_reopened'
  | 'gate_evaluated'
  | 'stage_entered'
  | 'stage_completed'
  | 'agent_turn_started'
  | 'llm_request_started'
  | 'llm_response_received'
  | 'agent_turn_compacted'
  | 'context_compacted'
  | 'agent_finished'
  | 'agent_completed'
  | 'agent_step_finished'
  | 'agent_budget_warning'
  | 'tool_call_started'
  | 'tool_call_finished'
  | 'tool_call_denied'
  | 'policy_decision'
  | 'policy_pending'
  | 'policy_forbidden'
  | 'metric_recorded'
  | 'metrics_collected'
  | 'metric_mismatch'
  | 'evidence_recorded'
  | 'coe_computed'
  | 'repro_written'
  | 'file_changed'
  | 'workspace_rolled_back'
  | 'scope_opened'
  | 'scope_eliminated'
  | 'goal_created'
  | 'goal_status_changed'
  | 'goal_continuation'
  | 'blocked_requested'
  | 'plan_updated'
  | 'model_switched'
  | 'execution_mode_changed'
  | 'project_instructions_changed'
  | 'prompt_injection_suspected'
  | 'llm_verdict_ignored'
  | 'awaiting_review'
  | 'review_requested'
  | 'step_failed'
  | 'step_retried'
  | 'step_chat_steered'
  | 'step_revised'
  | 'step_approved'
  | 'user_message'
  | 'user_input_queued'
  | 'user_input_consumed'
  | 'approval_requested'
  | 'approval_resolved'
  | 'approval_decided'
  // 允许扩展（R8 并行分支等）：既有的 `pushEvent(run, string, ...)` 调用无需改签名
  | (string & {})

export interface PipelineEventEnvelope<T = unknown> {
  event_id: string
  pipeline_id: string
  /** 单调递增，per pipeline（**不是**时间戳） */
  seq: number
  type: PipelineEventType
  schema_version: 1
  attempt_id: string | null
  node_id: string | null
  scope_key: string | null
  payload: T
  created_at: string
  /** 只读合成事件（旧 run 由 `state_json` 构造；**不入库**） */
  synthetic?: boolean
}

export interface AppendEventInput<T = unknown> {
  pipeline_id: string
  type: PipelineEventType
  payload?: T
  attempt_id?: string | null
  node_id?: string | null
  scope_key?: string | null
  created_at?: string
  event_id?: string
  /** 显式指定 seq（仅回填/测试用；缺省走 `pipeline_seq`） */
  seq?: number
}

export interface EventStoreOptions {
  /** spill 目录（大载荷落盘）；缺省不落盘，只做 `{omitted, bytes}` 剪裁 */
  spillDir?: string | null
  /** 超过该字节数的字符串字段转 spill（默认 4KB，与 §3.10 一致） */
  spillThreshold?: number
  now?: () => string
  newId?: () => string
}

function defaultNow(): string {
  return new Date().toISOString()
}

function defaultId(): string {
  return `ev_${crypto.randomBytes(8).toString('hex')}`
}

export function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex')
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 敏感字段脱敏（§3.2 规则 3）。**纯函数**：
 * - key 命中敏感正则 → `***REDACTED***`
 * - 整包 env → `{env_keys: [...]}`（只留名字，不留值）
 */
export function sanitizePayload<T>(payload: T): T {
  return sanitizeValue(payload, 0) as T
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 8) return value
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1))
  if (!isPlainObject(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (SECRET_KEY.test(key) || SECRET_TOKEN_KEY.test(key)) {
      out[key] = REDACTED
      continue
    }
    if (ENV_KEY.test(key) && isPlainObject(raw)) {
      out.env_keys = Object.keys(raw).sort()
      continue
    }
    if (ENV_KEY.test(key) && typeof raw === 'string') {
      // `KEY=VALUE\n...` 形式：只保留 key 名
      out.env_keys = raw
        .split(/\r?\n/)
        .map((line) => line.split('=')[0]?.trim() ?? '')
        .filter(Boolean)
        .sort()
      continue
    }
    out[key] = sanitizeValue(raw, depth + 1)
  }
  return out
}

export interface SpillResult<T> {
  payload: T
  spilled: Array<{ field: string; bytes: number; sha256: string; spill_path: string }>
}

/**
 * 大载荷落盘（§3.2 规则 4）：超过 `threshold` 字节的字符串字段 → spill 文件，
 * payload 里只留 `{omitted: true, bytes, sha256, spill_path}`。
 */
export function spillLargeFields<T>(
  payload: T,
  options: {
    dir?: string | null
    pipelineId: string
    eventId: string
    threshold?: number
  },
): SpillResult<T> {
  const threshold = options.threshold ?? 4096
  const spilled: SpillResult<T>['spilled'] = []
  const walk = (value: unknown, prefix: string, depth: number): unknown => {
    if (depth > 8) return value
    if (Array.isArray(value)) return value.map((item, idx) => walk(item, `${prefix}[${idx}]`, depth + 1))
    if (!isPlainObject(value)) {
      if (typeof value !== 'string') return value
      const bytes = Buffer.byteLength(value, 'utf-8')
      if (bytes <= threshold) return value
      const digest = sha256(value)
      let spillPath: string | null = null
      if (options.dir) {
        try {
          fs.mkdirSync(options.dir, { recursive: true })
          const safe = `${options.eventId}-${String(spilled.length)}.txt`
          const abs = path.join(options.dir, safe)
          fs.writeFileSync(abs, value, 'utf-8')
          spillPath = abs
        } catch {
          spillPath = null
        }
      }
      spilled.push({
        field: prefix || 'payload',
        bytes,
        sha256: digest,
        spill_path: spillPath ?? '',
      })
      return {
        omitted: true,
        bytes,
        sha256: digest,
        ...(spillPath ? { spill_path: spillPath } : {}),
      }
    }
    const out: Record<string, unknown> = {}
    for (const [key, raw] of Object.entries(value)) {
      out[key] = walk(raw, prefix ? `${prefix}.${key}` : key, depth + 1)
    }
    return out
  }
  const next = walk(payload, '', 0) as T
  return { payload: next, spilled }
}

/**
 * 事件流读写门面（`PaperFactoryDb` 之上的一层）。
 *
 * 注意：`append()` **不**做批处理/缓冲 —— 单条 INSERT 即提交（崩溃最多丢一条正在写的事件）。
 */
export class PipelineEventStore {
  private readonly db: PaperFactoryDb
  private readonly options: EventStoreOptions

  constructor(db: PaperFactoryDb, options: EventStoreOptions = {}) {
    this.db = db
    this.options = options
  }

  private now(): string {
    return (this.options.now ?? defaultNow)()
  }

  private newId(): string {
    return (this.options.newId ?? defaultId)()
  }

  /** spill 根目录（按 pipeline 分桶） */
  spillDirFor(pipelineId: string): string | null {
    const root = this.options.spillDir ?? null
    if (!root) return null
    return path.join(root, pipelineId)
  }

  /** 追加一条事件（脱敏 + 大载荷 spill + seq 分配 + 单条 INSERT） */
  append<T = unknown>(input: AppendEventInput<T>): PipelineEventEnvelope<T> {
    const eventId = input.event_id ?? this.newId()
    const createdAt = input.created_at ?? this.now()
    const sanitized = sanitizePayload(input.payload ?? ({} as T))
    const spill = spillLargeFields(sanitized, {
      dir: this.spillDirFor(input.pipeline_id),
      pipelineId: input.pipeline_id,
      eventId,
      threshold: this.options.spillThreshold,
    })
    const payload = spill.payload
    const seq = this.db.appendPipelineEvent({
      event_id: eventId,
      pipeline_id: input.pipeline_id,
      event_type: String(input.type),
      payload_json: JSON.stringify(payload ?? {}),
      created_at: createdAt,
      attempt_id: input.attempt_id ?? null,
      node_id: input.node_id ?? null,
      scope_key: input.scope_key ?? null,
      schema_version: EVENT_SCHEMA_VERSION,
      ...(input.seq ? { seq: input.seq } : {}),
    })
    return {
      event_id: eventId,
      pipeline_id: input.pipeline_id,
      seq,
      type: input.type as PipelineEventType,
      schema_version: EVENT_SCHEMA_VERSION,
      attempt_id: input.attempt_id ?? null,
      node_id: input.node_id ?? null,
      scope_key: input.scope_key ?? null,
      payload,
      created_at: createdAt,
    }
  }

  /** 分页读取（`fromSeq` 为排他下界，按 seq 升序） */
  list(pipelineId: string, options: { fromSeq?: number; limit?: number } = {}): PipelineEventEnvelope[] {
    const rows = this.db.listPipelineEvents(
      pipelineId,
      options.fromSeq ?? 0,
      Math.max(1, Math.min(2000, options.limit ?? 200)),
    )
    return rows.map((row) => envelopeFromRow(row))
  }

  /** 全部事件（回放/校验用；上限保护） */
  listAll(pipelineId: string, limit = 20000): PipelineEventEnvelope[] {
    const out: PipelineEventEnvelope[] = []
    let from = 0
    while (out.length < limit) {
      const page = this.list(pipelineId, { fromSeq: from, limit: 500 })
      if (page.length === 0) break
      out.push(...page)
      from = page[page.length - 1]!.seq
      if (page.length < 500) break
    }
    return out
  }

  maxSeq(pipelineId: string): number {
    return this.db.maxPipelineSeq(pipelineId)
  }

  hasEvents(pipelineId: string): boolean {
    return this.db.countPipelineEvents(pipelineId) > 0
  }
}

export function envelopeFromRow(row: {
  id: string
  pipeline_id: string
  event_type: string
  payload_json: string
  created_at: string
  seq: number
  attempt_id: string | null
  node_id: string | null
  scope_key: string | null
  schema_version: number
}): PipelineEventEnvelope {
  let payload: unknown = {}
  try {
    payload = JSON.parse(row.payload_json || '{}')
  } catch {
    payload = { raw: row.payload_json }
  }
  return {
    event_id: row.id,
    pipeline_id: row.pipeline_id,
    seq: Number(row.seq ?? 0),
    type: row.event_type as PipelineEventType,
    schema_version: (Number(row.schema_version ?? 1) === 1 ? 1 : 1) as 1,
    attempt_id: row.attempt_id ?? null,
    node_id: row.node_id ?? null,
    scope_key: row.scope_key ?? null,
    payload,
    created_at: row.created_at,
  }
}

/**
 * 旧 run 的合成事件（§3.3 兼容路径）：把 `state_json` + `steps` 摊成一条
 * `pipeline_created` + 每步一条 `attempt_finished`。**只读，不写库。**
 */
export function syntheticEventsFromRecord(record: {
  id: string
  status?: string
  created_at?: string
  updated_at?: string
  workflow_version?: number
  state?: {
    stage_status?: Record<string, string>
    loops?: Record<string, number>
    current_scope_key?: string
    idea_scopes?: Array<{ idea_id: string; title?: string; status?: string; loops?: Record<string, number> }>
  } | null
  steps?: Array<{
    step_id: string
    stage: number
    role_id: string
    verdict?: string
    scope_key?: string
    attempt_no?: number
    created_at?: string
    updated_at?: string
    tool_calls?: unknown[]
    usage?: unknown
  }>
  attempts?: Array<{ attempt_id: string; node_id: string; scope_key: string; status: string }>
}): PipelineEventEnvelope[] {
  const created = record.created_at ?? new Date(0).toISOString()
  const out: PipelineEventEnvelope[] = []
  let seq = 0
  const push = (
    type: PipelineEventType,
    payload: Record<string, unknown>,
    extra: { node_id?: string | null; scope_key?: string | null; attempt_id?: string | null } = {},
  ) => {
    seq += 1
    out.push({
      event_id: `synthetic_${record.id}_${seq}`,
      pipeline_id: record.id,
      seq,
      type,
      schema_version: EVENT_SCHEMA_VERSION,
      attempt_id: extra.attempt_id ?? null,
      node_id: extra.node_id ?? null,
      scope_key: extra.scope_key ?? null,
      payload,
      created_at: created,
      synthetic: true,
    })
  }
  push('pipeline_created', {
    status: record.status ?? 'unknown',
    workflow_version: record.workflow_version ?? 1,
    stage_status: record.state?.stage_status ?? {},
    loops: record.state?.loops ?? {},
    current_scope_key: record.state?.current_scope_key ?? '__run__',
    legacy_state_json: true,
  })
  for (const scope of record.state?.idea_scopes ?? []) {
    push('scope_opened', {
      idea_id: scope.idea_id,
      title: scope.title ?? scope.idea_id,
      status: scope.status ?? 'seed',
    })
  }
  for (const step of record.steps ?? []) {
    push(
      'attempt_finished',
      {
        step_id: step.step_id,
        stage: step.stage,
        role_id: step.role_id,
        verdict: step.verdict ?? '',
        attempt_no: step.attempt_no ?? 1,
        tool_call_count: step.tool_calls?.length ?? 0,
        usage: step.usage ?? {},
        step_snapshot: step,
      },
      {
        node_id: step.role_id,
        scope_key: step.scope_key ?? '__run__',
      },
    )
  }
  return out
}
