import { cx } from '../../lib/format'
import { runnerBadgeText, runnerShortLabel } from '../runnerMeta'

export interface RunnerBadgeProps {
  /** `runner_kind`（后端 `SessionView.runner_kind`，缺省 = builtin） */
  kind?: string | null
  /** `execution_target`（`host_workspace` / `in_container`） */
  target?: string | null
  /** 只显示引擎名（列表里用，省横向空间） */
  compact?: boolean
  className?: string
}

/**
 * 会话的 Runner 徽标：外部 CLI 高亮，`builtin` 用中性灰（"没换引擎"不该抢眼）。
 * 悬停显示完整文案（引擎 + 执行位置），列表/详情共用一份视觉语言。
 */
export function RunnerBadge({ kind, target, compact = false, className }: RunnerBadgeProps) {
  const key = String(kind ?? '').trim() || 'builtin'
  const external = key !== 'builtin'
  const text = compact ? runnerShortLabel(key) : runnerBadgeText(key, target)
  return (
    <span
      title={`执行引擎：${runnerBadgeText(key, target)}（builtin = 平台内置循环）`}
      className={cx(
        'shrink-0 rounded border px-1 font-mono text-[9px] leading-4',
        external
          ? 'border-sky-500/40 bg-sky-500/10 text-sky-300'
          : 'border-line bg-surface text-ink-500',
        className,
      )}
    >
      {text}
    </span>
  )
}

export default RunnerBadge
