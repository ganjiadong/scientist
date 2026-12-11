/**
 * R7（§3.9）· R4 节点 / 作用域看板（stage × idea 状态格 + attempt 列表）
 *
 * 从 `PipelinePage.tsx` 原样搬出（只搬不改）；attempt 表拆到 `AttemptTable.tsx`。
 */
import type { PipelineDetailResponse } from '../../api/types'
import { cx } from '../../lib/format'
import AttemptTable from './AttemptTable'

export default function WorkflowBoard({ detail }: { detail: PipelineDetailResponse }) {
  const scopes = detail.state.idea_scopes ?? []
  const nodeStatus = detail.state.node_status ?? {}
  const attempts = detail.attempts ?? []
  const frontier = Object.entries(nodeStatus)
    .filter(([, status]) => status === 'pending' || status === 'running')
    .map(([key]) => key)
  const statusTone = (status: string): string => {
    if (status === 'completed') return 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
    if (status === 'running') return 'border-sky-400/40 bg-sky-500/15 text-sky-200'
    if (status === 'pending') return 'border-amber-500/35 bg-amber-500/15 text-amber-200'
    if (status === 'eliminated') return 'border-rose-500/35 bg-rose-500/15 text-rose-300'
    return 'border-line bg-surface text-ink-700'
  }
  if (scopes.length === 0 && attempts.length === 0) return null
  return (
    <div className="card space-y-2 p-2">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-700">
        <span className="font-semibold text-ink-100">R4 · 节点 / 作用域</span>
        <span className="chip border-line bg-surface font-mono">
          workflow {detail.workflow_version === 1 ? 'v1（旧流程·只读推进）' : 'v2（声明式）'}
        </span>
        {frontier.length > 0 && (
          <span className="chip border-amber-500/35 bg-amber-500/15 font-mono text-amber-200">
            ready: {frontier.slice(0, 4).join(' · ')}
          </span>
        )}
        {detail.state.current_scope_key && detail.state.current_scope_key !== '__run__' && (
          <span className="chip border-violet-500/35 bg-violet-500/15 text-violet-300">
            当前作用域 {detail.state.current_scope_key}
          </span>
        )}
        {detail.state.low_score && (
          <span className="chip border-rose-500/35 bg-rose-500/15 text-rose-300">low_score</span>
        )}
      </div>
      {scopes.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {scopes.map((scope) => {
            const loops = Object.entries(scope.loops ?? {}).filter(([key]) => key.includes('::'))
            const nodes = Object.entries(nodeStatus)
              .filter(([key]) => key.endsWith(`::${scope.idea_id}`))
              .map(([key, status]) => ({ node: key.split('::')[0], status }))
            return (
              <div
                key={scope.idea_id}
                className={cx('min-w-[190px] rounded-md border px-2 py-1.5', statusTone(scope.status))}
                title={scope.eliminate_reason ?? scope.title}
              >
                <div className="flex items-center gap-1 text-[11px] font-semibold">
                  <span className="truncate font-mono">{scope.idea_id}</span>
                  <span className="ml-auto shrink-0 text-[10px] opacity-80">{scope.status}</span>
                </div>
                <div className="mt-0.5 truncate text-[10px] opacity-80">{scope.title}</div>
                {nodes.length > 0 && (
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {nodes.slice(0, 6).map((item) => (
                      <span
                        key={`${scope.idea_id}-${item.node}`}
                        className={cx('rounded border px-1 font-mono text-[9px]', statusTone(item.status))}
                      >
                        {item.node}·{item.status}
                      </span>
                    ))}
                  </div>
                )}
                {loops.length > 0 && (
                  <div className="mt-0.5 truncate font-mono text-[9px] opacity-70">
                    {loops.map(([key, value]) => `${key.split('::')[0]}=${value}`).join(' ')}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      <AttemptTable attempts={attempts} statusTone={statusTone} />
    </div>
  )
}
