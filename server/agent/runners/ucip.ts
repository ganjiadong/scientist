/**
 * UCIP（Unified CLI Interaction Protocol）· 统一 CLI 交互事件协议
 *
 * 目标：把 codex / claude_code / dsh / antigravity 各自的流式输出（JSONL / stream-json）
 * 归一化成**前端可直接渲染 CLI 原生块级界面**的一组标准事件：Thinking、Plan、
 * 流式命令输出、内联 Diff、交互式审批、token 计量。
 *
 * 通道：`AgentStepInput.onUcipEvent` → `AgentSessionManager` → `AgentSessionEventBus.publish`
 * → WebSocket `event` 帧。事件名统一带 `cli.` 前缀，与旧事件（`tool_call_started` /
 * `assistant_delta` 等）**并行发射**，保持向后兼容。
 *
 * 高频增量事件（`cli.assistant.delta` / `cli.thinking.delta` / `cli.tool.exec.output`）
 * 走低延迟广播、不进环缓冲；结构化事件留在缓冲里支持 `from_seq` 重连回放。
 */
import type { AgentRunnerKind } from './types'

// ---------------------------------------------------------------------------
// 事件类型
// ---------------------------------------------------------------------------

export type UcipApprovalKind = 'shell' | 'file'
export type UcipApprovalDecision = 'allow_once' | 'allow_session' | 'deny'
export type UcipPlanStatus = 'pending' | 'in_progress' | 'completed'
export type UcipDiffAction = 'create' | 'modify' | 'delete'
export type UcipUsageSource = 'gateway' | 'cli'

export interface UcipPlanItem {
  id: string
  text: string
  status: UcipPlanStatus
}

export type UcipEvent =
  | {
      type: 'cli.turn.started'
      turn: number
      runner_kind: AgentRunnerKind | string
      model?: string | null
      cli_session_id?: string | null
    }
  | { type: 'cli.thinking.delta'; delta: string; elapsed_ms?: number }
  | { type: 'cli.plan.updated'; items: UcipPlanItem[] }
  | { type: 'cli.tool.exec.started'; call_id: string; command: string; cwd?: string }
  | { type: 'cli.tool.exec.output'; call_id: string; stream: 'stdout' | 'stderr'; chunk: string }
  | {
      type: 'cli.tool.exec.finished'
      call_id: string
      exit_code: number | null
      ok: boolean
      duration_ms: number
    }
  | {
      type: 'cli.file.diff'
      call_id: string
      path: string
      action: UcipDiffAction
      diff?: string
    }
  | {
      type: 'cli.approval.requested'
      approval_id: string
      kind: UcipApprovalKind
      summary: string
      detail?: string
    }
  | {
      type: 'cli.approval.resolved'
      approval_id: string
      kind: UcipApprovalKind
      summary: string
      detail?: string
      decision?: UcipApprovalDecision
      feedback?: string
    }
  | { type: 'cli.assistant.delta'; text: string }
  | { type: 'cli.assistant.completed'; text: string }
  | {
      type: 'cli.turn.usage'
      input_tokens: number
      output_tokens: number
      cached_input_tokens?: number
      context_window?: number
      source: UcipUsageSource
    }
  | {
      type: 'cli.turn.completed'
      ok: boolean
      cli_session_id?: string | null
      duration_ms: number
      error?: string
    }

export type UcipEventType = UcipEvent['type']

/** 高频增量事件：只广播、不进环缓冲（避免把会话事件表/内存撑爆） */
export const UCIP_TRANSIENT_TYPES: ReadonlySet<string> = new Set<string>([
  'cli.assistant.delta',
  'cli.thinking.delta',
  'cli.tool.exec.output',
])

/** 该事件是否只是「低延迟增量」（不参与断线回放） */
export function ucipIsTransient(eventType: string): boolean {
  return UCIP_TRANSIENT_TYPES.has(eventType)
}

export type UcipEmitter = (event: UcipEvent) => void

/** 事件负载里统一补一个 `at` 时间戳（WebSocket 帧与环缓冲都用得到） */
export function ucipPayload(event: UcipEvent): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...(event as unknown as Record<string, unknown>) }
  delete payload.type
  payload.at = new Date().toISOString()
  return payload
}

// ---------------------------------------------------------------------------
// 发射器（Runner 用：掉了 onUcipEvent 就是 no-op，绝不影响主流程）
// ---------------------------------------------------------------------------

export class UcipChannel {
  private readonly emit: UcipEmitter | undefined
  private readonly startedAt = Date.now()

  constructor(emit?: UcipEmitter | null) {
    this.emit = emit ?? undefined
  }

  get enabled(): boolean {
    return Boolean(this.emit)
  }

  private send(event: UcipEvent): void {
    if (!this.emit) return
    try {
      this.emit(event)
    } catch {
      /* 事件通道异常不能影响 CLI 执行 */
    }
  }

  turnStarted(args: {
    turn: number
    runnerKind: AgentRunnerKind | string
    model?: string | null
    cliSessionId?: string | null
  }): void {
    this.send({
      type: 'cli.turn.started',
      turn: args.turn,
      runner_kind: args.runnerKind,
      model: args.model ?? null,
      cli_session_id: args.cliSessionId ?? null,
    })
  }

  thinking(delta: string, elapsedMs?: number): void {
    if (!delta) return
    this.send({
      type: 'cli.thinking.delta',
      delta,
      ...(elapsedMs !== undefined ? { elapsed_ms: elapsedMs } : {}),
    })
  }

  plan(items: UcipPlanItem[]): void {
    this.send({ type: 'cli.plan.updated', items: [...items] })
  }

  execStarted(args: { callId: string; command: string; cwd?: string }): void {
    this.send({
      type: 'cli.tool.exec.started',
      call_id: args.callId,
      command: args.command.slice(0, 2000),
      ...(args.cwd ? { cwd: args.cwd } : {}),
    })
  }

  execOutput(args: { callId: string; stream: 'stdout' | 'stderr'; chunk: string }): void {
    if (!args.chunk) return
    this.send({
      type: 'cli.tool.exec.output',
      call_id: args.callId,
      stream: args.stream,
      chunk: args.chunk,
    })
  }

  execFinished(args: {
    callId: string
    exitCode: number | null
    ok: boolean
    durationMs?: number
  }): void {
    this.send({
      type: 'cli.tool.exec.finished',
      call_id: args.callId,
      exit_code: args.exitCode,
      ok: args.ok,
      duration_ms: Math.max(0, Math.round(args.durationMs ?? 0)),
    })
  }

  fileDiff(args: {
    callId: string
    path: string
    action: UcipDiffAction
    diff?: string | null
  }): void {
    this.send({
      type: 'cli.file.diff',
      call_id: args.callId,
      path: args.path,
      action: args.action,
      ...(args.diff ? { diff: args.diff.slice(0, 20_000) } : {}),
    })
  }

  approvalRequested(args: {
    approvalId: string
    kind: UcipApprovalKind
    summary: string
    detail?: string
  }): void {
    this.send({
      type: 'cli.approval.requested',
      approval_id: args.approvalId,
      kind: args.kind,
      summary: args.summary.slice(0, 500),
      ...(args.detail ? { detail: args.detail.slice(0, 2000) } : {}),
    })
  }

  approvalResolved(args: {
    approvalId: string
    kind: UcipApprovalKind
    summary: string
    decision?: UcipApprovalDecision
    feedback?: string
  }): void {
    this.send({
      type: 'cli.approval.resolved',
      approval_id: args.approvalId,
      kind: args.kind,
      summary: args.summary.slice(0, 500),
      ...(args.decision ? { decision: args.decision } : {}),
      ...(args.feedback ? { feedback: args.feedback.slice(0, 500) } : {}),
    })
  }

  assistantDelta(text: string): void {
    if (!text) return
    this.send({ type: 'cli.assistant.delta', text })
  }

  assistantCompleted(text: string): void {
    this.send({ type: 'cli.assistant.completed', text })
  }

  usage(args: {
    inputTokens: number
    outputTokens: number
    cachedInputTokens?: number
    contextWindow?: number
    source: UcipUsageSource
  }): void {
    this.send({
      type: 'cli.turn.usage',
      input_tokens: Math.max(0, Math.round(args.inputTokens)),
      output_tokens: Math.max(0, Math.round(args.outputTokens)),
      ...(args.cachedInputTokens !== undefined
        ? { cached_input_tokens: Math.max(0, Math.round(args.cachedInputTokens)) }
        : {}),
      ...(args.contextWindow !== undefined ? { context_window: args.contextWindow } : {}),
      source: args.source,
    })
  }

  completed(args: {
    ok: boolean
    cliSessionId?: string | null
    error?: string
    durationMs?: number
  }): void {
    this.send({
      type: 'cli.turn.completed',
      ok: args.ok,
      cli_session_id: args.cliSessionId ?? null,
      duration_ms: Math.max(0, Math.round(args.durationMs ?? Date.now() - this.startedAt)),
      ...(args.error ? { error: args.error.slice(0, 500) } : {}),
    })
  }
}

// ---------------------------------------------------------------------------
// 各 CLI 帧 → UCIP 结构化事件（纯函数，导出供离线测试）
// ---------------------------------------------------------------------------

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function normalizePlanStatus(raw: unknown): UcipPlanStatus {
  const text = String(raw ?? '').toLowerCase()
  if (text === 'completed' || text === 'done' || text === 'success') return 'completed'
  if (text === 'in_progress' || text === 'running' || text === 'active') return 'in_progress'
  return 'pending'
}

/**
 * Codex 的 plan item → UCIP plan。
 * Codex 的 `--json` 里可能是 `{type:'plan', steps:[{text,status,id}]}` 或
 * `{type:'plan_update', plan:[...]}`，两种都认。
 */
export function planFromCodexItem(entry: Record<string, unknown> | null | undefined): UcipPlanItem[] | null {
  if (!entry) return null
  const source = Array.isArray(entry.steps)
    ? entry.steps
    : Array.isArray(entry.plan)
      ? entry.plan
      : null
  if (!source || source.length === 0) return null
  const items: UcipPlanItem[] = []
  source.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return
    const item = raw as Record<string, unknown>
    const text = asString(item.text) || asString(item.step) || asString(item.title)
    if (!text.trim()) return
    items.push({
      id: asString(item.id) || `plan_${index}`,
      text: text.trim(),
      status: normalizePlanStatus(item.status),
    })
  })
  return items.length > 0 ? items : null
}

/**
 * Claude Code `TodoWrite` 工具调用 → UCIP plan。
 * 入参形如 `{ todos: [{ content, status, activeForm }] }`。
 */
export function planFromClaudeTodoWrite(input: unknown): UcipPlanItem[] | null {
  if (!input || typeof input !== 'object') return null
  const todos = (input as { todos?: unknown }).todos
  if (!Array.isArray(todos) || todos.length === 0) return null
  const items: UcipPlanItem[] = []
  todos.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return
    const item = raw as Record<string, unknown>
    const text = asString(item.content) || asString(item.activeForm) || asString(item.text)
    if (!text.trim()) return
    items.push({
      id: asString(item.id) || `todo_${index}`,
      text: text.trim(),
      status: normalizePlanStatus(item.status),
    })
  })
  return items.length > 0 ? items : null
}

/** Claude Code 文件类工具 → UCIP 内联 diff（`Write` 建文件 / `Edit` 改文件） */
export function fileDiffFromClaudeTool(
  name: string,
  input: unknown,
): { path: string; action: UcipDiffAction; diff?: string } | null {
  if (!input || typeof input !== 'object') return null
  const args = input as Record<string, unknown>
  const path = asString(args.file_path) || asString(args.path)
  if (!path.trim()) return null
  if (name === 'Write') {
    const content = asString(args.content)
    return {
      path: path.trim(),
      action: 'create',
      ...(content
        ? {
            diff: content
              .split(/\r?\n/)
              .slice(0, 400)
              .map((line) => `+${line}`)
              .join('\n'),
          }
        : {}),
    }
  }
  if (name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
    const before = asString(args.old_string)
    const after = asString(args.new_string)
    const diff = before || after
      ? [
          ...before.split(/\r?\n/).filter((line, i, all) => line.length > 0 || i < all.length - 1).map((line) => `-${line}`),
          ...after.split(/\r?\n/).filter((line, i, all) => line.length > 0 || i < all.length - 1).map((line) => `+${line}`),
        ]
          .slice(0, 400)
          .join('\n')
      : undefined
    return { path: path.trim(), action: 'modify', ...(diff ? { diff } : {}) }
  }
  return null
}

/** Codex `file_change` item → UCIP 内联 diff（`patch` / `changes` 里能拿到就带上） */
export function fileDiffFromCodexItem(
  entry: Record<string, unknown> | null | undefined,
): { path: string; action: UcipDiffAction; diff?: string } | null {
  if (!entry) return null
  const path = asString(entry.path) || asString(entry.file)
  const rawChanges = Array.isArray(entry.changes) ? entry.changes : []
  const firstChange = rawChanges.find(
    (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object',
  )
  const resolvedPath = path || asString(firstChange?.path)
  if (!resolvedPath.trim()) return null
  const kind = String(entry.kind ?? firstChange?.kind ?? '').toLowerCase()
  const action: UcipDiffAction =
    kind.includes('add') || kind.includes('create')
      ? 'create'
      : kind.includes('delete') || kind.includes('remove')
        ? 'delete'
        : 'modify'
  const diff = asString(entry.patch) || asString(firstChange?.diff) || asString(firstChange?.patch)
  return { path: resolvedPath.trim(), action, ...(diff ? { diff } : {}) }
}

/** Codex 的 `reasoning` item → thinking 文本 */
export function thinkingFromCodexItem(
  entry: Record<string, unknown> | null | undefined,
): string {
  if (!entry) return ''
  for (const key of ['text', 'summary', 'content', 'reasoning']) {
    const value = entry[key]
    if (typeof value === 'string' && value.trim()) return value
    if (Array.isArray(value)) {
      const joined = value
        .map((part) => {
          if (typeof part === 'string') return part
          if (part && typeof part === 'object') {
            const text = (part as { text?: unknown }).text
            if (typeof text === 'string') return text
          }
          return ''
        })
        .filter((text) => text.length > 0)
        .join('\n')
      if (joined.trim()) return joined
    }
  }
  return ''
}

/** Claude Code 的 `thinking` content block → thinking 文本 */
export function thinkingFromClaudeBlock(block: Record<string, unknown> | null | undefined): string {
  if (!block) return ''
  const type = String(block.type ?? '')
  if (type !== 'thinking' && type !== 'redacted_thinking') return ''
  return asString(block.thinking) || asString(block.text)
}
