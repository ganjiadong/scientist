/**
 * 「任务目标（goal）」详情弹窗。
 *
 * 旧版常驻在主工作区上方，占用大量垂直空间；现在收进「更多操作 → 查看任务目标」，
 * 只有需要核对目标 / 验收条件 / 预算用量时才打开。
 */
import { Modal } from '../../components/Modal'
import { cx } from '../../lib/format'
import type { PipelineDetailResponse } from '../../api/types'

function goalStatusClass(status: string): string {
  if (status === 'complete') return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
  if (status === 'active') return 'border-sky-500/35 bg-sky-500/15 text-sky-300'
  return 'border-rose-500/40 bg-rose-500/15 text-rose-200'
}

export default function GoalModal({
  open,
  detail,
  onClose,
}: {
  open: boolean
  detail: PipelineDetailResponse | null
  onClose: () => void
}) {
  const goal = detail?.goal ?? detail?.state.goal ?? null
  const plan = detail?.plan ?? detail?.state.plan ?? []
  const planDone = plan.filter((item) => item.status === 'completed').length

  return (
    <Modal
      open={open}
      title="任务目标（goal）"
      description="目标状态、验收条件与预算用量；Agent 会在每个节点结束后由宿主重新判定。"
      onClose={onClose}
      width="max-w-3xl"
    >
      {!goal ? (
        <div className="py-6 text-center text-sm text-ink-500">当前任务还没有目标信息。</div>
      ) : (
        <div className="space-y-3 text-sm text-ink-100">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cx('chip font-mono', goalStatusClass(goal.status))}>{goal.status}</span>
            <span className="chip border-line bg-surface font-mono tabular-nums">
              tokens {goal.tokens_used}
              {goal.token_budget === null ? ' / ∞' : ` / ${goal.token_budget}`}
            </span>
            <span className="chip border-line bg-surface font-mono tabular-nums">
              time {goal.time_used_seconds}s
              {goal.time_budget_sec === null ? ' / ∞' : ` / ${goal.time_budget_sec}s`}
            </span>
            {plan.length > 0 && (
              <span className="chip border-sky-500/35 bg-sky-500/15 font-mono text-sky-300 tabular-nums">
                plan {planDone}/{plan.length}
              </span>
            )}
            {detail?.pending_input_count ? (
              <span className="chip border-amber-500/40 bg-amber-500/15 font-mono text-amber-200">
                steer 队列 {detail.pending_input_count}
              </span>
            ) : null}
          </div>

          <div className="rounded-md border border-line bg-surface/50 p-3 font-mono text-sm leading-relaxed text-ink-700">
            {goal.objective}
          </div>

          <div>
            <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-ink-500">
              验收条件（宿主判定）
            </div>
            <div className="flex flex-wrap gap-1.5">
              {goal.acceptance.map((criterion) => (
                <span
                  key={criterion.id}
                  className={cx(
                    'chip font-mono',
                    criterion.satisfied
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'border-line bg-surface text-ink-500',
                  )}
                  title={criterion.satisfied_by ? `证据：${criterion.satisfied_by}` : '尚未满足'}
                >
                  {criterion.satisfied ? '☑' : '☐'} {criterion.kind}
                  {typeof criterion.spec.node === 'string' ? `: ${criterion.spec.node}` : ''}
                  {typeof criterion.spec.metric === 'string'
                    ? `: ${criterion.spec.metric} >= ${String(criterion.spec.min ?? '?')}`
                    : ''}
                </span>
              ))}
            </div>
          </div>

          {plan.length > 0 && (
            <div>
              <div className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-ink-500">
                Plan 进度
              </div>
              <div className="flex flex-wrap gap-1.5">
                {plan.map((item, index) => (
                  <span
                    key={`${item.step}_${index}`}
                    className={cx(
                      'chip font-mono',
                      item.status === 'completed'
                        ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                        : item.status === 'in_progress'
                          ? 'border-sky-500/35 bg-sky-500/15 text-sky-300'
                          : 'border-line bg-surface text-ink-500',
                    )}
                  >
                    {item.status === 'completed' ? '☑' : item.status === 'in_progress' ? '◐' : '☐'}{' '}
                    {item.step}
                  </span>
                ))}
              </div>
            </div>
          )}

          {detail?.runtime_profile && (
            <div className="text-xs text-ink-500">
              运行档位：approval={detail.runtime_profile.approval_policy} · sandbox=
              {detail.runtime_profile.sandbox_mode}
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}
