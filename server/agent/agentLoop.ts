/**
 * R2 · Agent 工具循环（§3.1）
 *
 * 采样（带 tools）→ 模型返回 tool_calls → 宿主执行 → 结果作为消息回灌 → 再采样
 * …… → 模型自停（不再请求工具）→ 步骤结束
 *
 * 两条不可妥协的语义：
 * 1. **工具失败是消息，不是异常**（失败不中断循环，只有守卫命中 / abort 才中断）
 * 2. **模型自停是正常结束路径**，`submit_result` / `finish` 只是更可靠的交付方式
 */
import { addUsage, callLlm, emptyUsage, extractJsonObject, isAbortError } from '../llm/index'
import {
  clampOutputMaxTokens,
  describeOutputMaxTokens,
  resolveOutputMaxTokensWithSource,
} from '../llm/maxTokens'
import type { LlmResult } from '../llm/types'
import type {
  AgentEvent,
  AgentFinishReason,
  AgentGoalView,
  AgentReviewSnapshot,
  AgentStepInput,
  AgentStepResult,
  AgentToolState,
  ChatMessageInput,
  RoleManifest,
  ToolCallRecord,
  ToolCallRequest,
  ToolHandlerOutcome,
  ToolSpec,
  TurnInput,
} from './types'
import { safePolicyCheck } from './policy'
import { renderToolCallsAsText, renderToolResultMessage } from './tools/result'
import {
  buildToolOutcome,
  namesOfCalls,
  resolveStepTools,
  runToolCalls,
  writeScopeForRole,
} from './tools/registry'
import { FINISH_NAME } from './tools/finish'
import { REPORT_BLOCKED_NAME } from './tools/reportBlocked'
import { SUBMIT_RESULT_NAME, validateRolePayload } from './tools/submitResult'
import { stripGoalMarkers } from '../pipeline/goalContext'
import type { PolicyDecision, RegisteredTool, ToolResult } from './types'
import { LAYER_TITLES } from '../context/assemble'
import { withGlobalGate } from './concurrency'
import {
  createTokenBudget,
  estimateTokensWithCalibration,
  recordActualUsage,
  type TokenBudget,
} from '../context/tokens'

/** 自停时结构化解析失败的最多纠正次数（§3.1） */
export const MAX_SELF_STOP_CORRECTIONS = 2
/** R3（§3.4）：声明校验连续失败上限（触顶 → 步骤 invalid_payload，绝无「回退到声明值」路径） */
export const MAX_CLAIM_FAILURES = 2
/** 连续相同 (name, canonical args) 次数上限（§3.7） */
export const NO_PROGRESS_REPEAT_LIMIT = 3
/** 粗暴上下文截断：保留最近 N 条消息（R5 换成真压缩） */
export const MAX_HISTORY_MESSAGES = 16

export const WALL_CLOCK_WARNING =
  '时间预算即将耗尽：请立即用 submit_result 提交当前结果（或 finish 说明阻塞原因），不要再开始新的探索。'

export const CORRECTION_PROMPT =
  '请使用 submit_result 提交结构化结果，或继续调用工具。若已经完成，请调用 submit_result 并按角色 schema 填写字段。'

/** R2B：手动模式重开 attempt 时注入的过渡提示 */
export const REVIEW_REOPEN_NOTE =
  '[review] 用户审阅了本节点，并在同一 attempt 内补充了输入（见后续消息）。' +
  '请据此继续：可以继续调用工具修改工作区、更新 plan，直到再次自停。'

/**
 * R5（§2）· 「需要人工放行」的 `finish_reason` 取值。
 *
 * `AgentFinishReason` 的既有取值语义一字未动（`self_stop` / `submit_result` / `finish` /
 * `report_blocked`），这里只**追加**一个跨 turn 的落点：本 turn 产出已完整（transcript 交回宿主），
 * 但节点需要人工放行，因此不再在函数内挂起，而是由宿主持久化成 checkpoint。
 */
export const AWAITING_REVIEW = 'awaiting_review' as const

export type AwaitingReviewReason = typeof AWAITING_REVIEW

/** `AgentStepInput` 上的 R5 扩展位（`types.ts` 属于本轮写权限边界之外，故用显式接缝） */
export interface ReviewCheckpointSeam {
  /**
   * true = 自停且需要人工放行时**落 checkpoint 返回**（不在函数内 `await reviewGate`）。
   * 跨 turn 一律走它；同一次调用内的多点审批仍由 `reviewGate` 就地等待。
   */
  reviewCheckpoint?: boolean
}

/** 打开「跨 turn checkpoint 审阅」（宿主侧调用；幂等） */
export function enableReviewCheckpoint(input: AgentStepInput): AgentStepInput {
  ;(input as AgentStepInput & ReviewCheckpointSeam).reviewCheckpoint = true
  return input
}

/** 该 step 是否走 checkpoint 审阅 */
export function reviewCheckpointOf(input: AgentStepInput): boolean {
  return (input as AgentStepInput & ReviewCheckpointSeam).reviewCheckpoint === true
}

/** `finish_reason` 是否为 R5 的 checkpoint 落点（宿主统一用它判定，避免散落的字面量比较） */
export function isAwaitingReview(result: { finish_reason?: unknown }): boolean {
  return String(result.finish_reason ?? '') === AWAITING_REVIEW
}

/** 按键排序的稳定 JSON（no-progress 判定用，对齐 Codex 的 command_canonicalization） */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, v]) => `${JSON.stringify(key)}:${canonicalJson(v)}`)
  return `{${entries.join(',')}}`
}

export function buildSystemPrompt(role: RoleManifest, tools: ToolSpec[]): string {
  const names = tools.map((tool) => tool.name)
  const lines: string[] = [role.system_prompt.trim()]
  lines.push('')
  lines.push('## 工作方式')
  lines.push(
    '- 你是一个能操作工作区的 Agent：需要信息就调用工具去读，不要凭空猜测文件内容或执行结果。',
  )
  lines.push('- 改文件优先用 apply_patch（定点修改）；新建文件才用 write_file。')
  lines.push('- 工具调用失败会以 [tool_error] 消息回给你，里面带 exit_code / hint，请据此自行修复后再试。')
  lines.push(`- 可用工具：${names.join(', ') || '（无）'}`)
  lines.push('')
  lines.push('## 收尾')
  lines.push(
    '- 完成或确认无法推进时结束本步：优先调用 submit_result 提交结构化结果；也可以用 finish 显式声明自停。',
  )
  lines.push('- 也可以直接给出最终结果文本（不再请求工具），宿主会按 schema 校验。')
  lines.push(
    '- 有多步计划时用 update_plan 记录进度：plan 里还有 pending / in_progress 时宿主会拦下自停并让你继续。',
  )
  lines.push(
    '- 真被外部条件卡死（GPU / 数据 / 网络 / 凭据 / 磁盘）时用 report_blocked 声明原因与所需资源，宿主核验后才算阻塞。',
  )
  if (role.output_schema_hint) {
    lines.push('')
    lines.push('## 结构化结果示例（submit_result 的形态）')
    lines.push(role.output_schema_hint)
  }
  return lines.join('\n')
}

/**
 * 组装给模型的「用户消息」。
 *
 * R5（§3.1）：有 8 层装配结果时**按层顺序**渲染，`instruction` 一定在最后（近因效应）；
 * 没有装配结果时退回 R2 的拼法（digest + sections），保持既有测试语义。
 */
export function buildInstructionMessage(input: AgentStepInput): string {
  const layers = input.context.layers
  if (layers && layers.length > 0) {
    const parts: string[] = []
    for (const layer of layers) {
      if (layer.id === 'instruction') continue
      const text = layer.content.trim()
      if (!text) continue
      parts.push(`# ${LAYER_TITLES[layer.id]}\n${text}`)
    }
    if (input.context.goal_context) {
      parts.push(`# 目标（goal）\n${input.context.goal_context.trim()}`)
    }
    const instructionLayer = layers.find((layer) => layer.id === 'instruction')
    const instructionText = (instructionLayer?.content ?? input.instruction).trim()
    if (instructionText) parts.push(`# 本步任务\n${instructionText}`)
    parts.push(
      '# 输出要求\n' +
        '结束时必须给出符合角色 schema 的结构化结果（用 submit_result 提交最稳妥）。',
    )
    return parts.join('\n\n')
  }
  const sections: string[] = [`# 本步任务\n${input.instruction.trim()}`]
  if (input.context.goal_context) {
    sections.push(`# 目标（goal）\n${input.context.goal_context.trim()}`)
  }
  if (input.context.digest && input.context.digest.trim()) {
    sections.push(`# 上下文\n${input.context.digest.trim()}`)
  }
  for (const section of input.context.sections ?? []) {
    sections.push(`# ${section.title}\n${section.body.trim()}`)
  }
  sections.push(
    '# 输出要求\n' +
      '结束时必须给出符合角色 schema 的结构化结果（用 submit_result 提交最稳妥）。',
  )
  return sections.join('\n\n')
}

/** steer 注入前缀（对齐 Codex 的 host annotation：只认宿主，不认模型自述） */
export const TURN_INPUT_PREFIX: Record<TurnInput['kind'], string> = {
  user_message: '[user_message] 用户在你执行过程中插入的指令（最高优先级，请据此调整做法）：',
  system_note: '[system_note] 宿主提示：',
  goal_update: '[goal_update] 目标已更新（宿主标注，权威快照）：',
}

/**
 * R3（§4）：从任意队列里取出未消费条目，渲染成 history 消息（工具 batch 之间是唯一 drain 点）。
 * 会话运行时用它把「收件箱 + 内存队列」的合并数组注入循环（`pendingInput` 仍是同一个纯函数语义）。
 */
export function drainInputsFromQueue(
  queue: TurnInput[] | undefined,
  history: ChatMessageInput[],
  emit: (event: AgentEvent) => void,
): number {
  if (!queue || queue.length === 0) return 0
  let drained = 0
  let index = 0
  while (index < queue.length) {
    const item = queue[index]
    if (!item || item.consumed || !item.text?.trim()) {
      queue.splice(index, 1)
      continue
    }
    history.push({
      role: 'user',
      content: `${TURN_INPUT_PREFIX[item.kind] ?? TURN_INPUT_PREFIX.system_note}\n${item.text.trim()}`,
    })
    emit({ type: 'user_input_consumed', input_id: item.input_id, kind: item.kind })
    queue.splice(index, 1)
    drained += 1
  }
  return drained
}

/** 从队列里取出未消费条目，渲染成 history 消息（工具 batch 之间是唯一 drain 点） */
export function drainPendingInput(
  history: ChatMessageInput[],
  pendingInput: TurnInput[] | undefined,
  emit: (event: AgentEvent) => void,
): number {
  return drainInputsFromQueue(pendingInput, history, emit)
}

/**
 * R3（§4）：`historySeed` 不得包含 system（system 每 turn 由 `buildSystemPrompt` 重建）。
 * 混入的 system 一律忽略并 warn（宁可丢一条过期 system，也不让模型看到两套指令）。
 */
export function sanitizeHistorySeed(seed: ChatMessageInput[] | undefined): ChatMessageInput[] {
  if (!seed || seed.length === 0) return []
  const kept: ChatMessageInput[] = []
  let dropped = 0
  for (const message of seed) {
    if (!message || message.role === 'system') {
      dropped += 1
      continue
    }
    kept.push({ role: message.role, content: message.content ?? '' })
  }
  if (dropped > 0) {
    console.warn(
      `[agent-loop] historySeed 里有 ${dropped} 条 system 消息已被忽略（system 每 turn 重建）`,
    )
  }
  return kept
}

export interface PlanStopCheck {
  /** true = 允许自停 */
  allow: boolean
  /** false 时给模型的 continuation 提示 */
  reason?: string
  /** 谁拦下的：plan 未完成 / goal acceptance 未满足 */
  kind?: 'plan' | 'goal'
  /** goal 未满足项（人读） */
  unmet?: string[]
}

/** plan 未完成 / acceptance 未满足时的 continuation 文案 */
export function planContinuationReason(open: AgentToolState['plan']): string {
  const lines = open.map((item) => `- [${item.status === 'completed' ? 'x' : ' '}] ${item.step}`)
  return (
    '你的 plan 还没做完，不能现在就结束（宿主会拦下自停）：\n' +
    lines.join('\n') +
    '\n请继续执行剩余步骤并用 update_plan 更新状态；确实卡住时用 report_blocked 说明原因。'
  )
}

export function goalContinuationReason(unmet: AgentGoalView['acceptance']): string {
  const lines = unmet.map((item) => `- [ ] ${item.kind}: ${JSON.stringify(item.spec)}`)
  return (
    '目标（goal）的验收条件还没有全部满足，宿主不会把本节点判为完成：\n' +
    lines.join('\n') +
    '\n请继续推进直到这些条件由宿主核验通过；确实做不到时用 report_blocked 说明缺什么。'
  )
}

/**
 * 自停前的收敛判定（规格 §4.3 ①②③）：
 * - plan 里还有 pending / in_progress → 先要求继续（§4.3 ②）
 * - goal.acceptance 未全满足 → 注入未满足清单（§4.3 ③）
 *
 * 纯函数：不改变 goal 状态（状态迁移只在宿主侧）。
 */
export function checkPlanBeforeStop(state: AgentToolState, goal?: AgentGoalView): PlanStopCheck {
  const open = (state.plan ?? []).filter((item) => item.status !== 'completed')
  if ((state.plan ?? []).length > 0 && open.length > 0) {
    return { allow: false, kind: 'plan', reason: planContinuationReason(open) }
  }
  if (goal && goal.status === 'active') {
    const unmet = (goal.acceptance ?? []).filter((item) => !item.satisfied)
    if (unmet.length > 0) {
      return {
        allow: false,
        kind: 'goal',
        reason: goalContinuationReason(unmet),
        unmet: unmet.map((item) => `${item.kind}: ${JSON.stringify(item.spec)}`),
      }
    }
  }
  return { allow: true }
}

function historyBytes(history: ChatMessageInput[]): number {
  let total = 0
  for (const message of history) total += Buffer.byteLength(message.content ?? '', 'utf8') + 16
  return total
}

function parsePayloadText(
  text: string,
  role: RoleManifest,
): { ok: true; payload: Record<string, unknown> } | { ok: false; issues: string } {
  const raw = extractJsonObject(text ?? '')
  if (!raw) return { ok: false, issues: '未能从模型输出里提取到 JSON 对象' }
  const validation = validateRolePayload(raw, role.output_schema)
  if (!validation.ok) return { ok: false, issues: validation.issues ?? 'schema 校验失败' }
  return { ok: true, payload: validation.payload ?? raw }
}

function correctionMessage(role: RoleManifest, issues: string): string {
  const hint = role.output_schema_hint ? `\n\n示例：\n${role.output_schema_hint}` : ''
  return `${CORRECTION_PROMPT}\n\n上一次输出未通过校验：${issues}${hint}`
}

/** 粗暴上下文压缩（R5 换成真压缩 / 摘要） */
function compactHistory(
  history: ChatMessageInput[],
  emit: (event: AgentEvent) => void,
): void {
  if (history.length <= MAX_HISTORY_MESSAGES + 2) return
  const head = history.slice(0, 2)
  const body = history.slice(2)
  const dropped = body.length - MAX_HISTORY_MESSAGES
  if (dropped <= 0) return
  const kept = body.slice(body.length - MAX_HISTORY_MESSAGES)
  const note: ChatMessageInput = {
    role: 'user',
    content: `[... 上下文已压缩：省略了更早的 ${dropped} 条消息（中间工具输出与推理），最近 ${MAX_HISTORY_MESSAGES} 条保留 ...]`,
  }
  history.length = 0
  history.push(...head, note, ...kept)
  emit({ type: 'agent_turn_compacted', dropped_messages: dropped, summary_chars: note.content.length })
}

/** 累计回灌字节超限时，把更早的工具输出换成占位（§3.7 maxToolOutputBytes） */
function compactOldToolOutputs(
  history: ChatMessageInput[],
  emit: (event: AgentEvent) => void,
): number {
  const toolMessageIndexes: number[] = []
  for (let i = 0; i < history.length; i += 1) {
    if (history[i].role === 'user' && history[i].content.startsWith('[tool_results]')) {
      toolMessageIndexes.push(i)
    }
  }
  if (toolMessageIndexes.length <= 2) return 0
  const toStub = toolMessageIndexes.slice(0, toolMessageIndexes.length - 2)
  let summaryChars = 0
  for (const index of toStub) {
    const stub = '[... 早期工具输出已省略（超出 maxToolOutputBytes），如需请重新读取 ...]'
    summaryChars += stub.length
    history[index] = { role: 'user', content: stub }
  }
  emit({ type: 'agent_turn_compacted', dropped_messages: toStub.length, summary_chars: summaryChars })
  return toStub.length
}
/** 历史 → 估算 token（校准后；装配与循环压缩共用同一把尺） */
export function estimateHistoryTokens(history: ChatMessageInput[]): number {
  return estimateTokensWithCalibration(history.map((message) => message.content ?? '').join('\n'))
}

export interface LoopCompactionResult {
  compactions: number
  estimated_tokens: number
  mode: 'none' | 'summary' | 'reset'
}

/**
 * R5（§3.3）：Agent 循环内的**两级压缩**（确定性，不花 LLM 调用）。
 *
 * - `estimated > compact_threshold`：`summary` 档 —— 保留最近 `MAX_HISTORY_MESSAGES` 条（旧行为）；
 * - `estimated > hard_limit`：`reset` 档 —— 只留 system + 最近 2 条（当前工具结果）。
 *
 * 步骤级的**摘要压缩**（`server/context/compact.ts`）在装配层做；这里保证循环本身永不爆窗。
 */
export function compactByTokenBudget(
  history: ChatMessageInput[],
  budget: TokenBudget,
  emit: (event: AgentEvent) => void,
  compactionCount = 0,
): LoopCompactionResult {
  const before = estimateHistoryTokens(history)
  if (before <= budget.compact_threshold) {
    return { compactions: compactionCount, estimated_tokens: before, mode: 'none' }
  }
  const reset = before > budget.hard_limit
  const keep = reset ? 2 : MAX_HISTORY_MESSAGES
  const head = history.slice(0, 1)
  const body = history.slice(1)
  if (body.length <= keep) {
    return { compactions: compactionCount, estimated_tokens: before, mode: 'none' }
  }
  const dropped = body.length - keep
  const kept = body.slice(body.length - keep)
  const note: ChatMessageInput = {
    role: 'user',
    content: reset
      ? `[... 上下文预算重置（超过 hard_limit=${budget.hard_limit}）：省略更早的 ${dropped} 条消息，只保留最近 2 条；` +
        '判决/指标/未解决项已由宿主在 run_state 层结构化保留 ...]'
      : `[... 上下文已压缩（超过 compact_threshold=${budget.compact_threshold}）：省略更早的 ${dropped} 条消息，` +
        `最近 ${keep} 条保留 ...]`,
  }
  history.length = 0
  history.push(...head, note, ...kept)
  const after = estimateHistoryTokens(history)
  const mode = reset ? 'reset' : 'summary'
  emit({
    type: 'context_compacted',
    mode,
    tokens_before: before,
    tokens_after: after,
    dropped,
    compactions: compactionCount + 1,
  })
  emit({ type: 'agent_turn_compacted', dropped_messages: dropped, summary_chars: note.content.length })
  return { compactions: compactionCount + 1, estimated_tokens: after, mode }
}

interface TerminalOutcome {
  accepted: boolean
  payload: Record<string, unknown> | null
  result: ToolCallRecord
  /** R3：声明校验失败时的具体错误（会回灌模型；连续 2 次 → invalid_payload） */
  claimError?: string
}

async function handleTerminalCall(
  call: ToolCallRequest,
  options: {
    role: RoleManifest
    cwd: string
    turn: number
    policy: AgentStepInput['policy']
    tool?: RegisteredTool
    /** R3（§3.4）：编码类 submit_result 的声明校验（宿主注入） */
    onValidateClaim?: AgentStepInput['onValidateClaim']
  },
): Promise<TerminalOutcome> {
  const startedAt = Date.now()
  const policy: PolicyDecision = await safePolicyCheck(options.policy, call, {
    role: options.role,
    cwd: options.cwd,
  })
  const record = (outcome: ToolHandlerOutcome): ToolCallRecord =>
    buildToolOutcome(call, outcome, {
      durationMs: Date.now() - startedAt,
      turn: options.turn,
      ...(policy.decision === 'allow' ? {} : { policy }),
    }).record

  if (policy.decision === 'forbidden') {
    return {
      accepted: false,
      payload: null,
      result: record({
        ok: false,
        content: `工具 ${call.name} 被策略拒绝执行：${policy.justification}`,
        error_kind: 'policy_forbidden',
      }),
    }
  }

  if (call.name === SUBMIT_RESULT_NAME) {
    const validation = validateRolePayload(call.arguments ?? {}, options.role.output_schema)
    if (validation.ok) {
      // R3（§3.4）：声明校验 —— 数字必须能反查到本步台账，否则回灌具体错误让模型自修
      const payload = validation.payload ?? {}
      if (options.onValidateClaim) {
        const claim = await options.onValidateClaim(payload)
        if (!claim.ok) {
          return {
            accepted: false,
            payload: null,
            claimError: claim.error ?? '声明校验未通过',
            result: record({
              ok: false,
              content: `submit_result 声明校验未通过：${claim.error ?? ''}`,
              error_kind: 'invalid_payload',
              hint:
                '用实测值重写 primary_metric_value，并补上 metric_source_task_id（打印指标行的 exec_command 的 task_id）；' +
                '如果评测代码没有打印 [PF_METRIC] 或写 artifacts/**/metrics.json，请先补上再重跑。',
            }),
          }
        }
      }
      return {
        accepted: true,
        payload,
        result: record({ ok: true, content: 'submit_result 已接受，本步结束。' }),
      }
    }
    return {
      accepted: false,
      payload: null,
      result: record({
        ok: false,
        content: `submit_result 参数未通过 schema 校验：${validation.issues ?? ''}`,
        error_kind: 'invalid_payload',
        hint: '按提示里的字段路径修正后重新提交；仍未确定时先继续调用工具收集信息。',
      }),
    }
  }

  if (call.name === FINISH_NAME) {
    const args = call.arguments ?? {}
    const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
    if (!reason) {
      return {
        accepted: false,
        payload: null,
        result: record({
          ok: false,
          content: 'finish 需要参数 reason（一句话说明为什么停）',
          error_kind: 'invalid_arguments',
        }),
      }
    }
    if (args.deliver === undefined || args.deliver === null) {
      // finish 不带 deliver：合法的"无结构化产出自停"
      return {
        accepted: true,
        payload: null,
        result: record({ ok: true, content: `finish: ${reason}` }),
      }
    }
    const validation = validateRolePayload(args.deliver, options.role.output_schema)
    if (validation.ok) {
      return {
        accepted: true,
        payload: validation.payload ?? null,
        result: record({ ok: true, content: `finish: ${reason}` }),
      }
    }
    return {
      accepted: false,
      payload: null,
      result: record({
        ok: false,
        content: `finish.deliver 未通过 schema 校验：${validation.issues ?? ''}`,
        error_kind: 'invalid_payload',
        hint: '按字段路径修正 deliver，或改用 submit_result 提交。',
      }),
    }
  }

  return {
    accepted: false,
    payload: null,
    result: record({
      ok: false,
      content: `本步的收尾工具只有 ${SUBMIT_RESULT_NAME} / ${FINISH_NAME}，收到的是 ${call.name}`,
      error_kind: 'invalid_arguments',
    }),
  }
}

/** 主循环（§3.1 伪代码的落地版；顺序影响守卫语义，勿随意调整） */
export async function runAgentStep(input: AgentStepInput): Promise<AgentStepResult> {
  const role = input.role
  const budget = input.budget
  const signal = input.signal
  const emit = (event: AgentEvent): void => {
    try {
      input.onEvent?.(event)
    } catch {
      // 事件回调不能影响循环
    }
  }

  const tools = resolveStepTools(role, input.tools)
  const specs = tools.map((tool) => tool.spec)
  const toolByName = new Map(tools.map((tool) => [tool.spec.name, tool]))
  const writeScope = writeScopeForRole(role)
  const state: AgentToolState = { plan: [], background_task_ids: [] }
  const llm = input.llmCall ?? callLlm
  const cwd = input.cwd ?? '.'
  const startedAt = Date.now()
  const temperature = input.temperature ?? role.temperature
  /**
   * 输出上限链（高 → 低，单点真相 `llm/maxTokens.ts::resolveOutputMaxTokensWithSource`）：
   * 1. `input.maxTokens`（流水线级覆盖，可选高级项；**角色不该用它**）
   * 2. 端点 profile 的 `max_tokens`（随 `cfg` 走）
   * 3. 都没有 → `null` = 不额外限制，由 `clampOutputMaxTokens` 用「窗口 − prompt − 256」封顶
   *
   * 角色 front-matter / `role_params` 的 `max_tokens` **已从解析链摘除**（字段保留但不读）：
   * 输出上限是模型能力属性，31 个角色各写一个值只会漂移。
   */
  const resolvedMaxTokens = resolveOutputMaxTokensWithSource({
    step_max_tokens: input.maxTokens,
    endpoint_max_tokens: input.cfg?.max_tokens,
  })
  const maxTokens = resolvedMaxTokens.value
  console.log('[llm] max_tokens=%s', describeOutputMaxTokens(resolvedMaxTokens))

  const historySeed = sanitizeHistorySeed(input.historySeed)
  const history: ChatMessageInput[] = [
    { role: 'system', content: buildSystemPrompt(role, specs) },
    ...historySeed,
    { role: 'user', content: buildInstructionMessage(input) },
  ]

  let usage = emptyUsage()
  const records: ToolCallRecord[] = []
  let turns = 0
  let totalToolCalls = 0
  let corrections = 0
  let wallClockWarned = false
  let lastText = ''
  let lastSignature: string | null = null
  let signatureStreak = 0
  let failureToolName: string | null = null
  let failureStreak = 0
  let toolOutputBytes = 0
  /** R2B：plan / goal continuation 计数（§4.3 上限，触顶 → 等价 report_blocked） */
  let planContinuations = 0
  let goalContinuations = 0
  /** R2B：手动模式下同一 attempt 被重开的次数（tool 历史与 plan 不丢） */
  let reviewReopens = 0
  /** R3：声明校验连续失败次数 */
  let claimFailures = 0
  /** R2B：宿主已接受的阻塞声明 */
  let blockedRequest: { reason: string; needs: string } | null = null
  /**
   * R5：本步上下文预算与压缩计数（两级压缩 + get_context_remaining 的数据来源）。
   * `reserve_output = null`（端点没配上限）时按 0 预留：输入预算给满窗口，
   * 输出侧的实际上限由下面每轮的 `clampOutputMaxTokens` 用窗口余量算。
   */
  const tokenBudget = input.tokenBudget ?? createTokenBudget({ reserve_output: maxTokens })
  let compactions = 0

  /** R3（§4）：seed 超预算时先压缩再进循环（无 seed 时行为逐字节不变） */
  if (historySeed.length > 0) {
    compactions = compactByTokenBudget(history, tokenBudget, emit, compactions).compactions
  }

  /**
   * R3（§4）：每个返回路径都要带的「会话尾巴」——完整 history 深拷贝 / 用量增量 / 落点状态。
   * 落点映射：正常结束 `idle`；`blocked`（等人工）`awaiting_input`；`budget`/`aborted` 归 `idle`（可续跑）；
   * 其余（`llm`/`no_progress`/`invalid_payload`）才是 `failed`。
   */
  const turnTail = (
    next: AgentStepResult['nextState'],
  ): Pick<AgentStepResult, 'transcript' | 'usageDelta' | 'nextState'> => ({
    transcript: history.map((message) => ({ ...message })),
    usageDelta: {
      input_tokens: Number(usage.input_tokens ?? 0),
      output_tokens: Number(usage.output_tokens ?? 0),
      tool_calls: totalToolCalls,
      wall_ms: Math.max(0, Date.now() - startedAt),
    },
    nextState: next,
  })

  const finish = async (
    payload: Record<string, unknown> | null,
    finishReason: AgentFinishReason,
  ): Promise<AgentStepResult> => {
    try {
      await input.onFinish?.(payload)
    } catch {
      // 收尾回调不能影响结果
    }
    emit({
      type: 'agent_step_finished',
      finish_reason: finishReason,
      turns,
      tool_calls: totalToolCalls,
    })
    return {
      finished: true,
      finalPayload: payload,
      toolCalls: records,
      usage,
      turns,
      finish_reason: finishReason,
      plan: state.plan,
      last_text: lastText,
      review_reopens: reviewReopens,
      ...(blockedRequest ? { blocked_request: blockedRequest } : {}),
      ...turnTail('idle'),
    }
  }

  const fail = (
    kind: 'budget' | 'no_progress' | 'aborted' | 'llm' | 'invalid_payload' | 'blocked',
    message: string,
  ): AgentStepResult => {
    emit({ type: 'agent_step_finished', finish_reason: 'error', turns, tool_calls: totalToolCalls })
    return {
      finished: false,
      finalPayload: null,
      toolCalls: records,
      usage,
      turns,
      error: { kind, message },
      plan: state.plan,
      last_text: lastText,
      review_reopens: reviewReopens,
      ...(blockedRequest ? { blocked_request: blockedRequest } : {}),
      ...turnTail(
        kind === 'blocked' ? 'awaiting_input' : kind === 'budget' || kind === 'aborted' ? 'idle' : 'failed',
      ),
    }
  }
  /**
   * R5：预算命中 → **优雅停止**（上一批工具已经跑完，这里不再发起新的工具调用）。
   * 结构化信息写进 `error.budget_stop`，宿主据此置 `budget_exhausted` 而不是抛异常。
   */
  const failBudget = (stop: { key: string; current: number; limit: number; message: string }): AgentStepResult => {
    emit({
      type: 'agent_budget_warning',
      kind: 'tokens',
      remaining: Math.max(0, stop.limit - stop.current),
      budget_key: stop.key,
      current: stop.current,
      limit: stop.limit,
    })
    emit({ type: 'agent_step_finished', finish_reason: 'error', turns, tool_calls: totalToolCalls })
    return {
      finished: false,
      finalPayload: null,
      toolCalls: records,
      usage,
      turns,
      error: { kind: 'budget', message: stop.message, budget_stop: stop },
      plan: state.plan,
      last_text: lastText,
      review_reopens: reviewReopens,
      ...(blockedRequest ? { blocked_request: blockedRequest } : {}),
      ...turnTail('idle'),
    }
  }

  /**
   * R5（§2）· 需要人工放行 → **落 checkpoint 返回**（替代 R2B 的「函数内 `await reviewGate`」）。
   *
   * 语义：
   * - `finish_reason = 'awaiting_review'`（新增取值，其它取值语义不变）；
   * - `nextState = 'awaiting_input'`（会话落到 `awaiting_input`，等 `resume` / `input` 开下一 turn）；
   * - `transcript` 完整交回（宿主据此落 `agent_messages`，下一 turn 用 `historySeed = transcript` 续跑）；
   * - `finished: false`（本 step 尚未定稿：人工放行后由宿主继续推进节点）。
   */
  const awaitingReviewCheckpoint = (payload: Record<string, unknown> | null): AgentStepResult => {
    emit({
      type: 'agent_step_finished',
      finish_reason: AWAITING_REVIEW as unknown as AgentFinishReason,
      turns,
      tool_calls: totalToolCalls,
    })
    return {
      finished: false,
      finalPayload: payload,
      toolCalls: records,
      usage,
      turns,
      finish_reason: AWAITING_REVIEW as unknown as AgentFinishReason,
      plan: state.plan,
      last_text: lastText,
      review_reopens: reviewReopens,
      ...(blockedRequest ? { blocked_request: blockedRequest } : {}),
      ...turnTail('awaiting_input'),
    }
  }

  for (let turn = 1; ; turn += 1) {
    turns = turn

    // ---- 守卫 1：abort
    if (signal.aborted) return fail('aborted', '步骤被取消（abort signal）')

    // ---- 守卫 2：轮次预算
    if (turn > budget.maxTurns) {
      return fail('budget', `达到 maxTurns=${budget.maxTurns} 仍未收敛`)
    }

    // ---- 守卫 3：工具调用总数
    if (totalToolCalls >= budget.maxToolCalls) {
      emit({ type: 'agent_budget_warning', kind: 'tool_calls', remaining: 0 })
      return fail('budget', `达到 maxToolCalls=${budget.maxToolCalls}`)
    }

    // ---- 守卫 4：墙钟（先注入提示 + 宽限 1 轮，再强制结束）
    const elapsed = Date.now() - startedAt
    if (elapsed >= budget.maxWallClockMs) {
      if (!wallClockWarned) {
        wallClockWarned = true
        history.push({ role: 'user', content: WALL_CLOCK_WARNING })
        emit({ type: 'agent_budget_warning', kind: 'wall_clock', remaining: 0 })
      } else {
        return fail(
          'budget',
          `达到 maxWallClockMs=${budget.maxWallClockMs}（墙钟预算耗尽，已给过 1 轮宽限）`,
        )
      }
    }

    // ---- R2B 接缝：steer 队列（R2 空实现）
    drainPendingInput(history, input.pendingInput, emit)
    // ---- R5 守卫 8：成本 / 累计 token / goal 预算（宿主注入；上一批工具已跑完 → 优雅停止点）
    const estimatedBefore = estimateHistoryTokens(history)
    state.token_budget = tokenBudget
    state.context_tokens = estimatedBefore
    state.context_remaining = Math.max(0, tokenBudget.window - estimatedBefore)
    state.compactions = compactions
    const budgetStop = input.onBudgetCheck?.({
      turn,
      usage,
      tool_calls: totalToolCalls,
      estimated_tokens: estimatedBefore,
      token_budget: tokenBudget,
    })
    if (budgetStop) return failBudget(budgetStop)

    emit({ type: 'agent_turn_started', turn, history_bytes: historyBytes(history) })

    // 输出上限不能超过「窗口 - 当前 prompt」，否则 OpenAI 兼容服务端会直接 400。
    // `maxTokens === null`（端点没配）= 不额外限制 → 直接用窗口余量；
    // 有显式值时按窗口余量封顶（模型真有 256k 窗口时把该端点的 `context_window` 调大即可原样放行）。
    const requestMaxTokens = clampOutputMaxTokens(
      maxTokens,
      tokenBudget.window,
      estimateHistoryTokens(history),
    )

    let res: LlmResult
    try {
      res = await withGlobalGate('llm', () =>
        llm(input.cfg, history, {
          ...(specs.length > 0 ? { tools: specs } : {}),
          signal,
          ...(temperature !== undefined ? { temperature } : {}),
          maxTokens: requestMaxTokens,
          ...(input.onToken ? { onToken: input.onToken } : {}),
        }),
      )
    } catch (err) {
      if (signal.aborted || isAbortError(err)) {
        return fail('aborted', `步骤被取消：${(err as Error)?.message ?? ''}`)
      }
      return fail('llm', `LLM 调用失败：${(err as Error)?.message ?? String(err)}`)
    }

    usage = addUsage(usage, res.usage)
    lastText = res.text ?? ''

    // R5（§3.2）：用真实 usage 校准本地估算（滑动中位数，比值夹在 [0.6, 1.6]）
    recordActualUsage(estimatedBefore, res.usage.input_tokens)
    input.onTurnUsage?.({
      turn,
      usage,
      estimated_input_tokens: estimatedBefore,
      actual_input_tokens: res.usage.input_tokens,
      history_bytes: historyBytes(history),
      compactions,
    })

    // ---- finish_reason=length：直接判预算（§3.1）
    if (res.finish_reason === 'length' || res.truncated) {
      return fail(
        'budget',
        '模型输出被截断（finish_reason=length）：请拆分任务，或在配置中心给该 LLM 端点设置更大的 max_tokens / context_window（输出上限由端点决定，角色 front-matter 不再参与）',
      )
    }

    const calls = res.tool_calls ?? []

    // ---- 模型自停：第一等结束路径（§4.3 ①②③④⑤）
    if (calls.length === 0) {
      // 防伪造：模型输出里若出现宿主标注，剔除并记事件（§7）
      const stripped = stripGoalMarkers(res.text ?? '')
      if (stripped.found) emit({ type: 'prompt_injection_suspected', where: 'self_stop_text' })
      const parsed = parsePayloadText(stripped.text, role)
      if (parsed.ok) {
        const gate = checkPlanBeforeStop(state, input.goal)
        if (gate.allow) {
          // ---- ④/⑤：允许结束；手动模式下先过「节点边界审阅闸门」
          // R5（§2）：两种放行形态共用同一份 snapshot ——
          //   · `reviewCheckpoint` → 落 checkpoint 返回（跨 turn，不占用挂起的 Promise）；
          //   · 否则 → 就地 `await reviewGate`（同一次调用内的多点审批，R2B 语义不变）。
          if (input.reviewGate) {
            emit({
              type: 'review_requested',
              turns,
              tool_calls: totalToolCalls,
              payload_ready: true,
            })
            if (reviewCheckpointOf(input)) {
              // 事件沿用 `review_requested`（`AgentEvent` 是闭合联合，不在这里加新事件类型）
              return awaitingReviewCheckpoint(parsed.payload)
            }
            const snapshot: AgentReviewSnapshot = {
              payload: parsed.payload,
              plan: state.plan,
              tool_calls: records,
              usage,
              turns,
              last_text: lastText,
            }
            const decision = await input.reviewGate(snapshot)
            if (decision === 'continue') {
              reviewReopens += 1
              emit({ type: 'review_reopened', reopens: reviewReopens })
              history.push({ role: 'assistant', content: stripped.text || '(等待审阅)' })
              history.push({ role: 'user', content: REVIEW_REOPEN_NOTE })
              continue
            }
          }
          return finish(parsed.payload, 'self_stop')
        }
        // ---- ②/③：注入 continuation（有上限；触顶 → 等价 report_blocked）
        history.push({ role: 'assistant', content: stripped.text || '(空响应)' })
        if (gate.kind === 'plan') {
          if (planContinuations < budget.continuationMax) {
            planContinuations += 1
            history.push({
              role: 'user',
              content: gate.reason ?? planContinuationReason(state.plan),
            })
            emit({
              type: 'goal_continuation',
              kind: 'plan',
              attempt: planContinuations,
              limit: budget.continuationMax,
            })
            continue
          }
        } else if (goalContinuations < budget.goalContinuationMax) {
          goalContinuations += 1
          history.push({
            role: 'user',
            content: gate.reason ?? '目标（goal）的验收条件尚未满足，请继续推进。',
          })
          emit({
            type: 'goal_continuation',
            kind: 'goal',
            attempt: goalContinuations,
            limit: budget.goalContinuationMax,
          })
          continue
        }
        blockedRequest = {
          reason:
            gate.kind === 'plan'
              ? `continuation 触顶：plan 仍有未完成项（${planContinuations}/${budget.continuationMax}）`
              : `continuation 触顶：goal 验收条件仍未满足（${goalContinuations}/${budget.goalContinuationMax}）`,
          needs:
            (gate.unmet && gate.unmet.length > 0 ? gate.unmet.join('; ') : '') ||
            '需要人工介入重新界定目标或拆分节点',
        }
        return fail('blocked', `${blockedRequest.reason}${gate.reason ? `：${gate.reason}` : ''}`)
      }
      if (corrections < MAX_SELF_STOP_CORRECTIONS) {
        corrections += 1
        history.push({ role: 'assistant', content: res.text || '(空响应)' })
        history.push({ role: 'user', content: correctionMessage(role, parsed.issues) })
        continue
      }
      return fail(
        'invalid_payload',
        `模型自停但未产出可校验的结构化结果（已纠正 ${corrections} 次）：${parsed.issues}`,
      )
    }

    // ---- 收尾工具：优先处理（submit_result / finish）
    const terminalCalls = calls.filter(
      (call) => call.name === SUBMIT_RESULT_NAME || call.name === FINISH_NAME,
    )
    if (terminalCalls.length > 0) {
      history.push({ role: 'assistant', content: renderToolCallsAsText(calls) || res.text })
      const failedResults: ToolResult[] = []
      for (const call of terminalCalls) {
        const outcome = await handleTerminalCall(call, {
          role,
          cwd,
          turn,
          policy: input.policy,
          ...(toolByName.get(call.name) ? { tool: toolByName.get(call.name) } : {}),
          ...(input.onValidateClaim ? { onValidateClaim: input.onValidateClaim } : {}),
        })
        records.push(outcome.result)
        totalToolCalls += 1
        if (outcome.accepted) {
          return finish(
            outcome.payload,
            call.name === FINISH_NAME ? 'finish' : 'submit_result',
          )
        }
        // R3（§3.4）：声明校验失败 → 回灌具体错误；连续 2 次 → 步骤以 invalid_payload 结束
        if (outcome.claimError) {
          claimFailures += 1
          emit({
            type: 'claim_rejected',
            error: outcome.claimError,
            attempt: claimFailures,
            limit: MAX_CLAIM_FAILURES,
          })
          if (claimFailures >= MAX_CLAIM_FAILURES) {
            return fail(
              'invalid_payload',
              `声明校验连续失败 ${claimFailures} 次（上限 ${MAX_CLAIM_FAILURES}）：${outcome.claimError}`,
            )
          }
        }
        failedResults.push({
          call_id: outcome.result.call_id,
          ok: false,
          content: outcome.result.error ?? '收尾工具参数不合法',
          duration_ms: outcome.result.duration_ms,
          ...(outcome.result.hint ? { hint: outcome.result.hint } : {}),
          ...(outcome.result.error_kind ? { error_kind: outcome.result.error_kind } : {}),
        })
      }
      history.push({
        role: 'user',
        content: renderToolResultMessage(failedResults, namesOfCalls(calls)),
      })
      continue
    }

    // ---- 普通工具：执行 → 结果回灌
    const executed = await runToolCalls(calls, tools, {
      role,
      run: input.run,
      workspace: input.workspace,
      cwd,
      signal,
      policy: input.policy,
      state,
      turn,
      ...(writeScope ? { writeScope } : {}),
      ...(input.exec ? { exec: input.exec } : {}),
      ...(input.share ? { share: input.share } : {}),
      ...(input.subagents ? { subagents: input.subagents } : {}),
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    })
    records.push(...executed.records)
    totalToolCalls += executed.records.length

    history.push({ role: 'assistant', content: renderToolCallsAsText(calls) })
    history.push({
      role: 'user',
      content: renderToolResultMessage(executed.results, namesOfCalls(calls)),
    })

    // ---- R2B：report_blocked 的宿主校验（模型不能单方面宣布阻塞，§4.2 状态迁移表）
    if (state.blocked_request) {
      const request = state.blocked_request
      state.blocked_request = undefined
      const validation = input.onBlockedRequest
        ? await input.onBlockedRequest(request)
        : { accepted: true, detail: '宿主未提供校验器，按接受处理' }
      if (validation.accepted) {
        blockedRequest = request
        return finish(null, 'report_blocked')
      }
      history.push({
        role: 'user',
        content:
          `[宿主] ${REPORT_BLOCKED_NAME} 未通过校验：${validation.detail ?? '需要继续尝试'}。` +
          '请继续完成本步（换做法 / 缩小范围 / 先收集证据），不要立刻再次报告阻塞。',
      })
    }

    // ---- 守卫 5：no-progress（连续 3 次相同 name + canonical args）
    for (const call of calls) {
      const signature = `${call.name}:${canonicalJson(call.arguments ?? {})}`
      if (signature === lastSignature) signatureStreak += 1
      else {
        lastSignature = signature
        signatureStreak = 1
      }
      if (signatureStreak >= NO_PROGRESS_REPEAT_LIMIT) {
        return fail(
          'no_progress',
          `连续 ${NO_PROGRESS_REPEAT_LIMIT} 次相同的工具调用（${call.name}），判定为无进展`,
        )
      }
    }

    // ---- 守卫 6：同一工具连续失败
    for (const record of executed.records) {
      if (!record.ok) {
        if (failureToolName === record.name) failureStreak += 1
        else {
          failureToolName = record.name
          failureStreak = 1
        }
        if (failureStreak >= budget.maxConsecutiveFailures) {
          return fail(
            'budget',
            `工具 ${record.name} 连续失败 ${failureStreak} 次（上限 ${budget.maxConsecutiveFailures}），中断本步`,
          )
        }
      } else if (failureToolName === record.name) {
        failureToolName = null
        failureStreak = 0
      }
    }

    // ---- 守卫 7：累计回灌字节 / 上下文压缩
    for (const result of executed.results) {
      toolOutputBytes += Buffer.byteLength(result.content ?? '', 'utf8')
    }
    if (toolOutputBytes > budget.maxToolOutputBytes) {
      const stubbed = compactOldToolOutputs(history, emit)
      if (stubbed > 0) toolOutputBytes = 0
      else emit({ type: 'agent_budget_warning', kind: 'output_bytes', remaining: 0 })
    }
    // ---- 守卫 7b（R5 §3.3）：按 token 预算的两级压缩（summary / reset）
    const compacted = compactByTokenBudget(history, tokenBudget, emit, compactions)
    compactions = compacted.compactions
    if (compacted.mode === 'none') compactHistory(history, emit)

    // ---- 轮次上限兜底（下一轮开头还会再判一次，这里保证不越过预算）
    if (turn >= budget.maxTurns) {
      return fail('budget', `达到 maxTurns=${budget.maxTurns} 仍未收敛`)
    }
  }
}

export default runAgentStep
