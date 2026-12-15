/**
 * 会话工具条（紧凑版）。
 *
 * Phase 2 精修后：顶部只保留一行低频状态（暂停已请求 / turn 进行中）与一个
 * 「会话控制 ▾」下拉菜单；生命周期按钮、模式/档位选择、审批明细都收进菜单里，
 * 默认不占一整行。
 *
 * 审批按钮只由 `SessionDetail` 顶部的 `awaiting_input` 横幅渲染，这里不再重复，
 * 避免同一屏出现两套「确认 / 退回」按钮。`ExperimentWorkbenchPage` 使用同一个
 * `AgentConsolePanel → SessionDetail`，审批能力保持不变。
 *
 * 硬约束不变：按钮可用性只由后端 `status` + `allowed_actions` 推导，不写浏览器本地存储。
 */
import { useRef, useState } from 'react'
import { ChevronDown, Loader2, Pause, Play, RotateCcw, ShieldAlert, Square, Undo2 } from 'lucide-react'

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
  AgentSessionView,
} from '../../api/types'
import { cx } from '../../lib/format'

export interface SessionToolbarProps {
  session: AgentSessionView
  /** 动作返回的就是后端真值（不做本地乐观改写，直接覆盖） */
  onSessionUpdated: (session: AgentSessionView) => void
  approvals: AgentSessionApprovalsResponse | null
  onRefreshApprovals?: () => void
}

const EXECUTION_MODES = ['auto', 'manual']
const RUNTIME_PROFILES = ['default', 'fast', 'careful']

export function SessionToolbar({
  session,
  onSessionUpdated,
  approvals,
  onRefreshApprovals,
}: SessionToolbarProps) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showApprovals, setShowApprovals] = useState(false)
  const menuRef = useRef<HTMLDetailsElement | null>(null)

  const allowed = (action: AgentSessionAction) => session.allowed_actions.includes(action)
  const running = session.status === 'running' || session.in_flight
  const pendingApprovals = approvals?.pending ?? 0

  const closeMenu = () => menuRef.current?.removeAttribute('open')

  const run = async (label: string, task: () => Promise<AgentSessionView>) => {
    setBusy(label)
    setError(null)
    try {
      onSessionUpdated(await task())
      closeMenu()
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

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        {session.pause_requested && (
          <span className="chip border-amber-500/40 bg-amber-500/15 text-xs text-amber-200">
            暂停已请求（turn 结束后生效）
          </span>
        )}
        {session.in_flight && (
          <span className="chip border-sky-500/35 bg-sky-500/15 text-xs text-sky-300">
            turn 进行中 #{session.turn_count}
          </span>
        )}

        <details ref={menuRef} className="relative">
          <summary className="btn list-none cursor-pointer !py-1 [&::-webkit-details-marker]:hidden">
            会话控制
            <ChevronDown className="h-3.5 w-3.5" />
          </summary>
          <div className="absolute right-0 top-full z-30 mt-1 w-80 rounded-lg border border-line bg-panel p-2.5 shadow-card">
            <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-ink-500">
              生命周期
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                className="btn btn-primary !py-1"
                disabled={!allowed('start') || busy !== null}
                title="POST /:id/start（resume:false）"
                onClick={() =>
                  void run('start', async () => (await startAgentSession(session.session_id, { resume: false })).session)
                }
              >
                {busy === 'start' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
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
                {busy === 'resume' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Undo2 className="h-3.5 w-3.5" />}
                恢复
              </button>
              <button
                type="button"
                className="btn !py-1"
                disabled={!allowed('pause') || busy !== null}
                title="POST /:id/pause（不硬杀：当前 turn 结束后才进 paused）"
                onClick={() =>
                  void run('pause', async () => (await pauseAgentSession(session.session_id)).session)
                }
              >
                {busy === 'pause' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Pause className="h-3.5 w-3.5" />}
                暂停
              </button>
              <button
                type="button"
                className="btn btn-danger !py-1"
                disabled={!allowed('stop') || busy !== null}
                title="POST /:id/stop（running 时二次确认）"
                onClick={onStop}
              >
                {busy === 'stop' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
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
                {busy === 'restart' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                重启
              </button>
            </div>

            <div className="mt-2.5 space-y-1.5 border-t border-line pt-2">
              {AGENT_SESSION_MODE_ENDPOINTS_READY && (
                <>
                  <label className="flex items-center justify-between gap-2 text-xs text-ink-500">
                    执行模式
                    <select
                      className="input !w-36 !py-1 font-mono text-xs"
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
                  <label className="flex items-center justify-between gap-2 text-xs text-ink-500">
                    运行档位
                    <select
                      className="input !w-36 !py-1 font-mono text-xs"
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
                className={cx(
                  'btn w-full !py-1',
                  pendingApprovals > 0 && 'border-amber-500/40 bg-amber-500/15 text-amber-200',
                )}
                title="查看该会话的人工审批请求"
                onClick={() => {
                  setShowApprovals((value) => !value)
                  onRefreshApprovals?.()
                  closeMenu()
                }}
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                审批明细
                <span className="font-mono tabular-nums">{pendingApprovals}</span>
              </button>
            </div>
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
            <span>该会话暂无待审批请求。</span>
          )}
        </div>
      )}

      {error && (
        <div className="flex items-start gap-1.5 rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-xs text-rose-300">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{error}</span>
        </div>
      )}
    </div>
  )
}

export default SessionToolbar
