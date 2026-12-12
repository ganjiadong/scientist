/**
 * R6 · 会话事件流的多路复用 hub（**模块级单例**，故意放在 React 生命周期之外）
 *
 * 三件事只有放在组件外面才成立：
 * 1. **会话切换不中断 WS**：每个打开过的会话保留一条轻连接，最多 3 条，超出按 LRU 关闭
 *    （`round-06` §「交互细节」）；
 * 2. **重连按 `last_seq` 补拉**：断线重连走指数退避 1s→10s，重连 URL 带上 `?from_seq=<lastSeq>`，
 *    服务端只回放 `seq > fromSeq`（`server/agent/session/wsEvents.ts:129-141`）；
 * 3. **seq 去重**：`lastSeq` 是 hub 级的单调游标，重复帧（重连回放 / 双订阅）直接丢弃，
 *    因此 Composer 的乐观消息可以用「插入时的 lastSeq」精确对齐真实消息、不重不漏。
 *
 * 帧协议：`snapshot` / `event` / `heartbeat` / `error`（见 `api/types.ts` 的
 * `AgentSessionServerFrame`）。高频 `assistant_delta` 帧也走 `onFrame`，由订阅方**直接写 DOM**，
 * 绝不进 React state。
 */
import { agentSessionEventsSocketUrl } from '../../api/agentSessions'
import type {
  AgentSessionEventFrame,
  AgentSessionServerFrame,
  AgentSessionView,
} from '../../api/types'

export type AgentSessionConnState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'error'

/** 同时保留的会话 WS 上限（LRU 关闭最久未用且无订阅者的那条） */
export const MAX_OPEN_SESSION_SOCKETS = 3
const MAX_BACKOFF_MS = 10000
/** 客户端心跳（服务端 15s 一次 `heartbeat`，这里 20s 一次 `ping`） */
const PING_INTERVAL_MS = 20000

export interface AgentSessionEventHandlers {
  onSnapshot?: (session: AgentSessionView, lastSeq: number) => void
  /** 只会收到 `seq > lastSeq` 的帧（已去重） */
  onFrame?: (frame: AgentSessionEventFrame) => void
  onState?: (state: AgentSessionConnState, info: { reconnects: number; lastSeq: number }) => void
  onError?: (message: string) => void
}

interface HubEntry {
  sessionId: string
  ws: WebSocket | null
  /** 已收到（并已分发）的最后一条事件 seq；重连时作为 `from_seq` */
  lastSeq: number
  listeners: Set<AgentSessionEventHandlers>
  reconnects: number
  attempt: number
  reconnectTimer: number | null
  pingTimer: number | null
  lastUsedAt: number
  manualClose: Set<WebSocket>
  state: AgentSessionConnState
}

const entries = new Map<string, HubEntry>()

function ensureEntry(sessionId: string): HubEntry {
  const existing = entries.get(sessionId)
  if (existing) return existing
  const created: HubEntry = {
    sessionId,
    ws: null,
    lastSeq: 0,
    listeners: new Set(),
    reconnects: 0,
    attempt: 0,
    reconnectTimer: null,
    pingTimer: null,
    lastUsedAt: Date.now(),
    manualClose: new Set(),
    state: 'idle',
  }
  entries.set(sessionId, created)
  return created
}

function setState(entry: HubEntry, state: AgentSessionConnState): void {
  entry.state = state
  const info = { reconnects: entry.reconnects, lastSeq: entry.lastSeq }
  entry.listeners.forEach((handlers) => {
    try {
      handlers.onState?.(state, info)
    } catch {
      /* 单个订阅者异常不影响其他订阅者 */
    }
  })
}

function eachListener(entry: HubEntry, fn: (handlers: AgentSessionEventHandlers) => void): void {
  entry.listeners.forEach((handlers) => {
    try {
      fn(handlers)
    } catch {
      /* ignore */
    }
  })
}

function stopTimers(entry: HubEntry): void {
  if (entry.reconnectTimer !== null) {
    window.clearTimeout(entry.reconnectTimer)
    entry.reconnectTimer = null
  }
  if (entry.pingTimer !== null) {
    window.clearInterval(entry.pingTimer)
    entry.pingTimer = null
  }
}

function shutdown(entry: HubEntry): void {
  stopTimers(entry)
  const socket = entry.ws
  entry.ws = null
  if (socket) {
    entry.manualClose.add(socket)
    try {
      socket.close()
    } catch {
      /* ignore */
    }
  }
  entries.delete(entry.sessionId)
}

/** LRU：只保留最近使用的 N 条 WS；被关掉的多是无订阅者的历史会话 */
function enforceLru(): void {
  const live = [...entries.values()].filter(
    (entry) => entry.ws !== null || entry.reconnectTimer !== null,
  )
  if (live.length <= MAX_OPEN_SESSION_SOCKETS) return
  const victims = live
    .filter((entry) => entry.listeners.size === 0)
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
  let liveCount = live.length
  for (const victim of victims) {
    if (liveCount <= MAX_OPEN_SESSION_SOCKETS) break
    shutdown(victim)
    liveCount -= 1
  }
}

function scheduleReconnect(entry: HubEntry): void {
  if (entry.listeners.size === 0) {
    // 没人看就不重连（保留条目以便下次订阅时按 lastSeq 补拉）
    stopTimers(entry)
    return
  }
  const attempt = entry.attempt + 1
  entry.attempt = attempt
  entry.reconnects += 1
  const delay = Math.min(1000 * 2 ** (attempt - 1), MAX_BACKOFF_MS)
  setState(entry, 'reconnecting')
  if (entry.reconnectTimer !== null) window.clearTimeout(entry.reconnectTimer)
  entry.reconnectTimer = window.setTimeout(() => {
    entry.reconnectTimer = null
    openSocket(entry)
  }, delay)
}

function handleFrame(entry: HubEntry, raw: unknown): void {
  let frame: AgentSessionServerFrame
  try {
    frame = JSON.parse(String(raw)) as AgentSessionServerFrame
  } catch {
    return
  }
  if (!frame || typeof frame !== 'object') return

  if (frame.type === 'heartbeat') {
    entry.attempt = 0
    return
  }
  if (frame.type === 'snapshot') {
    if (typeof frame.last_seq === 'number' && frame.last_seq > entry.lastSeq) {
      entry.lastSeq = frame.last_seq
    }
    eachListener(entry, (handlers) => handlers.onSnapshot?.(frame.session, entry.lastSeq))
    return
  }
  if (frame.type === 'error') {
    eachListener(entry, (handlers) => handlers.onError?.(frame.message))
    return
  }
  if (frame.type !== 'event') return

  // ---- seq 去重：重连回放 / `subscribe` 重放都可能重复投递同一条 ----
  const seq = typeof frame.seq === 'number' ? frame.seq : 0
  if (seq <= entry.lastSeq) return
  entry.lastSeq = seq
  eachListener(entry, (handlers) => handlers.onFrame?.(frame))
}

function openSocket(entry: HubEntry): void {
  stopTimers(entry)
  const previous = entry.ws
  if (previous) {
    entry.manualClose.add(previous)
    try {
      previous.close()
    } catch {
      /* ignore */
    }
    entry.ws = null
  }

  let socket: WebSocket
  try {
    socket = new WebSocket(agentSessionEventsSocketUrl(entry.sessionId, entry.lastSeq))
  } catch (caught) {
    setState(entry, 'error')
    eachListener(entry, (handlers) =>
      handlers.onError?.(`无法建立会话事件流：${caught instanceof Error ? caught.message : String(caught)}`),
    )
    return
  }

  entry.ws = socket
  setState(entry, entry.reconnects > 0 ? 'reconnecting' : 'connecting')

  socket.onopen = () => {
    entry.attempt = 0
    setState(entry, 'open')
    if (entry.pingTimer !== null) window.clearInterval(entry.pingTimer)
    entry.pingTimer = window.setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify({ type: 'ping' }))
        } catch {
          /* ignore */
        }
      }
    }, PING_INTERVAL_MS)
  }

  socket.onmessage = (event: MessageEvent) => {
    handleFrame(entry, event.data)
  }

  socket.onclose = (event: CloseEvent) => {
    if (entry.ws === socket) entry.ws = null
    if (entry.pingTimer !== null) {
      window.clearInterval(entry.pingTimer)
      entry.pingTimer = null
    }
    if (entry.manualClose.delete(socket)) return
    if (event.code === 4404) {
      setState(entry, 'closed')
      eachListener(entry, (handlers) => handlers.onError?.('Agent 会话不存在（可能已被 restart 派生替换）'))
      return
    }
    scheduleReconnect(entry)
  }

  socket.onerror = () => {
    /* 错误细节由 onclose 统一处理（避免双重重连） */
  }
}

/**
 * 订阅某会话的事件流（引用计数：同一会话多个订阅者共用一条 WS）。
 * 返回取消订阅函数；取消后 WS 不立刻关闭，而是进入 LRU 队列（切回时无需重连）。
 */
export function subscribeAgentSessionEvents(
  sessionId: string,
  handlers: AgentSessionEventHandlers,
): () => void {
  if (!sessionId) return () => undefined
  const entry = ensureEntry(sessionId)
  entry.listeners.add(handlers)
  entry.lastUsedAt = Date.now()
  if (entry.ws === null && entry.reconnectTimer === null) {
    openSocket(entry)
  } else {
    // 迟到订阅者也要拿到当前连接状态（不重复建连）
    handlers.onState?.(entry.state, { reconnects: entry.reconnects, lastSeq: entry.lastSeq })
  }
  enforceLru()
  return () => {
    entry.listeners.delete(handlers)
    entry.lastUsedAt = Date.now()
    if (entry.listeners.size === 0) scheduleReconnectIdle(entry)
    enforceLru()
  }
}

/** 无订阅者时不再重连，但保留 `lastSeq` 供下次订阅补拉 */
function scheduleReconnectIdle(entry: HubEntry): void {
  if (entry.reconnectTimer !== null) {
    window.clearTimeout(entry.reconnectTimer)
    entry.reconnectTimer = null
  }
  if (entry.listeners.size === 0) setState(entry, 'idle')
}

/** 当前已确认收到的事件 seq（乐观消息用它做去重基准） */
export function peekAgentSessionLastSeq(sessionId: string): number {
  return entries.get(sessionId)?.lastSeq ?? 0
}

/** 显式关闭某会话的连接（页面卸载 / 会话被 restart 替换时用） */
export function closeAgentSessionEvents(sessionId: string): void {
  const entry = entries.get(sessionId)
  if (entry) shutdown(entry)
}

/** 当前保留的连接数（调试 / 手工验收「最多 3 条」用） */
export function openAgentSessionSocketCount(): number {
  return [...entries.values()].filter((entry) => entry.ws !== null).length
}
