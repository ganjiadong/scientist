/**
 * R4（`01-target-architecture.md` §5.1）· 会话事件流（下行 `event` 帧的来源）
 *
 * 单进程内环缓冲：每个会话保留最近 `limit` 条事件，`seq` 单调递增。
 * `assistant_delta`（纯增量文本）**不落库、也不进环缓冲**的持久层 —— 这里只做进程内广播，
 * 与规格一致：落库的是 turn 结束后的整条 assistant 消息（`agent_messages`）。
 *
 * 不引第三方依赖；没有事件时 WS 侧靠 `heartbeat` 保活。
 */
import type { AgentSessionEvent } from './types'
import { ucipIsTransient } from '../runners/ucip'

/** 每会话保留的事件条数（超出丢最旧；客户端可用 `from_seq` 判断是否断档） */
export const DEFAULT_EVENT_BUFFER = 1000

export interface SessionEventFrame {
  seq: number
  event_type: string
  payload: Record<string, unknown>
  at: string
}

type Listener = (frame: SessionEventFrame) => void

export class AgentSessionEventBus {
  private readonly limit: number
  private readonly buffers = new Map<string, SessionEventFrame[]>()
  private readonly seqs = new Map<string, number>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly now: () => string

  constructor(options: { limit?: number; now?: () => string } = {}) {
    this.limit = Math.max(1, options.limit ?? DEFAULT_EVENT_BUFFER)
    this.now = options.now ?? (() => new Date().toISOString())
  }

  /**
   * 追加一条事件并广播；返回帧（含 `seq`）。
   *
   * Phase 2（UCIP）：`cli.assistant.delta` / `cli.thinking.delta` / `cli.tool.exec.output`
   * 这类高频增量**只广播不落缓冲**（不进断线回放，避免把会话事件表撑爆），
   * 其 `seq` 取当前最后序号（客户端据此知道「这是实时增量，不是新事件」）。
   */
  publish(
    sessionId: string,
    eventType: string,
    payload: Record<string, unknown> = {},
    options: { transient?: boolean } = {},
  ): SessionEventFrame {
    const transient = options.transient === true || ucipIsTransient(eventType)
    if (!transient) {
      const seq = (this.seqs.get(sessionId) ?? 0) + 1
      this.seqs.set(sessionId, seq)
    }
    const frame: SessionEventFrame = {
      seq: this.seqs.get(sessionId) ?? 0,
      event_type: eventType,
      payload,
      at: this.now(),
    }
    if (!transient) {
      const buffer = this.buffers.get(sessionId) ?? []
      buffer.push(frame)
      if (buffer.length > this.limit) buffer.splice(0, buffer.length - this.limit)
      this.buffers.set(sessionId, buffer)
    }
    for (const listener of [...(this.listeners.get(sessionId) ?? [])]) {
      try {
        listener(frame)
      } catch {
        /* 单个订阅者出错不影响其他订阅者 */
      }
    }
    return frame
  }

  /** R3 运行时的 `AgentSessionEvent` → 帧（`payload` 透传） */
  publishRuntimeEvent(event: AgentSessionEvent): SessionEventFrame {
    return this.publish(event.session_id, event.type, event.payload ?? {})
  }

  lastSeq(sessionId: string): number {
    return this.seqs.get(sessionId) ?? 0
  }

  /** `from_seq` 之后的事件（`afterSeq` = 已收到的最后一条；缺省 = 全部缓冲） */
  replay(sessionId: string, fromSeq = 0): SessionEventFrame[] {
    const buffer = this.buffers.get(sessionId) ?? []
    return buffer.filter((frame) => frame.seq > fromSeq)
  }

  subscribe(sessionId: string, listener: Listener): () => void {
    const set = this.listeners.get(sessionId) ?? new Set<Listener>()
    set.add(listener)
    this.listeners.set(sessionId, set)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(sessionId)
    }
  }

  subscriberCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0
  }

  /** 会话被删 / 测试收尾时清空（幂等） */
  clear(sessionId: string): void {
    this.buffers.delete(sessionId)
    this.seqs.delete(sessionId)
    this.listeners.delete(sessionId)
  }
}
