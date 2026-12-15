/**
 * 会话详情（Phase 3 起 = **CLI 原生视口**）
 *
 * 头部只保留「阶段 + 角色名 + 中文状态 + 刷新」；`session_id` / `runner_kind` /
 * `last_event_seq` 等诊断字段统一收进 `<CliAgentViewport />` 的诊断抽屉，
 * 页面上只有这一处抽屉入口，避免与视口重复渲染两套头部。
 *
 * 数据来源：
 * - `session`：先 `GET /:id`，之后 WS `snapshot` / `session_status` / `turn_finished` 触发重新拉取
 *   （永远以后端为准，前端不做乐观状态改写）；
 * - 事件流与消息：交给 `CliAgentViewport`（内部用 `sessionEventHub` 多路复用 + `ucipReducer` 归约）；
 * - 审批：`GET /:id/approvals`；人工门控走 `POST /:id/approve` / `POST /:id/reject`（`ApprovalControls`）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Hourglass, Loader2, RefreshCw } from 'lucide-react'

import { fetchAgentSessionApprovals, getAgentSession } from '../../api/agentSessions'
import { errorText } from '../../api/client'
import type {
  AgentSessionApprovalsResponse,
  AgentSessionApproveResponse,
  AgentSessionRejectResponse,
  AgentSessionView,
} from '../../api/types'
import { cx, formatTime } from '../../lib/format'
import CliAgentViewport from '../CliViewport/CliAgentViewport'
import ApprovalControls from './ApprovalControls'
import SessionToolbar from './SessionToolbar'
import { subscribeAgentSessionEvents } from './sessionEventHub'

export interface SessionDetailProps {
  sessionId: string
  /** 已知的容器会话 id（工作台传；Phase 3 起 TUI 由视口自己解析，保留以兼容调用方） */
  containerSessionId?: string | null
  /** 角色中文显示名（上层已有角色表时传入；缺省回退 role_id） */
  roleDisplayName?: string | null
  /** 「通过并继续」成功：容器层按 `next_session` 切会话 + toast */
  onApproved?: (result: AgentSessionApproveResponse) => void
  /** 「退回重做」成功：容器层按 `result.session.session_id` 切会话 + toast */
  onRejected?: (result: AgentSessionRejectResponse) => void
}

const SESSION_STATUS_LABEL: Record<string, string> = {
  created: '待启动',
  running: '进行中',
  idle: '已完成',
  awaiting_input: '待你确认',
  paused: '已暂停',
  stopped: '已完成',
  failed: '失败',
}

function sessionStatusChip(status: string): string {
  if (status === 'awaiting_input') return 'border-amber-500/45 bg-amber-500/15 text-amber-300'
  if (status === 'running') return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
  if (status === 'failed') return 'border-rose-500/40 bg-rose-500/15 text-rose-300'
  if (status === 'paused') return 'border-amber-500/35 bg-amber-500/10 text-amber-200'
  return 'border-line bg-surface text-ink-500'
}

export function SessionDetail({
  sessionId,
  roleDisplayName,
  onApproved,
  onRejected,
}: SessionDetailProps) {
  const [session, setSession] = useState<AgentSessionView | null>(null)
  const [approvals, setApprovals] = useState<AgentSessionApprovalsResponse | null>(null)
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
    setApprovals(null)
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
        if (
          frame.event_type === 'session_status' ||
          frame.event_type === 'turn_finished' ||
          frame.event_type === 'turn_started' ||
          frame.event_type === 'session_restarted' ||
          frame.event_type === 'session_created' ||
          frame.event_type === 'runner_switched'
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

  if (loading && !session) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center gap-1.5 text-sm text-ink-500">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        读取会话详情…
      </div>
    )
  }

  if (!session) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 text-sm text-ink-500">
        <span>会话不存在或已关闭</span>
        {error && <span className="max-w-md break-all text-center text-rose-300">{error}</span>}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-base font-semibold text-ink-900">
          {roleDisplayName?.trim() || session.role_id}
        </span>
        <span className="chip border-line bg-surface font-mono text-ink-700">S{session.stage}</span>
        <span className={cx('chip', sessionStatusChip(session.status))}>
          {SESSION_STATUS_LABEL[session.status] ?? session.status}
        </span>
        <button
          type="button"
          className="btn btn-ghost !px-2 !py-1 !text-xs"
          onClick={() => {
            void loadDetail()
            void loadApprovals()
          }}
          title="重新拉取详情与审批"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          刷新
        </button>
        <span className="ml-auto text-xs text-ink-500">更新于 {formatTime(session.updated_at)}</span>
        <SessionToolbar
          session={session}
          onSessionUpdated={setSession}
          approvals={approvals}
          onRefreshApprovals={() => void loadApprovals()}
        />
      </div>

      {/* 待审批横幅：唯一一处审批入口（SessionToolbar 不再重复渲染审批按钮） */}
      {session.status === 'awaiting_input' && (
        <div className="rounded-lg border-2 border-amber-500/60 bg-amber-500/15 px-4 py-3">
          <div className="flex flex-wrap items-start gap-3">
            <Hourglass className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
            <div className="min-w-0 flex-1">
              <div className="text-base font-semibold text-amber-100">
                S{session.stage} · {roleDisplayName?.trim() || session.role_id} 已完成，等待你确认
              </div>
              <div className="mt-0.5 text-sm leading-relaxed text-amber-200/90">
                确认后进入下一阶段 Agent；如果产出不满意，可以退回并说明修改意见。
              </div>
            </div>
            <ApprovalControls
              session={session}
              variant="banner"
              onSessionUpdated={setSession}
              onApproved={onApproved}
              onRejected={onRejected}
            />
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* 主体：CLI 原生视口（对话流 / 终端画面 + 唯一一处诊断入口） */}
      <CliAgentViewport
        sessionId={session.session_id}
        session={session}
        roleDisplayName={roleDisplayName}
        hideHeaderIdentity
        onSessionUpdated={setSession}
        onSent={scheduleRefresh}
      />
    </div>
  )
}

export default SessionDetail
