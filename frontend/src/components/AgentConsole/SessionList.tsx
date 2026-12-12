import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'

import { listAgentSessions } from '../../api/agentSessions'
import { errorText } from '../../api/client'
import type { AgentSessionView } from '../../api/types'
import { cx } from '../../lib/format'

/** 与 `PipelinePage` 的 `POLL_MS` 一致的轮询节奏（列表只做摘要，不建 WS） */
export const SESSION_LIST_POLL_MS = 1200

export interface SessionListProps {
  pipelineId?: string | null
  projectId?: string | null
  selectedId: string | null
  onSelect: (sessionId: string) => void
  /** 每次轮询拿到列表后回调（面板用它自动选中「最需要看的会话」） */
  onItemsChange?: (items: AgentSessionView[]) => void
  /** 覆盖轮询间隔（测试 / 手工验收用；默认 {@link SESSION_LIST_POLL_MS}） */
  pollMs?: number
}

const STATUS_DOT: Record<string, string> = {
  created: 'bg-slate-500',
  running: 'bg-emerald-400',
  idle: 'bg-sky-400',
  awaiting_input: 'bg-amber-400',
  paused: 'bg-amber-500',
  stopped: 'bg-slate-600',
  failed: 'bg-rose-500',
}

const STATUS_TEXT: Record<string, string> = {
  created: 'text-ink-500',
  running: 'text-emerald-300',
  idle: 'text-sky-300',
  awaiting_input: 'text-amber-300',
  paused: 'text-amber-200',
  stopped: 'text-ink-500',
  failed: 'text-rose-300',
}

function tokensOf(session: AgentSessionView): number {
  return session.usage.input_tokens + session.usage.output_tokens
}

/**
 * 会话列表：按 `stage` 分组的摘要卡片，1.2s 轮询 `GET /api/v1/agent-sessions`。
 *
 * 刻意不建 WS：一页里可能有十几个会话，列表用轮询就够（`round-06` §风险表「WS 连接数膨胀」），
 * 真正的实时性由选中会话的详情页签负责。
 */
export function SessionList({
  pipelineId,
  projectId,
  selectedId,
  onSelect,
  onItemsChange,
  pollMs = SESSION_LIST_POLL_MS,
}: SessionListProps) {
  const [items, setItems] = useState<AgentSessionView[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [concurrency, setConcurrency] = useState<Record<string, unknown> | null>(null)
  /** 用 ref 持有回调，避免上层每次渲染都重建 load（否则轮询 effect 会被反复重启） */
  const onItemsRef = useRef(onItemsChange)
  onItemsRef.current = onItemsChange

  const load = useCallback(async () => {
    if (!pipelineId && !projectId) {
      setItems([])
      return
    }
    setLoading(true)
    try {
      const page = await listAgentSessions({
        pipelineId: pipelineId ?? undefined,
        projectId: projectId ?? undefined,
        limit: 200,
      })
      setItems(page.items)
      setConcurrency(page.concurrency)
      onItemsRef.current?.(page.items)
      setError(null)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [pipelineId, projectId])

  useEffect(() => {
    setItems([])
    setError(null)
    void load()
    const timer = window.setInterval(() => void load(), pollMs)
    return () => window.clearInterval(timer)
  }, [load, pollMs])

  const grouped = useMemo(() => {
    const byStage = new Map<number, AgentSessionView[]>()
    for (const item of items) {
      const bucket = byStage.get(item.stage) ?? []
      bucket.push(item)
      byStage.set(item.stage, bucket)
    }
    return [...byStage.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([stage, list]) => ({
        stage,
        list: [...list].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)),
      }))
  }, [items])

  return (
    <div className="flex min-h-0 flex-col gap-1.5">
      <div className="flex items-center gap-1.5 text-[10px] text-ink-500">
        <span className="font-medium text-ink-700">会话 {items.length}</span>
        {concurrency && typeof concurrency.in_flight === 'number' && (
          <span className="font-mono tabular-nums">in-flight {String(concurrency.in_flight)}</span>
        )}
        {loading && <Loader2 className="h-3 w-3 animate-spin text-ink-300" />}
        <button
          type="button"
          className="btn btn-ghost ml-auto !px-1.5 !py-0.5 !text-[10px]"
          onClick={() => void load()}
          title={`轮询 GET /api/v1/agent-sessions（${pollMs}ms）`}
        >
          <RefreshCw className="h-3 w-3" />
          刷新
        </button>
      </div>

      {error && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[10px] text-rose-300">
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-2 overflow-auto pr-0.5">
        {!pipelineId && !projectId && (
          <div className="p-2 text-[11px] text-ink-500">没有 pipelineId / projectId，无法列会话。</div>
        )}
        {!pipelineId && projectId && items.length === 0 && !loading && (
          <div className="p-2 text-[11px] text-ink-500">
            该项目的 Agent 会话会在流水线节点开始执行后出现（含 standalone 调试会话）。
          </div>
        )}
        {pipelineId && items.length === 0 && !loading && (
          <div className="p-2 text-[11px] text-ink-500">
            当前任务还没有 Agent 会话：编排推进到第一个节点后自动建立（R4 的
            `agent_sessions` 表按 `(pipeline_id, node_id, scope_key, attempt_no)` 复用）。
          </div>
        )}

        {grouped.map((group) => (
          <div key={group.stage} className="space-y-1">
            <div className="flex items-center gap-1 px-0.5 text-[10px] uppercase tracking-wide text-ink-500">
              <span>Stage {group.stage}</span>
              <span className="font-mono">{group.list.length}</span>
            </div>
            {group.list.map((session) => {
              const active = session.session_id === selectedId
              return (
                <button
                  key={session.session_id}
                  type="button"
                  onClick={() => onSelect(session.session_id)}
                  className={cx(
                    'w-full rounded-md border px-2 py-1.5 text-left transition',
                    active
                      ? 'border-sky-400/50 bg-sky-500/15 ring-1 ring-sky-400/30'
                      : 'border-line bg-panel hover:border-slate-600 hover:bg-surface',
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', STATUS_DOT[session.status] ?? 'bg-slate-500')} />
                    <span className="truncate text-[11px] font-medium text-ink-900">{session.role_id}</span>
                    <span className={cx('ml-auto shrink-0 font-mono text-[9px]', STATUS_TEXT[session.status] ?? 'text-ink-500')}>
                      {session.status}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1 font-mono text-[9px] text-ink-500">
                    {session.node_id && <span className="truncate">node {session.node_id}</span>}
                    {session.scope_key && <span className="truncate">@{session.scope_key}</span>}
                    <span>{session.mode}</span>
                    <span className="ml-auto tabular-nums">{tokensOf(session)} tok</span>
                    <span className="tabular-nums">turn {session.turn_count}</span>
                  </div>
                  {session.allowed_actions.length > 0 && (
                    <div className="mt-0.5 flex flex-wrap gap-0.5">
                      {session.allowed_actions.map((action) => (
                        <span
                          key={action}
                          className="rounded border border-line bg-surface px-1 font-mono text-[8px] text-ink-500"
                        >
                          {action}
                        </span>
                      ))}
                    </div>
                  )}
                  {session.pause_requested && (
                    <div className="mt-0.5 text-[9px] text-amber-300">暂停已请求（turn 结束才生效）</div>
                  )}
                </button>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}

export default SessionList
