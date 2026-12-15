/**
 * R3（§2 / §3）· AgentSession 数据模型（运行期视图）
 *
 * 三件事分开：
 * - `AgentSessionRecord`：一段可持续对话的身份 + 状态 + 预算 + 用量（表 `agent_sessions` 的运行期视图）
 * - `SessionTurnInput` / `SessionTurnResult`：一次 turn 的输入/输出契约（runtime 只做「状态 + 锁 + 落库 + 续跑」）
 * - `SessionStepFactory`：prompt / tools / policy 仍由调用方（`pipelineEngine`）组装，runtime 不自己拼
 */
/**
 * 会话视图 `allowed_actions` 的动作面（`01-target-architecture.md` §4）：
 * 控制面动作（`lifecycle.ts` 的 `SessionAction`）+ 审阅闸门的两个裁决动作。
 *
 * `approve` / `reject` **只在** `mode === 'attached' && status === 'awaiting_input'` 时出现
 * （standalone 永远没有；其它状态也没有）。真正的定义在 `lifecycle.ts`（动作表的唯一真相），
 * 这里只做再导出，方便前端 / 测试从类型面一处取值。
 */
export type { AgentSessionAction } from './lifecycle'
import type { AgentFinishReason, AgentStepError, AgentStepInput, AgentStepResult, ChatMessageInput, TurnInput } from '../types'
import type { AgentRunnerConfig } from '../runners/types'

/** 状态机（`01-target-architecture.md` §2）：created → running → idle/awaiting_input/failed；paused/stopped 由控制面驱动 */
export type SessionStatus =
  | 'created'
  | 'running'
  | 'idle'
  | 'awaiting_input'
  | 'paused'
  | 'stopped'
  | 'failed'

/** attached = 编排驱动（`(pipeline_id, node_id, scope_key, attempt_no)` 定位）；standalone = 脱离编排单独驱动 */
export type SessionMode = 'attached' | 'standalone'

/** turn 结束后的落点（`AgentStepResult.nextState` 的同名字面量） */
export type SessionNextState = 'idle' | 'awaiting_input' | 'failed'

/** 收件箱条目种类（与 `TurnInput.kind` 同一套，避免两套枚举） */
export type SessionInputKind = TurnInput['kind']

/** 会话级预算（`budget_json`）；null = 继承 run 的预算 */
export interface SessionBudget {
  max_tokens?: number | null
  max_wall_ms?: number | null
  max_tool_calls?: number | null
}

/** 会话累计用量（`usage_json`） */
export interface SessionUsage {
  input_tokens: number
  output_tokens: number
  tool_calls: number
  wall_ms: number
}

export const EMPTY_SESSION_USAGE: SessionUsage = {
  input_tokens: 0,
  output_tokens: 0,
  tool_calls: 0,
  wall_ms: 0,
}

export function addSessionUsage(base: SessionUsage, delta: Partial<SessionUsage> | null | undefined): SessionUsage {
  return {
    input_tokens: base.input_tokens + Math.max(0, Number(delta?.input_tokens ?? 0)),
    output_tokens: base.output_tokens + Math.max(0, Number(delta?.output_tokens ?? 0)),
    tool_calls: base.tool_calls + Math.max(0, Number(delta?.tool_calls ?? 0)),
    wall_ms: base.wall_ms + Math.max(0, Number(delta?.wall_ms ?? 0)),
  }
}

/** 一段可持续的对话（表 `agent_sessions` 的运行期视图；budget/usage 已从 JSON 反序列化） */
export interface AgentSessionRecord {
  id: string
  /** standalone 时为 null */
  pipeline_id: string | null
  project_id: string
  stage: number
  role_id: string
  /** 声明式工作流里的位置（v1 run 为 null） */
  node_id: string | null
  scope_key: string | null
  attempt_no: number | null
  /** restart 派生链 */
  parent_session_id: string | null
  mode: SessionMode
  status: SessionStatus
  /** null = 继承 run */
  execution_mode: string | null
  /** null = 继承 run（R5 才真正按会话覆盖） */
  runtime_profile: string | null
  workspace_path: string | null
  container_id: string | null
  /** Runner 层：本会话绑定的执行引擎（null = 按全局路由解析；默认 claude_code） */
  runner_config?: AgentRunnerConfig | null
  /** Phase 2：CLI 原生会话 id（`codex` thread / `claude` session / `dsh` session）；跨 turn 续接用 */
  cli_session_id?: string | null
  /** Phase 2：该 `cli_session_id` 归属的 CLI（切引擎后不回填给别的 CLI） */
  cli_runner_kind?: string | null
  budget: SessionBudget | null
  usage: SessionUsage
  turn_count: number
  created_at: string
  updated_at: string
  closed_at: string | null
}

/** `create()` 的入参 */
export interface CreateAgentSessionInput {
  projectId: string
  pipelineId?: string | null
  roleId: string
  stage: number
  nodeId?: string | null
  scopeKey?: string | null
  attemptNo?: number | null
  mode?: SessionMode
  workspacePath?: string | null
  containerId?: string | null
  /** Runner 层：本会话绑定的执行引擎（null/缺省 = 按全局路由解析，默认 claude_code） */
  runnerConfig?: AgentRunnerConfig | null
  parentSessionId?: string | null
  executionMode?: string | null
  runtimeProfile?: string | null
  budget?: SessionBudget | null
}

/** `findOrCreate()` 的定位键：同一 `(pipeline_id, node_id, scope_key, attempt_no)` 复用同一会话 */
export interface FindOrCreateSessionInput extends CreateAgentSessionInput {
  nodeId: string
  scopeKey: string
  attemptNo: number
}

/** 待落库的一条 transcript 消息（runtime 从 `AgentStepResult.transcript` 的增量里取出） */
export interface SessionMessageInput {
  role: ChatMessageInput['role']
  content: string
  /** text | tool_call | tool_result | compaction | review_gate */
  kind?: string | null
}

/** 会话事件（R4 接到 WS；R3 只经 `emit` 透出，默认丢弃） */
export interface AgentSessionEvent {
  type:
    | 'session_created'
    | 'session_status'
    | 'turn_started'
    | 'turn_finished'
    /** R5（§1）：manual 闸门落 checkpoint，等人工放行 */
    | 'awaiting_input'
    /** R7（Agent 逐个审批）：`POST /:id/approve` 放行该会话的审阅 checkpoint */
    | 'session_approved'
    /** R7：`POST /:id/reject` 把该节点重做（派生新会话 + 附言） */
    | 'session_rejected'
    | 'message_appended'
    | 'error'
    /** Phase 2：跨 CLI 热切换（`PATCH /:id/runner`），payload 带 handoff 摘要 */
    | 'runner_switched'
    /** Phase 2：会话级优雅中断（`POST /:id/interrupt`，向 CLI 子进程发 SIGINT） */
    | 'session_interrupted'
  session_id: string
  at: string
  payload?: Record<string, unknown>
}

/**
 * turn 的组装接缝：**prompt / 工具表 / policy / 模型绑定一律由调用方给**。
 * runtime 只把「会话状态」交给它：`historySeed`（续跑用）与 `pendingInput`（本 turn 的 steer 队列）。
 */
export type SessionStepFactory = (ctx: {
  session: AgentSessionRecord
  historySeed: ChatMessageInput[]
  pendingInput: TurnInput[]
}) => AgentStepInput | Promise<AgentStepInput>

export interface SessionTurnInput {
  /** 仅用于日志 / 事件归因（真正的任务描述在 `build` 返回的 `AgentStepInput.instruction` 里） */
  instruction?: string
  /** 调用方追加的输入（与收件箱合并、按 id 去重） */
  extraInputs?: TurnInput[]
  /**
   * 调用方持有的内存队列（`pipelineEngine` 的 `run.pendingInput` 视图）。
   * **本 turn 直接复用它这个数组**（就地 unshift 收件箱条目、就地 drain），
   * 这样 turn 内新入队的 steer 能在下一个工具 batch 边界被看到（旧语义不变）。
   */
  memoryQueue?: TurnInput[]
  /** 会话打开后才能确定内存队列时用这个（`pipelineEngine` 按 sessionId 取队列） */
  memoryQueueFor?: (session: AgentSessionRecord) => TurnInput[]
  signal?: AbortSignal
  /**
   * 本 turn 的执行内核覆盖（Runner 层用：外部 CLI → `runStepWithRunner`）。
   * 缺省 = `AgentSessionRuntime` 构造时注入的 `runStep`（即旧行为，逐字节等价）。
   */
  runStep?: (input: AgentStepInput) => Promise<AgentStepResult>
  /** 组装 `AgentStepInput`（必填：runtime 不拼 prompt / 工具表） */
  build: SessionStepFactory
}

/** 一次 turn 的结果（调用方只需要 `step` 与状态；transcript 便于测试与 R4 事件） */
export interface SessionTurnResult {
  session_id: string
  /** turn 结束后的会话状态 */
  status: SessionStatus
  next_state: SessionNextState
  /** 本 turn 的 LLM 轮数 */
  turns: number
  /** 本 turn 新落库的消息条数 */
  appended_messages: number
  /** 本 turn 结束时的完整 history（含 system / user / assistant / tool） */
  transcript: ChatMessageInput[]
  usage_delta: SessionUsage
  finished: boolean
  finish_reason?: AgentFinishReason
  error?: AgentStepError
  /** 原始结果（调用方投影用） */
  step: AgentStepResult
}

/** `executeNode()` 的入参：`pipelineEngine` 现有数据能填满（无新增外部依赖） */
export interface SessionNodeTurnInput extends SessionTurnInput {
  pipelineId?: string | null
  projectId: string
  nodeId: string
  roleId: string
  stage: number
  scopeKey: string
  attemptNo: number
  mode?: SessionMode
  workspacePath?: string | null
  containerId?: string | null
  executionMode?: string | null
  /** 会话打开后、turn 开始前的回调（`pipelineEngine` 用它绑定 `run.activeSessionId`） */
  onSessionOpened?: (session: AgentSessionRecord) => void
}
