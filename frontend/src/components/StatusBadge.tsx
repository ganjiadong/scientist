import { cx } from '../lib/format'

interface Tone {
  label: string
  className: string
}

const TONES: Record<string, Tone> = {
  running: { label: '运行中', className: 'border-sky-200 bg-sky-50 text-sky-700' },
  starting: { label: '启动中', className: 'border-amber-200 bg-amber-50 text-amber-700' },
  created: { label: '已创建', className: 'border-line bg-canvas text-ink-500' },
  pending: { label: '等待中', className: 'border-line bg-canvas text-ink-500' },
  succeeded: { label: '成功', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  failed: { label: '失败', className: 'border-rose-200 bg-rose-50 text-rose-700' },
  killed: { label: '已终止', className: 'border-rose-200 bg-rose-50 text-rose-700' },
  interrupted: { label: '中断', className: 'border-amber-200 bg-amber-50 text-amber-700' },
  timeout: { label: '超时', className: 'border-amber-200 bg-amber-50 text-amber-700' },
  stopped: { label: '已停止', className: 'border-line bg-canvas text-ink-500' },
  deleted: { label: '已删除', className: 'border-line bg-canvas text-ink-500' },
  draft: { label: '草稿', className: 'border-line bg-canvas text-ink-500' },
  approved: { label: '已批准', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  rejected: { label: '已否决', className: 'border-rose-200 bg-rose-50 text-rose-700' },
  archived: { label: '已归档', className: 'border-line bg-canvas text-ink-500' },
  ok: { label: '正常', className: 'border-emerald-200 bg-emerald-50 text-emerald-700' },
  degraded: { label: '降级', className: 'border-amber-200 bg-amber-50 text-amber-700' },
}

export const PROPOSAL_STATUSES = ['draft', 'approved', 'rejected', 'archived'] as const

export function StatusBadge({
  status,
  className,
  dot = true,
}: {
  status: string
  className?: string
  dot?: boolean
}) {
  const tone = TONES[status] ?? {
    label: status || '未知',
    className: 'border-line bg-canvas text-ink-500',
  }
  return (
    <span className={cx('chip', tone.className, className)} title={status}>
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
      {tone.label}
    </span>
  )
}

export default StatusBadge
