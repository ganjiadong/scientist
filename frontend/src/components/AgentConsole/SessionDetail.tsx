/**
 * 会话详情（Phase 3 起 = **CLI 原生视口**）
 *
 * 旧版是「对话 / 工具 / 上下文 / 终端 / 事件」五个割裂页签；现在主体统一为
 * `<CliAgentViewport />`（结构化 CLI 块级流 + 原生终端 TUI 双视图 + `/` 命令 + Esc 中断 +
 * 底部状态条），只有真正需要调试的信息收进可折叠的「上下文与诊断」抽屉，不再占主视野。
 *
 * 数据来源：
 * - `session`：先 `GET /:id`，之后 WS `snapshot` / `session_status` / `turn_finished` 触发重新拉取
 *   （永远以后端为准，前端不做乐观状态改写）；
 * - 事件流与消息：交给 `CliAgentViewport`（内部用 `sessionEventHub` 多路复用 + `ucipReducer` 归约）；
 * - 审批：`GET /:id/approvals`；人工门控走 `POST /:id/approve` / `POST /:id/reject`（`ApprovalControls`）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Activity, ChevronDown, ChevronRight, Hourglass, Loader2, RefreshCw, ShieldAlert } from 'lucide-react'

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

/** 诊断抽屉里保留的事件条数（只放低频事件；高频 delta 不进这里） */
const EVENT_LOG_LIMIT = 200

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

function ContextRow({ label, value }: { label: string; value: string | number | null | undefined }) {
  return (
    <div className="flex items-start gap-2 border-b border-line/60 py-1 last:border-0">
      <span className="w-32 shrink-0 text-xs uppercase tracking-wide text-ink-500">{label}</span>
      <span className="min-w-0 flex-1 break-all font-mono text-sm text-ink-700">
        {value === null || value === undefined || value === '' ? '—' : value}
      </span>
    </div>
  )
}

export function SessionDetail({
  sessionId,
  roleDisplayName,
  onApproved,
  onRejected,
}: SessionDetailProps) {
  const [session, setSession] = useState<AgentSessionView | null>(null)
  const [events, setEvents] = useState<AgentSessionEventFrame[]>([])
  const [approvals, setApprovals] = useState<AgentSessionApprovalsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)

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
        // 高频增量由 CliAgentViewport 直接消费，这里只留低频诊断事件
        if (!frame.event_type.endsWith('.delta') && frame.event_type !== 'cli.tool.exec.output') {
          setEvents((current) => [...current, frame].slice(-EVENT_LOG_LIMIT))
        }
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
        <Loader2 className="h-3 w-3 animate-spin" />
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
        <span className="chip border-line bg-surface font-mono text-ink-700">
          S{session.stage}
        </span>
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
        <button
          type="button"
          className="btn btn-ghost !px-2 !py-1 !text-xs"
          onClick={() => setDrawerOpen((value) => !value)}
          title="上下文与原始事件（调试用）"
        >
          {drawerOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <Activity className="h-3.5 w-3.5" />
          上下文与诊断
        </button>
        <span className="ml-auto text-xs text-ink-500">更新于 {formatTime(session.updated_at)}</span>
      </div>

      {/* 待审批横幅：只要选中会话在 awaiting_input 就顶在最上面，避免用户找不到审批入口 */}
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

      <SessionToolbar
        session={session}
        onSessionUpdated={setSession}
        approvals={approvals}
        onRefreshApprovals={() => void loadApprovals()}
        onApproved={onApproved}
        onRejected={onRejected}
      />

      {error && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* 主体：CLI 原生视口（结构化块级流 / 原生终端 TUI 双视图） */}
      <CliAgentViewport
        sessionId={session.session_id}
        session={session}
        roleDisplayName={roleDisplayName}
        onSessionUpdated={setSession}
        onSent={scheduleRefresh}
      />

      {drawerOpen && (
        <div className="max-h-64 shrink-0 overflow-auto rounded-md border border-line bg-panel px-2.5 py-2">
          <div className="mb-1 flex items-center gap-1.5 text-xs uppercase tracking-wide text-ink-500">
            <ShieldAlert className="h-3.5 w-3.5" />
            上下文与原始事件（低频；高频 delta 在视口里流式渲染）
          </div>
          <ContextRow label="session_id" value={session.session_id} />
          <ContextRow label="node_id" value={session.node_id} />
          <ContextRow label="scope_key" value={session.scope_key} />
          <ContextRow label="status" value={session.status} />
          <ContextRow label="mode" value={session.mode} />
          <ContextRow label="allowed" value={session.allowed_actions.join(' / ')} />
          <ContextRow label="pipeline" value={session.pipeline_id} />
          <ContextRow label="project" value={session.project_id} />
          <ContextRow label="parent" value={session.parent_session_id} />
          <ContextRow label="attempt" value={session.attempt_no} />
          <ContextRow label="execution_mode" value={session.execution_mode} />
          <ContextRow label="runtime_profile" value={session.runtime_profile} />
          <ContextRow label="runner_kind" value={session.runner_kind ?? null} />
          <ContextRow label="execution_target" value={session.execution_target ?? null} />
          <ContextRow label="cli_session_id" value={session.cli_session_id ?? null} />
          <ContextRow label="cli_runner_kind" value={session.cli_runner_kind ?? null} />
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
          <ContextRow label="closed" value={session.closed_at ? formatTime(session.closed_at) : null} />

          <div className="mt-2 rounded-md border border-line bg-console-bg p-1.5 font-mono text-xs">
            {events.length === 0 && (
              <div className="p-1.5 text-ink-500">
                还没有事件帧（连接建立后先收到 `snapshot`，之后是 `turn_started` / `cli.*` / `turn_finished` 等；
                高频 `cli.*.delta` 不进此列表，直接在视口里流式渲染）。
              </div>
            )}
            {events.map((frame) => (
              <div
                key={`${frame.seq}-${frame.at}`}
                className="flex items-start gap-1.5 border-b border-line/40 py-0.5 last:border-0"
              >
                <span className="w-8 shrink-0 tabular-nums text-ink-300">#{frame.seq}</span>
                <span className="w-32 shrink-0 truncate text-sky-300">{frame.event_type}</span>
                <span className="min-w-0 flex-1 break-all text-ink-500">
                  {JSON.stringify(frame.payload)}
                </span>
                <span className="shrink-0 text-ink-300">{frame.at.slice(11, 19)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

export default SessionDetail
