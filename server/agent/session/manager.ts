/**
 * R4（`round-04-per-agent-lifecycle.md` §1–§4）· 会话生命周期管理器
 *
 * 编排与执行的分界线：
 * - `AgentSessionRuntime`（R3）只管「一个会话跑一个 turn」（锁 + seed + 落库）；
 * - **本类管「什么时候允许跑」**：状态机闸门（`lifecycle.ts`）、并发信号量（`semaphore.ts`）、
 *   abort 句柄、pause 请求、restart 派生、input 路由、事件广播（`events.ts`）。
 *
 * 刻意**不**碰的东西：
 * - `run.status` / `current_stage` / `stage_status` —— standalone 会话一次都不写（§3 硬约束）；
 * - 编排锁 `run.isExecuting` —— 该锁只表示「编排器正在推进」，standalone 完全绕过它；
 * - prompt / 工具表 / policy —— 仍由宿主经 `buildStep` 注入（runtime 只给 session 状态）。
 */
import type { AgentStepInput, ChatMessageInput, TurnInput } from '../types'
import { AgentSessionEventBus, type SessionEventFrame } from './events'
import {
  SessionLifecycleError,
  assertAction,
  isBlockingStatus,
  sessionAllowedActions,
  type AgentSessionAction,
} from './lifecycle'
import type { AgentSessionRegistry } from './registry'
import { AgentSessionRuntime } from './runtime'
import { SessionConcurrencyLimiter, type SessionLimiterSnapshot } from './semaphore'
import {
  type AgentSessionRecord,
  type SessionInputKind,
  type SessionMode,
  type SessionStatus,
  type SessionTurnResult,
} from './types'
import {
  isSessionApprovalChoice,
  type SessionApprovalChoice,
  type SessionApprovalDecision,
  type SessionApprovalItem,
  type SessionApprovalPort,
} from './approvals'
// Runner 层（CLI-Only 执行引擎）：每个 turn 都交给外部 CLI（默认 claude_code），没有进程内循环可退
import { runStepWithRunner, type RunnerStepExecutor } from '../runners/registry'
import { resolveExecTarget } from '../runners/containerExec'
import { DEFAULT_AGENT_RUNNER_CONFIG, normalizeRunnerKind, type AgentRunnerConfig } from '../runners/types'
import { interruptChild } from '../runners/childProcess'
import { buildHandoffDigest, handoffMessagesOf, type HandoffDigest } from '../runners/handoff'
import { ucipPayload } from '../runners/ucip'
import {
  resolveSessionRuntimeProfile,
  resolveRuntimeProfile,
  isRuntimeProfileName,
  type RuntimeProfile,
  type SessionRuntimeResolution,
} from '../runtime/policy'

/** `buildStep` 的入参（宿主据此组装 `AgentStepInput`；runtime 不碰 prompt） */
export interface SessionStepBuildContext {
  session: AgentSessionRecord
  historySeed: ChatMessageInput[]
  pendingInput: TurnInput[]
  signal: AbortSignal
}

export type SessionStepBuilder = (
  ctx: SessionStepBuildContext,
) => AgentStepInput | Promise<AgentStepInput>

/** `stop{kill_container_procs:true}` 的结果（能力未接线时 `skipped:true` + 原因） */
export interface SessionKillResult {
  killed: number
  skipped: boolean
  reason?: string
}

/** REST / WS 的会话视图（**不含 transcript**；`usage` 已反序列化） */
export interface SessionView {
  session_id: string
  id: string
  pipeline_id: string | null
  project_id: string
  stage: number
  role_id: string
  node_id: string | null
  scope_key: string | null
  attempt_no: number | null
  parent_session_id: string | null
  mode: SessionMode
  status: SessionStatus
  execution_mode: string | null
  runtime_profile: string | null
  /**
   * R5（§4）· 生效档位 + 来源。
   * `runtime_profile` 是**会话上的原始覆盖值**（null = 继承），这里给的是**生效值**（session → role → run）。
   */
  effective_profile: {
    approval_policy: string
    sandbox_mode: string
    name: string | null
    source: 'session' | 'role' | 'run'
    /** 会话覆盖值（原样回显；null = 继承 run） */
    override: string | null
    /** `profile_cannot_be_loosened`：请求想放宽、被拒绝 */
    warning?: string
  }
  /** R5（§1）· 生效执行模式（`manual` = 该会话需要人工放行） */
  effective_execution_mode: 'auto' | 'manual'
  execution_mode_source: 'session' | 'run'
  workspace_path: string | null
  container_id: string | null
  /** Runner 层：本会话生效的执行引擎（CLI-Only，缺省 `claude_code`） */
  runner_kind?: string | null
  /** Runner 层：执行位置（`host_workspace` / `in_container`） */
  execution_target?: string | null
  /** Phase 2：CLI 原生会话 id（下一 turn 用它 resume；切 CLI 后清空） */
  cli_session_id?: string | null
  /** Phase 2：该 `cli_session_id` 归属的 CLI */
  cli_runner_kind?: string | null
  budget: AgentSessionRecord['budget']
  usage: AgentSessionRecord['usage']
  turn_count: number
  created_at: string
  updated_at: string
  closed_at: string | null
  /** `pause` 已请求但当前 turn 还没跑完（§1：不硬杀，run 完才进 `paused`） */
  pause_requested: boolean
  in_flight: boolean
  last_event_seq: number
  /**
   * 当前状态允许的动作（UI 灰度 / 测试断言用）。
   *
   * R7：`attached && awaiting_input` 时还会包含 `approve` / `reject`（审阅闸门裁决），
   * 其它状态与 standalone 一律不含 —— 判定在 `lifecycle.sessionAllowedActions` 一处。
   */
  allowed_actions: AgentSessionAction[]
}

export interface SessionInputResult {
  session_id: string
  input_id: string
  kind: SessionInputKind
  queued: boolean
  /** true = 当前 turn 的 drain 点生效（不新开 turn） */
  deferred: boolean
  /** true = 因为这条输入立刻开了一个 turn（idle / created / awaiting_input） */
  started_turn: boolean
  /** 被消费的时间（`null` = 还在队列里） */
  drained_at: string | null
  queue_length: number
  status: SessionStatus
}

export interface SessionStopResult {
  session: SessionView
  already_stopped: boolean
  kill_container_procs: SessionKillResult | null
}

export interface SessionRestartResult {
  session: SessionView
  previous_session_id: string
  copied_messages: number
  workspace_reset: boolean
}

/** run 的轻量投影（响应里的 `run: {id, status}`；宿主没接线 / run 已不存在时为 null） */
export interface SessionRunRef {
  id: string
  status: string
}

/** R7（Agent 逐个审批）· `POST /api/v1/agent-sessions/:id/approve` 的结果 */
export interface SessionApproveResult {
  /** 放行后的会话视图（`idle`，若编排器已开下一 turn 则 `running`） */
  session: SessionView
  run: SessionRunRef | null
  /** 同 run 里下一个 `created|running` 会话（`updated_at ASC` 最早的一个；没有则 null） */
  next_session: SessionView | null
}

/** R7（Agent 逐个审批）· `POST /api/v1/agent-sessions/:id/reject` 的结果 */
export interface SessionRejectResult {
  /** **新**会话视图（`parent_session_id` 指向被拒的那个） */
  session: SessionView
  previous_session_id: string
  copied_messages: number
  /** `note` 是否作为 `user_message` 投给了新会话 */
  note_queued: boolean
  run: SessionRunRef | null
}

export interface AgentSessionManagerOptions {
  registry: AgentSessionRegistry
  /** 缺省按 registry 新建（`runStep` 走真实 `runAgentStep`） */
  runtime?: AgentSessionRuntime
  events?: AgentSessionEventBus
  limiter?: SessionConcurrencyLimiter
  now?: () => string
  log?: (message: string, detail?: unknown) => void
  /** 单个会话的 step 组装（standalone 必需；attached 由 `pipelineEngine` 自己组装） */
  buildStep?: SessionStepBuilder
  /** `restart{clean_workspace:true}` 的工作区复位（缺省跳过） */
  resetWorkspace?: (session: AgentSessionRecord) => boolean | void
  /** attached 会话的 input 路由（store 注入 → `pipelineEngine.submitSessionInput`） */
  routeAttachedInput?: (
    session: AgentSessionRecord,
    input: { text: string; kind: SessionInputKind; input_id: string },
  ) => { queued: boolean; queue_length?: number } | void
  /** attached 会话 restart 后让编排器重做该节点（store 注入） */
  onAttachedRestart?: (previous: AgentSessionRecord, next: AgentSessionRecord) => void
  /** `stop{kill_container_procs:true}` 的进程组清理（缺省 warn + skip） */
  killContainerProcs?: (session: AgentSessionRecord) => Promise<SessionKillResult> | SessionKillResult
  /** standalone 建会话时的容器存活检查（缺省不检查） */
  isContainerRunning?: (containerId: string) => Promise<boolean>
  /** 工作区 / 容器解析（standalone `POST /` 用；缺省用请求体里的值） */
  resolveSessionEnv?: (input: {
    projectId: string
    pipelineId: string | null
  }) => { workspacePath?: string | null; containerId?: string | null }
  /**
   * R5（§1）· attached 会话 `resume` —— 放行该会话的审阅 checkpoint。
   *
   * attached 会话的下一 turn 必须由**编排器**装配（prompt / 工具表 / policy 都在 `pipelineEngine`），
   * 所以这里只把「放行」交给宿主，不在会话层自己起 turn（standalone 仍然由 `buildStep` 起）。
   * 返回 `false`（或抛错）时回落为「只把状态从 `awaiting_input` 置回 `idle`」。
   */
  routeAttachedResume?: (
    session: AgentSessionRecord,
    options: { reason?: string },
  ) => boolean | void
  /**
   * R7（Agent 逐个审批）· attached 会话 `approve` —— 放行该会话的审阅 checkpoint 并让 run 推进。
   *
   * 与 `routeAttachedResume` 分开是因为语义多一步：**先收口该会话的 in-turn 等待者**
   * （回滚配置下 `waitForReview` 就地挂起的 Promise），再走 `releaseSessionCheckpoint` /
   * `control('advance')`。返回 `false`（或抛错）= 编排器没推进 → manager 回落为「只把状态
   * `awaiting_input` 置回 `idle`」。
   */
  routeAttachedApprove?: (session: AgentSessionRecord, options: { reason?: string }) => boolean | void
  /** R7：run 状态投影（响应里的 `run: {id, status}`；缺省 → `run` 为 null） */
  getRunStatus?: (pipelineId: string) => string | null
  /** R5（§4）：run 级生效档位（`base`；缺省读 `PAPER_FACTORY_RUNTIME_PROFILE`） */
  getBaseRuntimeProfile?: () => RuntimeProfile | null
  /** R5（§1）：会话没设 `execution_mode` 时继承的 run 级值（缺省 `auto`） */
  getRunExecutionMode?: (session: AgentSessionRecord) => string | null
  /** R5（§3）：审批归属（`store` 注入；缺省 → 空列表 + 404） */
  approvals?: SessionApprovalPort
  /**
   * Runner 层：会话没显式绑定引擎时，按全局路由（配置中心 + 环境变量）解析。
   * 返回 `null` = 用默认引擎 `DEFAULT_AGENT_RUNNER_CONFIG`（`claude_code` + 项目容器内）。
   */
  resolveSessionRunner?: (session: AgentSessionRecord) => AgentRunnerConfig | null
  /**
   * Runner 层：真正执行一步的外部 CLI 执行器（缺省 `runStepWithRunner` = 真实子进程）。
   * 测试注入替身即可在没有 claude / codex 的机器上跑会话生命周期用例。
   */
  runStepWithRunner?: RunnerStepExecutor
}

export interface CreateSessionRequest {
  projectId: string
  roleId: string
  stage: number
  pipelineId?: string | null
  nodeId?: string | null
  scopeKey?: string | null
  attemptNo?: number | null
  mode?: SessionMode
  workspacePath?: string | null
  containerId?: string | null
  executionMode?: string | null
  runtimeProfile?: string | null
  /** Runner 层：本会话绑定的执行引擎（缺省 = 按全局路由解析，默认 claude_code） */
  runnerConfig?: AgentRunnerConfig | null
}
/** queue 里没有输入时的默认指令（standalone `start` 首轮） */
const DEFAULT_STANDALONE_INSTRUCTION = '（调试会话）请先阅读工作区现状，等待控制台下发具体任务。'

/** R7 · `approve` / `reject` 的 `note` 上限（超长**截断**，不报错） */
export const MAX_SESSION_NOTE = 2000

/**
 * R7 · `note` 归一化：`trim` → 空则 `null`（= 只重做，不投消息）；超长截断到 `MAX_SESSION_NOTE`。
 */
export function sessionNote(raw: unknown): string | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  return text.length > MAX_SESSION_NOTE ? text.slice(0, MAX_SESSION_NOTE) : text
}

/** R7 · ISO 时间字符串升序比较（`next_session` 的稳定排序用） */
function compareIso(a: string | null | undefined, b: string | null | undefined): number {
  const left = String(a ?? '')
  const right = String(b ?? '')
  if (left === right) return 0
  return left < right ? -1 : 1
}

export class AgentSessionManager {
  readonly registry: AgentSessionRegistry
  readonly runtime: AgentSessionRuntime
  readonly events: AgentSessionEventBus
  readonly limiter: SessionConcurrencyLimiter
  private readonly options: AgentSessionManagerOptions
  private readonly log: (message: string, detail?: unknown) => void
  /** 每个 in-flight turn 的取消句柄（`stop` 用；与 `run.abort` 同款语义） */
  private readonly abortControllers = new Map<string, AbortController>()
  /** session → in-flight turn（**同步**登记，用于「同会话并发 start 只跑一个 turn」的 409 判定） */
  private readonly inflight = new Map<string, Promise<SessionTurnResult>>()
  /** turn 结束后要落到的状态（`pause` / `stop` 在 turn 中途请求时用） */
  private readonly settleAfterTurn = new Map<string, 'paused' | 'stopped'>()
  private readonly pauseRequested = new Set<string>()
  /** session → 内存 steer 队列（**数组本体**贯穿整个 turn，drain 就地删除） */
  private readonly queues = new Map<string, TurnInput[]>()
  /** session → 当前 turn 正在用的队列本体（`input` 打到这个数组上，drain 点才看得到） */
  private readonly activeQueues = new Map<string, TurnInput[]>()

  constructor(options: AgentSessionManagerOptions) {
    this.options = options
    this.registry = options.registry
    // 事件总线先建：runtime 的 `emit` 要往它上面发（否则 `turn_*` / `awaiting_input` 都进不了事件流）
    this.events = options.events ?? new AgentSessionEventBus()
    this.runtime =
      options.runtime ??
      new AgentSessionRuntime({
        registry: options.registry,
        log: options.log,
        emit: (event) => this.events.publishRuntimeEvent(event),
        // Phase 2（UCIP）：Runner 的细粒度事件直接落到会话事件流（高频增量只广播、不进回放缓冲）
        onUcipEvent: (sessionId, event) => {
          this.events.publish(sessionId, event.type, ucipPayload(event))
        },
      })
    this.limiter = options.limiter ?? new SessionConcurrencyLimiter()
    this.log = options.log ?? (() => undefined)
  }

  // ---------------------------------------------------------------------------
  // 查询
  // ---------------------------------------------------------------------------

  /** 取会话（不存在 → 404） */
  requireSession(id: string): AgentSessionRecord {
    const record = this.registry.load(id)
    if (!record) {
      throw new SessionLifecycleError(404, 'session_not_found', `Agent 会话不存在: ${id}`)
    }
    return record
  }

  sessionView(record: AgentSessionRecord): SessionView {
    const profile = this.sessionProfile(record)
    const mode = this.effectiveExecutionMode(record)
    // Runner 层：解析一次即可（显式绑定 > 全局路由 > 默认引擎 claude_code）
    const runnerConfig = this.effectiveRunnerConfig(record)
    return {
      session_id: record.id,
      id: record.id,
      pipeline_id: record.pipeline_id,
      project_id: record.project_id,
      stage: record.stage,
      role_id: record.role_id,
      node_id: record.node_id,
      scope_key: record.scope_key,
      attempt_no: record.attempt_no,
      parent_session_id: record.parent_session_id,
      mode: record.mode,
      status: record.status,
      execution_mode: record.execution_mode,
      runtime_profile: record.runtime_profile,
      effective_profile: {
        approval_policy: profile.profile.approval_policy,
        sandbox_mode: profile.profile.sandbox_mode,
        name: profile.profile.name ?? null,
        source: profile.source,
        override: record.runtime_profile,
        ...(profile.warning ? { warning: profile.warning } : {}),
      },
      effective_execution_mode: mode.mode,
      execution_mode_source: mode.source,
      workspace_path: record.workspace_path,
      container_id: record.container_id,
      // Runner 层：本会话生效的执行引擎（CLI-Only，缺省 claude_code）
      runner_kind: runnerConfig.kind,
      execution_target: resolveExecTarget(runnerConfig),
      cli_session_id: record.cli_session_id ?? null,
      cli_runner_kind: record.cli_runner_kind ?? null,
      budget: record.budget,
      usage: record.usage,
      turn_count: record.turn_count,
      created_at: record.created_at,
      updated_at: record.updated_at,
      closed_at: record.closed_at,
      pause_requested: this.pauseRequested.has(record.id),
      in_flight: this.inflight.has(record.id),
      last_event_seq: this.events.lastSeq(record.id),
      allowed_actions: sessionAllowedActions(record.status, record.mode),
    }
  }

  // ---------------------------------------------------------------------------
  // R5（§1 / §4）· 会话级执行模式与档位
  // ---------------------------------------------------------------------------

  /** run 级 base 档位（宿主注入；缺省读 env，与 `pipelineEngine` 构造时同源） */
  baseRuntimeProfile(): RuntimeProfile {
    return this.options.getBaseRuntimeProfile?.() ?? resolveRuntimeProfile(process.env)
  }

  /**
   * Runner 层：本会话**生效**的执行引擎（永不返回 null）。
   * 优先级：会话显式绑定 > 宿主全局路由（配置中心 + 环境变量）> 默认引擎 `claude_code`。
   */
  effectiveRunnerConfig(record: AgentSessionRecord): AgentRunnerConfig {
    const explicit = record.runner_config ?? null
    if (explicit) return explicit
    try {
      return this.options.resolveSessionRunner?.(record) ?? { ...DEFAULT_AGENT_RUNNER_CONFIG }
    } catch (err) {
      this.log('[agent-session] Runner 路由解析失败（回落默认引擎 claude_code）', err)
      return { ...DEFAULT_AGENT_RUNNER_CONFIG }
    }
  }

  /** 该会话的**生效档位**（session 覆盖 → 角色收紧 → run 级；只允许收紧） */
  sessionProfile(record: AgentSessionRecord): SessionRuntimeResolution {
    return resolveSessionRuntimeProfile(
      this.baseRuntimeProfile(),
      record.role_id,
      record.runtime_profile,
    )
  }

  /** 该会话的**生效执行模式**（`session.execution_mode` → run 级 → `auto`） */
  effectiveExecutionMode(record: AgentSessionRecord): {
    mode: 'auto' | 'manual'
    source: 'session' | 'run'
  } {
    const own = record.execution_mode
    if (own === 'manual' || own === 'auto') return { mode: own, source: 'session' }
    const inherited = this.options.getRunExecutionMode?.(record) ?? null
    return { mode: inherited === 'manual' ? 'manual' : 'auto', source: 'run' }
  }

  /**
   * R5（§1）· `PATCH /:id/mode`：写 `agent_sessions.execution_mode`（`null` = 继承 run）。
   */
  setExecutionMode(id: string, mode: string | null): SessionView {
    const record = this.requireSession(id)
    const normalized =
      mode === null || mode === undefined || String(mode).trim() === ''
        ? null
        : String(mode).trim().toLowerCase()
    if (normalized !== null && normalized !== 'auto' && normalized !== 'manual') {
      throw new SessionLifecycleError(
        422,
        'invalid_request',
        `非法的 execution_mode: ${String(mode)}（允许 auto / manual / null=继承 run）`,
      )
    }
    const updated = this.registry.patch(id, { executionMode: normalized }) ?? record
    const effective = this.effectiveExecutionMode(updated)
    this.events.publish(id, 'session_updated', {
      execution_mode: normalized,
      effective_execution_mode: effective.mode,
      execution_mode_source: effective.source,
    })
    return this.sessionView(updated)
  }

  /**
   * R5（§4）· `PATCH /:id/profile`：写 `agent_sessions.runtime_profile`（`null` = 继承 run）。
   *
   * **放宽会被静默收紧**：值照写（用户的意图留档），但生效值仍是 `base`，并在响应里给
   * `warning: 'profile_cannot_be_loosened'`。改不动的安全边界只能靠 env 改，不能按 agent 改。
   */
  setRuntimeProfile(id: string, name: string | null): { session: SessionView; warning?: string } {
    const record = this.requireSession(id)
    const normalized =
      name === null || name === undefined || String(name).trim() === ''
        ? null
        : String(name).trim().toLowerCase()
    if (normalized !== null && !isRuntimeProfileName(normalized)) {
      throw new SessionLifecycleError(
        422,
        'invalid_request',
        `非法的 runtime_profile: ${String(name)}（允许 yolo / strict / legacy / readonly / null=继承 run）`,
      )
    }
    const updated = this.registry.patch(id, { runtimeProfile: normalized }) ?? record
    const resolution = this.sessionProfile(updated)
    this.events.publish(id, 'session_updated', {
      runtime_profile: normalized,
      effective_profile: {
        approval_policy: resolution.profile.approval_policy,
        sandbox_mode: resolution.profile.sandbox_mode,
        name: resolution.profile.name ?? null,
        source: resolution.source,
      },
      ...(resolution.warning ? { warning: resolution.warning } : {}),
    })
    return {
      session: this.sessionView(updated),
      ...(resolution.warning ? { warning: resolution.warning } : {}),
    }
  }

  listSessions(filter: {
    pipelineId?: string | null
    projectId?: string | null
    status?: SessionStatus | null
    limit?: number
  } = {}): SessionView[] {
    const limit = Math.max(1, Math.min(500, Math.floor(filter.limit ?? 200)))
    const records = this.registry
      .list({
        ...(filter.pipelineId !== undefined ? { pipelineId: filter.pipelineId } : {}),
        ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
        ...(filter.status !== undefined && filter.status !== null ? { status: filter.status } : {}),
      })
      .slice(0, limit)
    return records.map((record) => this.sessionView(record))
  }

  /** transcript 分页（默认 100，上限 500） */
  messages(
    id: string,
    options: { beforeSeq?: number | null; limit?: number } = {},
  ): {
    session_id: string
    items: Array<{
      message_id: string
      seq: number
      role: string
      kind: string | null
      content: string
      created_at: string
    }>
    total: number
    has_more: boolean
    next_before_seq: number | null
  } {
    this.requireSession(id)
    const page = this.registry.pageMessages(id, options)
    return {
      session_id: id,
      items: page.items.map((row) => ({
        message_id: row.id,
        seq: row.seq,
        role: row.role,
        kind: row.kind ?? null,
        content: row.content,
        created_at: row.created_at,
      })),
      total: page.total,
      has_more: page.has_more,
      next_before_seq: page.items.length > 0 ? (page.items[0]?.seq ?? null) : null,
    }
  }

  limiterSnapshot(): SessionLimiterSnapshot {
    return this.limiter.snapshot()
  }

  inflightCount(): number {
    return this.inflight.size
  }

  isInFlight(id: string): boolean {
    return this.inflight.has(id)
  }

  /** 当前 turn 正在用的 steer 队列本体（测试断言「同一数组引用」用） */
  activeQueue(id: string): TurnInput[] | undefined {
    return this.activeQueues.get(id)
  }

  pauseIsRequested(id: string): boolean {
    return this.pauseRequested.has(id)
  }

  /** 最近事件帧（WS 冷启动 / 测试用） */
  recentEvents(id: string, fromSeq = 0): SessionEventFrame[] {
    return this.events.replay(id, fromSeq)
  }

  // ---------------------------------------------------------------------------
  // 建立
  // ---------------------------------------------------------------------------

  /** `POST /api/v1/agent-sessions` */
  async createSession(input: CreateSessionRequest): Promise<AgentSessionRecord> {
    const projectId = String(input.projectId ?? '').trim()
    if (!projectId) {
      throw new SessionLifecycleError(400, 'invalid_request', 'project_id 必填')
    }
    const roleId = String(input.roleId ?? '').trim()
    if (!roleId) throw new SessionLifecycleError(400, 'invalid_request', 'role_id 必填')
    const stage = Number(input.stage)
    if (!Number.isFinite(stage) || stage < 1) {
      throw new SessionLifecycleError(400, 'invalid_request', 'stage 必须是 >= 1 的整数')
    }
    const mode: SessionMode = input.mode === 'standalone' ? 'standalone' : 'attached'
    if (mode === 'attached' && !input.pipelineId) {
      throw new SessionLifecycleError(
        422,
        'invalid_request',
        'attached 会话必须给 pipeline_id（脱离编排请用 mode=standalone）',
      )
    }

    const pipelineId = mode === 'standalone' ? null : (input.pipelineId ?? null)
    const resolvedEnv = this.options.resolveSessionEnv?.({ projectId, pipelineId }) ?? {}
    const workspacePath = input.workspacePath ?? resolvedEnv.workspacePath ?? null
    const containerId = input.containerId ?? resolvedEnv.containerId ?? null

    // §3：standalone 也需要真实沙箱；容器没起来就别建（与 store 的容器守卫同语义）
    if (containerId && this.options.isContainerRunning) {
      let alive = false
      try {
        alive = await this.options.isContainerRunning(containerId)
      } catch (err) {
        this.log('[agent-session] 容器存活检查失败（按未运行处理）', err)
        alive = false
      }
      if (!alive) {
        throw new SessionLifecycleError(
          409,
          'container_not_running',
          `容器未运行（${containerId}），请先启动项目容器再建会话`,
          { container_id: containerId },
        )
      }
    }

    const record = this.registry.create({
      projectId,
      pipelineId,
      roleId,
      stage: Math.floor(stage),
      nodeId: mode === 'standalone' ? null : (input.nodeId ?? null),
      scopeKey: mode === 'standalone' ? (input.scopeKey ?? null) : (input.scopeKey ?? null),
      attemptNo: input.attemptNo ?? null,
      mode,
      workspacePath,
      containerId,
      executionMode: input.executionMode ?? null,
      runtimeProfile: input.runtimeProfile ?? null,
      runnerConfig: input.runnerConfig ?? null,
    })
    this.events.publish(record.id, 'session_created', {
      mode: record.mode,
      pipeline_id: record.pipeline_id,
      role_id: record.role_id,
      node_id: record.node_id,
      scope_key: record.scope_key,
    })
    return record
  }

  // ---------------------------------------------------------------------------
  // 控制面
  // ---------------------------------------------------------------------------

  /** `start`：`{resume:true}` 用现有 transcript 续跑；否则只允许 `created` 首轮 */
  startSession(id: string, options: { resume?: boolean } = {}): SessionView {
    const record = this.requireSession(id)
    const resume = Boolean(options.resume)
    // 先判 in-flight：并发 start 的语义是「已经有一个 turn 在跑」，比状态机更具体
    this.ensureInFlightFree(record)
    assertAction(record.status, 'start', { resume })
    this.ensureStandaloneRunnable(record)
    this.pauseRequested.delete(id)
    this.settleAfterTurn.delete(id)
    this.launchTurn(record, resume ? 'resume' : 'start')
    return this.sessionView(this.requireSession(id))
  }

  /**
   * `pause`：**不硬杀**当前 turn（避免半截工具调用），置 `pause_requested`，
   * turn 跑完再进 `paused`；没有 in-flight turn 时直接置 `paused`。幂等。
   */
  pauseSession(id: string): SessionView {
    const record = this.requireSession(id)
    if (record.status === 'paused') return this.sessionView(record)
    assertAction(record.status, 'pause')
    if (record.status === 'running' || this.inflight.has(id)) {
      this.pauseRequested.add(id)
      this.settleAfterTurn.set(id, 'paused')
      this.events.publish(id, 'session_status', {
        status: 'running',
        pause_requested: true,
        note: '当前 turn 跑完进入 paused',
      })
      return this.sessionView(record)
    }
    this.pauseRequested.delete(id)
    const updated = this.registry.setStatus(id, 'paused')
    this.events.publish(id, 'session_status', { status: 'paused', reason: 'pause' })
    return this.sessionView(updated ?? record)
  }

  /**
   * `resume`：`paused` / `awaiting_input` → 新 turn。
   *
   * R5（§2）：attached 会话的审阅 checkpoint **必须由编排器放行**（prompt / 工具表 / policy 在
   * `pipelineEngine` 手里，会话层自己拼不出下一 turn）。所以：
   * - attached → 交给 `releaseSession`（宿主 `routeAttachedResume` 决定是否立刻推进节点）；
   * - standalone（或没有宿主）→ 走原来 `launchTurn` 的 standalone 路径。
   */
  resumeSession(id: string): SessionView {
    const record = this.requireSession(id)
    assertAction(record.status, 'resume')
    this.ensureInFlightFree(record)
    if (record.mode === 'attached') {
      return this.releaseSession(id, { reason: 'resume' })
    }
    this.ensureStandaloneRunnable(record)
    this.pauseRequested.delete(id)
    this.settleAfterTurn.delete(id)
    this.launchTurn(record, 'resume')
    return this.sessionView(this.requireSession(id))
  }

  /**
   * R5（§1 / §2）· **放行 checkpoint**：`awaiting_input` → `idle`。
   *
   * 这是「每个 Agent 会话一个闸门」的放行原语：只动**这一个**会话的状态（另一个会话的
   * `awaiting_input` 不受影响），并广播 `session_released` 事件。幂等（非 `awaiting_input` 不动）。
   *
   * attached 会话会先请宿主放行（`routeAttachedResume`：应用 `deferred_goto` / 踢一次调度）；
   * 宿主没接线或拒绝时退化为纯状态放行。
   */
  releaseSession(id: string, options: { reason?: string } = {}): SessionView {
    const record = this.requireSession(id)
    const reason = options.reason ?? 'manual_review_released'
    if (record.mode === 'attached' && this.options.routeAttachedResume) {
      let routed: boolean | void
      try {
        routed = this.options.routeAttachedResume(record, { reason })
      } catch (err) {
        this.log('[agent-session] attached resume 交给编排器失败（回退为纯状态放行）', err)
        routed = false
      }
      if (routed !== false) {
        // 编排器可能已经推进了状态（它自己开了下一 turn）：按最新记录回显
        const latest = this.requireSession(id)
        if (latest.status !== 'awaiting_input') return this.sessionView(latest)
      }
    }
    if (record.status !== 'awaiting_input') return this.sessionView(record)
    return this.forceRelease(id, reason)
  }

  // ---------------------------------------------------------------------------
  // R7（Agent 逐个审批）· approve / reject
  // ---------------------------------------------------------------------------

  /**
   * R7 · `POST /api/v1/agent-sessions/:id/approve`：放行该会话的审阅 checkpoint，让 pipeline 继续到下一个节点。
   *
   * 复用链（不新造推进逻辑）：
   * 宿主 `routeAttachedApprove` → `pipelineEngine.approveSessionCheckpoint` →
   * 先 resolve 该会话的 in-turn 等待者（`reviewWaiters`）→ `control('advance')` →
   * `releaseSessionCheckpoint` → `hooks.releaseSession` → `manager.releaseSession`。
   *
   * 幂等：非 `awaiting_input` 一律 409 `not_awaiting_input`（**不**静默成功）。
   */
  approveSession(id: string, options: { note?: string; reason?: string } = {}): SessionApproveResult {
    const record = this.requireAttachedAwaiting(id)
    const note = sessionNote(options.note)
    const reason = options.reason ?? 'approve'
    let advanced = false
    if (this.options.routeAttachedApprove) {
      try {
        advanced = this.options.routeAttachedApprove(record, { reason }) !== false
      } catch (err) {
        this.log('[agent-session] approve 交给编排器失败（回退为纯状态放行）', err)
        advanced = false
      }
    }
    // 宿主没接线 / 明确没推进（run 已终态、会话不属于任何 run）→ 用既有 release 路径兜底
    if (!advanced) this.releaseSession(id, { reason })
    // 兜底：编排器推进了但放行的是**别的**会话（`advance` 的兼容路由）→ 这里仍然只收口这一个
    const latest = this.requireSession(id)
    const view =
      latest.status === 'awaiting_input' ? this.forceRelease(id, reason) : this.sessionView(latest)
    this.events.publish(id, 'session_approved', {
      ...(note ? { note } : {}),
      run_id: record.pipeline_id,
      session_status: view.status,
      advanced,
    })
    return { session: view, run: this.runRefFor(record), next_session: this.nextSessionFor(record) }
  }

  /**
   * R7 · `POST /api/v1/agent-sessions/:id/reject`：把这个节点重做。
   *
   * 三步，全部复用既有能力（不新增数据表）：
   * 1. `restartSession({keep_transcript:true, clean_workspace:false})` 派生新会话（`parent_session_id` → 旧 id）；
   *    宿主 `onAttachedRestart` 顺手调 `pipelineEngine.redoNodeForSession`，把该节点在跑的 attempt 标
   *    `interrupted`（序号不回退，`node_status` 置回 `pending`），编排器下一轮因此重跑该节点；
   * 2. `note` 非空 → 作为 `user_message` 投给**新会话**（`sendInput`；attached 走
   *    `submitSessionInput`，留在新会话的 steer 队列 / `agent_inbox` 里等下一个 turn drain）；
   * 3. 往**被拒的**会话事件流写 `session_rejected`（payload 带 `note?` 与新会话 id）。
   */
  rejectSession(id: string, options: { note?: string } = {}): SessionRejectResult {
    const record = this.requireAttachedAwaiting(id)
    const note = sessionNote(options.note)
    // 该节点重做：restart 派生新会话（保留 transcript，不复位工作区）
    const restarted = this.restartSession(id, { keepTranscript: true, cleanWorkspace: false })
    const nextId = restarted.session.id
    let noteQueued = false
    if (note) {
      try {
        this.sendInput(nextId, { text: note, kind: 'user_message' })
        noteQueued = true
      } catch (err) {
        this.log('[agent-session] reject 附言投递失败（节点已重做，附言丢弃）', err)
      }
    }
    this.events.publish(id, 'session_rejected', {
      ...(note ? { note } : {}),
      previous_session_id: id,
      new_session_id: nextId,
      note_queued: noteQueued,
    })
    return {
      session: this.sessionView(this.requireSession(nextId)),
      previous_session_id: id,
      copied_messages: restarted.copied_messages,
      note_queued: noteQueued,
      run: this.runRefFor(record),
    }
  }

  // ---------------------------------------------------------------------------
  // R5（§3）· 审批归属到会话
  // ---------------------------------------------------------------------------

  /** `GET /:id/approvals`：按 `agent_session_id` 过滤（旧数据 `NULL` 只在 run 级端点出现） */
  listApprovals(
    id: string,
    options: { status?: 'pending' | 'all' } = {},
  ): { session_id: string; items: SessionApprovalItem[]; pending: number } {
    this.requireSession(id)
    const port = this.options.approvals
    if (!port) return { session_id: id, items: [], pending: 0 }
    const listed = port.list(id)
    const items =
      options.status === 'pending'
        ? listed.items.filter((item) => item.status === 'pending')
        : listed.items
    return { session_id: id, items, pending: listed.pending }
  }

  /**
   * `POST /:id/approvals/:approvalId/decision`：内部复用 run 级决策逻辑（`store.decideApproval`），
   * 这里只加「这条审批必须属于本会话（或旧数据 `NULL`）」的归属校验与事件广播。
   */
  decideApproval(
    id: string,
    approvalId: string,
    choice: unknown,
    note?: string,
  ): { session_id: string; approval: SessionApprovalItem; routed_to: 'session' | 'run' } {
    this.requireSession(id)
    const port = this.options.approvals
    if (!port) {
      throw new SessionLifecycleError(
        404,
        'approvals_unavailable',
        '审批归属未接线（宿主没有注入 approvals 端口）',
      )
    }
    if (!isSessionApprovalChoice(choice)) {
      throw new SessionLifecycleError(
        422,
        'invalid_request',
        `非法的 choice: ${String(choice)}（允许 allow_once / allow_for_run / allow_rule / deny）`,
      )
    }
    const decided: SessionApprovalDecision = port.decide({
      sessionId: id,
      approvalId,
      choice,
      ...(note ? { note } : {}),
    })
    this.notifyApproval(id, 'approval_decided', {
      approval_id: approvalId,
      decision: decided.approval.decision,
      scope: decided.approval.scope,
      decided_by: decided.approval.decided_by,
      routed_to: decided.routed_to,
    })
    return { session_id: id, approval: decided.approval, routed_to: decided.routed_to }
  }

  /** 审批事件写入会话事件流（宿主在策略层发起审批时调用：`approval_requested|approval_decided`） */
  notifyApproval(
    sessionId: string,
    type: 'approval_requested' | 'approval_decided',
    payload: Record<string, unknown>,
  ): void {
    try {
      this.events.publish(sessionId, type, payload)
    } catch (err) {
      this.log('[agent-session] 审批事件广播失败（忽略）', err)
    }
  }

  /**
   * Phase 5：MCP `pf_report_blocked` 的会话侧回执 —— 广播 `cli.blocked`，
   * 前端 `ActionNeededBanner` 立刻弹出「需要人工介入」提示（不改变会话状态机）。
   */
  notifyBlocked(sessionId: string, payload: Record<string, unknown>): void {
    try {
      this.events.publish(sessionId, 'cli.blocked', payload)
    } catch (err) {
      this.log('[agent-session] 阻塞事件广播失败（忽略）', err)
    }
  }

  /**
   * Phase 6：MCP `pf_request_approval` 的会话侧回执 —— 广播 `cli.approval.requested|resolved`。
   *
   * 前端 `ucipReducer` 把 requested 归约成行内审批栏（`[Y]/[A]/[N]`），resolved 就地回填决定；
   * 用户的点击走既有 `POST /:id/approvals/:approvalId/decision`，由 `ApprovalStore` 唤醒挂起的 MCP 请求。
   */
  notifyCliApproval(
    sessionId: string,
    phase: 'requested' | 'resolved',
    payload: Record<string, unknown>,
  ): void {
    try {
      this.events.publish(sessionId, `cli.approval.${phase}`, payload)
    } catch (err) {
      this.log('[agent-session] 审批事件广播失败（忽略）', err)
    }
  }

  /** `stop`：abort 当前 turn → `stopped`；幂等 */
  async stopSession(
    id: string,
    options: { killContainerProcs?: boolean } = {},
  ): Promise<SessionStopResult> {
    const record = this.requireSession(id)
    const alreadyStopped = record.status === 'stopped'
    let kill: SessionKillResult | null = null
    if (!alreadyStopped) {
      assertAction(record.status, 'stop')
      this.pauseRequested.delete(id)
      this.settleAfterTurn.set(id, 'stopped')
      const controller = this.abortControllers.get(id)
      if (controller && !controller.signal.aborted) {
        try {
          controller.abort(new Error('用户停止会话'))
        } catch {
          /* abort 本身不抛，兜底 */
        }
      }
      this.registry.setStatus(id, 'stopped')
      this.events.publish(id, 'session_status', { status: 'stopped', reason: 'stop' })
    }
    if (options.killContainerProcs) kill = await this.killContainerProcs(record)
    return {
      session: this.sessionView(this.requireSession(id)),
      already_stopped: alreadyStopped,
      kill_container_procs: kill,
    }
  }

  /**
   * Phase 2 · 跨 CLI 热切换（`PATCH /api/v1/agent-sessions/:id/runner`）。
   *
   * 语义：
   * 1. 只允许在**会话空闲**时切换（`running` → 409，先 interrupt / stop）；
   * 2. 清空旧 `cli_session_id`（别的 CLI 的会话文件互不通用）；
   * 3. 生成 Handoff Digest 并写入 transcript（下一 turn 的 `historySeed` 自带交接上下文）；
   * 4. 发布 `runner_switched` 事件（前端据此刷新引擎徽标并提示「已交接」）。
   */
  switchRunner(
    id: string,
    patch: {
      runnerKind?: string | null
      executionTarget?: string | null
      sandbox?: string | null
      model?: string | null
      binary?: string | null
      /** 关掉自动交接（默认生成） */
      handoff?: boolean
    } = {},
  ): { session: SessionView; previous_runner_kind: string; handoff: HandoffDigest | null } {
    const record = this.requireSession(id)
    if (record.status === 'running' || this.inflight.has(id)) {
      throw new SessionLifecycleError(
        409,
        'session_busy',
        '会话正在执行 turn：请先 interrupt 或等它跑完再切换引擎',
      )
    }
    const previous = this.effectiveRunnerConfig(record)
    const next: AgentRunnerConfig = {
      ...previous,
      ...(patch.runnerKind ? { kind: normalizeRunnerKind(patch.runnerKind) ?? previous.kind } : {}),
      ...(patch.executionTarget
        ? { execution_target: patch.executionTarget as AgentRunnerConfig['execution_target'] }
        : {}),
      ...(patch.sandbox ? { sandbox: patch.sandbox as AgentRunnerConfig['sandbox'] } : {}),
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.binary ? { binary: patch.binary } : {}),
    }
    const switched = previous.kind !== next.kind
    const written = this.registry.setRunnerConfig(id, next, { clearCliSession: true }) ?? record

    let handoff: HandoffDigest | null = null
    if (switched && patch.handoff !== false) {
      try {
        handoff = buildHandoffDigest({
          sessionId: id,
          fromKind: previous.kind,
          toKind: next.kind,
          roleId: record.role_id,
          messages: handoffMessagesOf(this.registry.history(id, { limit: 24 })),
          workspaceRoot: record.workspace_path,
          now: this.options.now,
        })
        // 交接摘要写进 transcript：下一 turn 的 historySeed 自动带上（对新 CLI 就是「前情提要」）
        this.registry.appendMessage(id, {
          role: 'user',
          content: handoff.digest,
          kind: 'handoff',
        })
      } catch (err) {
        this.log('[agent-session] Handoff Digest 生成失败（忽略，切引擎照常生效）', err)
      }
    }
    this.events.publish(id, 'runner_switched', {
      from: previous.kind,
      to: next.kind,
      execution_target: resolveExecTarget(next),
      handoff: handoff ? { goal: handoff.goal, recent_count: handoff.recent_count } : null,
    })
    return {
      session: this.sessionView(this.requireSession(written.id)),
      previous_runner_kind: previous.kind,
      handoff,
    }
  }

  /**
   * Phase 2 · 会话级优雅中断（`POST /api/v1/agent-sessions/:id/interrupt`）。
   *
   * 与 `stopSession` 的区别：**不关会话**。向正在跑的 CLI 子进程发 `SIGINT`（宽限后 SIGTERM），
   * turn 干净收口回 `idle` 并保留 `cli_session_id` —— 用户可以立刻补一句继续聊。
   */
  interruptSession(id: string): { session: SessionView; interrupted: boolean } {
    const record = this.requireSession(id)
    const running = this.inflight.has(id) || record.status === 'running'
    const hit = interruptChild(id)
    if (!hit) {
      const controller = this.abortControllers.get(id)
      if (running && controller && !controller.signal.aborted) {
        try {
          controller.abort(new Error('用户中断会话（无 CLI 子进程，走 AbortSignal）'))
        } catch {
          /* abort 本身不抛 */
        }
      }
    }
    this.events.publish(id, 'session_interrupted', {
      delivered: hit,
      status: record.status,
    })
    this.log('[agent-session] 会话中断', { session_id: id, sigint: hit, running })
    return { session: this.sessionView(this.requireSession(id)), interrupted: hit || running }
  }
  /**
   * `restart`：关旧会话（`closed_at`）→ 建新会话（`parent_session_id` 指向旧 id）。
   * - `keep_transcript:true`：复制旧 transcript，`usage` 归零、`turn_count=0`；
   * - `clean_workspace:true`：调用宿主的工作区复位；
   * - 运行中调用 → 409（要求先 stop）。
   */
  restartSession(
    id: string,
    options: { keepTranscript?: boolean; cleanWorkspace?: boolean } = {},
  ): SessionRestartResult {
    const record = this.requireSession(id)
    assertAction(record.status, 'restart')
    this.ensureInFlightFree(record)

    // 先关旧会话：否则 `findOrCreate` 还会挑到它
    this.registry.setStatus(id, 'stopped')
    this.pauseRequested.delete(id)
    this.settleAfterTurn.delete(id)
    this.queues.delete(id)
    this.activeQueues.delete(id)

    const next = this.registry.create({
      projectId: record.project_id,
      pipelineId: record.pipeline_id,
      roleId: record.role_id,
      stage: record.stage,
      nodeId: record.node_id,
      scopeKey: record.scope_key,
      attemptNo: record.attempt_no,
      mode: record.mode,
      workspacePath: record.workspace_path,
      containerId: record.container_id,
      executionMode: record.execution_mode,
      runtimeProfile: record.runtime_profile,
      parentSessionId: record.id,
      budget: record.budget,
    })

    let copied = 0
    if (options.keepTranscript) {
      try {
        copied = this.registry.copyTranscript(record.id, next.id)
      } catch (err) {
        this.log('[agent-session] 复制 transcript 失败（继续用新会话）', err)
      }
    }

    let workspaceReset = false
    if (options.cleanWorkspace) {
      try {
        workspaceReset = this.options.resetWorkspace?.(record) !== false
      } catch (err) {
        this.log('[agent-session] 工作区复位失败（继续）', err)
        workspaceReset = false
      }
    }

    this.events.publish(id, 'session_restarted', {
      new_session_id: next.id,
      keep_transcript: Boolean(options.keepTranscript),
      clean_workspace: Boolean(options.cleanWorkspace),
    })
    this.events.publish(next.id, 'session_created', {
      parent_session_id: record.id,
      keep_transcript: Boolean(options.keepTranscript),
    })

    if (record.mode === 'attached' && this.options.onAttachedRestart) {
      try {
        this.options.onAttachedRestart(record, next)
      } catch (err) {
        this.log('[agent-session] attached restart 同步编排失败（忽略）', err)
      }
    }

    return {
      session: this.sessionView(next),
      previous_session_id: record.id,
      copied_messages: copied,
      workspace_reset: workspaceReset,
    }
  }

  /**
   * `input`（§1）：写 `agent_inbox`；
   * - `idle|created|awaiting_input` → 立即开一个 turn；
   * - `running` → 打到**当前 turn 正在用的那个数组**上，下一个 drain 点生效；
   * - attached 会话交给宿主路由（`pipelineEngine.submitSessionInput`，同一个 steer 队列语义）。
   */
  sendInput(
    id: string,
    input: { text: string; kind?: SessionInputKind; inputId?: string },
  ): SessionInputResult {
    const record = this.requireSession(id)
    const text = String(input.text ?? '').trim()
    if (!text) throw new SessionLifecycleError(422, 'invalid_input', '输入内容不能为空')
    const kind: SessionInputKind =
      input.kind === 'system_note' || input.kind === 'goal_update' ? input.kind : 'user_message'
    assertAction(record.status, 'input')

    const queued = this.registry.pushInput(id, {
      kind,
      text,
      ...(input.inputId ? { inputId: input.inputId } : {}),
    })

    const running = record.status === 'running' || this.inflight.has(id)
    if (record.mode === 'attached' && this.options.routeAttachedInput) {
      let queueLength: number | undefined
      try {
        const routed = this.options.routeAttachedInput(record, {
          text,
          kind,
          input_id: queued.input_id,
        })
        if (routed && typeof routed.queue_length === 'number') queueLength = routed.queue_length
      } catch (err) {
        this.log('[agent-session] attached input 路由失败（收件箱已写入）', err)
        if (err instanceof SessionLifecycleError) throw err
      }
      const latest = this.requireSession(id)
      return {
        session_id: id,
        input_id: queued.input_id,
        kind,
        queued: true,
        deferred: running,
        started_turn: false,
        drained_at: null,
        queue_length: queueLength ?? this.registry.openInputs(id).length,
        status: latest.status,
      }
    }

    if (running) {
      // 关键：**复用同一数组引用**（R3 约束）——turn 内的 drain 点会就地删除它
      const active = this.activeQueues.get(id) ?? this.queueFor(id)
      if (!active.some((item) => item.input_id === queued.input_id)) active.push(queued)
      this.events.publish(id, 'user_input_queued', {
        input_id: queued.input_id,
        kind,
        deferred: true,
        queue_length: active.length,
      })
      return {
        session_id: id,
        input_id: queued.input_id,
        kind,
        queued: true,
        deferred: true,
        started_turn: false,
        drained_at: null,
        queue_length: active.length,
        status: this.requireSession(id).status,
      }
    }

    this.ensureStandaloneRunnable(record)
    this.pauseRequested.delete(id)
    this.settleAfterTurn.delete(id)
    // `awaiting_input` 等同放行（§2：input/resume → running）
    this.launchTurn(record, 'input')
    this.events.publish(id, 'user_input_queued', {
      input_id: queued.input_id,
      kind,
      deferred: false,
      queue_length: this.queueFor(id).length,
    })
    return {
      session_id: id,
      input_id: queued.input_id,
      kind,
      queued: true,
      deferred: false,
      started_turn: true,
      drained_at: null,
      queue_length: this.queueFor(id).length,
      status: this.requireSession(id).status,
    }
  }

  // ---------------------------------------------------------------------------
  // 编排协作（§4）
  // ---------------------------------------------------------------------------

  /**
   * 编排器到某节点前问一句「这个节点的会话让不让推进」。
   * 返回 `null` = 放行；否则给 run 级状态投影（复用现有 UI 语义）。
   */
  nodeGate(input: {
    pipelineId: string
    nodeId: string | null
    scopeKey: string | null
  }): { session: AgentSessionRecord; run_status: 'paused' | 'awaiting_review' } | null {
    if (!input.nodeId) return null
    let found: AgentSessionRecord | null = null
    try {
      found = this.registry.findAttached({
        pipelineId: input.pipelineId,
        nodeId: input.nodeId,
        scopeKey: input.scopeKey,
      })
    } catch (err) {
      this.log('[agent-session] 读取节点会话失败（放行）', err)
      return null
    }
    if (!found) return null
    if (!isBlockingStatus(found.status)) return null
    return {
      session: found,
      run_status: found.status === 'awaiting_input' ? 'awaiting_review' : 'paused',
    }
  }

  // ---------------------------------------------------------------------------
  // 内部
  // ---------------------------------------------------------------------------

  /** 等当前 turn 收尾（测试 / 关机用；无 in-flight 时立即返回） */
  async waitForIdle(id: string): Promise<void> {
    const task = this.inflight.get(id)
    if (!task) return
    try {
      await task
    } catch {
      /* 失败也是「收尾了」 */
    }
  }

  async waitForAllIdle(): Promise<void> {
    await Promise.all([...this.inflight.values()].map((task) => task.catch(() => undefined)))
  }

  /** R7 · `approve` / `reject` 的共同前置校验：404 → 409 `not_attached` → 409 `not_awaiting_input` */
  private requireAttachedAwaiting(id: string): AgentSessionRecord {
    const record = this.requireSession(id)
    if (record.mode !== 'attached') {
      throw new SessionLifecycleError(
        409,
        'not_attached',
        `会话 ${id} 不是编排驱动的 attached 会话（mode=${record.mode}），不能逐个审批`,
        { session_id: id, mode: record.mode },
      )
    }
    if (record.status !== 'awaiting_input') {
      throw new SessionLifecycleError(
        409,
        'not_awaiting_input',
        `会话 ${id} 当前状态为 ${record.status}，不在等人工审阅（只有 awaiting_input 可裁决）`,
        { session_id: id, status: record.status },
      )
    }
    return record
  }

  /**
   * R7 · 纯状态放行：`awaiting_input` → `idle` + 事件，**不碰 run**（`releaseSession` 的尾巴，
   * 也用于 `approve` 的兜底）。
   */
  private forceRelease(id: string, reason: string): SessionView {
    const current = this.requireSession(id)
    const updated = this.registry.setStatus(id, 'idle') ?? current
    this.events.publish(id, 'session_released', { reason, from: 'awaiting_input', to: 'idle' })
    this.events.publish(id, 'session_status', { status: 'idle', reason: 'released' })
    return this.sessionView(updated)
  }

  /** R7 · run 的轻量投影（`getRunStatus` 没接线 / run 已不存在 → `null`） */
  private runRefFor(record: AgentSessionRecord): SessionRunRef | null {
    const pipelineId = record.pipeline_id
    if (!pipelineId) return null
    let status: string | null = null
    try {
      status = this.options.getRunStatus?.(pipelineId) ?? null
    } catch (err) {
      this.log('[agent-session] 读取 run 状态失败（响应里 run 置 null）', err)
      status = null
    }
    return status ? { id: pipelineId, status } : null
  }

  /**
   * R7 · 同 run 的「下一个」会话：`status ∈ {created, running}`、`id !== 当前`，
   * 按 `updated_at ASC` 取最早一个（平局再按 `created_at` / `id`，保证跨库顺序稳定）。
   */
  private nextSessionFor(record: AgentSessionRecord): SessionView | null {
    const pipelineId = record.pipeline_id
    if (!pipelineId) return null
    let candidates: AgentSessionRecord[]
    try {
      candidates = this.registry
        .list({ pipelineId })
        .filter(
          (item) => item.id !== record.id && (item.status === 'created' || item.status === 'running'),
        )
    } catch (err) {
      this.log('[agent-session] 读取同 run 会话失败（next_session 置 null）', err)
      return null
    }
    if (candidates.length === 0) return null
    const [first] = candidates.sort(
      (a, b) =>
        compareIso(a.updated_at, b.updated_at) ||
        compareIso(a.created_at, b.created_at) ||
        compareIso(a.id, b.id),
    )
    return first ? this.sessionView(first) : null
  }

  private ensureInFlightFree(record: AgentSessionRecord): void {
    if (this.inflight.has(record.id)) {
      throw new SessionLifecycleError(
        409,
        'already_running',
        `会话 ${record.id} 已有 in-flight turn（同会话串行；请等它结束或先 stop）`,
        { session_id: record.id },
      )
    }
  }

  private ensureStandaloneRunnable(record: AgentSessionRecord): void {
    if (record.mode === 'standalone' && !this.options.buildStep) {
      throw new SessionLifecycleError(
        409,
        'standalone_step_unavailable',
        'standalone 会话缺少 step 组装能力（宿主未注入 buildStep）',
      )
    }
  }

  private queueFor(sessionId: string): TurnInput[] {
    const existing = this.queues.get(sessionId)
    if (existing) return existing
    const created: TurnInput[] = []
    this.queues.set(sessionId, created)
    return created
  }

  private instructionFor(sessionId: string, queue: TurnInput[]): string {
    const texts = queue
      .map((item) => String(item.text ?? '').trim())
      .filter((text) => text.length > 0)
    if (texts.length > 0) return texts.join('\n\n')
    const open = this.registry.openInputs(sessionId)
    const openTexts = open.map((item) => String(item.text ?? '').trim()).filter(Boolean)
    if (openTexts.length > 0) return openTexts.join('\n\n')
    return DEFAULT_STANDALONE_INSTRUCTION
  }

  /**
   * 起一个 turn（同步登记 in-flight，再异步跑）。
   * 顺序：并发闸门（429）→ abort 句柄 → 队列 → 状态置 running → `runtime.executeTurn`。
   */
  private launchTurn(
    record: AgentSessionRecord,
    reason: 'start' | 'resume' | 'input',
  ): Promise<SessionTurnResult> {
    const id = record.id
    if (this.inflight.has(id)) {
      throw new SessionLifecycleError(409, 'already_running', `会话 ${id} 已有 in-flight turn`)
    }
    // 倒序获取会死锁（占着 cpu 等 session），所以先会话槽；超限直接 429
    this.limiter.acquire(id)
    const controller = new AbortController()
    this.abortControllers.set(id, controller)
    const queue = this.queueFor(id)
    const instruction = this.instructionFor(id, queue)
    this.registry.setStatus(id, 'running')
    this.events.publish(id, 'session_status', { status: 'running', reason })

    // Runner 层：每个 turn 都经外部 CLI 执行（容器引用由宿主 buildStep 注入 stepInput.run）
    const runnerConfig = this.effectiveRunnerConfig(record)
    const runnerExec: RunnerStepExecutor = this.options.runStepWithRunner ?? runStepWithRunner
    const started = this.runtime.executeTurn(id, {
      instruction,
      memoryQueue: queue,
      signal: controller.signal,
      runStep: (input) => runnerExec(input, runnerConfig),
      build: async (ctx) => {
        const pendingInput = ctx.pendingInput ?? queue
        this.activeQueues.set(id, pendingInput)
        const builder = this.options.buildStep
        if (!builder) {
          throw new SessionLifecycleError(
            409,
            'standalone_step_unavailable',
            `会话 ${id} 缺少 step 组装能力（宿主未注入 buildStep）`,
          )
        }
        return builder({
          session: ctx.session,
          historySeed: ctx.historySeed,
          pendingInput,
          signal: controller.signal,
        })
      },
    })

    let task: Promise<SessionTurnResult>
    task = started
      .then((result) => {
        this.settleTurn(id, controller, result)
        return result
      })
      .catch((err: unknown) => {
        this.settleTurn(id, controller, null, err)
        throw err
      })
      .finally(() => {
        if (this.inflight.get(id) === task) this.inflight.delete(id)
      })
    this.inflight.set(id, task)
    // 后台 turn 失败不应变成 unhandledRejection（调用方用 `waitForIdle` / 事件观察）
    task.catch(() => undefined)
    return task
  }

  /** 收尾：释放闸门 / abort 句柄 / 队列，落 `pause` / `stop` 的中途请求，广播状态 */
  private settleTurn(
    id: string,
    controller: AbortController,
    result: SessionTurnResult | null,
    error?: unknown,
  ): void {
    const pending = this.settleAfterTurn.get(id)
    this.settleAfterTurn.delete(id)
    const paused = this.pauseRequested.delete(id)
    if (this.abortControllers.get(id) === controller) this.abortControllers.delete(id)
    this.activeQueues.delete(id)
    this.limiter.release(id)

    const target: SessionStatus | null = pending ?? (paused ? 'paused' : null)
    let finalStatus: SessionStatus = result?.status ?? 'failed'
    if (target) {
      const updated = this.registry.setStatus(id, target)
      finalStatus = updated?.status ?? target
    }
    this.events.publish(id, 'session_status', {
      status: finalStatus,
      reason: error ? 'turn_failed' : 'turn_settled',
      pause_requested: false,
      ...(result
        ? { turns: result.turns, appended_messages: result.appended_messages, usage: result.usage_delta }
        : { error: (error as Error)?.message ?? String(error ?? 'unknown') }),
    })
    if (error) {
      this.log('[agent-session] turn 失败', { session_id: id, error })
    }
  }

  private async killContainerProcs(session: AgentSessionRecord): Promise<SessionKillResult> {
    const capability = this.options.killContainerProcs
    if (!capability) {
      this.warnSkipKill(session, 'capability_not_wired')
      return { killed: 0, skipped: true, reason: 'capability_not_wired' }
    }
    try {
      return await capability(session)
    } catch (err) {
      this.warnSkipKill(session, (err as Error)?.message ?? String(err))
      return { killed: 0, skipped: true, reason: 'kill_failed' }
    }
  }

  private warnSkipKill(session: AgentSessionRecord, reason: string): void {
    const message = `[agent-session] kill_container_procs 跳过（${reason}）`
    this.log(message, { session_id: session.id, container_id: session.container_id })
    console.warn(message, { session_id: session.id, container_id: session.container_id })
  }
}

/** 会话是否处于「编排器不该推进」的状态（router / engine 共用） */
export { isBlockingStatus }
