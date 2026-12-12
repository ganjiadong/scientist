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
  allowedActions,
  assertAction,
  isBlockingStatus,
  type SessionAction,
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
  workspace_path: string | null
  container_id: string | null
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
  /** 当前状态允许的动作（UI 灰度 / 测试断言用） */
  allowed_actions: SessionAction[]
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
}

/** queue 里没有输入时的默认指令（standalone `start` 首轮） */
const DEFAULT_STANDALONE_INSTRUCTION = '（调试会话）请先阅读工作区现状，等待控制台下发具体任务。'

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
    this.runtime =
      options.runtime ??
      new AgentSessionRuntime({
        registry: options.registry,
        log: options.log,
      })
    this.events = options.events ?? new AgentSessionEventBus()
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
      workspace_path: record.workspace_path,
      container_id: record.container_id,
      budget: record.budget,
      usage: record.usage,
      turn_count: record.turn_count,
      created_at: record.created_at,
      updated_at: record.updated_at,
      closed_at: record.closed_at,
      pause_requested: this.pauseRequested.has(record.id),
      in_flight: this.inflight.has(record.id),
      last_event_seq: this.events.lastSeq(record.id),
      allowed_actions: allowedActions(record.status),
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

  /** `resume`：`paused` / `awaiting_input` → 新 turn */
  resumeSession(id: string): SessionView {
    const record = this.requireSession(id)
    assertAction(record.status, 'resume')
    this.ensureInFlightFree(record)
    this.ensureStandaloneRunnable(record)
    this.pauseRequested.delete(id)
    this.settleAfterTurn.delete(id)
    this.launchTurn(record, 'resume')
    return this.sessionView(this.requireSession(id))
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

    const started = this.runtime.executeTurn(id, {
      instruction,
      memoryQueue: queue,
      signal: controller.signal,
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
