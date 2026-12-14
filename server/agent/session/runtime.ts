/**
 * R3（§4）· AgentSession 运行时（会话状态 + 锁 + 落库 + 续跑）
 *
 * **不做**的事（保持编排/执行解耦）：
 * - 不拼 system prompt、不决定工具表、不做档位判定 —— 这些仍由 `pipelineEngine` 组装后经 `build` 传入；
 * - 不改 run 级控制面（`run.isExecuting` / `reviewWaiter` 仍是 run 级的，R4/R5 再下放）。
 *
 * 做的事：
 * - `withSessionLock` 串行同一会话的 turn；
 * - 用 `registry.history()` 作为 `historySeed` 续跑（system 每 turn 重建）；
 * - 收件箱 `agent_inbox` + 调用方内存队列合并注入，turn 结束把被消费的条目落 `consumed_at`；
 * - `AgentStepResult.transcript` 的增量落 `agent_messages`，`usageDelta` 累加进 `usage_json`，`nextState → status`。
 */
import { runStepWithRunner } from '../runners/registry'
import type { UcipEvent } from '../runners/ucip'
import type { AgentStepInput, AgentStepResult, ChatMessageInput, TurnInput } from '../types'
import { withSessionLock } from './lock'
import type { AgentSessionRegistry } from './registry'
import {
  type AgentSessionEvent,
  type AgentSessionRecord,
  type SessionMessageInput,
  type SessionNextState,
  type SessionNodeTurnInput,
  type SessionStatus,
  type SessionTurnInput,
  type SessionTurnResult,
  type SessionUsage,
} from './types'

export interface AgentSessionRuntimeOptions {
  registry: AgentSessionRegistry
  /** 注入内核（测试用假 runStep；缺省直接走 `runStepWithRunner` = 外部 CLI） */
  runStep?: (input: AgentStepInput) => Promise<AgentStepResult>
  now?: () => string
  log?: (message: string, detail?: unknown) => void
  emit?: (event: AgentSessionEvent) => void
  /**
   * Phase 2（UCIP）：Runner 的细粒度交互事件（thinking / plan / exec / diff / usage …）
   * 统一从这里出到会话事件总线（WebSocket `event` 帧）。
   */
  onUcipEvent?: (sessionId: string, event: UcipEvent) => void
}

/** `nextState` → 会话状态机（`01-target-architecture.md` §2） */
function statusOfNextState(next: SessionNextState): SessionStatus {
  if (next === 'awaiting_input') return 'awaiting_input'
  if (next === 'failed') return 'failed'
  return 'idle'
}

function usageDeltaOf(delta: Partial<SessionUsage> | null | undefined): SessionUsage {
  return {
    input_tokens: Math.max(0, Number(delta?.input_tokens ?? 0)),
    output_tokens: Math.max(0, Number(delta?.output_tokens ?? 0)),
    tool_calls: Math.max(0, Number(delta?.tool_calls ?? 0)),
    wall_ms: Math.max(0, Number(delta?.wall_ms ?? 0)),
  }
}

function sameMessage(a: ChatMessageInput | undefined, b: ChatMessageInput | undefined): boolean {
  if (!a || !b) return false
  return a.role === b.role && (a.content ?? '') === (b.content ?? '')
}

/**
 * transcript 里「本次新产出的部分」的起点：跳过 system（第 0 条）与已经落库的 seed 前缀。
 * seed 被压缩过（前缀对不上）时停在第一个不匹配处 —— 宁可多写几条，也不丢本轮消息。
 */
export function transcriptDeltaStart(transcript: ChatMessageInput[], seed: ChatMessageInput[]): number {
  let index = transcript.length > 0 && transcript[0]?.role === 'system' ? 1 : 0
  let matched = 0
  while (index < transcript.length && matched < seed.length && sameMessage(transcript[index], seed[matched])) {
    index += 1
    matched += 1
  }
  return index
}

function kindOfMessage(message: ChatMessageInput): string {
  const text = message.content ?? ''
  if (message.role === 'user' && text.startsWith('[tool_results]')) return 'tool_result'
  if (message.role === 'assistant' && text.startsWith('[tool_calls]')) return 'tool_call'
  return 'text'
}

/** 合并收件箱 / 内存队列 / 调用方追加输入（按 `input_id` 去重，先到先得） */
export function mergePendingInputs(...lists: Array<TurnInput[] | undefined>): TurnInput[] {
  const seen = new Set<string>()
  const merged: TurnInput[] = []
  for (const list of lists) {
    for (const item of list ?? []) {
      if (!item || typeof item.input_id !== 'string') continue
      if (seen.has(item.input_id)) continue
      seen.add(item.input_id)
      merged.push(item)
    }
  }
  return merged
}

/** 就地删除已消费条目（保持「drain 后就地删除」的旧语义） */
function purgeConsumed(queue: TurnInput[], consumedIds: Set<string>): void {
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    const item = queue[index]
    if (item && consumedIds.has(item.input_id)) queue.splice(index, 1)
  }
}

export class AgentSessionRuntime {
  readonly registry: AgentSessionRegistry
  private readonly runStep: (input: AgentStepInput) => Promise<AgentStepResult>
  private readonly now: () => string
  private readonly log: (message: string, detail?: unknown) => void
  private readonly emit: (event: AgentSessionEvent) => void
  private readonly onUcipEvent: ((sessionId: string, event: UcipEvent) => void) | null

  constructor(options: AgentSessionRuntimeOptions) {
    this.registry = options.registry
    // CLI-Only：缺省直接进外部 CLI 执行器（内置循环已删除；生产路径由 manager 注入带路由的 runStep）
    this.runStep = options.runStep ?? ((input) => runStepWithRunner(input))
    this.now = options.now ?? (() => new Date().toISOString())
    this.log = options.log ?? (() => undefined)
    this.onUcipEvent = options.onUcipEvent ?? null
    this.emit = options.emit ?? (() => undefined)
  }

  /**
   * `pipelineEngine` 的入口：找到或创建该节点的会话 → 执行一个 turn。
   * `onSessionOpened` 在 turn 开始前调用（宿主持它绑定「当前 active session」）。
   */
  async executeNode(input: SessionNodeTurnInput): Promise<SessionTurnResult> {
    const session = this.openNodeSession(input)
    try {
      input.onSessionOpened?.(session)
    } catch (err) {
      this.log('[agent-session] onSessionOpened 回调失败（忽略）', err)
    }
    return this.executeTurn(session.id, input)
  }

  /** 只开/取会话，不执行 turn（standalone 入口与测试用） */
  openNodeSession(input: SessionNodeTurnInput): AgentSessionRecord {
    const existing = this.registry.findOrCreate({
      projectId: input.projectId,
      pipelineId: input.pipelineId ?? null,
      roleId: input.roleId,
      stage: input.stage,
      nodeId: input.nodeId,
      scopeKey: input.scopeKey,
      attemptNo: input.attemptNo,
      mode: input.mode ?? 'attached',
      workspacePath: input.workspacePath ?? null,
      containerId: input.containerId ?? null,
      executionMode: input.executionMode ?? null,
    })
    return existing
  }

  /** 执行一个 turn（同会话串行：`withSessionLock`） */
  executeTurn(sessionId: string, turn: SessionTurnInput): Promise<SessionTurnResult> {
    return withSessionLock(sessionId, () => this.runTurnLocked(sessionId, turn))
  }

  private async runTurnLocked(sessionId: string, turn: SessionTurnInput): Promise<SessionTurnResult> {
    const started = Date.now()
    const opened = this.registry.load(sessionId)
    if (!opened) throw new Error(`[agent-session] 会话不存在: ${sessionId}`)

    const running = this.registry.beginTurn(sessionId) ?? opened
    this.emit({
      type: 'turn_started',
      session_id: sessionId,
      at: this.now(),
      payload: { turn: running.turn_count, instruction: turn.instruction ?? null },
    })

    // seed：DB 里已落的消息（不含 system）；system 由 `build` 那一侧每 turn 重建
    const historySeed = this.registry.history(sessionId)
    // steer 队列：**复用调用方内存队列的那个数组**（turn 内新入队的条目要在同一数组上被 drain）
    const queue = turn.memoryQueue ?? turn.memoryQueueFor?.(running) ?? []
    const knownIds = new Set(queue.map((item) => item.input_id))
    const extras = [...this.registry.openInputs(sessionId), ...(turn.extraInputs ?? [])].filter(
      (item) => item && typeof item.input_id === 'string' && !knownIds.has(item.input_id),
    )
    if (extras.length > 0) queue.unshift(...extras)
    const queueIds = queue.map((item) => item.input_id)

    let result: AgentStepResult
    try {
      const built = await turn.build({ session: running, historySeed, pendingInput: queue })
      // Phase 2：把会话记录里的 CLI 原生会话 id 注入本步（Runner 据此 `resume`），
      // 并把 UCIP 事件通道接到会话事件总线（高频增量只广播、不进回放缓冲）。
      // Phase 3：调用方（`pipelineEngine`）可能已经挂了 onUcipEvent（桥到流水线事件流），
      // 这里**串联**而不是覆盖：两个订阅方都要收到（后者的异常不影响前者与 CLI 执行）。
      const upstreamUcip = built.onUcipEvent
      const busUcip = this.onUcipEvent
      const stepInput: AgentStepInput = {
        ...built,
        ...(running.cli_session_id ? { cli_session_id: running.cli_session_id } : {}),
        ...(running.cli_runner_kind ? { cli_runner_kind: running.cli_runner_kind } : {}),
        ...(upstreamUcip || busUcip
          ? {
              onUcipEvent: (event: UcipEvent) => {
                try {
                  upstreamUcip?.(event)
                } catch {
                  /* 订阅方异常不能影响 CLI 执行 */
                }
                busUcip?.(sessionId, event)
              },
            }
          : {}),
      }
      // Runner 层：turn 级执行内核覆盖（外部 CLI）；缺省 = 构造时注入的 runStep（旧行为）
      const runStep = turn.runStep ?? this.runStep
      result = await runStep(stepInput)
    } catch (err) {
      const wall = Date.now() - started
      this.registry.finishTurn(sessionId, { status: 'failed', usage: { wall_ms: wall } })
      this.emit({
        type: 'error',
        session_id: sessionId,
        at: this.now(),
        payload: { message: (err as Error)?.message ?? String(err) },
      })
      throw err
    }

    // Phase 2：把本步捕获 / 续接的 CLI 原生会话 id 落回会话记录（下一 turn 用它 resume）
    const capturedCliSession = String(result.cli_session_id ?? '').trim()
    if (capturedCliSession) {
      try {
        this.registry.setCliSession(sessionId, {
          cliSessionId: capturedCliSession,
          cliRunnerKind: String(result.cli_runner_kind ?? '').trim() || null,
        })
      } catch (err) {
        this.log('[agent-session] cli_session_id 落库失败（忽略）', err)
      }
    }

    // 1) 消费收件箱：队列里剩下的就是没被 drain 的；
    //    另外把「turn 内新入队、已被 drain（队列里没了）但 DB 里还开着」的条目也一并置 consumed
    const leftover = new Set(queue.map((item) => item.input_id))
    const consumedIds = queueIds.filter((id) => !leftover.has(id))
    try {
      for (const item of this.registry.openInputs(sessionId)) {
        if (!leftover.has(item.input_id) && !consumedIds.includes(item.input_id)) {
          consumedIds.push(item.input_id)
        }
      }
    } catch (err) {
      this.log('[agent-session] 读取收件箱失败（忽略）', err)
    }
    if (consumedIds.length > 0) {
      purgeConsumed(queue, new Set(consumedIds))
      try {
        this.registry.consumeInputs(sessionId, consumedIds)
      } catch (err) {
        this.log('[agent-session] 收件箱消费落库失败（忽略）', err)
      }
    }

    // 2) transcript 增量落库（每 turn 一次批量写，不按 token 写）
    const transcript = Array.isArray(result.transcript) ? result.transcript : []
    const appended = this.persistTranscriptDelta(sessionId, historySeed, transcript)

    // 3) usage + 状态
    const usageDelta = usageDeltaOf(result.usageDelta)
    const nextState: SessionNextState = result.nextState ?? (result.finished ? 'idle' : 'failed')
    const status = statusOfNextState(nextState)
    const updated = this.registry.finishTurn(sessionId, { status, usage: usageDelta })
    this.emit({
      type: 'turn_finished',
      session_id: sessionId,
      at: this.now(),
      payload: {
        status,
        turns: result.turns,
        appended_messages: appended,
        finished: result.finished,
        finish_reason: result.finish_reason ?? null,
        error: result.error?.kind ?? null,
      },
    })
    // R5（§1 / §2）：manual 闸门的 checkpoint —— transcript 已完整落库、状态已是 `awaiting_input`，
    // 这里只补一条事件，让控制台/编排器知道「等人工放行」而不是「跑完了」。
    if (nextState === 'awaiting_input') {
      this.emit({
        type: 'awaiting_input',
        session_id: sessionId,
        at: this.now(),
        payload: {
          turns: result.turns,
          appended_messages: appended,
          // 宿主据此判定「继续（附言）」还是「放行」；`awaiting_review` = 跨 turn 闸门
          finish_reason: String(result.finish_reason ?? '') || null,
          transcript_messages: transcript.filter((message) => message.role !== 'system').length,
        },
      })
    }
    this.log('[agent-session] turn 结束', {
      session_id: sessionId,
      status,
      turns: result.turns,
      appended_messages: appended,
      usage: usageDelta,
    })

    return {
      session_id: sessionId,
      status: updated?.status ?? status,
      next_state: nextState,
      turns: Number(result.turns ?? 0),
      appended_messages: appended,
      transcript,
      usage_delta: usageDelta,
      finished: Boolean(result.finished),
      ...(result.finish_reason ? { finish_reason: result.finish_reason } : {}),
      ...(result.error ? { error: result.error } : {}),
      step: result,
    }
  }

  private persistTranscriptDelta(
    sessionId: string,
    seed: ChatMessageInput[],
    transcript: ChatMessageInput[],
  ): number {
    if (transcript.length === 0) return 0
    const start = transcriptDeltaStart(transcript, seed)
    let appended = 0
    for (let index = start; index < transcript.length; index += 1) {
      const message = transcript[index]
      if (!message || message.role === 'system') continue
      const input: SessionMessageInput = {
        role: message.role,
        content: message.content ?? '',
        kind: kindOfMessage(message),
      }
      this.registry.appendMessage(sessionId, input)
      appended += 1
    }
    return appended
  }
}
