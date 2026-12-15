import { useState } from 'react'
import { AlertTriangle, Check, Loader2, Undo2, X } from 'lucide-react'

import { approveAgentSession, rejectAgentSession } from '../../api/agentSessions'
import { ApiError, errorText } from '../../api/client'
import type {
  AgentSessionApproveResponse,
  AgentSessionRejectResponse,
  AgentSessionView,
} from '../../api/types'
import { cx } from '../../lib/format'

export interface ApprovalControlsProps {
  session: AgentSessionView
  /** 动作返回的就是后端真值（不做本地乐观改写，直接覆盖） */
  onSessionUpdated?: (session: AgentSessionView) => void
  /** 「通过并继续」成功：上层按 `next_session` 决定是否切会话 + toast */
  onApproved?: (result: AgentSessionApproveResponse) => void
  /** 「退回重做」成功：上层按 `session.session_id` 切到重做会话 + toast */
  onRejected?: (result: AgentSessionRejectResponse) => void
  /**
   * `toolbar` = 生命周期工具条里的紧凑按钮；
   * `banner` = 详情顶部待审批横幅里的强调按钮（同一套逻辑，两处都能点）。
   */
  variant?: 'toolbar' | 'banner'
  className?: string
}

/**
 * 409 的两个错误码给可读文案（后端 detail 里是 `not_attached` / `not_awaiting_input`）。
 * 其余错误沿用 `errorText`。
 */
export function approvalErrorText(caught: unknown): string {
  if (caught instanceof ApiError && caught.status === 409) {
    const raw =
      typeof caught.detail === 'string' ? caught.detail : JSON.stringify(caught.detail ?? '')
    if (raw.includes('not_attached')) return '该会话未挂在编排上（not_attached），无法审批'
    return '该 Agent 当前不在等待审批状态'
  }
  return errorText(caught)
}

/**
 * 节点审批台的两个门控动作：`通过并继续` / `退回重做`。
 *
 * 硬约束与 `SessionToolbar` 一致：
 * 1. 按钮是否出现**只**由后端 `allowed_actions` 里的 `approve` / `reject` 决定
 *    （`mode==='attached' && status==='awaiting_input'` 时后端才会下发），前端不猜状态；
 * 2. 动作成功后用后端返回覆盖本地会话，失败保持原样并给可读文案；
 * 3. 不把任何状态持久化到浏览器本地存储。
 *
 * 「退回重做」是两步交互：先展开内联输入框（「哪里不满意（可选）」）再确认，
 * 避免误点就把节点退回去。
 */
export function ApprovalControls({
  session,
  onSessionUpdated,
  onApproved,
  onRejected,
  variant = 'toolbar',
  className,
}: ApprovalControlsProps) {
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)

  const canApprove = session.allowed_actions.includes('approve')
  const canReject = session.allowed_actions.includes('reject')
  const banner = variant === 'banner'

  const approve = async () => {
    if (busy !== null) return
    setBusy('approve')
    setError(null)
    try {
      const result = await approveAgentSession(session.session_id)
      onSessionUpdated?.(result.session)
      onApproved?.(result)
    } catch (caught) {
      setError(approvalErrorText(caught))
    } finally {
      setBusy(null)
    }
  }

  const reject = async () => {
    if (busy !== null) return
    setBusy('reject')
    setError(null)
    try {
      const result = await rejectAgentSession(session.session_id, note.trim() || undefined)
      setNoteOpen(false)
      setNote('')
      onSessionUpdated?.(result.session)
      onRejected?.(result)
    } catch (caught) {
      setError(approvalErrorText(caught))
    } finally {
      setBusy(null)
    }
  }

  if (!canApprove && !canReject) {
    if (!banner) return null
    return (
      <span className="text-xs text-ink-500">
        该会话不在审批状态（`allowed_actions` 里没有 approve / reject）
      </span>
    )
  }

  return (
    <div className={cx('flex min-w-0 flex-wrap items-center gap-1', className)}>
      {canApprove && (
        <button
          type="button"
          className={cx(
            'btn border-emerald-500/50 bg-emerald-500 font-semibold text-slate-950 hover:bg-emerald-400',
            banner ? '!py-2 !text-sm' : '!py-1',
          )}
          disabled={busy !== null}
          onClick={() => void approve()}
          title="POST /:id/approve（放行当前节点，推进 pipeline）"
        >
          {busy === 'approve' ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Check className="h-3.5 w-3.5" />
          )}
          {banner ? '确认并进入下一阶段' : '通过并继续'}
        </button>
      )}

      {canReject && (
        <button
          type="button"
          className={cx('btn', banner ? '!py-2 !text-sm' : '!py-1')}
          disabled={busy !== null}
          onClick={() => setNoteOpen((value) => !value)}
          title="POST /:id/reject（退回当前节点并要求重做，可附上不满意之处）"
        >
          <Undo2 className="h-3.5 w-3.5" />
          {banner ? '退回并提出修改意见' : '退回重做'}
        </button>
      )}

      {canReject && noteOpen && (
        <>
          <input
            className="input min-w-[140px] flex-1 !py-0.5 text-sm"
            placeholder="哪里不满意（可选）"
            value={note}
            disabled={busy !== null}
            spellCheck={false}
            onChange={(event) => setNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void reject()
              } else if (event.key === 'Escape') {
                setNoteOpen(false)
                setNote('')
              }
            }}
          />
          <button
            type="button"
            className="btn btn-danger !py-1"
            disabled={busy !== null}
            onClick={() => void reject()}
            title="POST /:id/reject（body: {note?}）"
          >
            {busy === 'reject' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <X className="h-3 w-3" />
            )}
            确认退回
          </button>
          <button
            type="button"
            className="btn btn-ghost !py-1"
            disabled={busy !== null}
            onClick={() => {
              setNoteOpen(false)
              setNote('')
            }}
          >
            取消
          </button>
        </>
      )}

      {error && (
        <div className="flex w-full items-start gap-1.5 rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-xs text-rose-300">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          <span className="min-w-0 flex-1 break-all">{error}</span>
        </div>
      )}
    </div>
  )
}

export default ApprovalControls
