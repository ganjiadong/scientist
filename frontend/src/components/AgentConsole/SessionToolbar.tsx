/**
 * 会话工具条（内联受控版）。
 *
 * 「会话控制 ▾」与低频状态徽标以内联形式放进 `SessionDetail` 顶栏，不再单独占一行；
 * 菜单使用受控 state + 全屏透明遮罩，点击空白处或按 Esc 收起。
 *
 * 生命周期按钮、模式/档位选择、审批明细都收在菜单里；审批按钮只由
 * `SessionDetail` 顶部的 `awaiting_input` 横幅渲染，这里不重复。
 *
 * 硬约束不变：按钮可用性只由后端 `status` + `allowed_actions` 推导，不写浏览器本地存储。
 */
import { useEffect, useState } from 'react'
import { ChevronDown, Loader2, Pause, Play, RotateCcw, ShieldAlert, Square, Undo2, X } from 'lucide-react'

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
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showApprovals, setShowApprovals] = useState(false)

  const allowed = (action: AgentSessionAction) => session.allowed_actions.includes(action)
  const running = session.status === 'running' || session.in_flight
  const pendingApprovals = approvals?.pending ?? 0

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])

  const closeMenu = () => setOpen(false)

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
    <>
      <div className="relative inline-flex items-center gap-1.5">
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

        <button
          type="button"
          className={cx('btn !py-1', open && 'border-sky-400/50 text-sky-300')}
          onClick={() => setOpen((value) => !value)}
          aria-haspopup="menu"
          aria-expanded={open}
        >
          会话控制
          <ChevronDown className={cx('h-3.5 w-3.5 transition', open && 'rotate-180')} />
        </button>

        {open && (
          <>
            <div className="fixed inset-0 z-20" onClick={closeMenu} />
            <div
              role="menu"
              className="absolute right-0 top-full z-30 mt-1 w-80 rounded-lg border border-line bg-panel p-2.5 shadow-card"
            >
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
          </>
        )}
      </div>

      {showApprovals && (
        <div className="w-full rounded-md border border-line bg-surface/60 px-2 py-1.5 text-xs text-ink-500">
          <div className="mb-1 flex items-center justify-between">
            <span className="font-medium text-ink-700">待审批请求</span>
            <button
              type="button"
              className="btn btn-ghost !p-0.5"
              onClick={() => setShowApprovals(false)}
              aria-label="收起审批明细"
              title="收起"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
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
        <div className="flex w-full items-start gap-1.5 rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-xs text-rose-300">
          <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{error}</span>
        </div>
      )}
    </>
  )
}

export default SessionToolbar
