/**
 * Phase 3 · UCIP 块级状态归约（**纯函数**，不 import React）
 *
 * 输入：`AgentSessionEventBus` 的 WS 帧（`event_type` + `payload`）+ 历史 transcript；
 * 输出：可直接渲染的「CLI 原生块级时间线」。
 *
 * 为什么单独抽一个纯函数：
 * 1. 单测不需要 DOM / React（`node --test` 直接跑归约结果）；
 * 2. 高频事件（`cli.thinking.delta` / `cli.assistant.delta` / `cli.tool.exec.output`）在这里
 *    **合并到同一个块**，组件侧再用 ref + 节流刷新，避免每个 chunk 都重渲整棵树。
 *
 * 归约规则（与后端 `server/agent/runners/ucip.ts` 一一对应）：
 * - `cli.turn.started` → 记录引擎 / 模型 / 原生会话 id，状态置 running；
 * - `cli.thinking.delta` → 合并进「末尾的 thinking 块」（没有就新建）；
 * - `cli.plan.updated` → **整体覆盖** plan（后端每次给的都是全量）；
 * - `cli.tool.exec.started` → 新建 exec 块；`output` 按 `call_id` 追加；`finished` 回填退出码；
 * - `cli.file.diff` → 归档为 diff 块（按 `call_id` 去重）；
 * - `cli.approval.requested/resolved` → 审批块（resolved 就地回填决定）；
 * - `cli.assistant.delta` → 合并进「末尾的 streaming assistant 块」；
 * - `cli.assistant.completed` → 收口该块（以最终文本为准）；
 * - `cli.turn.usage` → 覆盖 usage；`cli.turn.completed` → 状态收口 + 关闭流式块。
 */
import type {
  AgentSessionEventFrame,
  AgentSessionMessageView,
  UcipEvent,
  UcipEventType,
  UcipPlanItem,
} from '../../api/types'

export const UCIP_EVENT_TYPES: ReadonlySet<string> = new Set<string>([
  'cli.turn.started',
  'cli.thinking.delta',
  'cli.plan.updated',
  'cli.tool.exec.started',
  'cli.tool.exec.output',
  'cli.tool.exec.finished',
  'cli.file.diff',
  'cli.approval.requested',
  'cli.approval.resolved',
  'cli.blocked',
  'cli.assistant.delta',
  'cli.assistant.completed',
  'cli.turn.usage',
  'cli.turn.completed',
])

export function isUcipEventType(eventType: string): eventType is UcipEventType {
  return UCIP_EVENT_TYPES.has(eventType)
}

/** 单条输出块的体积上限（防止一次 `cat` 大文件把浏览器拖垮；超出保留尾部） */
export const MAX_EXEC_OUTPUT_CHARS = 60_000
/** 块数量上限（更早的块丢弃，避免长会话内存无界增长） */
export const MAX_BLOCKS = 400

export interface CliHistoryBlock {
  kind: 'history'
  id: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  text: string
  messageKind: string | null
  seq: number
  at: string
}

export interface CliAssistantBlock {
  kind: 'assistant'
  id: string
  text: string
  streaming: boolean
}

export interface CliThinkingBlock {
  kind: 'thinking'
  id: string
  text: string
  elapsedMs?: number
  streaming: boolean
}

export interface CliExecBlock {
  kind: 'exec'
  id: string
  callId: string
  command: string
  cwd?: string
  stdout: string
  stderr: string
  exitCode: number | null
  ok: boolean | null
  durationMs: number | null
}

export interface CliDiffBlock {
  kind: 'diff'
  id: string
  callId: string
  path: string
  action: 'create' | 'modify' | 'delete'
  diff?: string
}

export interface CliApprovalBlock {
  kind: 'approval'
  id: string
  approvalId: string
  approvalKind: 'shell' | 'file'
  summary: string
  detail?: string
  decision?: 'allow_once' | 'allow_session' | 'deny'
  feedback?: string
}

/** Phase 6 · `cli.blocked`：CLI 显式上报阻塞（前端出琥珀色卡片，引导人工介入） */
export interface CliBlockedBlock {
  kind: 'blocked'
  id: string
  reason: string
  category: string | null
  suggestedAction: string | null
  roleId: string | null
  stage: number | null
  at: string
}

export interface CliDividerBlock {
  kind: 'divider'
  id: string
  text: string
}

export type CliBlock =
  | CliHistoryBlock
  | CliAssistantBlock
  | CliThinkingBlock
  | CliExecBlock
  | CliDiffBlock
  | CliApprovalBlock
  | CliDividerBlock
  | CliBlockedBlock

export interface CliUsageState {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  contextWindow: number | null
  /** `gateway` = 网关精确计量；`cli` = CLI stdout 估算 */
  source: 'gateway' | 'cli' | null
}

export interface CliStreamState {
  blocks: CliBlock[]
  plan: UcipPlanItem[]
  usage: CliUsageState
  /** 本轮状态（由 turn.started / turn.completed 驱动） */
  status: 'idle' | 'running' | 'completed' | 'failed'
  runnerKind: string | null
  model: string | null
  cliSessionId: string | null
  turn: number
  /** 自增 id 计数器（纯函数内部用它保证块 id 稳定） */
  seq: number
}

export const EMPTY_USAGE: CliUsageState = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
  contextWindow: null,
  source: null,
}

export function emptyCliStreamState(): CliStreamState {
  return {
    blocks: [],
    plan: [],
    usage: { ...EMPTY_USAGE },
    status: 'idle',
    runnerKind: null,
    model: null,
    cliSessionId: null,
    turn: 0,
    seq: 0,
  }
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function nextId(state: CliStreamState, prefix: string): string {
  return `${prefix}_${state.seq + 1}`
}

function pushBlocks(state: CliStreamState, blocks: CliBlock[]): CliBlock[] {
  if (blocks.length === 0) return state.blocks
  const merged = [...state.blocks, ...blocks]
  return merged.length > MAX_BLOCKS ? merged.slice(merged.length - MAX_BLOCKS) : merged
}

function clipTail(text: string, limit = MAX_EXEC_OUTPUT_CHARS): string {
  if (text.length <= limit) return text
  return `…(已截断 ${text.length - limit} 字符)\n${text.slice(text.length - limit)}`
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function findLastIndex<T>(items: T[], predicate: (item: T, index: number) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item !== undefined && predicate(item, index)) return index
  }
  return -1
}

/** 把同类块就地替换（其余引用保持不变，React 好做 diff） */
function replaceBlock(blocks: CliBlock[], id: string, next: CliBlock): CliBlock[] {
  return blocks.map((block) => (block.id === id ? next : block))
}

// ---------------------------------------------------------------------------
// 归约入口
// ---------------------------------------------------------------------------

/** 单条 UCIP 事件 → 新状态（**不可变**：返回新对象，未变化的块保持同一引用） */
export function applyUcipEvent(state: CliStreamState, event: UcipEvent): CliStreamState {
  switch (event.type) {
    case 'cli.turn.started': {
      const next: CliStreamState = {
        ...state,
        status: 'running',
        runnerKind: event.runner_kind || state.runnerKind,
        model: event.model ?? state.model,
        cliSessionId: event.cli_session_id ?? state.cliSessionId,
        turn: event.turn || state.turn + 1,
        seq: state.seq + 1,
      }
      return next
    }

    case 'cli.thinking.delta': {
      const index = findLastIndex(
        state.blocks,
        (block) => block.kind === 'thinking' && (block as CliThinkingBlock).streaming,
      )
      if (index >= 0) {
        const block = state.blocks[index] as CliThinkingBlock
        const merged: CliThinkingBlock = {
          ...block,
          text: block.text + event.delta,
          ...(event.elapsed_ms !== undefined ? { elapsedMs: event.elapsed_ms } : {}),
        }
        const blocks = [...state.blocks]
        blocks[index] = merged
        return { ...state, blocks }
      }
      const block: CliThinkingBlock = {
        kind: 'thinking',
        id: nextId(state, 'think'),
        text: event.delta,
        ...(event.elapsed_ms !== undefined ? { elapsedMs: event.elapsed_ms } : {}),
        streaming: true,
      }
      return {
        ...state,
        blocks: pushBlocks(state, [block]),
        seq: state.seq + 1,
      }
    }

    case 'cli.plan.updated': {
      // 后端每次给的都是全量 plan：整体覆盖，避免增量合并出错
      return { ...state, plan: event.items.map((item) => ({ ...item })) }
    }

    case 'cli.tool.exec.started': {
      const existing = state.blocks.find(
        (block): block is CliExecBlock => block.kind === 'exec' && block.callId === event.call_id,
      )
      if (existing) return state
      const block: CliExecBlock = {
        kind: 'exec',
        id: nextId(state, 'exec'),
        callId: event.call_id,
        command: event.command,
        ...(event.cwd ? { cwd: event.cwd } : {}),
        stdout: '',
        stderr: '',
        exitCode: null,
        ok: null,
        durationMs: null,
      }
      return { ...state, blocks: pushBlocks(state, [block]), seq: state.seq + 1 }
    }

    case 'cli.tool.exec.output': {
      const index = state.blocks.findIndex(
        (block) => block.kind === 'exec' && block.callId === event.call_id,
      )
      if (index < 0) {
        // 没收到 started（断线重连 / 中途接管）：补一个块，别把输出丢掉
        const block: CliExecBlock = {
          kind: 'exec',
          id: nextId(state, 'exec'),
          callId: event.call_id,
          command: '',
          stdout: event.stream === 'stderr' ? '' : clipTail(event.chunk),
          stderr: event.stream === 'stderr' ? clipTail(event.chunk) : '',
          exitCode: null,
          ok: null,
          durationMs: null,
        }
        return { ...state, blocks: pushBlocks(state, [block]), seq: state.seq + 1 }
      }
      const block = state.blocks[index] as CliExecBlock
      const merged: CliExecBlock =
        event.stream === 'stderr'
          ? { ...block, stderr: clipTail(block.stderr + event.chunk) }
          : { ...block, stdout: clipTail(block.stdout + event.chunk) }
      return { ...state, blocks: replaceBlock(state.blocks, block.id, merged) }
    }

    case 'cli.tool.exec.finished': {
      const index = state.blocks.findIndex(
        (block) => block.kind === 'exec' && block.callId === event.call_id,
      )
      if (index < 0) return state
      const block = state.blocks[index] as CliExecBlock
      const merged: CliExecBlock = {
        ...block,
        exitCode: event.exit_code,
        ok: event.ok,
        durationMs: event.duration_ms,
      }
      return { ...state, blocks: replaceBlock(state.blocks, block.id, merged) }
    }

    case 'cli.file.diff': {
      const duplicated = state.blocks.some(
        (block) =>
          block.kind === 'diff' &&
          block.callId === event.call_id &&
          block.path === event.path,
      )
      if (duplicated) return state
      const block: CliDiffBlock = {
        kind: 'diff',
        id: nextId(state, 'diff'),
        callId: event.call_id,
        path: event.path,
        action: event.action,
        ...(event.diff ? { diff: event.diff } : {}),
      }
      return { ...state, blocks: pushBlocks(state, [block]), seq: state.seq + 1 }
    }

    case 'cli.approval.requested': {
      const block: CliApprovalBlock = {
        kind: 'approval',
        id: nextId(state, 'appr'),
        approvalId: event.approval_id,
        approvalKind: event.kind,
        summary: event.summary,
        ...(event.detail ? { detail: event.detail } : {}),
      }
      return { ...state, blocks: pushBlocks(state, [block]), seq: state.seq + 1 }
    }

    case 'cli.approval.resolved': {
      const index = state.blocks.findIndex(
        (block) => block.kind === 'approval' && block.approvalId === event.approval_id,
      )
      if (index < 0) return state
      const block = state.blocks[index] as CliApprovalBlock
      const merged: CliApprovalBlock = {
        ...block,
        ...(event.decision ? { decision: event.decision } : {}),
        ...(event.feedback ? { feedback: event.feedback } : {}),
      }
      return { ...state, blocks: replaceBlock(state.blocks, block.id, merged) }
    }

    case 'cli.assistant.delta': {
      const index = findLastIndex(
        state.blocks,
        (block) => block.kind === 'assistant' && (block as CliAssistantBlock).streaming,
      )
      if (index >= 0) {
        const block = state.blocks[index] as CliAssistantBlock
        const blocks = [...state.blocks]
        blocks[index] = { ...block, text: block.text + event.text }
        return { ...state, blocks }
      }
      const block: CliAssistantBlock = {
        kind: 'assistant',
        id: nextId(state, 'say'),
        text: event.text,
        streaming: true,
      }
      return { ...state, blocks: pushBlocks(state, [block]), seq: state.seq + 1 }
    }

    case 'cli.assistant.completed': {
      const index = findLastIndex(
        state.blocks,
        (block) => block.kind === 'assistant' && (block as CliAssistantBlock).streaming,
      )
      if (index >= 0) {
        const block = state.blocks[index] as CliAssistantBlock
        const merged: CliAssistantBlock = {
          ...block,
          // 最终文本以 completed 为准（delta 可能被截断/重复）
          text: event.text || block.text,
          streaming: false,
        }
        return { ...state, blocks: replaceBlock(state.blocks, block.id, merged) }
      }
      const block: CliAssistantBlock = {
        kind: 'assistant',
        id: nextId(state, 'say'),
        text: event.text,
        streaming: false,
      }
      return { ...state, blocks: pushBlocks(state, [block]), seq: state.seq + 1 }
    }

    case 'cli.turn.usage': {
      return {
        ...state,
        usage: {
          inputTokens: Math.max(0, Math.round(event.input_tokens)),
          outputTokens: Math.max(0, Math.round(event.output_tokens)),
          cachedInputTokens: Math.max(0, Math.round(event.cached_input_tokens ?? 0)),
          contextWindow: event.context_window ?? state.usage.contextWindow,
          source: event.source,
        },
      }
    }

    case 'cli.turn.completed': {
      const blocks = state.blocks.map((block) => {
        if (block.kind === 'assistant' && block.streaming) return { ...block, streaming: false }
        if (block.kind === 'thinking' && block.streaming) return { ...block, streaming: false }
        return block
      })
      return {
        ...state,
        blocks,
        status: event.ok ? 'completed' : 'failed',
        cliSessionId: event.cli_session_id ?? state.cliSessionId,
      }
    }

    case 'cli.blocked': {
      // 同一条阻塞可能被重复上报（CLI 重试 / 断线重放）：连续重复只保留一条
      const reason = String((event as { reason?: unknown }).reason ?? '').trim()
      const category = asString((event as { category?: unknown }).category) || null
      const last = state.blocks[state.blocks.length - 1]
      if (last && last.kind === 'blocked' && last.reason === reason && last.category === category) {
        return state
      }
      const block: CliBlockedBlock = {
        kind: 'blocked',
        id: nextId(state, 'blocked'),
        reason: reason || '（CLI 报告阻塞，但没给原因）',
        category,
        suggestedAction: asString((event as { suggested_action?: unknown }).suggested_action) || null,
        roleId: asString((event as { role_id?: unknown }).role_id) || null,
        stage: asNumber((event as { stage?: unknown }).stage),
        at: asString((event as { at?: unknown }).at) || new Date().toISOString(),
      }
      return { ...state, blocks: pushBlocks(state, [block]), seq: state.seq + 1 }
    }

    default:
      return state
  }
}

/** 历史 transcript → 块（进时间线最前面） */
export function historyBlocksOf(messages: readonly AgentSessionMessageView[]): CliBlock[] {
  return messages
    .filter((message) => message.role !== 'system')
    .map((message) => ({
      kind: 'history' as const,
      id: `hist_${message.seq}`,
      role: (message.role as CliHistoryBlock['role']) ?? 'user',
      text: message.content ?? '',
      messageKind: message.kind ?? null,
      seq: message.seq,
      at: message.created_at,
    }))
}

/** 用历史消息铺底（替换掉已有的 history 块，保留实时块） */
export function withHistory(state: CliStreamState, messages: readonly AgentSessionMessageView[]): CliStreamState {
  const live = state.blocks.filter((block) => block.kind !== 'history')
  return { ...state, blocks: [...historyBlocksOf(messages), ...live] }
}

/**
 * WS 帧 → 新状态。
 *
 * 除 UCIP 以外还处理两类会话事件：
 * - `runner_switched`：插入「上下文已自动交接」分割线；
 * - `turn_finished` / `session_status`：把状态收口（CLI 没发 completed 时的兜底）。
 */
export function applySessionFrame(state: CliStreamState, frame: AgentSessionEventFrame): CliStreamState {
  const payload = frame.payload ?? {}
  if (isUcipEventType(frame.event_type)) {
    return applyUcipEvent(state, { ...(payload as object), type: frame.event_type } as UcipEvent)
  }
  if (frame.event_type === 'runner_switched') {
    const from = asString(payload.from) || '?'
    const to = asString(payload.to) || '?'
    const block: CliDividerBlock = {
      kind: 'divider',
      id: nextId(state, 'div'),
      text: `已从 ${from} 切换至 ${to} · 上下文已自动交接`,
    }
    return { ...state, blocks: pushBlocks(state, [block]), seq: state.seq + 1, runnerKind: to }
  }
  if (frame.event_type === 'turn_started') {
    return { ...state, status: 'running', turn: state.turn + 1 }
  }
  if (frame.event_type === 'turn_finished') {
    const finished = state.status === 'running' ? 'completed' : state.status
    const blocks = state.blocks.map((block) => {
      if (block.kind === 'assistant' && block.streaming) return { ...block, streaming: false }
      if (block.kind === 'thinking' && block.streaming) return { ...block, streaming: false }
      return block
    })
    return { ...state, status: finished, blocks }
  }
  if (frame.event_type === 'session_interrupted') {
    const block: CliDividerBlock = {
      kind: 'divider',
      id: nextId(state, 'div'),
      text: '已中断当前 turn（SIGINT）· 会话保留，可直接补充指令',
    }
    return {
      ...state,
      blocks: pushBlocks(state, [block]),
      seq: state.seq + 1,
      status: 'idle',
    }
  }
  return state
}

/** plan 进度（顶部吸附进度条用） */
export function planProgress(plan: readonly UcipPlanItem[]): {
  done: number
  total: number
  inProgress: number
  percent: number
} {
  const total = plan.length
  const done = plan.filter((item) => item.status === 'completed').length
  const inProgress = plan.filter((item) => item.status === 'in_progress').length
  return { done, total, inProgress, percent: total === 0 ? 0 : Math.round((done / total) * 100) }
}

/** `38.2k / 128k (30%)` 这种 CLI 风格的数字（状态条用） */
export function formatTokens(value: number): string {
  const safe = Math.max(0, Math.round(Number(value) || 0))
  if (safe < 1000) return String(safe)
  if (safe < 1_000_000) return `${(safe / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return `${(safe / 1_000_000).toFixed(2).replace(/\.00$/, '')}M`
}

/** 从 payload 里尽力取一个数字（usage 帧的兼容读取用） */
export function usageNumber(payload: Record<string, unknown>, key: string): number | null {
  return asNumber(payload[key])
}

/** plan 小项的对外形状（等价于后端 `UcipPlanItem`，单独起名便于前端组件解耦） */
export type UcipPlanItemLike = UcipPlanItem
