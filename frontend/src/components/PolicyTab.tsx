/**
 * R6b · 「策略」页签（只读）：按 run 列出 `policy_decisions`（规格 §3.8 的 UI 部分）。
 *
 * 只增不改既有布局：一个独立的只读表格 + 按 decision 过滤，`forbidden`/`denied` 行高亮。
 * 待审批横幅不做（默认 yolo 档不产生审批；需要时看 `/approvals` 接口）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react'

import { fetchPolicyDecisions } from '../api'
import { errorText } from '../api/client'
import type { PolicyDecisionValue, PolicyDecisionView } from '../api/types'

const FILTERS: Array<{ key: 'all' | PolicyDecisionValue; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'forbidden', label: 'forbidden' },
  { key: 'denied', label: 'denied' },
  { key: 'prompt', label: 'prompt' },
  { key: 'approved', label: 'approved' },
  { key: 'allow', label: 'allow' },
]

function decisionClass(decision: PolicyDecisionValue): string {
  if (decision === 'forbidden' || decision === 'denied') {
    return 'bg-rose-500/10 text-rose-300'
  }
  if (decision === 'prompt') return 'bg-amber-500/10 text-amber-300'
  if (decision === 'approved') return 'bg-sky-500/10 text-sky-300'
  return 'text-ink-700'
}

function decisionChip(decision: PolicyDecisionValue): string {
  if (decision === 'forbidden' || decision === 'denied') {
    return 'border-rose-500/35 bg-rose-500/15 text-rose-300'
  }
  if (decision === 'prompt') return 'border-amber-500/35 bg-amber-500/15 text-amber-300'
  if (decision === 'approved') return 'border-sky-500/35 bg-sky-500/15 text-sky-300'
  return 'border-line bg-surface text-ink-700'
}

function timeOf(iso: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleTimeString('zh-CN', { hour12: false })
}

export default function PolicyTab({ runId }: { runId: string }) {
  const [items, setItems] = useState<PolicyDecisionView[]>([])
  const [filter, setFilter] = useState<'all' | PolicyDecisionValue>('all')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const response = await fetchPolicyDecisions(runId, 200)
      setItems(response.items)
      setError(null)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [runId])

  useEffect(() => {
    void load()
  }, [load])

  const rows = useMemo(
    () => (filter === 'all' ? items : items.filter((item) => item.decision === filter)),
    [filter, items],
  )
  const blocked = items.filter((item) => item.decision === 'forbidden' || item.decision === 'denied').length

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-panel px-2 py-1.5">
        {FILTERS.map((option) => (
          <button
            key={option.key}
            type="button"
            onClick={() => setFilter(option.key)}
            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
              filter === option.key ? decisionChip(option.key === 'all' ? 'allow' : option.key) : 'border-line text-ink-500'
            }`}
          >
            {option.label}
          </button>
        ))}
        <span className="ml-auto flex items-center gap-1 font-mono text-[10px] text-ink-500 tabular-nums">
          {blocked > 0 ? <ShieldAlert className="h-3 w-3 text-rose-300" /> : <ShieldCheck className="h-3 w-3 text-emerald-300" />}
          {rows.length} / {items.length} 条 · 被拒 {blocked}
        </span>
        <button type="button" className="btn btn-ghost h-6 px-1.5 text-[10px]" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      {error && (
        <div className="rounded border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[11px] text-rose-300">
          加载策略决策失败：{error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-line bg-panel">
        <table className="w-full text-left text-[11px]">
          <thead className="sticky top-0 bg-surface text-[10px] uppercase tracking-wide text-ink-500">
            <tr>
              <th className="px-2 py-1.5 font-medium">时间</th>
              <th className="px-2 py-1.5 font-medium">类型</th>
              <th className="px-2 py-1.5 font-medium">主体</th>
              <th className="px-2 py-1.5 font-medium">决策</th>
              <th className="px-2 py-1.5 font-medium">命中规则</th>
              <th className="px-2 py-1.5 font-medium">理由</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td className="px-2 py-3 text-ink-500" colSpan={6}>
                  {loading ? '加载中…' : '本 run 还没有策略决策记录（默认 yolo 档下，被拒会直接回灌模型并记账）'}
                </td>
              </tr>
            )}
            {rows.map((item) => (
              <tr key={item.decision_id} className={`border-t border-line/60 ${decisionClass(item.decision)}`}>
                <td className="whitespace-nowrap px-2 py-1 font-mono text-[10px] text-ink-500 tabular-nums">
                  {timeOf(item.created_at)}
                </td>
                <td className="whitespace-nowrap px-2 py-1 font-mono text-[10px]">{item.kind}</td>
                <td className="max-w-[22rem] truncate px-2 py-1 font-mono text-[10px]" title={item.subject}>
                  {item.subject}
                </td>
                <td className="whitespace-nowrap px-2 py-1">
                  <span className={`chip border font-mono text-[10px] ${decisionChip(item.decision)}`}>{item.decision}</span>
                </td>
                <td className="whitespace-nowrap px-2 py-1 font-mono text-[10px] text-ink-500">
                  {item.matched_rule ?? '—'}
                </td>
                <td className="px-2 py-1 text-[10px] leading-snug text-ink-700">
                  {item.justification ?? '—'}
                  {item.decided_by !== 'policy' && (
                    <span className="ml-1 text-ink-500">（{item.decided_by}{item.scope ? ` · ${item.scope}` : ''}）</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
