/**
 * 「待处理事项（Action Needed）」人工介入横幅。
 *
 * 只在需要人决策时出现：等待放行 / 失败或阻塞 / 已暂停；右侧始终提示未处理审批数。
 * 所有按钮都只调用父组件回调，不在组件内直接发请求，保证与既有控制的语义一致。
 */
import { AlertTriangle, ArrowRight, Check, Gauge, MessageSquare, Pause, Play, RotateCcw, ShieldAlert } from 'lucide-react'

import type { AgentRoleListResponse, PipelineDetailResponse } from '../../api/types'
import { cx } from '../../lib/format'

export interface ActionNeededBannerProps {
  detail: PipelineDetailResponse
  roles: AgentRoleListResponse | null
  busy: boolean
  /** 未处理的人工审批条数（来自 `/approvals`） */
  approvalsPending: number
  onAdvance: () => void
  onRetry: () => void
  onResume: () => void
  onStep: () => void
  /** 切到对话页签并聚焦输入框（补充指令续跑） */
  onChat: () => void
  /** 打开运行时覆盖弹窗（Runner / 模型热切换） */
  onSwitchRunner: () => void
  onOpenPolicy: () => void
}

type BannerMode = 'awaiting_review' | 'failed' | 'blocked' | 'paused'

function bannerModeOf(detail: PipelineDetailResponse): BannerMode | null {
  if (detail.status === 'awaiting_review') return 'awaiting_review'
  if (detail.status === 'failed') return 'failed'
  if (detail.status === 'blocked') return 'blocked'
  if (detail.status === 'paused') return 'paused'
  return null
}

const MODE_STYLE: Record<BannerMode, { wrap: string; title: string; icon: string }> = {
  awaiting_review: {
    wrap: 'border-amber-500/50 bg-amber-500/12',
    title: 'text-amber-100',
    icon: 'text-amber-400',
  },
  failed: {
    wrap: 'border-rose-500/50 bg-rose-500/15',
    title: 'text-rose-100',
    icon: 'text-rose-400',
  },
  blocked: {
    wrap: 'border-rose-500/50 bg-rose-500/15',
    title: 'text-rose-100',
    icon: 'text-rose-400',
  },
  paused: {
    wrap: 'border-amber-500/45 bg-amber-500/10',
    title: 'text-amber-100',
    icon: 'text-amber-400',
  },
}

const MODE_TITLE: Record<BannerMode, string> = {
  awaiting_review: '等待人工审阅：确认成果后放行下一 Agent',
  failed: '步骤执行失败：需要人工介入',
  blocked: '目标阻塞：需要人工决策后继续',
  paused: '流水线已暂停',
}

/** 精简错误摘要（单行，避免横幅撑满屏幕） */
function summarizeError(message: string | null | undefined, maxChars = 220): string {
  const text = String(message ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

export default function ActionNeededBanner({
  detail,
  roles,
  busy,
  approvalsPending,
  onAdvance,
  onRetry,
  onResume,
  onStep,
  onChat,
  onSwitchRunner,
  onOpenPolicy,
}: ActionNeededBannerProps) {
  const mode = bannerModeOf(detail)

  // 没有流程态告警、但仍有未处理审批：running 时最容易漏看，这里单独给一条醒目的横幅
  if (!mode) {
    if (approvalsPending <= 0) return null
    return (
      <div className="rounded-md border border-rose-500/50 bg-rose-500/15 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <ShieldAlert className="h-4 w-4 shrink-0 text-rose-400" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-rose-100">
              <span>待处理审批：{approvalsPending} 条</span>
              <span className="chip border-rose-400/40 bg-rose-500/20 font-mono text-[10px] text-rose-100">
                {detail.status} · S{detail.current_stage}
                {detail.current_role ? ` · ${detail.current_role}` : ''}
              </span>
            </div>
            <div className="text-[11px] leading-relaxed text-rose-200/90">
              策略闸门拦下了高风险工具调用，需要人工放行；未处理前该步骤会一直等待。
            </div>
          </div>
          <button
            type="button"
            className="btn border-rose-400/50 bg-rose-500 font-semibold text-slate-950 hover:bg-rose-400 !py-1"
            onClick={onOpenPolicy}
          >
            <ShieldAlert className="h-3 w-3" /> 前往策略与审批
          </button>
        </div>
      </div>
    )
  }

  const style = MODE_STYLE[mode]
  const awaitingStep = detail.awaiting_step_id
    ? detail.steps.find((step) => step.step_id === detail.awaiting_step_id) ?? null
    : null
  const awaitingRoleLabel =
    awaitingStep?.role_display_name ??
    roles?.items.find((role) => role.role_id === detail.current_role)?.display_name ??
    detail.current_role ??
    '当前步骤'
  const failedRoleLabel =
    roles?.items.find((role) => role.role_id === detail.failed_role_id)?.display_name ??
    detail.failed_role_id ??
    '未知角色'
  const errorSummary = summarizeError(detail.error_message)

  return (
    <div className={cx('rounded-md border px-3 py-2', style.wrap)}>
      <div className="flex flex-wrap items-start gap-2.5">
        {mode === 'paused' ? (
          <Pause className={cx('mt-0.5 h-4 w-4 shrink-0', style.icon)} />
        ) : mode === 'awaiting_review' ? (
          <Gauge className={cx('mt-0.5 h-4 w-4 shrink-0', style.icon)} />
        ) : (
          <AlertTriangle className={cx('mt-0.5 h-4 w-4 shrink-0', style.icon)} />
        )}

        <div className="min-w-0 flex-1 space-y-1">
          <div className={cx('flex flex-wrap items-center gap-2 text-xs font-semibold', style.title)}>
            <span>{MODE_TITLE[mode]}</span>
            {mode === 'awaiting_review' && (
              <span className="chip border-amber-400/40 bg-amber-500/20 font-mono text-[10px] text-amber-100">
                {awaitingStep?.role_id ?? detail.current_role ?? '—'} · S{awaitingStep?.stage ?? detail.current_stage}
              </span>
            )}
            {(mode === 'failed' || mode === 'blocked' || (mode === 'paused' && detail.error_message)) && (
              <span className="chip border-rose-400/40 bg-rose-500/20 font-mono text-[10px] text-rose-100">
                失败角色：{failedRoleLabel}
              </span>
            )}
          </div>

          {mode === 'awaiting_review' ? (
            <div className="text-[11px] leading-relaxed text-amber-200/90">
              「{awaitingRoleLabel}」已完成本步产出并停靠等待审阅。放行即进入下一 Agent；也可以先在对话页补充指令让它继续迭代。
            </div>
          ) : errorSummary ? (
            <div className="break-words font-mono text-[11px] leading-relaxed text-ink-700" title={detail.error_message ?? ''}>
              {errorSummary}
            </div>
          ) : (
            <div className="text-[11px] leading-relaxed text-ink-700">
              流水线已暂停且没有错误信息：可继续自动运行，或用「单步」逐步确认每个节点的产出。
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {mode === 'awaiting_review' && (
            <>
              <button
                type="button"
                className="btn border-emerald-400/40 bg-emerald-500 font-semibold text-slate-950 hover:bg-emerald-400 !py-1"
                disabled={busy}
                onClick={onAdvance}
              >
                <Check className="h-3 w-3" /> 放行进入下一步
              </button>
              <button type="button" className="btn !py-1" disabled={busy} onClick={onChat}>
                <MessageSquare className="h-3 w-3" /> 补充指令续跑
              </button>
            </>
          )}

          {(mode === 'failed' || mode === 'blocked' || (mode === 'paused' && Boolean(detail.error_message))) && (
            <>
              <button
                type="button"
                className="btn border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400 !py-1"
                disabled={busy}
                onClick={onRetry}
              >
                <RotateCcw className="h-3 w-3" /> 原配置重试
              </button>
              <button type="button" className="btn !py-1" disabled={busy} onClick={onSwitchRunner}>
                <Play className="h-3 w-3" /> 切换 Runner / 模型后重试
              </button>
            </>
          )}

          {mode === 'paused' && (
            <>
              <button
                type="button"
                className="btn border-emerald-400/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25 !py-1"
                disabled={busy}
                onClick={onResume}
              >
                <Play className="h-3 w-3" /> 继续自动运行
              </button>
              <button type="button" className="btn !py-1" disabled={busy} onClick={onStep}>
                <ArrowRight className="h-3 w-3" /> 单步推进
              </button>
            </>
          )}

          {approvalsPending > 0 && (
            <button
              type="button"
              className="chip border-rose-500/50 bg-rose-500/25 font-mono text-[10px] text-rose-100 hover:bg-rose-500/35"
              onClick={onOpenPolicy}
              title="存在未处理的人工审批请求，点击查看策略与审批"
            >
              <ShieldAlert className="h-3 w-3" />
              待审批 {approvalsPending}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
