import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, Loader2, Radio } from 'lucide-react'

import { fetchAgentSessionMessages } from '../../api/agentSessions'
import { errorText } from '../../api/client'
import type { AgentSessionEventFrame, AgentSessionMessageView } from '../../api/types'
import { cx } from '../../lib/format'
import { subscribeAgentSessionEvents, type AgentSessionConnState } from './sessionEventHub'

/** 只渲染最近这么多条（虚拟化的下限：R6 用「窗口 + 分页」代替真虚拟列表） */
export const TRANSCRIPT_RENDER_LIMIT = 200

/** Composer 乐观插入的 user 消息：`afterSeq` 是插入时的 WS 游标，用于按 seq 精确去重 */
export interface OptimisticUserMessage {
  local_id: string
  text: string
  afterSeq: number
  at: string
}

export interface TranscriptProps {
  sessionId: string
  /** `all` = 对话；`tools` = 只列 `tool_call` / `tool_result` */
  view?: 'all' | 'tools'
  optimistic?: OptimisticUserMessage[]
  /** 已被真实消息吸收的乐观消息（上层据此移除） */
  onOptimisticResolved?: (localIds: string[]) => void
}

function isToolKind(kind: string | null): boolean {
  return kind === 'tool_call' || kind === 'tool_result'
}

/** 按 `seq`（等价于 message_id）去重合并，保持 seq 升序 */
function mergeMessages(
  current: AgentSessionMessageView[],
  incoming: AgentSessionMessageView[],
): AgentSessionMessageView[] {
  if (incoming.length === 0) return current
  const bySeq = new Map<number, AgentSessionMessageView>()
  for (const item of current) bySeq.set(item.seq, item)
  for (const item of incoming) {
    const known = bySeq.get(item.seq)
    // 已存在则保留最先落地的版本（内容不会改，只避免无谓的重渲染）
    if (!known) bySeq.set(item.seq, item)
  }
  if (bySeq.size === current.length) return current
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

const ROLE_LABEL: Record<string, string> = {
  user: '用户',
  assistant: 'Agent',
  tool: '工具',
  system: '系统',
}

/**
 * 消息流：首次 `GET /:id/messages` 拉最近 100 条，之后靠 WS `/:id/events/ws` 增量。
 *
 * 性能约束（`round-06` §交互细节）：
 * - `assistant_delta` 是纯增量文本，**只写 DOM 文本节点**（`appendChild(document.createTextNode)`），
 *   不进 state，因此流式输出不会触发整页重渲染；
 * - 其它事件（`turn_finished` 等）频率低，才走 REST 补拉 + `setState`；
 * - 只渲染最近 {@link TRANSCRIPT_RENDER_LIMIT} 条，更早的用 `before_seq` 分页拉。
 */
export function Transcript({
  sessionId,
  view = 'all',
  optimistic = [],
  onOptimisticResolved,
}: TranscriptProps) {
  const [messages, setMessages] = useState<AgentSessionMessageView[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [beforeSeq, setBeforeSeq] = useState<number | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conn, setConn] = useState<AgentSessionConnState>('idle')
  const [loadingOlder, setLoadingOlder] = useState(false)

  const boxRef = useRef<HTMLDivElement | null>(null)
  const liveRef = useRef<HTMLDivElement | null>(null)
  const optimisticRef = useRef<OptimisticUserMessage[]>(optimistic)
  optimisticRef.current = optimistic
  const resolvedRef = useRef<((ids: string[]) => void) | undefined>(onOptimisticResolved)
  resolvedRef.current = onOptimisticResolved

  /** 高频流式帧：直接追加文本节点，零 setState */
  const appendLiveDelta = useCallback((frame: AgentSessionEventFrame) => {
    const payload = frame.payload ?? {}
    const delta =
      typeof payload.delta === 'string'
        ? payload.delta
        : typeof payload.text === 'string'
          ? payload.text
          : ''
    if (!delta) return
    const node = liveRef.current
    if (!node) return
    node.appendChild(document.createTextNode(delta))
    const box = boxRef.current
    if (box) box.scrollTop = box.scrollHeight
  }, [])

  const clearLive = useCallback(() => {
    const node = liveRef.current
    if (node && node.childNodes.length > 0) node.textContent = ''
  }, [])

  const loadLatest = useCallback(
    async (signal: { disposed: boolean }) => {
      try {
        const page = await fetchAgentSessionMessages(sessionId, { limit: 100 })
        if (signal.disposed) return
        setMessages((current) => {
          const merged = mergeMessages(current, page.items)
          if (merged.length !== current.length) clearLive()
          return merged
        })
        setTotal(page.total)
        setHasMore((current) => current || page.has_more)
        setBeforeSeq((current) => current ?? page.next_before_seq)
      } catch (caught) {
        if (!signal.disposed) setError(errorText(caught))
      }
    },
    [clearLive, sessionId],
  )

  useEffect(() => {
    if (!sessionId) {
      setMessages([])
      setConn('idle')
      return
    }
    const signal = { disposed: false }
    setMessages([])
    setTotal(0)
    setHasMore(false)
    setBeforeSeq(null)
    setError(null)
    setExpanded(new Set())
    setLoading(true)
    clearLive()

    void (async () => {
      await loadLatest(signal)
      if (!signal.disposed) setLoading(false)
    })()

    const unsubscribe = subscribeAgentSessionEvents(sessionId, {
      onState: (state) => {
        if (!signal.disposed) setConn(state)
      },
      onFrame: (frame) => {
        if (signal.disposed) return
        if (frame.event_type === 'assistant_delta') {
          appendLiveDelta(frame)
          return
        }
        if (
          frame.event_type === 'turn_finished' ||
          frame.event_type === 'message_appended' ||
          frame.event_type === 'session_created'
        ) {
          void loadLatest(signal)
        }
      },
      onError: (message) => {
        if (!signal.disposed) setError(message)
      },
    })

    return () => {
      signal.disposed = true
      unsubscribe()
    }
  }, [appendLiveDelta, clearLive, loadLatest, sessionId])

  // ---- 乐观消息去重：真实 user 消息（seq > afterSeq 且正文一致）出现即吸收 ----
  useEffect(() => {
    const pending = optimisticRef.current
    if (pending.length === 0 || messages.length === 0) return
    const realUser = messages.filter((item) => item.role === 'user' && !isToolKind(item.kind))
    const resolved: string[] = []
    for (const item of pending) {
      const hit = realUser.find(
        (candidate) => candidate.seq > item.afterSeq && candidate.content.trim() === item.text.trim(),
      )
      if (hit) resolved.push(item.local_id)
    }
    if (resolved.length > 0) resolvedRef.current?.(resolved)
  }, [messages])

  // ---- 新消息到达后贴底 ----
  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120
    if (nearBottom) box.scrollTop = box.scrollHeight
  }, [messages])

  const loadOlder = async () => {
    if (!beforeSeq || loadingOlder) return
    setLoadingOlder(true)
    setError(null)
    try {
      const page = await fetchAgentSessionMessages(sessionId, { beforeSeq, limit: 100 })
      setMessages((current) => mergeMessages(page.items, current))
      setHasMore(page.has_more)
      setBeforeSeq(page.next_before_seq)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoadingOlder(false)
    }
  }

  const toggle = (key: string) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const filtered = useMemo(
    () => (view === 'tools' ? messages.filter((item) => isToolKind(item.kind)) : messages),
    [messages, view],
  )
  const visible = useMemo(
    () => (filtered.length > TRANSCRIPT_RENDER_LIMIT ? filtered.slice(-TRANSCRIPT_RENDER_LIMIT) : filtered),
    [filtered],
  )
  const pendingVisible = view === 'tools' ? [] : optimistic

  const badge =
    conn === 'open'
      ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
      : conn === 'reconnecting' || conn === 'connecting'
        ? 'border-amber-500/35 bg-amber-500/15 text-amber-300'
        : conn === 'error' || conn === 'closed'
          ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
          : 'border-line bg-surface text-ink-500'

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-ink-500">
        <span className={cx('chip', badge)}>
          <Radio className="h-3 w-3" />
          {conn === 'open' ? '事件流已连接' : conn === 'reconnecting' ? '事件流重连中…' : conn === 'connecting' ? '连接中…' : conn === 'closed' ? '会话已关闭' : conn === 'error' ? '事件流异常' : '未连接'}
        </span>
        <span className="tabular-nums">共 {total || messages.length} 条</span>
        {filtered.length > visible.length && (
          <span className="tabular-nums text-amber-300">
            仅渲染最近 {TRANSCRIPT_RENDER_LIMIT} 条
          </span>
        )}
        <button
          type="button"
          className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
          onClick={() => void loadOlder()}
          disabled={!hasMore || loadingOlder || loading}
          title="按 before_seq 向前翻页"
        >
          {loadingOlder ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          加载更早
        </button>
      </div>

      {error && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[10px] text-rose-300">
          {error}
        </div>
      )}

      <div ref={boxRef} className="min-h-0 flex-1 space-y-2 overflow-auto rounded-md border border-line bg-console-bg p-2">
        {loading && (
          <div className="flex items-center gap-1.5 text-[11px] text-ink-500">
            <Loader2 className="h-3 w-3 animate-spin" />
            拉取 transcript…
          </div>
        )}
        {!loading && visible.length === 0 && pendingVisible.length === 0 && (
          <div className="p-2 text-[11px] text-ink-500">
            {view === 'tools'
              ? '该会话还没有工具调用记录（工具调用随 turn 落库，见 `agent_messages.kind`）。'
              : '还没有消息。用下面的输入框发送第一条指令。'}
          </div>
        )}

        {visible.map((message) => {
          const tool = isToolKind(message.kind)
          const isToolCall = message.kind === 'tool_call'
          const open = expanded.has(message.message_id)
          const collapsedByDefault = tool && !open
          return (
            <div
              key={message.message_id}
              className={cx(
                'rounded-md border px-2 py-1.5 text-[11px]',
                tool
                  ? 'border-line bg-surface/50'
                  : message.role === 'user'
                    ? 'border-sky-500/25 bg-sky-500/10'
                    : 'border-line bg-panel',
              )}
            >
              <div className="mb-0.5 flex items-center gap-1.5 text-[10px] text-ink-500">
                <span className="font-mono tabular-nums">#{message.seq}</span>
                <span className="font-medium text-ink-700">
                  {ROLE_LABEL[message.role] ?? message.role}
                </span>
                {tool && (
                  <span className={cx('chip !px-1 !text-[9px]', isToolCall ? 'border-violet-500/35 bg-violet-500/15 text-violet-300' : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300')}>
                    {isToolCall ? 'tool_call' : 'tool_result'}
                  </span>
                )}
                <span className="ml-auto font-mono text-[9px] text-ink-300">{message.created_at}</span>
                {tool && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-0.5 rounded border border-line px-1 text-[9px] text-ink-500 hover:text-ink-900"
                    onClick={() => toggle(message.message_id)}
                  >
                    {open ? <ChevronDown className="h-2.5 w-2.5" /> : <ChevronRight className="h-2.5 w-2.5" />}
                    {open ? '折叠' : '展开'}
                  </button>
                )}
              </div>
              <div
                className={cx(
                  'whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.55]',
                  collapsedByDefault ? 'max-h-16 overflow-hidden text-ink-500' : 'text-ink-900',
                )}
              >
                {message.content}
              </div>
            </div>
          )
        })}

        {/* 乐观消息（等真实消息按 seq 出现后自动消失） */}
        {pendingVisible.map((item) => (
          <div
            key={item.local_id}
            className="rounded-md border border-dashed border-sky-500/35 bg-sky-500/5 px-2 py-1.5 text-[11px]"
          >
            <div className="mb-0.5 flex items-center gap-1.5 text-[10px] text-ink-500">
              <span className="font-mono">pending</span>
              <span className="font-medium text-ink-700">用户</span>
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              <span className="ml-auto font-mono text-[9px] text-ink-300">{item.at}</span>
            </div>
            <div className="whitespace-pre-wrap break-words font-mono text-[11px] text-ink-700">
              {item.text}
            </div>
          </div>
        ))}

        {/* 流式增量：只写文本节点，不参与 React 渲染 */}
        <div
          ref={liveRef}
          className="whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.55] text-sky-200 empty:hidden"
        />
      </div>
    </div>
  )
}

export default Transcript
