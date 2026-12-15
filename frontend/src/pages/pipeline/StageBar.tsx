/**
 * 6 阶段进度条（顶部第二层）。
 *
 * 只保留：阶段名、状态图标、当前活跃角色；字号以 `text-sm` 起步，
 * 与主工作区共用一屏高度预算（顶部两层合计约 120px）。
 */
import { CheckCircle2, ChevronRight, Loader2, XCircle } from 'lucide-react'

import type { PipelineProgressView } from '../../api/types'
import { cx } from '../../lib/format'

const STAGE_STATUS_STYLE: Record<string, string> = {
  pending: 'border-line bg-surface text-ink-500',
  running: 'border-sky-500/35 bg-sky-500/15 text-sky-300',
  awaiting_review: 'border-amber-500/45 bg-amber-500/15 text-amber-300',
  paused: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
  completed: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  failed: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
  cancelled: 'border-line bg-surface text-ink-500',
}

export default function StageBar({ progress }: { progress: PipelineProgressView }) {
  return (
    <div className="card flex items-stretch gap-1.5 overflow-x-auto px-2 py-1.5">
      {progress.stages.map((stage, index) => (
        <div key={stage.stage} className="flex min-w-0 flex-1 items-center gap-1">
          <div
            className={cx(
              'min-w-0 flex-1 rounded-md border px-2.5 py-1.5 transition',
              stage.active
                ? 'border-sky-400/50 bg-sky-500/15 text-sky-100 ring-1 ring-sky-400/35'
                : (STAGE_STATUS_STYLE[stage.status] ?? STAGE_STATUS_STYLE.pending),
            )}
            title={`${stage.label} · 进入 ${stage.entered} 次${stage.active_role ? ` · 当前角色 ${stage.active_role}` : ''}`}
          >
            <div className="flex items-center gap-1.5 text-sm font-semibold">
              <span className="shrink-0 font-mono text-xs opacity-70">S{stage.stage}</span>
              <span className="truncate">{stage.label.replace(/^Stage \d+ · /, '')}</span>
              {stage.status === 'completed' && !stage.active && (
                <CheckCircle2 className="ml-auto h-3.5 w-3.5 shrink-0 text-emerald-400" />
              )}
              {stage.status === 'failed' && (
                <XCircle className="ml-auto h-3.5 w-3.5 shrink-0 text-rose-400" />
              )}
              {stage.active && <Loader2 className="ml-auto h-3.5 w-3.5 shrink-0 animate-spin text-sky-300" />}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 truncate text-xs opacity-80">
              <span className="truncate">{stage.detail}</span>
              {stage.active && stage.active_role && (
                <span className="ml-auto shrink-0 rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-xs font-medium text-sky-200">
                  ▶ {stage.active_role}
                </span>
              )}
            </div>
          </div>
          {index < progress.stages.length - 1 && (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-300" />
          )}
        </div>
      ))}
    </div>
  )
}
