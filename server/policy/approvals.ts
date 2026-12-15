/**
 * R6 · 可选的人工审批（规格 §3.7.3 / §4.8）
 *
 * **默认不经过这里**：`PAPER_FACTORY_RUNTIME_PROFILE` 缺省是 `yolo`（`approval_policy=never`），
 * 命中 `prompt`/`forbidden` 一律转成工具错误回灌模型，绝不挂起。
 *
 * 各档位与「挂起」的关系（Phase 7 澄清，`strict` 不挂起！）：
 * - `yolo`（默认）→ `never`：从不等待人工；
 * - `strict` / `granular` → `granular`：命中规则**自动拦截并回灌**，同样不挂起；
 * - `readonly` / `untrusted` → `untrusted`，`on_request` → `on_request`：
 *   **只有这两档会真的 `request()` → 等待 → 超时自动 deny**。
 *
 * 因此要让 MCP 的 `pf_request_approval` 真的挂起等人点击，必须
 * `PAPER_FACTORY_RUNTIME_PROFILE=on_request`（或 `readonly` / `untrusted`）。
 *
 * 挂起点是**策略层**（`createToolPolicy.check` 是 async 的），因此不需要在工具循环里抛异常：
 * `ToolPolicy.check` 归 `allow` → 工具照常执行；归 `forbidden` → registry 变成 tool_error 回灌。
 * `ApprovalPending` 仍然导出，供宿主在 UI/事件层表达「这个 run 正在等审批」。
 */
import { randomUUID } from 'node:crypto'

export type ApprovalKind = 'exec' | 'network' | 'write_outside_profile' | 'long_running'
export type ApprovalChoice = 'allow_once' | 'allow_for_run' | 'allow_rule' | 'deny'
export type ApprovalDecidedBy = 'user' | 'timeout'

export interface ApprovalRequest {
  approval_id: string
  pipeline_id: string
  node_id: string
  /**
   * 归属会话（Standalone 会话没有 `pipeline_id` 时，这是唯一的归属依据；
   * `GET /api/v1/agent-sessions/:id/approvals` 按它过滤）。
   */
  agent_session_id?: string | null
  step_id?: string | null
  tool_call_id: string
  kind: ApprovalKind
  payload: {
    cmd?: string
    domain?: string
    path?: string
    estimated_duration_ms?: number
  }
  justification: string
  created_at: string
  /** 过期时间（判定依据是单次 `timeout_ms`，缺省 30 分钟） */
  expires_at: string
  /** 命令签名 / 规则 id：`allow_for_run`、`allow_rule` 的匹配键 */
  signature?: string
  matched_rule?: string | null
}

/** 审批结论：`note` = 人工拒绝/放行时填的说明（回传给 CLI 的 feedback） */
export interface ApprovalResolution {
  decision: 'allow' | 'deny'
  scope: ApprovalChoice
  decided_by: ApprovalDecidedBy
  request: ApprovalRequest
  note?: string
}

/** 落库接缝（`store` 用 `approvals` 表实现；测试用内存实现） */
export interface ApprovalPersistence {
  insertApproval(request: ApprovalRequest): void
  resolveApproval(
    approvalId: string,
    decision: 'allow' | 'deny',
    scope: ApprovalChoice,
    decidedBy: ApprovalDecidedBy,
    decidedAt: string,
  ): void
}

/** 等待中的审批（宿主据此把 run 置 `awaiting_approval` 并出横幅） */
export class ApprovalPending extends Error {
  readonly request: ApprovalRequest
  constructor(request: ApprovalRequest) {
    super(`等待人工审批：${request.justification}`)
    this.name = 'ApprovalPending'
    this.request = request
  }
}

export const APPROVAL_TIMEOUT_MS = 30 * 60 * 1000

export interface ApprovalStoreOptions {
  timeout_ms?: number
  persistence?: ApprovalPersistence | null
  now?: () => number
  idFactory?: () => string
}

interface Waiter {
  resolve: (value: ApprovalResolution) => void
  timer: ReturnType<typeof setTimeout>
}

export class ApprovalStore {
  private readonly timeoutMs: number
  private readonly persistence: ApprovalPersistence | null
  private readonly now: () => number
  private readonly idFactory: () => string
  private readonly requests = new Map<string, ApprovalRequest>()
  private readonly resolutions = new Map<string, ApprovalResolution>()
  private readonly waiters = new Map<string, Waiter>()
  /** run 级放行：`${scopeKey}::${signature}` */
  private readonly runApprovals = new Set<string>()
  /** 规则级放行：`${scopeKey}::${ruleId}` */
  private readonly ruleApprovals = new Set<string>()

  constructor(options: ApprovalStoreOptions = {}) {
    this.timeoutMs = Math.max(1, options.timeout_ms ?? APPROVAL_TIMEOUT_MS)
    this.persistence = options.persistence ?? null
    this.now = options.now ?? (() => Date.now())
    this.idFactory = options.idFactory ?? (() => `apr_${randomUUID()}`)
  }

  private static key(runId: string | undefined, value: string | null | undefined): string | null {
    if (!runId || !value) return null
    return `${runId}::${value}`
  }

  /** 查已有放行（`allow_for_run` / `allow_rule`） */
  lookup(input: { run_id?: string; signature?: string | null; rule?: string | null }): ApprovalChoice | null {
    const ruleKey = ApprovalStore.key(input.run_id, input.rule)
    if (ruleKey && this.ruleApprovals.has(ruleKey)) return 'allow_rule'
    const runKey = ApprovalStore.key(input.run_id, input.signature)
    if (runKey && this.runApprovals.has(runKey)) return 'allow_for_run'
    return null
  }

  /**
   * 发起审批并等待结论。
   * - `approve()` 命中 → 按 scope 记录 `allow_for_run` / `allow_rule`
   * - 超时 → `deny` + `decided_by='timeout'`（回灌模型，与 never 档同形态）
   *
   * Phase 7：`agent_session_id` 让 Standalone 会话的审批也能按会话查出来；
   * `timeout_ms` 是**单次**超时覆盖，`expires_at` 与内部定时器都用它
   * （单一超时真相源，不再有第二个外部计时器）。
   */
  request(
    input: {
      run_id?: string
      pipeline_id?: string
      node_id?: string
      /** 会话归属（可空；不传时宿主自行按 node 反查） */
      agent_session_id?: string | null
      step_id?: string | null
      tool_call_id: string
      kind: ApprovalKind
      payload: ApprovalRequest['payload']
      justification: string
      signature?: string
      matched_rule?: string | null
      /** 单次超时覆盖（毫秒）；不传 = 构造时的 `timeout_ms`（默认 30 分钟） */
      timeout_ms?: number
    },
    hooks?: { onPending?: (request: ApprovalRequest) => void },
  ): Promise<ApprovalResolution> {
    const createdAt = new Date(this.now()).toISOString()
    const overrideTimeout = Number(input.timeout_ms ?? 0)
    const effectiveTimeoutMs =
      Number.isFinite(overrideTimeout) && overrideTimeout > 0
        ? Math.max(1, Math.round(overrideTimeout))
        : this.timeoutMs
    const request: ApprovalRequest = {
      approval_id: this.idFactory(),
      pipeline_id: input.pipeline_id ?? input.run_id ?? '',
      node_id: input.node_id ?? '',
      agent_session_id: input.agent_session_id ?? null,
      step_id: input.step_id ?? null,
      tool_call_id: input.tool_call_id,
      kind: input.kind,
      payload: { ...input.payload },
      justification: input.justification,
      created_at: createdAt,
      expires_at: new Date(this.now() + effectiveTimeoutMs).toISOString(),
      ...(input.signature ? { signature: input.signature } : {}),
      matched_rule: input.matched_rule ?? null,
    }
    this.requests.set(request.approval_id, request)
    this.persistence?.insertApproval(request)

    try {
      hooks?.onPending?.(request)
    } catch {
      /* 回调失败不影响审批 */
    }
    return new Promise<ApprovalResolution>((resolve) => {
      const timer = setTimeout(() => {
        // 原子收口：先清等待者，再记结果 + 落库 timeout，最后 resolve。
        // 顺序保证超时后任何迟到的点击都只能拿到 409，不会「超时了还能 200 放行」。
        if (!this.waiters.has(request.approval_id)) return
        this.waiters.delete(request.approval_id)
        const timeoutResolution: ApprovalResolution = {
          decision: 'deny',
          scope: 'deny',
          decided_by: 'timeout',
          request,
        }
        this.resolutions.set(request.approval_id, timeoutResolution)
        this.persistence?.resolveApproval(
          request.approval_id,
          'deny',
          'deny',
          'timeout',
          new Date(this.now()).toISOString(),
        )
        resolve(timeoutResolution)
      }, effectiveTimeoutMs)
      // 不要因为一个待审批任务把进程钉住
      timer.unref?.()
      this.waiters.set(request.approval_id, { resolve, timer })
    })
  }

  /**
   * 人工结论（UI/API 调用）：`allow_once` / `allow_for_run` / `allow_rule` / `deny`。
   *
   * `note` 去首尾空白后非空时写进 `ApprovalResolution.note`，供等待者（MCP 工具）
   * 把「拒绝理由」原样回传给模型。
   */
  approve(
    approvalId: string,
    choice: ApprovalChoice,
    decidedBy: ApprovalDecidedBy = 'user',
    note?: string,
  ): boolean {
    const request = this.requests.get(approvalId)
    const waiter = this.waiters.get(approvalId)
    if (!request || !waiter) return false
    clearTimeout(waiter.timer)
    this.waiters.delete(approvalId)
    const decision: 'allow' | 'deny' = choice === 'deny' ? 'deny' : 'allow'
    const runKey = ApprovalStore.key(request.pipeline_id, request.signature)
    if (choice === 'allow_for_run' && runKey) this.runApprovals.add(runKey)
    const ruleKey = ApprovalStore.key(request.pipeline_id, request.matched_rule)
    if (choice === 'allow_rule' && ruleKey) this.ruleApprovals.add(ruleKey)
    const trimmedNote = typeof note === 'string' ? note.trim() : ''
    const resolution: ApprovalResolution = {
      decision,
      scope: choice,
      decided_by: decidedBy,
      request,
      ...(trimmedNote ? { note: trimmedNote } : {}),
    }
    this.resolutions.set(approvalId, resolution)
    this.persistence?.resolveApproval(
      approvalId,
      decision,
      choice,
      decidedBy,
      new Date(this.now()).toISOString(),
    )
    waiter.resolve(resolution)
    return true
  }

  list(pipelineId?: string): ApprovalRequest[] {
    const all = Array.from(this.requests.values())
    return pipelineId ? all.filter((item) => item.pipeline_id === pipelineId) : all
  }

  /** 仍在等待的审批（UI 横幅用） */
  pending(pipelineId?: string): ApprovalRequest[] {
    return this.list(pipelineId).filter((item) => this.waiters.has(item.approval_id))
  }

  get(approvalId: string): ApprovalRequest | undefined {
    return this.requests.get(approvalId)
  }

  /**
   * 人工决策入口（REST 用）：404 不存在 / 409 已决（含超时）/ 200 成功。
   * 只有命中进程内等待者才算「恢复执行」；库里遗留的挂起行由
   * `decidePersistedApproval()` 处理（服务重启后没有等待者）。
   *
   * `note`（前端 `[N] 拒绝并反馈` 的说明）会随结论带给等待者
   * （`ApprovalResolution.note` → MCP `pf_request_approval` 的 `feedback`）。
   */
  resolveByUser(
    approvalId: string,
    choice: ApprovalChoice,
    decidedBy: ApprovalDecidedBy = 'user',
    note?: string,
  ): UserDecisionOutcome {
    const request = this.requests.get(approvalId)
    if (!request) return { ok: false, status: 404, detail: `审批不存在: ${approvalId}` }
    const resolved = this.resolutions.get(approvalId)
    if (resolved || !this.waiters.has(approvalId)) {
      return { ok: false, status: 409, detail: `审批已处理: ${resolved?.decision ?? 'expired'}` }
    }
    if (!this.approve(approvalId, choice, decidedBy, note)) {
      return { ok: false, status: 409, detail: '审批已处理' }
    }
    return { ok: true, status: 200, resumed: true, resolution: this.resolutions.get(approvalId) }
  }
}

/** REST 允许的四种人工结论（与 `ApprovalChoice` 同源，避免两处枚举漂移） */
export const APPROVAL_CHOICES: ApprovalChoice[] = ['allow_once', 'allow_for_run', 'allow_rule', 'deny']

export function isApprovalChoice(value: unknown): value is ApprovalChoice {
  return typeof value === 'string' && (APPROVAL_CHOICES as string[]).includes(value)
}

export interface UserDecisionOutcome {
  ok: boolean
  status: 200 | 404 | 409
  detail?: string
  /** 是否命中进程内等待者（false = 只有库里的挂起行，例如服务重启后） */
  resumed?: boolean
  resolution?: ApprovalResolution
}

/**
 * 把「已落库但没有等待者」的挂起行结案（服务重启 / 超时后清理）。
 * 结论只落在 `approvals` 表与 `policy_decisions`，不会再唤醒任何 await。
 */
export function decidePersistedApproval(
  row: { decision: string | null } | null,
  choice: ApprovalChoice,
): UserDecisionOutcome {
  if (!row) return { ok: false, status: 404, detail: '审批不存在' }
  if (row.decision) return { ok: false, status: 409, detail: `审批已处理: ${row.decision}` }
  return { ok: true, status: 200, resumed: false, detail: choice === 'deny' ? 'denied' : 'approved' }
}

/** 只有这两档才会挂起（`never` / `granular` 一律回灌） */
export function requiresHumanApproval(approvalPolicy: string): boolean {
  return approvalPolicy === 'untrusted' || approvalPolicy === 'on_request'
}
