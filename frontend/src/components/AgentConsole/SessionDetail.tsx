import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Activity,
  Hourglass,
  Loader2,
  MessageSquare,
  RefreshCw,
  Terminal as TerminalIcon,
  Wrench,
} from 'lucide-react'

import { fetchAgentSessionApprovals, getAgentSession } from '../../api/agentSessions'
import { errorText } from '../../api/client'
import type {
  AgentSessionApprovalsResponse,
  AgentSessionApproveResponse,
  AgentSessionEventFrame,
  AgentSessionRejectResponse,
  AgentSessionView,
} from '../../api/types'
import { cx, formatTime } from '../../lib/format'
import ApprovalControls from './ApprovalControls'
import Composer from './Composer'
import SessionTerminal from './SessionTerminal'
import SessionToolbar from './SessionToolbar'
import RunnerBadge from './RunnerBadge'
import Transcript, { type OptimisticUserMessage } from './Transcript'
import { peekAgentSessionLastSeq, subscribeAgentSessionEvents } from './sessionEventHub'

export interface SessionDetailProps {
  sessionId: string
  /** 已知的容器会话 id（工作台传），终端页签省一次查表 */
  containerSessionId?: string | null
  /** 「通过并继续」成功：容器层按 `next_session` 切会话 + toast */
  onApproved?: (result: AgentSessionApproveResponse) => void
  /** 「退回重做」成功：容器层按 `result.session.session_id` 切会话 + toast */
  onRejected?: (result: AgentSessionRejectResponse) => void
}

type DetailTab = 'transcript' | 'tools' | 'context' | 'terminal' | 'events'

const TABS: Array<{ key: DetailTab; label: string; icon: typeof MessageSquare }> = [
  { key: 'transcript', label: '对话', icon: MessageSquare },
  { key: 'tools', label: '工具', icon: Wrench },
  { key: 'context', label: '上下文', icon: Activity },
  { key: 'terminal', label: '终端', icon: TerminalIcon },
  { key: 'events', label: '事件', icon: Activity },
]

/** 事件页签保留的条数（只放低频事件；`assistant_delta` 走 DOM，不进这里） */
const EVENT_LOG_LIMIT = 200

function ContextRow({ label, value }: { label: string; value: string | number | null | undefined }) {
  return (
    <div className="flex items-start gap-2 border-b border-line/60 py-1 last:border-0">
      <span className="w-28 shrink-0 text-[10px] uppercase tracking-wide text-ink-500">{label}</span>
      <span className="min-w-0 flex-1 break-all font-mono text-[11px] text-ink-700">
        {value === null || value === undefined || value === '' ? '—' : value}
      </span>
    </div>
  )
}

/**
 * 会话详情：`对话 / 工具 / 上下文 / 终端 / 事件` 五个页签。
 *
 * 数据来源：
 * - `session`：先 `GET /:id`，之后 WS `snapshot` / `session_status` / `turn_finished` 触发**重新拉取**
 *   （永远以后端为准，前端不做乐观状态改写）；
 * - 消息：交给 `Transcript`（首次 REST + WS 增量 + `assistant_delta` 直写 DOM）；
 * - 审批：`GET /:id/approvals`；门控动作走 `POST /:id/approve` / `POST /:id/reject`
 *   （见 `ApprovalControls`，本组件只负责顶部横幅与把结果回传给容器层）。
 */
export function SessionDetail({
  sessionId,
  containerSessionId,
  onApproved,
  onRejected,
}: SessionDetailProps) {
  const [session, setSession] = useState<AgentSessionView | null>(null)
  const [tab, setTab] = useState<DetailTab>('transcript')
  const [events, setEvents] = useState<AgentSessionEventFrame[]>([])
  const [approvals, setApprovals] = useState<AgentSessionApprovalsResponse | null>(null)
  const [optimistic, setOptimistic] = useState<OptimisticUserMessage[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const refreshTimerRef = useRef<number | null>(null)

  const loadDetail = useCallback(async () => {
    try {
      const view = await getAgentSession(sessionId)
      setSession(view)
      setError(null)
    } catch (caught) {
      setError(errorText(caught))
    }
  }, [sessionId])

  const loadApprovals = useCallback(async () => {
    try {
      setApprovals(await fetchAgentSessionApprovals(sessionId))
    } catch {
      /* 审批是锦上添花，失败不打断主流程 */
    }
  }, [sessionId])

  /** 事件 → 收敛成一次详情刷新（150ms 内多次事件只拉一次） */
  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current)
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null
      void loadDetail()
    }, 150)
  }, [loadDetail])

  useEffect(() => {
    let disposed = false
    setSession(null)
    setEvents([])
    setApprovals(null)
    setOptimistic([])
    setError(null)
    setLoading(true)

    void (async () => {
      await loadDetail()
      if (!disposed) setLoading(false)
    })()
    void loadApprovals()

    const unsubscribe = subscribeAgentSessionEvents(sessionId, {
      onSnapshot: (view) => {
        if (!disposed) setSession(view)
      },
      onFrame: (frame) => {
        if (disposed) return
        // `assistant_delta` 由 Transcript 直写 DOM，这里不记录，避免高频 setState
        if (frame.event_type !== 'assistant_delta') {
          setEvents((current) => [...current, frame].slice(-EVENT_LOG_LIMIT))
        }
        if (
          frame.event_type === 'session_status' ||
          frame.event_type === 'turn_finished' ||
          frame.event_type === 'turn_started' ||
          frame.event_type === 'session_restarted' ||
          frame.event_type === 'session_created'
        ) {
          scheduleRefresh()
        }
      },
      onError: (message) => {
        if (!disposed) setError(message)
      },
    })

    return () => {
      disposed = true
      unsubscribe()
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [loadApprovals, loadDetail, scheduleRefresh, sessionId])

  const addOptimistic = (text: string) => {
    const entry: OptimisticUserMessage = {
      local_id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      text,
      // 以插入瞬间的 WS 游标为基准：真实消息 seq 更大且正文一致才算「已落库」
      afterSeq: peekAgentSessionLastSeq(sessionId),
      at: new Date().toLocaleTimeString(),
    }
    setOptimistic((current) => [...current.slice(-19), entry])
  }

  const resolveOptimistic = useCallback((localIds: string[]) => {
    setOptimistic((current) => current.filter((item) => !localIds.includes(item.local_id)))
  }, [])

  if (loading && !session) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-1.5 text-[11px] text-ink-500">
        <Loader2 className="h-3 w-3 animate-spin" />
        读取会话详情…
      </div>
    )
  }

  if (!session) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 text-[11px] text-ink-500">
        <span>会话不存在或已关闭</span>
        {error && <span className="max-w-md break-all text-center text-rose-300">{error}</span>}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-semibold text-ink-900">{session.role_id}</span>
        <span className="chip border-line bg-surface font-mono text-[10px] text-ink-700">
          S{session.stage}
          {session.node_id ? ` · ${session.node_id}` : ''}
          {session.scope_key ? `@${session.scope_key}` : ''}
        </span>
        <span className="chip border-line bg-surface font-mono text-[10px] text-ink-500">
          {session.session_id.slice(0, 10)}
        </span>
        <RunnerBadge kind={session.runner_kind} target={session.execution_target} />
        <button
          type="button"
          className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
          onClick={() => {
            void loadDetail()
            void loadApprovals()
          }}
          title="重新拉取详情与审批"
        >
          <RefreshCw className="h-3 w-3" />
          刷新
        </button>
        <span className="ml-auto text-[10px] text-ink-500">
          更新于 {formatTime(session.updated_at)}
        </span>
      </div>

      {/* 待审批横幅：只要选中会话在 awaiting_input 就顶在最上面，避免用户找不到审批入口 */}
      {session.status === 'awaiting_input' && (
        <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5">
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-amber-200">
            <Hourglass className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span className="truncate">
              S{session.stage} · {session.role_id} 已完成，等待你审批
            </span>
          </div>
          <ApprovalControls
            session={session}
            variant="banner"
            onSessionUpdated={setSession}
            onApproved={onApproved}
            onRejected={onRejected}
          />
        </div>
      )}

      <SessionToolbar
        session={session}
        onSessionUpdated={setSession}
        approvals={approvals}
        onRefreshApprovals={() => void loadApprovals()}
        onApproved={onApproved}
        onRejected={onRejected}
      />

      {error && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[10px] text-rose-300">
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1 rounded-lg border border-line bg-panel p-1">
        {TABS.map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.key}
              type="button"
              className={cx('tab !py-1', tab === item.key && 'tab-active')}
              onClick={() => setTab(item.key)}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          )
        })}
      </div>

      {tab === 'transcript' && (
        <>
          <Transcript
            sessionId={session.session_id}
            optimistic={optimistic}
            onOptimisticResolved={resolveOptimistic}
          />
          <div className="rounded-md border border-line bg-panel p-2">
            <Composer session={session} onOptimistic={addOptimistic} onSent={scheduleRefresh} />
          </div>
        </>
      )}

      {tab === 'tools' && <Transcript sessionId={session.session_id} view="tools" />}

      {tab === 'context' && (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-line bg-panel px-2.5 py-2">
          <ContextRow label="status" value={session.status} />
          <ContextRow label="mode" value={session.mode} />
          <ContextRow label="allowed" value={session.allowed_actions.join(' / ')} />
          <ContextRow label="pipeline" value={session.pipeline_id} />
          <ContextRow label="project" value={session.project_id} />
          <ContextRow label="parent" value={session.parent_session_id} />
          <ContextRow label="attempt" value={session.attempt_no} />
          <ContextRow label="execution_mode" value={session.execution_mode} />
          <ContextRow label="runtime_profile" value={session.runtime_profile} />
          <ContextRow label="workspace" value={session.workspace_path} />
          <ContextRow label="container" value={session.container_id} />
          <ContextRow label="turn_count" value={session.turn_count} />
          <ContextRow
            label="usage"
            value={`in ${session.usage.input_tokens} · out ${session.usage.output_tokens} · tools ${session.usage.tool_calls} · wall ${Math.round(session.usage.wall_ms / 1000)}s`}
          />
          <ContextRow
            label="budget"
            value={
              session.budget
                ? `tokens ${session.budget.max_tokens ?? '∞'} · wall ${session.budget.max_wall_ms ?? '∞'}ms · tools ${session.budget.max_tool_calls ?? '∞'}`
                : '继承 run'
            }
          />
          <ContextRow label="last_event_seq" value={session.last_event_seq} />
          <ContextRow label="created" value={formatTime(session.created_at)} />
          <ContextRow label="updated" value={formatTime(session.updated_at)} />
          <ContextRow label="closed" value={session.closed_at ? formatTime(session.closed_at) : null} />
        </div>
      )}

      {tab === 'terminal' && (
        <SessionTerminal session={session} containerSessionId={containerSessionId} />
      )}

      {tab === 'events' && (
        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-line bg-console-bg p-1.5 font-mono text-[10px]">
          {events.length === 0 && (
            <div className="p-1.5 text-ink-500">
              还没有事件帧（连接建立后先收到 `snapshot`，之后是 `turn_started` / `turn_finished` 等低频事件；
              高频 `assistant_delta` 不在此列表，直接写对话区 DOM）。
            </div>
          )}
          {events.map((frame) => (
            <div
              key={`${frame.seq}-${frame.at}`}
              className="flex items-start gap-1.5 border-b border-line/40 py-0.5 last:border-0"
            >
              <span className="w-8 shrink-0 tabular-nums text-ink-300">#{frame.seq}</span>
              <span className="w-28 shrink-0 truncate text-sky-300">{frame.event_type}</span>
              <span className="min-w-0 flex-1 break-all text-ink-500">
                {JSON.stringify(frame.payload)}
              </span>
              <span className="shrink-0 text-ink-300">{frame.at.slice(11, 19)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export default SessionDetail
