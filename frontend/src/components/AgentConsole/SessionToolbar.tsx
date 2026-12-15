import { useState } from 'react'
import {
  AlertTriangle,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  Square,
  Undo2,
} from 'lucide-react'

import {
  AGENT_SESSION_MODE_ENDPOINTS_READY,
  pauseAgentSession,
  patchAgentSessionMode,
  patchAgentSessionProfile,
  restartAgentSession,
  resumeAgentSession,
  startAgentSession,
  stopAgentSession,
} from '../../api/agentSessions'
import { errorText } from '../../api/client'
import type {
  AgentSessionAction,
  AgentSessionApprovalsResponse,
  AgentSessionApproveResponse,
  AgentSessionRejectResponse,
  AgentSessionView,
} from '../../api/types'
import { cx } from '../../lib/format'
import ApprovalControls from './ApprovalControls'

export interface SessionToolbarProps {
  session: AgentSessionView
  /** 动作返回的就是后端真值（不做本地乐观改写，直接覆盖） */
  onSessionUpdated: (session: AgentSessionView) => void
  approvals: AgentSessionApprovalsResponse | null
  onRefreshApprovals?: () => void
  /** 「通过并继续」成功（上层按 `next_session` 切会话 + toast） */
  onApproved?: (result: AgentSessionApproveResponse) => void
  /** 「退回重做」成功（上层按 `result.session.session_id` 切会话 + toast） */
  onRejected?: (result: AgentSessionRejectResponse) => void
}

const STATUS_STYLE: Record<string, string> = {
  created: 'border-line bg-surface text-ink-500',
  running: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  awaiting_input: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
  paused: 'border-amber-500/40 bg-amber-500/15 text-amber-200',
  stopped: 'border-line bg-surface text-ink-500',
  failed: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
}

const STATUS_LABEL: Record<string, string> = {
  created: '待启动',
  running: '进行中',
  idle: '已完成',
  awaiting_input: '待你确认',
  paused: '已暂停',
  stopped: '已完成',
  failed: '失败',
}

const EXECUTION_MODES = ['auto', 'manual']
const RUNTIME_PROFILES = ['default', 'fast', 'careful']

/**
 * 生命周期工具条：start / pause / resume / stop / restart + 模式与档位下拉 + 审批徽标。
 *
 * 两条硬约束（`round-06` §交互细节）：
 * 1. 按钮可用性**只**由后端的 `status` + `allowed_actions` 推导，本地不改写状态
 *    （动作返回的 `session` 是后端真值，直接覆盖即可；失败就保持原样）；
 * 2. 不把任何状态持久化到浏览器本地存储 —— 状态漂移的根源就是「本地记住了后端没记住的东西」。
 *
 * 模式 / 档位下拉依赖 `PATCH /:id/mode` 与 `PATCH /:id/profile`，未见就绪开关时整体隐藏
 * （见 `api/agentSessions.ts` 的 `AGENT_SESSION_MODE_ENDPOINTS_READY`）。
 *
 * 节点审批台的「通过并继续 / 退回重做」由 {@link ApprovalControls} 渲染在最前面：
 * 主按钮绿色、视觉最重，只有后端在 `allowed_actions` 里下发 `approve` / `reject` 时才出现。
 */
export function SessionToolbar({
  session,
  onSessionUpdated,
  approvals,
  onRefreshApprovals,
  onApproved,
  onRejected,
}: SessionToolbarProps) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showApprovals, setShowApprovals] = useState(false)

  const allowed = (action: AgentSessionAction) => session.allowed_actions.includes(action)
  const running = session.status === 'running' || session.in_flight
  const pendingApprovals = approvals?.pending ?? 0

  const run = async (label: string, task: () => Promise<AgentSessionView>) => {
    setBusy(label)
    setError(null)
    try {
      onSessionUpdated(await task())
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  const onStop = () => {
    if (running || session.in_flight) {
      const ok = window.confirm(
        `会话正在运行（${session.status}）。停止会 abort 当前 turn 并丢弃未落库的输出，确定继续？`,
      )
      if (!ok) return
    }
    void run('stop', async () => (await stopAgentSession(session.session_id)).session)
  }

  const onPause = () => {
    void run('pause', async () => (await pauseAgentSession(session.session_id)).session)
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1">
        <span className={cx('chip font-mono text-xs', STATUS_STYLE[session.status] ?? 'border-line bg-surface text-ink-500')}>
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
          {STATUS_LABEL[session.status] ?? session.status}
        </span>
        {session.pause_requested && (
          <span className="chip border-amber-500/40 bg-amber-500/15 text-xs text-amber-200">
            暂停已请求
          </span>
        )}
        {session.in_flight && (
          <span className="chip border-sky-500/35 bg-sky-500/15 text-xs text-sky-300">
            turn 进行中 #{session.turn_count}
          </span>
        )}

        {/* 节点审批台：主按钮「通过并继续」放最前（绿色最重），「退回重做」展开内联附言 */}
        <ApprovalControls
          session={session}
          onSessionUpdated={onSessionUpdated}
          onApproved={onApproved}
          onRejected={onRejected}
        />

        <button
          type="button"
          className="btn btn-primary !py-1"
          disabled={!allowed('start') || busy !== null}
          title="POST /:id/start（resume:false）"
          onClick={() =>
            void run('start', async () => (await startAgentSession(session.session_id, { resume: false })).session)
          }
        >
          {busy === 'start' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
          启动
        </button>
        <button
          type="button"
          className="btn !py-1"
          disabled={!allowed('resume') || busy !== null}
          title="POST /:id/resume（paused / awaiting_input → running）"
          onClick={() =>
            void run('resume', async () => (await resumeAgentSession(session.session_id)).session)
          }
        >
          {busy === 'resume' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" />}
          恢复
        </button>
        <button
          type="button"
          className="btn !py-1"
          disabled={!allowed('pause') || busy !== null}
          title="POST /:id/pause（不硬杀：当前 turn 结束后才进 paused）"
          onClick={onPause}
        >
          {busy === 'pause' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Pause className="h-3 w-3" />}
          暂停
        </button>
        <button
          type="button"
          className="btn btn-danger !py-1"
          disabled={!allowed('stop') || busy !== null}
          title="POST /:id/stop（running 时二次确认）"
          onClick={onStop}
        >
          {busy === 'stop' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
          停止
        </button>
        <button
          type="button"
          className="btn !py-1"
          disabled={!allowed('restart') || busy !== null}
          title="POST /:id/restart（派生新会话，默认不复制 transcript）"
          onClick={() =>
            void run('restart', async () => (await restartAgentSession(session.session_id)).session)
          }
        >
          {busy === 'restart' ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
          重启
        </button>

        {pendingApprovals > 0 && (
          <button
            type="button"
            className="btn !py-1 border-amber-500/40 bg-amber-500/15 text-amber-200"
            title="查看该会话的人工审批请求"
            onClick={() => {
              setShowApprovals((value) => !value)
              onRefreshApprovals?.()
            }}
          >
            <ShieldAlert className="h-3.5 w-3.5" />
            待审批
            <span className="font-mono tabular-nums">{pendingApprovals}</span>
          </button>
        )}

        {/* 高级控制收进折叠区：模式 / 档位 / 审批明细不属于日常视线 */}
        <details className="ml-auto">
          <summary className="cursor-pointer select-none rounded px-1.5 py-1 text-xs text-ink-500 hover:text-ink-900">
            高级控制
          </summary>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 rounded-md border border-line bg-surface/40 p-2">
            {AGENT_SESSION_MODE_ENDPOINTS_READY && (
              <>
                <label className="flex items-center gap-1.5 text-xs text-ink-500">
                  执行模式
                  <select
                    className="input !w-28 !py-1 font-mono text-xs"
                    value={session.execution_mode ?? ''}
                    disabled={busy !== null}
                    title="PATCH /:id/mode"
                    onChange={(event) => {
                      const next = event.target.value
                      void run('mode', async () => (await patchAgentSessionMode(session.session_id, next)).session)
                    }}
                  >
                    <option value="">继承 run</option>
                    {EXECUTION_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {mode}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="flex items-center gap-1.5 text-xs text-ink-500">
                  运行档位
                  <select
                    className="input !w-28 !py-1 font-mono text-xs"
                    value={session.runtime_profile ?? ''}
                    disabled={busy !== null}
                    title="PATCH /:id/profile"
                    onChange={(event) => {
                      const next = event.target.value
                      void run('profile', async () => (await patchAgentSessionProfile(session.session_id, next || null)).session)
                    }}
                  >
                    <option value="">继承 run</option>
                    {RUNTIME_PROFILES.map((profile) => (
                      <option key={profile} value={profile}>
                        {profile}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            <button
              type="button"
              className="btn !py-1"
              title="查看该会话的人工审批请求"
              onClick={() => {
                setShowApprovals((value) => !value)
                onRefreshApprovals?.()
              }}
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              审批 <span className="font-mono tabular-nums">{pendingApprovals}</span>
            </button>
          </div>
        </details>
      </div>

      {showApprovals && (
        <div className="rounded-md border border-line bg-surface/60 px-2 py-1.5 text-xs text-ink-500">
          {approvals && approvals.items.length > 0 ? (
            <ul className="space-y-1">
              {approvals.items.map((item) => (
                <li key={item.approval_id} className="flex items-center gap-1.5">
                  <span className="chip border-line bg-panel !px-1 font-mono text-xs">{item.kind}</span>
                  <span className="truncate font-mono">{item.tool_call_id}</span>
                  <span className="ml-auto shrink-0">{item.status}</span>
                </li>
              ))}
            </ul>
          ) : (
            <span>
              该会话暂无待审批。R4 的 `GET /:id/approvals` 目前固定返回空数组（R5 才按
              `approval.session_id` 归属），放行/拒绝入口仍走任务的「策略」页签。
            </span>
          )}
        </div>
      )}

      {error && (
        <div className="flex items-start gap-1.5 rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-xs text-rose-300">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{error}</span>
        </div>
      )}
    </div>
  )
}

export default SessionToolbar
