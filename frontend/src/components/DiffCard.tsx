import { useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, FileDiff, GitCommitHorizontal, RotateCcw } from 'lucide-react'

import { classifyDiffLine, cx, shortSha } from '../lib/format'

export interface DiffCardProps {
  path: string
  diff: string
  commitSha?: string | null
  createdAt?: string
  truncated?: boolean
  defaultOpen?: boolean
  busy?: boolean
  onRollback?: (commitSha: string) => void
}

const LINE_STYLE: Record<string, string> = {
  add: 'bg-emerald-500/15 text-emerald-300',
  del: 'bg-rose-500/15 text-rose-300',
  hunk: 'bg-sky-500/15 text-sky-300',
  meta: 'text-ink-500',
  context: 'text-ink-700',
}

/** 可折叠的红绿 Diff 卡片：文件变更事件与保存结果共用。 */
export function DiffCard({
  path,
  diff,
  commitSha,
  createdAt,
  truncated,
  defaultOpen = false,
  busy = false,
  onRollback,
}: DiffCardProps) {
  const [open, setOpen] = useState(defaultOpen)
  const lines = useMemo(() => (diff ? diff.split('\n') : []), [diff])
  const stats = useMemo(() => {
    let added = 0
    let removed = 0
    lines.forEach((line) => {
      const kind = classifyDiffLine(line)
      if (kind === 'add') added += 1
      if (kind === 'del') removed += 1
    })
    return { added, removed }
  }, [lines])

  return (
    <div className="overflow-hidden rounded-md border border-line bg-panel">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left transition hover:bg-surface"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-500" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-500" />
        )}
        <FileDiff className="h-3.5 w-3.5 shrink-0 text-ink-500" />
        <span className="truncate font-mono text-[11px] text-ink-900" title={path}>
          {path}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
          <span className="text-emerald-400">+{stats.added}</span>
          <span className="text-rose-400">-{stats.removed}</span>
          {commitSha && (
            <span className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-500">
              <GitCommitHorizontal className="h-3 w-3" />
              {shortSha(commitSha)}
            </span>
          )}
        </span>
      </button>

      {open && (
        <div className="border-t border-line">
          <div className="max-h-72 overflow-auto bg-console-bg font-mono text-[11px] leading-[1.5]">
            {lines.length === 0 && <div className="px-3 py-2 text-ink-500">（无差异内容）</div>}
            {lines.map((line, index) => (
              <div
                key={`${index}-${line.slice(0, 12)}`}
                className={cx('whitespace-pre-wrap break-all px-2', LINE_STYLE[classifyDiffLine(line)])}
              >
                {line || ' '}
              </div>
            ))}
          </div>
          {(truncated || createdAt || onRollback) && (
            <div className="flex flex-wrap items-center gap-2 border-t border-line px-2.5 py-1.5 text-[11px] text-ink-500">
              {createdAt && <span>快照时间 {createdAt}</span>}
              {truncated && <span className="text-amber-400">diff 已截断（超过 64KB）</span>}
              {onRollback && commitSha && (
                <button
                  type="button"
                  className="btn ml-auto !py-1"
                  disabled={busy}
                  onClick={() => onRollback(commitSha)}
                >
                  <RotateCcw className="h-3 w-3" />
                  回滚到此快照
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export default DiffCard
