/**
 * R4（`01-target-architecture.md` §5.1）· 会话事件流 WS 帧协议
 *
 * `GET /api/v1/agent-sessions/:id/events/ws?from_seq=N`
 *
 * 下行（server → client）：
 *   `{"type":"snapshot","session":{...},"last_seq":N}`   —— 连接建立后第一帧
 *   `{"type":"event","seq":N,"event_type":"...","payload":{...},"at":"..."}`
 *   `{"type":"heartbeat","ts":...}`                     —— 15s（沿用 logs / terminal 的风格）
 *   `{"type":"error","message":"..."}`                  —— 仅用于「会话不存在 / 帧非法」这类硬错误
 *
 * 上行（client → server）：
 *   `{"type":"ping"}` | `{"type":"subscribe","from_seq":N}`
 *
 * 与 `server.ts` 的分工：upgrade 分流（IP 白名单 + `wss.handleUpgrade`）留在 `server.ts`，
 * 本文件只做「拿到 ws 之后的帧协议」，因此可以脱离 HTTP 单测（假 socket 即可）。
 */
import type { AgentSessionManager, SessionView } from './manager'

export const AGENT_SESSION_EVENTS_WS_PATTERN = /^\/api\/v1\/agent-sessions\/([^/]+)\/events\/ws$/
/** WS 默认心跳间隔（与 `handleTaskLogSocket` / `handleTerminalSocket` 一致） */
export const SESSION_EVENTS_HEARTBEAT_MS = 15_000
/** `ws.OPEN`（不 import `ws` 包，方便测试用假 socket） */
const WS_OPEN = 1

/** 匹配会话事件流路径（返回解码后的 sessionId；不匹配 → null） */
export function matchAgentSessionEventsPath(pathname: string): string | null {
  const match = AGENT_SESSION_EVENTS_WS_PATTERN.exec(pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1] ?? '')
  } catch {
    return match[1] ?? null
  }
}

/** 帧协议只需要这几个 ws 能力（真实 `ws` 满足；测试可传假对象） */
export interface AgentSessionSocketLike {
  readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: 'message' | 'close' | 'error', handler: (...args: unknown[]) => void): void
}

export interface AgentSessionEventsSocketOptions {
  sessionId: string
  manager: Pick<AgentSessionManager, 'events' | 'sessionView' | 'registry'>
  /** `?from_seq=` 的初始游标（只回放 `seq > fromSeq` 的事件） */
  fromSeq?: number
  heartbeatMs?: number
}

export interface AgentSessionEventsSocketHandle {
  /** 主动收尾（测试 / 关机用；幂等） */
  close: () => void
  /** 已发送的帧（测试断言用；生产环境同样只追加，量级可忽略） */
  sent: Array<Record<string, unknown>>
}

function numberOrNull(raw: unknown): number | null {
  const num = Number(raw)
  if (!Number.isFinite(num)) return null
  return Math.trunc(num)
}

/** 帧协议主体：返回句柄（调用方在 ws close 时无需额外清理，内部已挂监听） */
export function handleAgentSessionEventsSocket(
  ws: AgentSessionSocketLike,
  options: AgentSessionEventsSocketOptions,
): AgentSessionEventsSocketHandle {
  const sent: Array<Record<string, unknown>> = []
  let closed = false
  let unsubscribe: (() => void) | null = null
  let heartbeat: ReturnType<typeof setInterval> | null = null

  const send = (frame: Record<string, unknown>): void => {
    if (ws.readyState !== WS_OPEN) return
    sent.push(frame)
    try {
      ws.send(JSON.stringify(frame))
    } catch {
      /* 关闭中的 socket：忽略 */
    }
  }

  const teardown = (): void => {
    if (closed) return
    closed = true
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = null
    unsubscribe?.()
    unsubscribe = null
  }

  let session: SessionView | null = null
  try {
    const record = options.manager.registry.load(options.sessionId)
    session = record ? options.manager.sessionView(record) : null
  } catch {
    session = null
  }
  if (!session) {
    send({ type: 'error', message: `Agent 会话不存在: ${options.sessionId}` })
    try {
      ws.close(4404, 'Agent session not found')
    } catch {
      /* ignore */
    }
    teardown()
    return { close: teardown, sent }
  }

  const lastSeq = options.manager.events.lastSeq(options.sessionId)
  send({ type: 'snapshot', session, last_seq: lastSeq })

  /** 回放 `from_seq` 之后的事件（订阅先建立，避免回放期间的竞态丢帧） */
  const replay = (fromSeq: number): void => {
    for (const frame of options.manager.events.replay(options.sessionId, fromSeq)) {
      send({
        type: 'event',
        seq: frame.seq,
        event_type: frame.event_type,
        payload: frame.payload,
        at: frame.at,
      })
    }
  }

  let cursor = Math.max(0, numberOrNull(options.fromSeq) ?? lastSeq)
  unsubscribe = options.manager.events.subscribe(options.sessionId, (frame) => {
    if (frame.seq <= cursor) return
    cursor = frame.seq
    send({
      type: 'event',
      seq: frame.seq,
      event_type: frame.event_type,
      payload: frame.payload,
      at: frame.at,
    })
  })
  if (cursor < lastSeq) replay(cursor)

  const heartbeatMs = Math.max(1_000, options.heartbeatMs ?? SESSION_EVENTS_HEARTBEAT_MS)
  heartbeat = setInterval(() => {
    if (ws.readyState !== WS_OPEN) {
      teardown()
      return
    }
    send({ type: 'heartbeat', ts: Date.now() })
  }, heartbeatMs)
  heartbeat.unref?.()

  ws.on('message', (raw: unknown) => {
    let frame: { type?: string; from_seq?: unknown }
    try {
      frame = JSON.parse(String(raw)) as typeof frame
    } catch {
      return
    }
    if (!frame || typeof frame !== 'object') return
    if (frame.type === 'ping') {
      send({ type: 'heartbeat', ts: Date.now() })
      return
    }
    if (frame.type === 'subscribe') {
      const from = numberOrNull(frame.from_seq)
      if (from === null) {
        send({ type: 'error', message: 'subscribe 需要数字字段 from_seq' })
        return
      }
      cursor = Math.max(0, from)
      replay(cursor)
    }
  })
  ws.on('close', teardown)
  ws.on('error', teardown)

  return { close: teardown, sent }
}
