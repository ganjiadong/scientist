import { useState } from 'react'
import { Loader2, MessageSquarePlus, Send, Zap } from 'lucide-react'

import { sendAgentSessionInput } from '../../api/agentSessions'
import { errorText } from '../../api/client'
import type { AgentSessionInputResponse, AgentSessionView } from '../../api/types'
import { cx } from '../../lib/format'

export interface ComposerProps {
  session: AgentSessionView
  /** 乐观插入本地 user 消息（上层写入 Transcript 的 pending 列表，按 `seq` 去重） */
  onOptimistic: (text: string) => void
  /** 发送成功后回传服务端回执（`queued/deferred/started_turn`） */
  onSent?: (result: AgentSessionInputResponse) => void
}

/** 快捷指令（R6 只给最常用的三条；真正的 prompt 语义仍由后端 role 决定） */
const QUICK_COMMANDS: Array<{ label: string; text: string }> = [
  { label: '汇报进展', text: '用 3 行说明你当前正在做什么、下一步是什么、有什么阻塞。' },
  { label: '继续', text: '继续推进当前子任务，不要停在计划阶段。' },
  { label: '先停下', text: '先停止当前动作并说明原因，等我确认后再继续。' },
]

function describeResult(result: AgentSessionInputResponse): string {
  const parts: string[] = []
  if (result.started_turn) parts.push('已立即开启新 turn（started_turn）')
  else if (result.deferred) parts.push('当前 turn 的下一检查点生效（deferred）')
  else if (result.queued) parts.push('已入队（queued）')
  if (result.drained_at) parts.push(`已被消费于 ${result.drained_at}`)
  parts.push(`队列 ${result.queue_length} 条`)
  return parts.join(' · ')
}

/**
 * 输入框：`发送`（多轮）/ `插话`（运行中 steer）/ 快捷指令。
 *
 * 两者都打同一个端点 `POST /:id/input`（`kind:'user_message'`），差别只在语义：
 * - 空闲时发送 = 新开 turn（`started_turn`）；
 * - 运行中插话 = 打到当前 turn 正在用的队列上，在下一个 drain 点生效（`deferred`）。
 *
 * 按钮可用性只由后端 `status` + `allowed_actions` 推导（`paused` 不在 `input` 白名单里，
 * 必须先 resume），前端不做任何乐观状态改写。
 */
export function Composer({ session, onOptimistic, onSent }: ComposerProps) {
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const canInput = session.allowed_actions.includes('input')
  const running = session.status === 'running' || session.in_flight

  const submit = async (kind: 'send' | 'steer') => {
    const text = draft.trim()
    if (!text || busy) return
    if (kind === 'steer' && !running) return
    setBusy(true)
    setError(null)
    setNotice(null)
    // 乐观插入：本地先显示，真实消息落库后按 WS 事件的 seq 去重（Transcript 负责吸收）
    onOptimistic(text)
    setDraft('')
    try {
      const result = await sendAgentSessionInput(session.session_id, {
        text,
        kind: 'user_message',
      })
      setNotice(describeResult(result))
      onSent?.(result)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1.5 text-[10px] text-ink-500">
        <span className="font-mono">#{session.session_id.slice(0, 8)}</span>
        <span className={cx('chip !px-1 !text-[9px]', running ? 'border-amber-500/35 bg-amber-500/15 text-amber-300' : 'border-line bg-surface text-ink-500')}>
          {running ? '运行中：插话会在下一个检查点生效' : '空闲：发送即开启新 turn'}
        </span>
        {session.pause_requested && (
          <span className="chip !px-1 !text-[9px] border-amber-500/35 bg-amber-500/15 text-amber-300">
            已请求暂停（当前 turn 跑完才停）
          </span>
        )}
      </div>

      <textarea
        className="input min-h-[64px] w-full resize-y font-mono text-[11px] leading-[1.55]"
        placeholder={
          canInput
            ? '给这个 Agent 发消息（Ctrl/⌘ + Enter 发送；运行中可点「插话」把指令塞进当前 turn）'
            : `当前状态 ${session.status} 不接受输入（先 resume 或 start 再发送）`
        }
        value={draft}
        disabled={!canInput || busy}
        spellCheck={false}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            void submit(running ? 'steer' : 'send')
          }
        }}
      />

      <div className="flex flex-wrap items-center gap-1">
        <button
          type="button"
          className="btn btn-primary !py-1"
          disabled={!canInput || busy || !draft.trim()}
          onClick={() => void submit('send')}
          title="POST /:id/input（kind=user_message）"
        >
          {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Send className="h-3 w-3" />}
          发送
        </button>
        <button
          type="button"
          className="btn !py-1"
          disabled={!canInput || busy || !draft.trim() || !running}
          onClick={() => void submit('steer')}
          title="运行中插话：打到当前 turn 的队列，下一个 drain 点生效"
        >
          <Zap className="h-3 w-3" />
          插话
        </button>
        <span className="mx-1 h-3 w-px bg-line" />
        {QUICK_COMMANDS.map((command) => (
          <button
            key={command.label}
            type="button"
            className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
            disabled={!canInput}
            onClick={() => setDraft(command.text)}
            title={command.text}
          >
            <MessageSquarePlus className="h-3 w-3" />
            {command.label}
          </button>
        ))}
      </div>

      {notice && (
        <div className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-[10px] text-emerald-300">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[10px] text-rose-300">
          {error}
        </div>
      )}
    </div>
  )
}

export default Composer
