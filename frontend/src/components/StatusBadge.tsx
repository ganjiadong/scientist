import { cx } from '../lib/format'

interface Tone {
  label: string
  className: string
}

const TONES: Record<string, Tone> = {
  running: {
    label: '运行中',
    className: 'border-sky-500/35 bg-sky-500/15 text-sky-300',
  },
  awaiting_review: {
    label: '待审阅对话',
    className: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
  },
  paused: {
    label: '已暂停',
    className: 'border-amber-500/35 bg-amber-500/10 text-amber-300',
  },
  starting: {
    label: '启动中',
    className: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
  },
  created: {
    label: '已创建',
    className: 'border-line bg-surface text-ink-500',
  },
  pending: {
    label: '等待中',
    className: 'border-line bg-surface text-ink-500',
  },
  succeeded: {
    label: '成功',
    className: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  },
  completed: {
    label: '已完成',
    className: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  },
  failed: {
    label: '失败',
    className: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
  },
  cancelled: {
    label: '已取消',
    className: 'border-line bg-surface text-ink-500',
  },
  no_improvement: {
    label: '无显著提升',
    className: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
  },
  killed: {
    label: '已终止',
    className: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
  },
  interrupted: {
    label: '中断',
    className: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
  },
  timeout: {
    label: '超时',
    className: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
  },
  stopped: {
    label: '已停止',
    className: 'border-line bg-surface text-ink-500',
  },
  deleted: {
    label: '已删除',
    className: 'border-line bg-surface text-ink-500',
  },
  draft: {
    label: '草稿',
    className: 'border-line bg-surface text-ink-500',
  },
  approved: {
    label: '已批准',
    className: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  },
  rejected: {
    label: '已否决',
    className: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
  },
  archived: {
    label: '已归档',
    className: 'border-line bg-surface text-ink-500',
  },
  ok: {
    label: '正常',
    className: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  },
  degraded: {
    label: '降级',
    className: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
  },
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
    className: 'border-line bg-surface text-ink-500',
  }
  return (
    <span className={cx('chip', tone.className, className)} title={status}>
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
      {tone.label}
    </span>
  )
}

export default StatusBadge
