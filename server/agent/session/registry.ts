/**
 * R3（§2 / §4）· AgentSession 注册表（会话的建立 / 读取 / 状态 / 用量 / transcript / 收件箱）
 *
 * 设计原则：
 * - **写入一律走 DB**（内存只缓存最近 `cacheLimit` 条消息的只读视图，失效即重读）；
 * - 会话定位键 = `(pipeline_id, node_id, scope_key, attempt_no)`（`findOrCreate`）；
 * - 这里不做 prompt / 工具表 / policy 的任何拼装（那是 `pipelineEngine` 的职责）。
 */
import type { AgentRunnerConfig } from '../runners/types'
import type { AgentInboxDbRow, AgentMessageDbRow, AgentSessionDbRow } from '../../db'
import type { ChatMessageInput, TurnInput } from '../types'
import {
  EMPTY_SESSION_USAGE,
  addSessionUsage,
  type AgentSessionRecord,
  type CreateAgentSessionInput,
  type FindOrCreateSessionInput,
  type SessionBudget,
  type SessionMessageInput,
  type SessionMode,
  type SessionStatus,
  type SessionUsage,
} from './types'

/** `history()` 默认取的条数（作为 `historySeed` 的规模上限） */
export const DEFAULT_HISTORY_LIMIT = 60
/** 每会话内存缓存的消息条数（更早的走 DB 分页） */
export const DEFAULT_CACHE_LIMIT = 200

const STATUSES: readonly SessionStatus[] = [
  'created',
  'running',
  'idle',
  'awaiting_input',
  'paused',
  'stopped',
  'failed',
]

function normalizeStatus(value: string | null | undefined): SessionStatus {
  const raw = String(value ?? 'created')
  return (STATUSES as readonly string[]).includes(raw) ? (raw as SessionStatus) : 'created'
}

function normalizeMode(value: string | null | undefined): SessionMode {
  return value === 'standalone' ? 'standalone' : 'attached'
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function usageOf(raw: string | null | undefined): SessionUsage {
  const parsed = parseJson<Partial<SessionUsage>>(raw, {})
  return {
    input_tokens: Number(parsed.input_tokens ?? 0) || 0,
    output_tokens: Number(parsed.output_tokens ?? 0) || 0,
    tool_calls: Number(parsed.tool_calls ?? 0) || 0,
    wall_ms: Number(parsed.wall_ms ?? 0) || 0,
  }
}

/** `agent_sessions` 行 → 运行期记录 */
export function sessionRecordOf(row: AgentSessionDbRow): AgentSessionRecord {
  return {
    id: row.id,
    pipeline_id: row.pipeline_id ?? null,
    project_id: row.project_id,
    stage: Number(row.stage ?? 1),
    role_id: row.role_id,
    node_id: row.node_id ?? null,
    scope_key: row.scope_key ?? null,
    attempt_no: row.attempt_no === null || row.attempt_no === undefined ? null : Number(row.attempt_no),
    parent_session_id: row.parent_session_id ?? null,
    mode: normalizeMode(row.mode),
    status: normalizeStatus(row.status),
    execution_mode: row.execution_mode ?? null,
    runtime_profile: row.runtime_profile ?? null,
    workspace_path: row.workspace_path ?? null,
    container_id: row.container_id ?? null,
    runner_config: parseJson<AgentRunnerConfig | null>(row.runner_config_json ?? null, null),
    cli_session_id: row.cli_session_id ?? null,
    cli_runner_kind: row.cli_runner_kind ?? null,
    budget: parseJson<SessionBudget | null>(row.budget_json, null),
    usage: usageOf(row.usage_json),
    turn_count: Number(row.turn_count ?? 0) || 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
    closed_at: row.closed_at ?? null,
  }
}

/** 运行期记录 → `agent_sessions` 行（`updateAgentSession` 需要整行） */
export function sessionRowOf(record: AgentSessionRecord): AgentSessionDbRow {
  return {
    id: record.id,
    pipeline_id: record.pipeline_id ?? null,
    project_id: record.project_id,
    stage: record.stage,
    role_id: record.role_id,
    node_id: record.node_id ?? null,
    scope_key: record.scope_key ?? null,
    attempt_no: record.attempt_no ?? null,
    parent_session_id: record.parent_session_id ?? null,
    mode: record.mode,
    status: record.status,
    execution_mode: record.execution_mode ?? null,
    runtime_profile: record.runtime_profile ?? null,
    workspace_path: record.workspace_path ?? null,
    container_id: record.container_id ?? null,
    runner_config_json: record.runner_config ? JSON.stringify(record.runner_config) : null,
    cli_session_id: record.cli_session_id ?? null,
    cli_runner_kind: record.cli_runner_kind ?? null,
    budget_json: record.budget ? JSON.stringify(record.budget) : null,
    usage_json: JSON.stringify(record.usage ?? EMPTY_SESSION_USAGE),
    turn_count: record.turn_count,
    created_at: record.created_at,
    updated_at: record.updated_at,
    closed_at: record.closed_at ?? null,
  }
}

/**
 * registry 需要的 db 能力子集（`PaperFactoryDb` 结构满足；测试可注入同形状的假实现）。
 * 用窄接口是为了让 runtime/registry 的单测不必拉起整个 store。
 */
export interface AgentSessionStorePort {
  insertAgentSession(row: AgentSessionDbRow): void
  updateAgentSession(row: AgentSessionDbRow): void
  loadAgentSession(id: string): AgentSessionDbRow | null
  listAgentSessions(filter?: {
    pipelineId?: string | null
    projectId?: string | null
    status?: string | null
    limit?: number
  }): AgentSessionDbRow[]
  appendAgentMessage(row: {
    id?: string
    session_id: string
    role: string
    kind?: string | null
    content: string
    created_at?: string
  }): AgentMessageDbRow
  listAgentMessages(
    sessionId: string,
    options?: { beforeSeq?: number | null; limit?: number },
  ): AgentMessageDbRow[]
  countAgentMessages(sessionId: string, beforeSeq?: number | null): number
  insertAgentInbox(row: {
    id?: string
    session_id: string
    kind: string
    text: string
    consumed_at?: string | null
    created_at?: string
  }): AgentInboxDbRow
  listOpenInbox(sessionId: string, limit?: number): AgentInboxDbRow[]
  markInboxConsumed(ids: string[], consumedAt?: string): number
  deleteAgentMessagesAfter(sessionId: string, seq: number): number
}

export interface AgentSessionRegistryOptions {
  db: AgentSessionStorePort
  now?: () => string
  newId?: (prefix: string) => string
  /** 内存缓存条数上限（默认 200） */
  cacheLimit?: number
}

export class AgentSessionRegistry {
  private readonly db: AgentSessionStorePort
  private readonly now: () => string
  private readonly newId: (prefix: string) => string
  private readonly cacheLimit: number
  /** session_id → 最近 N 条消息（只读视图；写入一律回 DB 后刷新） */
  private readonly cache = new Map<string, ChatMessageInput[]>()

  constructor(options: AgentSessionRegistryOptions) {
    this.db = options.db
    this.now = options.now ?? (() => new Date().toISOString())
    this.newId =
      options.newId ??
      ((prefix: string) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`)
    this.cacheLimit = Math.max(1, options.cacheLimit ?? DEFAULT_CACHE_LIMIT)
  }

  // -------------------------------------------------------------------------
  // 建 / 读 / 状态
  // -------------------------------------------------------------------------

  create(input: CreateAgentSessionInput): AgentSessionRecord {
    const at = this.now()
    const record: AgentSessionRecord = {
      id: this.newId('ags'),
      pipeline_id: input.pipelineId ?? null,
      project_id: input.projectId,
      stage: input.stage,
      role_id: input.roleId,
      node_id: input.nodeId ?? null,
      scope_key: input.scopeKey ?? null,
      attempt_no: input.attemptNo ?? null,
      parent_session_id: input.parentSessionId ?? null,
      mode: input.mode ?? 'attached',
      status: 'created',
      execution_mode: input.executionMode ?? null,
      runtime_profile: input.runtimeProfile ?? null,
      workspace_path: input.workspacePath ?? null,
      container_id: input.containerId ?? null,
      runner_config: input.runnerConfig ?? null,
      cli_session_id: null,
      cli_runner_kind: null,
      budget: input.budget ?? null,
      usage: { ...EMPTY_SESSION_USAGE },
      turn_count: 0,
      created_at: at,
      updated_at: at,
      closed_at: null,
    }
    this.db.insertAgentSession(sessionRowOf(record))
    this.cache.delete(record.id)
    return record
  }

  /** 同一 `(pipeline_id, node_id, scope_key, attempt_no)` 复用同一会话；`stopped` 视作已关闭，重新开一段 */
  findOrCreate(input: FindOrCreateSessionInput): AgentSessionRecord {
    const candidates = this.list({
      ...(input.pipelineId ? { pipelineId: input.pipelineId } : {}),
      projectId: input.projectId,
    })
    const existing = candidates.find(
      (item) =>
        item.mode === 'attached' &&
        item.node_id === input.nodeId &&
        (item.scope_key ?? '') === input.scopeKey &&
        (item.attempt_no ?? 0) === input.attemptNo &&
        item.status !== 'stopped',
    )
    if (existing) return existing
    // R4（§4 节点重做）：`restart` 会派生一个同 (node, scope) 的 `created` 会话，
    // 但编排器下一轮拿到的 attempt_no 是新的（`nextAttemptNo`）。这里认领它并把 attempt_no
    // 对齐到新 attempt，避免「同一节点两个会话」的漂移。
    const adoptable = candidates.find(
      (item) =>
        item.mode === 'attached' &&
        item.status === 'created' &&
        item.node_id === input.nodeId &&
        (item.scope_key ?? '') === input.scopeKey &&
        (item.attempt_no ?? 0) !== input.attemptNo,
    )
    if (adoptable) {
      const adopted: AgentSessionRecord = {
        ...adoptable,
        attempt_no: input.attemptNo,
        updated_at: this.now(),
      }
      this.db.updateAgentSession(sessionRowOf(adopted))
      return adopted
    }
    return this.create(input)
  }


  load(id: string): AgentSessionRecord | null {
    const row = this.db.loadAgentSession(id)
    return row ? sessionRecordOf(row) : null
  }

  list(filter: { pipelineId?: string | null; projectId?: string | null; status?: SessionStatus | null } = {}): AgentSessionRecord[] {
    return this.db.listAgentSessions(filter).map(sessionRecordOf)
  }

  setStatus(id: string, status: SessionStatus): AgentSessionRecord | null {
    const current = this.load(id)
    if (!current) return null
    if (current.status === status && (status !== 'stopped' || current.closed_at)) return current
    const at = this.now()
    const next: AgentSessionRecord = {
      ...current,
      status,
      updated_at: at,
      // 非 stopped 态恢复时清掉 `closed_at`（`stop` 后 `start{resume:true}` 要真的「重开」）
      closed_at: status === 'stopped' ? current.closed_at ?? at : null,
    }
    this.db.updateAgentSession(sessionRowOf(next))
    return next
  }

  /**
   * R5（§1 / §4）· 会话级配置修补（`execution_mode` / `runtime_profile`）。
   *
   * 语义与规格书一致：**`null` = 继承 run 级**，不是「关掉」。只写这两列 + `updated_at`，
   * 不碰状态机与 usage（避免 patch 与 turn 落库互相覆盖）。
   */
  patch(
    id: string,
    patch: { executionMode?: string | null; runtimeProfile?: string | null },
  ): AgentSessionRecord | null {
    const current = this.load(id)
    if (!current) return null
    const next: AgentSessionRecord = {
      ...current,
      ...(patch.executionMode !== undefined ? { execution_mode: patch.executionMode } : {}),
      ...(patch.runtimeProfile !== undefined ? { runtime_profile: patch.runtimeProfile } : {}),
      updated_at: this.now(),
    }
    this.db.updateAgentSession(sessionRowOf(next))
    return next
  }

  /**
   * Phase 2：记录 / 清空 CLI 原生会话 id（`codex` thread / `claude` session / `dsh` session）。
   * `cliSessionId` 传空 = 清空（跨 CLI 切换时必须先清，否则会给新 CLI 塞别人的会话 id）。
   */
  setCliSession(
    id: string,
    patch: { cliSessionId?: string | null; cliRunnerKind?: string | null },
  ): AgentSessionRecord | null {
    const current = this.load(id)
    if (!current) return null
    const cliSessionId = String(patch.cliSessionId ?? '').trim() || null
    const cliRunnerKind = cliSessionId ? (String(patch.cliRunnerKind ?? '').trim() || null) : null
    if ((current.cli_session_id ?? null) === cliSessionId && (current.cli_runner_kind ?? null) === cliRunnerKind) {
      return current
    }
    const next: AgentSessionRecord = {
      ...current,
      cli_session_id: cliSessionId,
      cli_runner_kind: cliRunnerKind,
      updated_at: this.now(),
    }
    this.db.updateAgentSession(sessionRowOf(next))
    return next
  }

  /** Phase 2：热切换执行引擎（`runner_config`）+ 清空旧 CLI 会话 id */
  setRunnerConfig(
    id: string,
    runnerConfig: AgentRunnerConfig | null,
    options: { clearCliSession?: boolean } = {},
  ): AgentSessionRecord | null {
    const current = this.load(id)
    if (!current) return null
    const clear = options.clearCliSession !== false
    const next: AgentSessionRecord = {
      ...current,
      runner_config: runnerConfig ?? null,
      ...(clear ? { cli_session_id: null, cli_runner_kind: null } : {}),
      updated_at: this.now(),
    }
    this.db.updateAgentSession(sessionRowOf(next))
    return next
  }
  updateUsage(id: string, delta: Partial<SessionUsage> | null | undefined): AgentSessionRecord | null {
    const current = this.load(id)
    if (!current) return null
    const next: AgentSessionRecord = {
      ...current,
      usage: addSessionUsage(current.usage, delta),
      updated_at: this.now(),
    }
    this.db.updateAgentSession(sessionRowOf(next))
    return next
  }

  turnCount(id: string): number {
    const row = this.db.loadAgentSession(id)
    return row ? Number(row.turn_count ?? 0) || 0 : 0
  }

  /** turn 开始：`status='running'`、`turn_count+1` */
  beginTurn(id: string): AgentSessionRecord | null {
    const current = this.load(id)
    if (!current) return null
    const at = this.now()
    const next: AgentSessionRecord = {
      ...current,
      status: 'running',
      turn_count: current.turn_count + 1,
      updated_at: at,
    }
    this.db.updateAgentSession(sessionRowOf(next))
    return next
  }

  /** turn 结束：状态 + 用量一起落库（一次 UPDATE，避免每 token 写库） */
  finishTurn(
    id: string,
    patch: { status: SessionStatus; usage?: Partial<SessionUsage> | null },
  ): AgentSessionRecord | null {
    const current = this.load(id)
    if (!current) return null
    const at = this.now()
    const next: AgentSessionRecord = {
      ...current,
      status: patch.status,
      usage: addSessionUsage(current.usage, patch.usage ?? null),
      updated_at: at,
      closed_at: patch.status === 'stopped' ? current.closed_at ?? at : null,
    }
    this.db.updateAgentSession(sessionRowOf(next))
    return next
  }

  // -------------------------------------------------------------------------
  // transcript
  // -------------------------------------------------------------------------

  /** 追加一条消息：分配 `seq`（DB 侧 MAX+1）、写 `agent_messages`、刷新内存缓存 */
  appendMessage(id: string, msg: SessionMessageInput): AgentMessageDbRow {
    const row = this.db.appendAgentMessage({
      session_id: id,
      role: msg.role,
      kind: msg.kind ?? null,
      content: msg.content ?? '',
      created_at: this.now(),
    })
    // 缓存只存「会进 seed 的消息」（system 每 turn 重建，永不进缓存）
    const cached = this.cache.get(id)
    if (cached && msg.role !== 'system') {
      cached.push({ role: msg.role, content: msg.content ?? '' })
      if (cached.length > this.cacheLimit) cached.splice(0, cached.length - this.cacheLimit)
    }
    return row
  }

  /** 续跑用的 seed：升序、**不含 system**（system 每 turn 重建） */
  history(id: string, options: { limit?: number } = {}): ChatMessageInput[] {
    const limit = Math.max(1, options.limit ?? DEFAULT_HISTORY_LIMIT)
    const cached = this.cache.get(id)
    if (cached && cached.length >= limit) return cached.slice(cached.length - limit)
    const rows = this.db.listAgentMessages(id, { limit })
    const messages: ChatMessageInput[] = []
    for (const row of rows) {
      if (row.role === 'system') continue
      messages.push({ role: row.role as ChatMessageInput['role'], content: row.content })
    }
    this.cache.set(id, messages.slice(-this.cacheLimit))
    return messages.slice(-limit)
  }

  countMessages(id: string): number {
    return this.db.countAgentMessages(id)
  }

  /**
   * R4（`01-target-architecture.md` §4 `GET /:id/messages`）：transcript 分页。
   * `beforeSeq` = 向前翻页游标（取 `seq < beforeSeq` 的最近 `limit` 条，返回升序）。
   */
  pageMessages(
    id: string,
    options: { beforeSeq?: number | null; limit?: number } = {},
  ): { items: AgentMessageDbRow[]; total: number; has_more: boolean } {
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)))
    const beforeSeq = options.beforeSeq ?? null
    const items = this.db.listAgentMessages(id, { beforeSeq, limit })
    const total = this.db.countAgentMessages(id, beforeSeq)
    return { items, total, has_more: total > items.length }
  }

  /**
   * R4（`restart{keep_transcript:true}`）：复制旧会话的 transcript 到新会话。
   * 只复制消息（`agent_messages`）；`usage_json` / `turn_count` **不复制**（预算归零）。
   */
  copyTranscript(fromId: string, toId: string, options: { limit?: number } = {}): number {
    const limit = Math.max(1, Math.floor(options.limit ?? 5000))
    const rows = this.db.listAgentMessages(fromId, { limit })
    let copied = 0
    for (const row of rows) {
      if (row.role === 'system') continue
      this.appendMessage(toId, {
        role: row.role as ChatMessageInput['role'],
        content: row.content,
        kind: row.kind ?? null,
      })
      copied += 1
    }
    return copied
  }

  /**
   * R4（§4 编排协作）：按 `(pipeline_id, node_id, scope_key)` 找**未关闭**的 attached 会话。
   * `stopped` 不算（`findOrCreate` 会另开一段），`failed` 仍返回（编排器据此停下等人工 restart）。
   */
  findAttached(input: {
    pipelineId: string
    nodeId?: string | null
    scopeKey?: string | null
  }): AgentSessionRecord | null {
    const candidates = this.list({ pipelineId: input.pipelineId })
    const matched = candidates.filter(
      (item) =>
        item.mode === 'attached' &&
        item.status !== 'stopped' &&
        (input.nodeId ? item.node_id === input.nodeId : true) &&
        (input.scopeKey ? (item.scope_key ?? '') === input.scopeKey : true),
    )
    if (matched.length === 0) return null
    // 同一节点可能有多条历史（不同 attempt）：取最近更新的一条
    return matched.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))[0] ?? null
  }

  /** R4（run 级兼容入口）：当前「可投递」的会话（running / awaiting_input / idle，最近更新优先） */
  findActive(input: { pipelineId: string; nodeId?: string | null }): AgentSessionRecord | null {
    const candidates = this.list({ pipelineId: input.pipelineId }).filter(
      (item) =>
        item.mode === 'attached' &&
        (input.nodeId ? item.node_id === input.nodeId : true) &&
        (item.status === 'running' || item.status === 'awaiting_input' || item.status === 'idle'),
    )
    if (candidates.length === 0) return null
    return candidates.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))[0] ?? null
  }

  // -------------------------------------------------------------------------
  // 收件箱（steer / 多轮输入）
  // -------------------------------------------------------------------------

  pushInput(id: string, input: { kind: TurnInput['kind']; text: string; inputId?: string }): TurnInput {
    const row = this.db.insertAgentInbox({
      ...(input.inputId ? { id: input.inputId } : {}),
      session_id: id,
      kind: input.kind,
      text: input.text,
      consumed_at: null,
      created_at: this.now(),
    })
    return inboxToTurnInput(row)
  }

  openInputs(id: string): TurnInput[] {
    return this.db.listOpenInbox(id).map(inboxToTurnInput)
  }

  consumeInputs(id: string, inputIds: string[]): number {
    const ids = inputIds.filter((item) => typeof item === 'string' && item.length > 0)
    if (ids.length === 0) return 0
    void id
    return this.db.markInboxConsumed(ids, this.now())
  }
}

function inboxToTurnInput(row: AgentInboxDbRow): TurnInput {
  return {
    input_id: row.id,
    kind: (row.kind as TurnInput['kind']) ?? 'user_message',
    text: row.text,
    consumed: Boolean(row.consumed_at),
    created_at: row.created_at,
  }
}
