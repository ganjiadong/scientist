/**
 * R2 · Agent 工具循环：共享类型契约（README §4.4 命名，只增不改）
 *
 * 设计约束：
 * - `ToolSpec` / `ToolCallRequest` / `LlmUsage` 复用 R1（`server/llm/types.ts`），不重复定义。
 * - `agentLoop` 只依赖本文件 + `tools/registry.ts` + `tools/result.ts`，便于 R2B/R5 替换注入层。
 */
import type {
  AgentGroupKey,
  ApplyPatchResult,
  FindResult,
  GrepResult,
  ViewFileResult,
} from '../../frontend/src/api/types'
import type {
  ChatMessageInput,
  JsonSchema,
  LlmCallConfig,
  LlmCallOptions,
  LlmResult,
  LlmUsage,
  ToolCallRequest,
  ToolSpec,
} from '../llm/types'
import type { ContextBundle as AssembledContextBundle, DroppedRecord } from '../context/assemble'
import type { TokenBudget } from '../context/tokens'
import type { SubagentControl } from './subagents/runtime'
export type { ChatMessageInput, LlmUsage, ToolCallRequest, ToolSpec }

// ---------------------------------------------------------------------------
// 角色与预算（§3.7）
// ---------------------------------------------------------------------------

export type ToolRoleGroup = AgentGroupKey

/** 角色 manifest：B 波由 `buildRoleManifest(roleId, binding)` 生成；R2 只增字段 */
export interface RoleManifest {
  role_id: string
  display_name?: string
  group: ToolRoleGroup
  system_prompt: string
  output_schema: JsonSchema
  /** 文本模式的 schema 示例（R1 `getRoleOutputHint`），用于纠正提示 */
  output_schema_hint?: string
  temperature?: number
  max_tokens?: number
  /** 只用增字段：缺省走 `budgetForGroup(group)` */
  max_turns?: number
  max_tool_calls?: number
  max_wall_clock_ms?: number
}

export interface AgentBudget {
  /** coding 24；review/writing/ideation 12 */
  maxTurns: number
  /** 60 */
  maxToolCalls: number
  /** 编码 20 分钟 / 评审 6 分钟 */
  maxWallClockMs: number
  /** 单步累计回灌工具输出上限 400KB */
  maxToolOutputBytes: number
  /** 同一工具连续失败 5 次 → 中断 */
  maxConsecutiveFailures: number
  /** R2B：plan 未完成时注入 continuation 的上限（触顶 → 等价 report_blocked） */
  continuationMax: number
  /** R2B：goal acceptance 未满足时注入 continuation 的上限 */
  goalContinuationMax: number
}

/** 规格 §3.7 默认值（表驱动，便于 R5 覆盖） */
export const DEFAULT_AGENT_BUDGETS: Record<ToolRoleGroup, AgentBudget> = {
  ideation: {
    maxTurns: 12,
    maxToolCalls: 60,
    maxWallClockMs: 10 * 60 * 1000,
    maxToolOutputBytes: 400 * 1024,
    maxConsecutiveFailures: 5,
    continuationMax: 3,
    goalContinuationMax: 5,
  },
  coding: {
    maxTurns: 40,
    maxToolCalls: 60,
    maxWallClockMs: 20 * 60 * 1000,
    maxToolOutputBytes: 400 * 1024,
    maxConsecutiveFailures: 5,
    continuationMax: 3,
    goalContinuationMax: 5,
  },
  review: {
    maxTurns: 12,
    maxToolCalls: 60,
    maxWallClockMs: 6 * 60 * 1000,
    maxToolOutputBytes: 400 * 1024,
    maxConsecutiveFailures: 5,
    continuationMax: 3,
    goalContinuationMax: 5,
  },
  writing: {
    maxTurns: 12,
    maxToolCalls: 60,
    maxWallClockMs: 10 * 60 * 1000,
    maxToolOutputBytes: 400 * 1024,
    maxConsecutiveFailures: 5,
    continuationMax: 3,
    goalContinuationMax: 5,
  },
}

/** 角色组默认预算 + 角色级覆盖（`RoleManifest.max_turns` 等只增字段） */
export function budgetForGroup(
  group: ToolRoleGroup,
  override: Partial<AgentBudget> = {},
): AgentBudget {
  const base = DEFAULT_AGENT_BUDGETS[group] ?? DEFAULT_AGENT_BUDGETS.coding
  return { ...base, ...stripUndefined(override) }
}

export function budgetForRole(
  role: RoleManifest,
  override: Partial<AgentBudget> = {},
): AgentBudget {
  const fromRole: Partial<AgentBudget> = {
    maxTurns: role.max_turns,
    maxToolCalls: role.max_tool_calls,
    maxWallClockMs: role.max_wall_clock_ms,
  }
  return budgetForGroup(role.group, { ...stripUndefined(fromRole), ...stripUndefined(override) })
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [key, v] of Object.entries(value)) {
    if (v !== undefined && v !== null) out[key] = v
  }
  return out as Partial<T>
}

// ---------------------------------------------------------------------------
// 策略接缝（§3.8，R6 替换实现）
// ---------------------------------------------------------------------------

export type PolicyDecision =
  | { decision: 'allow' }
  | { decision: 'prompt'; justification: string }
  | { decision: 'forbidden'; justification: string }

export interface ToolPolicy {
  check(
    call: ToolCallRequest,
    ctx: { role: RoleManifest; cwd: string },
  ): PolicyDecision | Promise<PolicyDecision>
}

// ---------------------------------------------------------------------------
// 工具结果（§3.4 / §3.5）
// ---------------------------------------------------------------------------

export interface TruncationMeta {
  truncated: boolean
  total_bytes: number
  returned_bytes: number
  head_bytes: number
  tail_bytes: number
  /** 容器内（工作区相对）路径，如 `.pf/artifacts/tool_<call_id>.log` */
  spill_path?: string
  /** 给模型看的一句话 */
  note: string
  omitted_bytes?: number
  omitted_lines?: number
}

export type ToolErrorKind =
  | 'invalid_arguments'
  | 'invalid_payload'
  | 'not_found'
  | 'conflict'
  | 'too_large'
  | 'scope_denied'
  | 'policy_forbidden'
  | 'handler_error'

export interface ToolResult {
  call_id: string
  ok: boolean
  content: string
  truncated?: TruncationMeta
  policy?: PolicyDecision
  duration_ms: number
  /** 结构化摘要（只增字段，R3/R7 用） */
  data?: Record<string, unknown>
  /** 确定性错误定位提示（§3.4），由 hints.ts 或 handler 生成 */
  hint?: string
  exit_code?: number | null
  task_id?: string
  spill_path?: string
  error_kind?: ToolErrorKind
}

export interface ToolCallRecord {
  call_id: string
  name: string
  arguments: Record<string, unknown>
  ok: boolean
  duration_ms: number
  turn: number
  exit_code?: number | null
  truncated?: boolean
  spill_path?: string
  policy?: PolicyDecision
  error?: string
  error_kind?: ToolErrorKind
  hint?: string
  data?: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// 工具实现契约
// ---------------------------------------------------------------------------

/** 工作区能力子集；`DiskFileWorkspace` 结构化满足（不新增 fileStore 依赖） */
export interface AgentWorkspaceLike {
  readonly rootDir: string
  viewFile(relPath: string, startLine?: number, endLine?: number): ViewFileResult
  findFiles(globPattern?: string, relDir?: string, maxResults?: number): FindResult
  grepFiles(pattern: string, relDir?: string, maxResults?: number): GrepResult
  applyPatch(
    relPath: string,
    searchBlock: string,
    replaceBlock: string,
    createIfMissing?: boolean,
  ): ApplyPatchResult
}

// ---------------------------------------------------------------------------
// 容器执行能力（B 波：exec_command / read_command_output / stop_command）
// ---------------------------------------------------------------------------

/**
 * 一次容器执行的结果快照。
 * B 波由 `store` 适配 `TaskSnapshot`（容器网关目前把 stdout/stderr 写进同一份日志，
 * 因此 `stdout` 承载合并日志，`stderr` 预留为分离流网关）。**只增字段**。
 */
export interface AgentExecSnapshot {
  task_id: string
  /** pending | running | succeeded | failed | killed | timeout ... */
  status: string
  exit_code: number | null
  /** 合并日志（已结束任务为全量，running 时为最近一段） */
  stdout: string
  stderr: string
  /** 最近 4KB 尾输出（running 时给模型看进度） */
  tail: string
  next_offset: number
  cwd?: string
  log_path?: string
}

/** 后台任务的增量日志片段（`readTaskLogs` 的适配形态） */
export interface AgentExecLogChunk {
  task_id: string
  status: string
  exit_code: number | null
  data: string
  offset: number
  next_offset: number
  eof: boolean
  size: number
}

/** 终止后台任务的结果（`killTask` 的适配形态） */
export interface AgentExecStopResult {
  task_id: string
  status: string
  exit_code: number | null
  terminated: boolean
  signal: string | null
  reason?: string
}

/**
 * 宿主注入的容器执行能力（B 波由 `store` 实现）。
 * 缺省时 exec 类工具返回 tool_error 而不是抛异常（registry 优雅降级）。
 */
export interface AgentExecCapability {
  run(request: {
    cmd: string
    cwd?: string
    /** 最多等待多少毫秒后返回快照（`execInSession` 的 wait_ms，上限 15s） */
    wait_ms?: number
    /** 容器侧超时（当前网关由容器模板 timeout_sec 控制，仅记录） */
    timeout_ms?: number
  }): Promise<AgentExecSnapshot>
  readOutput(request: {
    task_id: string
    offset?: number
    limit?: number
  }): Promise<AgentExecLogChunk>
  stop(request: { task_id: string }): Promise<AgentExecStopResult>
}

/** R6b：`/share` 只读下的宿主侧拉取通道（`share_pull` 工具用；时间线由宿主写） */
export interface AgentShareCapability {
  pull(input: {
    remote_path: string
    local_path: string
  }): Promise<{
    bytes: number
    files: number
    remote_path: string | null
    local_path: string | null
  }>
}

export interface PlanItem {
  step: string
  status: 'pending' | 'in_progress' | 'completed'
}

/** 工具可读写的步骤内状态（update_plan 写入；R2B 用它做收敛判定） */
export interface AgentToolState {
  plan: PlanItem[]
  plan_explanation?: string
  /** B 波 exec_command 记录后台任务 id，步骤结束时清理 */
  background_task_ids: string[]
  /** R2B：`report_blocked` 写入的阻塞声明（宿主校验后才置 goal=blocked） */
  blocked_request?: { reason: string; needs: string }
  /** R5：本步上下文预算（`get_context_remaining` / 循环压缩判定用；宿主每轮刷新） */
  token_budget?: TokenBudget
  /** R5：当前历史估算 token */
  context_tokens?: number
  /** R5：剩余 token */
  context_remaining?: number
  /** R5：本步已压缩次数 */
  compactions?: number
}

export interface ToolContext {
  workspace: AgentWorkspaceLike
  role: RoleManifest
  run: PipelineRunRef
  /** 工作区相对 cwd，默认 '.' */
  cwd: string
  call: ToolCallRequest
  signal: AbortSignal
  state: AgentToolState
  /** writing 组写目录白名单（如 ['paper/']）；undefined 表示不限 */
  write_scope?: string[]
  emit?: (event: AgentEvent) => void
  /** 容器执行能力（B 波注入；缺省时 exec 类工具优雅报错） */
  exec?: AgentExecCapability
  /** R6b：`/share` 只读下的拉取能力（缺省时 share_pull 返回 tool_error） */
  share?: AgentShareCapability
  /** R8（§3.3）：派生能力（缺省时 spawn 类工具返回 tool_error，不静默放行） */
  subagents?: SubagentControl
}

export interface ToolHandlerOutcome {
  ok: boolean
  content: string
  hint?: string
  error_kind?: ToolErrorKind
  exit_code?: number | null
  truncated?: TruncationMeta
  spill_path?: string
  /** 后台任务 id（exec_command 在 running 时回填，供步骤结束清理 / 前端展示） */
  task_id?: string
  data?: Record<string, unknown>
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => ToolHandlerOutcome | Promise<ToolHandlerOutcome>

export interface RegisteredTool {
  spec: ToolSpec
  handler: ToolHandler
  /** 收尾工具：agentLoop 在分派前拦截（不进入 registry 执行路径） */
  terminal?: 'submit_result' | 'finish'
  /** 写目录白名单（writing 组 apply_patch 限 paper/） */
  write_scope?: string[]
}

// ---------------------------------------------------------------------------
// 循环输入 / 输出
// ---------------------------------------------------------------------------

export interface PipelineRunRef {
  run_id: string
  project_id?: string | null
  session_id?: string | null
  stage?: number | null
  /**
   * Runner 层（`execution_target: 'in_container'`）：项目 1:1 容器的 docker 引用。
   * 缺省时外部 Runner 必须显式失败（不静默降级到宿主机）。
   */
  container_ref?: string | null
  container_name?: string | null
  container_id?: string | null
}

/** R2B steer 队列条目（README §4.4 命名；只在工具 batch 之间 drain） */
export interface TurnInput {
  input_id: string
  kind: 'user_message' | 'system_note' | 'goal_update'
  text: string
  consumed: boolean
  /** 只增字段：入队时间（§4.4） */
  created_at?: string
}

/** 由调用方装配好（R5 起用 `server/context/assemble.ts` 的 8 层装配套上一层投影） */
export interface ContextBundle {
  /** 已拼装好的上下文文本（无 8 层装配时的兜底字段） */
  digest: string
  /** goal 注入层（R2B 接入，R2 忽略） */
  goal_context?: string
  /** 附加分节，渲染成小标题 */
  sections?: Array<{ title: string; body: string }>
  /** R5：8 层装配结果（存在时按层顺序渲染，`instruction` 在最后） */
  layers?: AssembledContextBundle['layers']
  estimated_tokens?: number
  budget?: TokenBudget
  dropped?: DroppedRecord[]
}

export type AgentLlmCall = (
  cfg: LlmCallConfig,
  messages: ChatMessageInput[],
  options: LlmCallOptions,
) => Promise<LlmResult>

/**
 * R2B：goal 的只读视图（由 server/pipeline/goal.ts 生成）。
 * agentLoop 只读它做收敛判定，不修改 goal 状态（状态只由宿主迁移）。
 */
export interface AgentGoalView {
  goal_id: string
  objective: string
  status: string
  acceptance: Array<{
    id: string
    kind: string
    spec: Record<string, unknown>
    satisfied: boolean
    satisfied_by?: string
  }>
  token_budget?: number | null
  tokens_used?: number
  time_budget_sec?: number | null
  time_used_seconds?: number
}

/** R2B：自停时的审阅快照（手动模式重开 attempt 用） */
export interface AgentReviewSnapshot {
  payload: Record<string, unknown> | null
  plan: PlanItem[]
  tool_calls: ToolCallRecord[]
  usage: LlmUsage
  turns: number
  last_text: string
}

/**
 * R2B：节点边界审阅闸门（只在 manual 模式注入）。
 * - 'continue'：用户在同一 attempt 内追加了输入 → 继续采样（tool 历史与 plan 保留）
 * - 'finish'：用户放行（advance）或无输入可等 → 正常结束本 attempt
 */
export type AgentReviewGate = (snapshot: AgentReviewSnapshot) => Promise<'continue' | 'finish'>

/** R3（§3.4）：`submit_result` 声明校验的结果（ok=false 时 error 会回灌给模型） */
export interface ClaimCheckResult {
  ok: boolean
  error?: string
}

export interface AgentStepInput {
  run: PipelineRunRef
  role: RoleManifest
  /** 本步任务描述（由 span 生成） */
  instruction: string
  /** 按角色能力过滤后的工具集；缺省用 registry 的角色默认集 */
  tools?: ToolSpec[]
  context: ContextBundle
  budget: AgentBudget
  signal: AbortSignal
  onEvent?: (e: AgentEvent) => void
  policy: ToolPolicy
  /** 模型绑定（B 波由 runLiveStep 传入 resolveRoleExecution 结果） */
  cfg: LlmCallConfig
  /** 工作区实例（B 波传 DiskFileWorkspace） */
  workspace: AgentWorkspaceLike
  /** 注入底层 LLM 调用（测试用假 LLM；缺省 R1 callLlm） */
  llmCall?: AgentLlmCall
  cwd?: string
  /** 宿主注入的容器执行能力（B 波由 store 提供；缺省时 exec 类工具返回 tool_error） */
  exec?: AgentExecCapability
  /** R6b：`/share` 只读下的拉取能力（缺省时 share_pull 返回 tool_error） */
  share?: AgentShareCapability
  /** R8（§3.3）：派生能力（缺省时 spawn 类工具返回 tool_error） */
  subagents?: SubagentControl
  /** R2B steer 队列接缝（宿主持有同一数组，drain 后就地删除） */
  pendingInput?: TurnInput[]
  /** R2B goal 视图：自停前检查 acceptance（缺省不检查） */
  goal?: AgentGoalView
  /** R2B 手动审阅闸门（缺省=全自动，自停即结束） */
  reviewGate?: AgentReviewGate
  /** R3：编码类 submit_result 的声明校验（宿主实现；缺省不校验） */
  onValidateClaim?: (
    payload: Record<string, unknown>,
  ) => ClaimCheckResult | Promise<ClaimCheckResult>
  /** R2B 阻塞声明的宿主校验（缺省=接受，便于独立测试） */
  onBlockedRequest?: (
    request: { reason: string; needs: string },
  ) => { accepted: boolean; detail?: string } | Promise<{ accepted: boolean; detail?: string }>
  temperature?: number
  maxTokens?: number
  onToken?: (chunk: string) => void
  /** 收尾工具被接受后的额外处理（B 波清理后台任务） */
  onFinish?: (payload: Record<string, unknown> | null) => void | Promise<void>
  /** R5：本步上下文预算（缺省用 `createTokenBudget({reserve_output: maxTokens})`） */
  tokenBudget?: TokenBudget
  /**
   * R5：每轮开始时的预算检查（宿主实现：累计成本 / 累计 token / goal 预算）。
   * 返回非空 → **优雅停止**（上一批工具已经跑完，不再发起新的工具调用）。
   */
  onBudgetCheck?: (info: TurnBudgetInfo) => BudgetStopInfo | null
  /** R5：每轮结束后的记账（成本累计 / 估算校准 / 上下文快照） */
  onTurnUsage?: (info: TurnUsageInfo) => void
  /**
   * R3（§4）：上一 turn 的 transcript（**不含 system**，system 每 turn 由 `buildSystemPrompt` 重建）。
   * 会话运行时用它续跑；缺省 = 单次调用（旧行为，逐字节一致）。
   */
  historySeed?: ChatMessageInput[]
  /** R3（§4）：本次调用归属的会话 id（仅用于事件归因与日志，不改变循环语义） */
  sessionId?: string
  /**
   * Phase 2 · 有状态 CLI 会话：上次该会话在同一 CLI 里拿到的**原生会话 id**
   * （codex thread / claude session / dsh session）。与 `cli_runner_kind` 不匹配时 Runner 会忽略它。
   */
  cli_session_id?: string | null
  /** 该 `cli_session_id` 归属的 CLI（防止切引擎后误复用别的 CLI 的会话文件） */
  cli_runner_kind?: string | null
  /**
   * Phase 2 · UCIP：细粒度交互事件出口（`cli.turn.started` / `cli.thinking.delta` /
   * `cli.tool.exec.*` / `cli.file.diff` / `cli.plan.updated` / `cli.turn.usage` …）。
   * 与 `onEvent` / `onToken` 并行发射，保持向后兼容。
   */
  onUcipEvent?: (event: import('./runners/ucip').UcipEvent) => void
}

/** R5：每轮预算检查的输入 */
export interface TurnBudgetInfo {
  turn: number
  /** 本步累计 usage（含本轮） */
  usage: LlmUsage
  /** 本步累计工具调用数 */
  tool_calls: number
  /** 当前历史估算 token（已校准） */
  estimated_tokens: number
  token_budget: TokenBudget
}

/** R5：预算命中（`key` 用于 `budget_exhausted` 事件的 `budget_key`） */
export interface BudgetStopInfo {
  key: string
  current: number
  limit: number
  message: string
}

/** R5：每轮记账的输入 */
export interface TurnUsageInfo {
  turn: number
  usage: LlmUsage
  estimated_input_tokens: number
  actual_input_tokens: number
  history_bytes: number
  compactions: number
}

export type AgentFinishReason =
  | 'self_stop'
  | 'submit_result'
  | 'finish'
  | 'report_blocked'
  /** Phase 4：产出完整但停在「等人工放行」的跨 turn checkpoint（原内置循环的落点） */
  | 'awaiting_review'

export interface AgentStepError {
  kind: 'budget' | 'no_progress' | 'aborted' | 'llm' | 'invalid_payload' | 'blocked'
  message: string
  /** R5：命中成本/token 预算时的结构化信息（宿主据此置 `budget_exhausted` 而不是抛错） */
  budget_stop?: BudgetStopInfo
}

export interface AgentStepResult {
  finished: boolean
  finalPayload: Record<string, unknown> | null
  toolCalls: ToolCallRecord[]
  usage: LlmUsage
  turns: number
  error?: AgentStepError
  /** 结束方式（只增字段） */
  finish_reason?: AgentFinishReason
  /** 最终 plan 状态（R2B 收敛判定用） */
  plan?: PlanItem[]
  /** 最后一条 assistant 文本，便于诊断 */
  last_text?: string
  /** R2B：宿主已接受（或 continuation 触顶等价）的阻塞声明 */
  blocked_request?: { reason: string; needs: string }
  /** R2B：手动模式下同一 attempt 被重开的次数 */
  review_reopens?: number
  /** R3（§4）：本 turn 结束时的完整 history（含 system / user / assistant / tool；深拷贝） */
  transcript: ChatMessageInput[]
  /** R3（§4）：本 turn 的用量增量（会话累计用） */
  usageDelta: {
    input_tokens: number
    output_tokens: number
    tool_calls: number
    wall_ms: number
  }
  /** R3（§4）：turn 结束后会话应落的状态（`awaiting_input` = 需要人工放行/补充输入） */
  nextState: 'idle' | 'awaiting_input' | 'failed'
  /**
   * Runner 层：外部 CLI 本步落盘的任务包路径（**相对工作区**，如
   * `.pf/runs/<run_id>/steps/<step_key>/prompt.md`）。未落盘任务包的步骤不设置。
   */
  cli_artifacts?: {
    step_key: string
    prompt_path: string
    result_path: string
  }
  /**
   * Phase 2 · 有状态 CLI 会话：本步捕获到的原生会话 id
   * （codex `thread.started` / claude `system.session_id` / dsh `session.created`），
   * 下一次同引擎的 turn 用它 `--resume` 续接。
   */
  cli_session_id?: string | null
  /** 该 `cli_session_id` 归属的 CLI（`codex` / `claude_code` / `dsh` …） */
  cli_runner_kind?: string | null
}

// ---------------------------------------------------------------------------
// 事件（§3.10）
// ---------------------------------------------------------------------------

export type AgentEvent =
  | { type: 'agent_turn_started'; turn: number; history_bytes: number }
  | {
      type: 'tool_call_started'
      call_id: string
      name: string
      args_preview: string
      task_id?: string
    }
  | {
      type: 'tool_call_finished'
      call_id: string
      name: string
      ok: boolean
      exit_code: number | null
      duration_ms: number
      truncated: boolean
      spill_path?: string
    }
  | { type: 'agent_turn_compacted'; dropped_messages: number; summary_chars: number }
  | {
      /** R5：上下文压缩（两级：summary=摘要压缩 / reset=预算重置） */
      type: 'context_compacted'
      mode: 'summary' | 'reset'
      tokens_before: number
      tokens_after: number
      dropped: number
      compactions: number
    }
  | {
      type: 'agent_budget_warning'
      /** R5 新增 `cost`（累计成本）/ `tokens`（累计或单步 token） */
      kind: 'turns' | 'tool_calls' | 'wall_clock' | 'output_bytes' | 'cost' | 'tokens'
      remaining: number
      /** R5：预算键与当前值/上限（成本类告警用） */
      budget_key?: string
      current?: number
      limit?: number
    }
  | { type: 'policy_pending'; call_id: string; name: string; justification: string }
  | { type: 'policy_forbidden'; call_id: string; name: string; justification: string }
  | { type: 'plan_updated'; explanation?: string; plan: PlanItem[] }
  | { type: 'blocked_requested'; reason: string; needs: string }
  | { type: 'user_input_consumed'; input_id: string; kind: TurnInput['kind'] }
  | {
      /** plan / acceptance 未满足而注入 continuation（触顶 → 等价 report_blocked） */
      type: 'goal_continuation'
      kind: 'plan' | 'goal'
      attempt: number
      limit: number
    }
  | { type: 'review_requested'; turns: number; tool_calls: number; payload_ready: boolean }
  | { type: 'review_reopened'; reopens: number }
  | { type: 'prompt_injection_suspected'; where: string }
  | {
      /** R3：声明与台账不一致（连续 2 次 → 步骤以 invalid_payload 结束） */
      type: 'claim_rejected'
      error: string
      attempt: number
      limit: number
    }
  | {
      type: 'agent_step_finished'
      finish_reason: AgentFinishReason | 'error'
      turns: number
      tool_calls: number
    }
