/**
 * Phase 3 · 结构化 CLI 块级流（`<CliStreamTimeline />`）
 *
 * 视觉/信息层次对齐 Codex CLI / Claude Code：
 * - 顶部**吸附 Plan 进度条**（`cli.plan.updated`）；
 * - **Thinking 折叠块**（`cli.thinking.delta`，跑动时单行呼吸）；
 * - **Shell 执行卡片**（深色终端风、`$ <command>`、退出码徽标、实时流式输出、长输出折叠 + 复制）；
 * - **内联 File Diff**（复用 `DiffCard`，带 `create/modify/delete` 徽标）；
 * - **内联审批栏**（`cli.approval.requested` → `[Y] 允许一次 / [A] 本会话放行 / [N] 拒绝`）；
 * - **Assistant 回复块**（流式）；
 * - **Runner 切换分割线**（`runner_switched`）。
 *
 * 高频 chunk 的处理：归约在 `ucipReducer` 里合并到同一块，这里只为「正在流式的块」保持展开，
 * 避免整棵树重渲（`memo` + 稳定 key）。
 */
import { memo, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleSlash,
  ClipboardCopy,
  Loader2,
  ShieldQuestion,
  TerminalSquare,
} from 'lucide-react'

import { DiffCard } from '../DiffCard'
import { copyToClipboard } from '../../lib/clipboard'
import { cx, formatTime } from '../../lib/format'
import {
  planProgress,
  type CliApprovalBlock,
  type CliAssistantBlock,
  type CliBlock,
  type CliBlockedBlock,
  type CliDiffBlock,
  type CliDividerBlock,
  type CliExecBlock,
  type CliHistoryBlock,
  type CliThinkingBlock,
  type UcipPlanItemLike,
} from './ucipReducer'

export interface CliStreamTimelineProps {
  blocks: CliBlock[]
  plan: readonly UcipPlanItemLike[]
  /** 审批动作（`decision` = allow_once / allow_session / deny） */
  onApprovalDecision?: (
    block: CliApprovalBlock,
    decision: 'allow_once' | 'allow_session' | 'deny',
    feedback?: string,
  ) => void
  /** 是否还有 in-flight turn（决定是否显示「等待中」尾巴） */
  running?: boolean
  /** `cli.blocked` 卡片上的两个快捷入口（不传就只显示文字提示） */
  onComposerFocus?: () => void
  onOpenTui?: () => void
  emptyHint?: string
}

/** 长输出折叠阈值（超过就默认收起，保留尾部 40 行） */
const OUTPUT_COLLAPSE_CHARS = 4000

function PlanBar({ plan }: { plan: readonly UcipPlanItemLike[] }) {
  const progress = planProgress(plan)
  if (progress.total === 0) return null
  const current = plan.find((item) => item.status === 'in_progress')
  return (
    <div className="sticky top-0 z-10 border-b border-line bg-panel/95 px-2.5 py-1.5 backdrop-blur">
      <div className="flex items-center gap-2 text-[11px] text-ink-700">
        <span className="font-mono tabular-nums text-ink-500">
          plan {progress.done}/{progress.total}
        </span>
        <div className="h-1 flex-1 overflow-hidden rounded-full bg-surface">
          <div
            className="h-full rounded-full bg-sky-500 transition-all"
            style={{ width: `${progress.percent}%` }}
          />
        </div>
        <span className="font-mono text-[10px] text-ink-500">{progress.percent}%</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px]">
        {plan.slice(0, 8).map((item) => (
          <span
            key={item.id}
            className={cx(
              'inline-flex items-center gap-1',
              item.status === 'completed'
                ? 'text-emerald-300 line-through decoration-emerald-500/40'
                : item.status === 'in_progress'
                  ? 'text-sky-300'
                  : 'text-ink-500',
            )}
          >
            {item.status === 'completed' ? (
              <CircleCheck className="h-3 w-3" />
            ) : item.status === 'in_progress' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <CircleDashed className="h-3 w-3" />
            )}
            <span className="max-w-[16rem] truncate">{item.text}</span>
          </span>
        ))}
        {plan.length > 8 ? <span className="text-ink-300">+{plan.length - 8}</span> : null}
        {current ? <span className="ml-auto text-ink-300">进行中：{current.text}</span> : null}
      </div>
    </div>
  )
}

function ThinkingBlock({ block }: { block: CliThinkingBlock }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-md border border-line/70 bg-surface/40">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11px] text-ink-500 transition hover:text-ink-700"
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        {block.streaming ? (
          <span className="flex items-center gap-1 text-sky-300">
            <Loader2 className="h-3 w-3 animate-spin" />
            思考中
            {block.elapsedMs !== undefined ? ` · ${(block.elapsedMs / 1000).toFixed(1)}s` : ''}
          </span>
        ) : (
          <span>已思考</span>
        )}
        {!open && block.text ? (
          <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-ink-300">
            {block.text.slice(0, 160)}
          </span>
        ) : null}
      </button>
      {open ? (
        <pre className="max-h-64 overflow-auto border-t border-line/60 px-2 py-1.5 font-mono text-[10px] leading-[1.5] whitespace-pre-wrap break-words text-ink-500">
          {block.text}
        </pre>
      ) : null}
    </div>
  )
}

function statusBadge(block: CliExecBlock) {
  if (block.ok === null) {
    return (
      <span className="inline-flex items-center gap-1 rounded border border-amber-500/35 bg-amber-500/15 px-1 text-[10px] text-amber-300">
        <Loader2 className="h-3 w-3 animate-spin" />
        运行中
      </span>
    )
  }
  if (block.ok) {
    return (
      <span className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-1 font-mono text-[10px] text-emerald-300">
        exit {block.exitCode ?? 0}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-1 font-mono text-[10px] text-rose-300">
      exit {block.exitCode ?? 'null'}
    </span>
  )
}

function ExecBlock({ block }: { block: CliExecBlock }) {
  const [expanded, setExpanded] = useState(false)
  const copyRef = useRef<HTMLButtonElement | null>(null)
  const output = block.stdout + (block.stderr ? `\n${block.stderr}` : '')
  const long = output.length > OUTPUT_COLLAPSE_CHARS
  const shown = long && !expanded ? `…(已折叠 ${output.length - OUTPUT_COLLAPSE_CHARS} 字符)\n${output.slice(-OUTPUT_COLLAPSE_CHARS)}` : output

  const copy = async () => {
    const ok = await copyToClipboard(output)
    if (!copyRef.current) return
    copyRef.current.dataset.copied = ok ? '1' : '0'
  }

  return (
    <div className="overflow-hidden rounded-md border border-line bg-console-bg">
      <div className="flex items-center gap-2 border-b border-line/70 px-2 py-1">
        <TerminalSquare className="h-3.5 w-3.5 shrink-0 text-ink-500" />
        <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-900" title={block.command}>
          <span className="mr-1 text-emerald-400">$</span>
          {block.command || '(command)'}
        </code>
        {block.durationMs !== null ? (
          <span className="shrink-0 font-mono text-[10px] text-ink-300">{Math.round(block.durationMs)}ms</span>
        ) : null}
        {statusBadge(block)}
        {output ? (
          <button ref={copyRef} type="button" className="btn btn-ghost !px-1 !py-0.5 !text-[10px]" onClick={() => void copy()} title="复制完整输出">
            <ClipboardCopy className="h-3 w-3" />
          </button>
        ) : null}
      </div>
      {output ? (
        <pre className="max-h-72 overflow-auto px-2 py-1.5 font-mono text-[11px] leading-[1.45] whitespace-pre-wrap break-all text-ink-700">
          {shown}
        </pre>
      ) : (
        <div className="px-2 py-1 font-mono text-[10px] text-ink-300">（暂无输出）</div>
      )}
      {long ? (
        <button
          type="button"
          className="w-full border-t border-line/60 py-0.5 text-[10px] text-ink-500 hover:text-ink-700"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起输出' : '展开完整输出'}
        </button>
      ) : null}
    </div>
  )
}

function DiffBlockView({ block }: { block: CliDiffBlock }) {
  const badge =
    block.action === 'create'
      ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
      : block.action === 'delete'
        ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
        : 'border-sky-500/35 bg-sky-500/15 text-sky-300'
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <span className={cx('chip !px-1 !py-0 text-[10px]', badge)}>{block.action}</span>
        <span className="font-mono text-[10px] text-ink-500">inline diff</span>
      </div>
      <DiffCard path={block.path} diff={block.diff ?? ''} defaultOpen />
    </div>
  )
}

function ApprovalBar({
  block,
  onDecision,
}: {
  block: CliApprovalBlock
  onDecision?: CliStreamTimelineProps['onApprovalDecision']
}) {
  const [feedback, setFeedback] = useState('')
  const [showFeedback, setShowFeedback] = useState(false)
  const decided = block.decision
  return (
    <div
      className={cx(
        'rounded-md border px-2 py-1.5',
        decided
          ? 'border-line/70 bg-surface/40'
          : 'border-amber-500/40 bg-amber-500/10',
      )}
    >
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <ShieldQuestion className={cx('h-3.5 w-3.5', decided ? 'text-ink-500' : 'text-amber-400')} />
        <span className={cx('font-medium', decided ? 'text-ink-500' : 'text-amber-200')}>
          {block.summary}
        </span>
        <span className="chip !px-1 !py-0 border-line bg-surface font-mono text-[10px] text-ink-500">
          {block.approvalKind}
        </span>
        {decided ? (
          <span className="ml-auto font-mono text-[10px] text-ink-500">
            {decided === 'deny' ? '已拒绝' : decided === 'allow_session' ? '本会话已放行' : '已允许一次'}
            {block.feedback ? ` · ${block.feedback}` : ''}
          </span>
        ) : (
          <span className="ml-auto flex items-center gap-1">
            <button type="button" className="btn btn-primary !py-0.5 !text-[10px]" onClick={() => onDecision?.(block, 'allow_once')}>
              [Y] 允许一次
            </button>
            <button type="button" className="btn !py-0.5 !text-[10px]" onClick={() => onDecision?.(block, 'allow_session')}>
              [A] 本会话放行
            </button>
            <button
              type="button"
              className="btn btn-danger !py-0.5 !text-[10px]"
              onClick={() => (showFeedback ? onDecision?.(block, 'deny', feedback) : setShowFeedback(true))}
            >
              [N] 拒绝{showFeedback ? '并提交' : '…'}
            </button>
          </span>
        )}
      </div>
      {block.detail ? (
        <pre className="mt-1 max-h-32 overflow-auto rounded bg-console-bg px-2 py-1 font-mono text-[10px] whitespace-pre-wrap break-all text-ink-500">
          {block.detail}
        </pre>
      ) : null}
      {showFeedback && !decided ? (
        <input
          className="input mt-1 !py-1 font-mono !text-[11px]"
          placeholder="给 CLI 的拒绝理由（可选）"
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') onDecision?.(block, 'deny', feedback)
          }}
        />
      ) : null}
    </div>
  )
}

/** Phase 6 · `cli.blocked`：CLI 显式上报阻塞 → 琥珀色告警卡片 + 两个排障入口 */
function BlockedBlockView({
  block,
  onComposerFocus,
  onOpenTui,
}: {
  block: CliBlockedBlock
  onComposerFocus?: () => void
  onOpenTui?: () => void
}) {
  return (
    <div className="rounded-md border border-amber-500/50 bg-amber-500/10 px-2 py-1.5">
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
        <span className="font-medium text-amber-200">CLI 报告阻塞 · 需要人工介入</span>
        {block.category ? (
          <span className="chip !px-1 !py-0 border-amber-500/40 bg-amber-500/15 font-mono text-[10px] text-amber-200">
            {block.category}
          </span>
        ) : null}
        {block.stage !== null ? (
          <span className="chip !px-1 !py-0 border-line bg-surface font-mono text-[10px] text-ink-500">
            S{block.stage}
            {block.roleId ? ` · ${block.roleId}` : ''}
          </span>
        ) : null}
        <span className="ml-auto font-mono text-[10px] text-ink-300">{formatTime(block.at)}</span>
      </div>
      <div className="mt-1 whitespace-pre-wrap break-words font-sans text-[11.5px] leading-[1.5] text-amber-100">
        {block.reason}
      </div>
      {block.suggestedAction ? (
        <div className="mt-1 rounded bg-amber-950/30 px-2 py-1 text-[11px] leading-[1.45] text-amber-200/90">
          <span className="font-mono text-[10px] text-amber-300/80">建议：</span>
          {block.suggestedAction}
        </div>
      ) : null}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <button
          type="button"
          className="btn !py-0.5 !text-[10px]"
          onClick={onComposerFocus}
          disabled={!onComposerFocus}
          title="把焦点放到下面的输入框，补充信息后让 CLI 接着跑"
        >
          在下方补充指令
        </button>
        <button
          type="button"
          className="btn !py-0.5 !text-[10px]"
          onClick={onOpenTui}
          disabled={!onOpenTui}
          title="切到原生终端 TUI 直接接管这个会话排障"
        >
          切到原生终端排障
        </button>
      </div>
    </div>
  )
}

function HistoryBlockView({ block }: { block: CliHistoryBlock }) {
  const isUser = block.role === 'user'
  return (
    <div
      className={cx(
        'rounded-md border px-2 py-1.5',
        isUser ? 'border-sky-500/25 bg-sky-500/5' : 'border-line bg-panel',
      )}
    >
      <div className="mb-0.5 flex items-center gap-1.5 font-mono text-[10px] text-ink-300">
        <span className={isUser ? 'text-sky-300' : 'text-ink-500'}>{block.role}</span>
        {block.messageKind ? <span>· {block.messageKind}</span> : null}
        <span className="ml-auto">{formatTime(block.at)}</span>
      </div>
      <pre className="whitespace-pre-wrap break-words font-sans text-[11.5px] leading-[1.5] text-ink-700">
        {block.text}
      </pre>
    </div>
  )
}

function AssistantBlockView({ block }: { block: CliAssistantBlock }) {
  return (
    <div className="rounded-md border border-line bg-panel px-2 py-1.5">
      <div className="mb-0.5 flex items-center gap-1.5 font-mono text-[10px] text-ink-300">
        <span className="text-emerald-300">assistant</span>
        {block.streaming ? (
          <span className="inline-flex items-center gap-1 text-sky-300">
            <Loader2 className="h-3 w-3 animate-spin" />
            流式输出
          </span>
        ) : null}
      </div>
      <pre className="whitespace-pre-wrap break-words font-sans text-[11.5px] leading-[1.55] text-ink-900">
        {block.text}
      </pre>
    </div>
  )
}

function DividerBlockView({ block }: { block: CliDividerBlock }) {
  return (
    <div className="flex items-center gap-2 py-1">
      <div className="h-px flex-1 bg-line" />
      <span className="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-500">
        {block.text}
      </span>
      <div className="h-px flex-1 bg-line" />
    </div>
  )
}

const BlockView = memo(function BlockView({
  block,
  onDecision,
  onComposerFocus,
  onOpenTui,
}: {
  block: CliBlock
  onDecision?: CliStreamTimelineProps['onApprovalDecision']
  onComposerFocus?: () => void
  onOpenTui?: () => void
}) {
  switch (block.kind) {
    case 'history':
      return <HistoryBlockView block={block} />
    case 'thinking':
      return <ThinkingBlock block={block} />
    case 'assistant':
      return <AssistantBlockView block={block} />
    case 'exec':
      return <ExecBlock block={block} />
    case 'diff':
      return <DiffBlockView block={block} />
    case 'approval':
      return <ApprovalBar block={block} onDecision={onDecision} />
    case 'divider':
      return <DividerBlockView block={block} />
    case 'blocked':
      return <BlockedBlockView block={block} onComposerFocus={onComposerFocus} onOpenTui={onOpenTui} />
    default:
      return null
  }
})

export function CliStreamTimeline({
  blocks,
  plan,
  onApprovalDecision,
  onComposerFocus,
  onOpenTui,
  running = false,
  emptyHint,
}: CliStreamTimelineProps) {
  const tail = useMemo(() => {
    if (!running) return null
    const last = blocks[blocks.length - 1]
    if (last && (last.kind === 'thinking' || (last.kind === 'assistant' && last.streaming) || (last.kind === 'exec' && last.ok === null))) {
      return null
    }
    return 'waiting'
  }, [blocks, running])

  if (blocks.length === 0 && !running) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 px-4 text-center text-[11px] text-ink-500">
        <TerminalSquare className="h-5 w-5 text-ink-300" />
        <span>{emptyHint ?? '还没有 CLI 输出。发一条指令，或在「原生终端 TUI」里直接接管这个会话。'}</span>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PlanBar plan={plan} />
      <div className="min-h-0 flex-1 space-y-1.5 overflow-auto px-2 py-2">
        {blocks.map((block) => (
          <BlockView
            key={block.id}
            block={block}
            onDecision={onApprovalDecision}
            onComposerFocus={onComposerFocus}
            onOpenTui={onOpenTui}
          />
        ))}
        {tail === 'waiting' ? (
          <div className="flex items-center gap-1.5 px-1 py-1 font-mono text-[10px] text-ink-500">
            <Loader2 className="h-3 w-3 animate-spin" />
            等待 CLI 输出…
          </div>
        ) : null}
        {running ? null : (
          <div className="flex items-center gap-1.5 px-1 py-1 font-mono text-[10px] text-ink-300">
            <CircleSlash className="h-3 w-3" />
            —— 本轮结束 ——
          </div>
        )}
      </div>
      {blocks.some((block) => block.kind === 'exec' && block.ok === false) ? (
        <div className="flex items-center gap-1.5 border-t border-line bg-rose-500/10 px-2 py-1 text-[10px] text-rose-300">
          <AlertTriangle className="h-3 w-3" />
          本轮有失败的命令（非 0 退出码），展开对应卡片看 stderr。
        </div>
      ) : null}
    </div>
  )
}

export default CliStreamTimeline
