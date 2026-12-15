/**
 * Phase 3 · CLI Status Bar（复刻 codex / claude 底部那条等宽信息条）
 *
 * 单行、极密：
 * `codex (in_container) │ gpt-5 │ sandbox: workspace-write │ ctx: 38.2k / 128k (30%) │ session: thr_9a2f…`
 *
 * usage 来源要标出来：`gateway` = 网关精确计量，`cli` = CLI stdout 估算（见 Phase 2 网关）。
 */
import { CircleDot, Cpu, HardDrive, KeyRound, Timer } from 'lucide-react'

import type { AgentSessionView } from '../../api/types'
import { cx } from '../../lib/format'
import { formatTokens, type CliUsageState } from './ucipReducer'

export interface CliStatusBarProps {
  session: AgentSessionView | null
  usage: CliUsageState
  /** 本轮状态（跑动时状态点呼吸） */
  status: 'idle' | 'running' | 'completed' | 'failed'
  runnerKind?: string | null
  model?: string | null
  cliSessionId?: string | null
  /** 视图模式（TUI 时提示「原生终端」） */
  view: 'stream' | 'tui'
  className?: string
}

function shortId(value: string | null | undefined): string | null {
  const text = String(value ?? '').trim()
  if (!text) return null
  return text.length <= 12 ? text : `${text.slice(0, 12)}…`
}

function Item({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <span className="shrink-0" title={title}>
      {children}
    </span>
  )
}

export function CliStatusBar({
  session,
  usage,
  status,
  runnerKind,
  model,
  cliSessionId,
  view,
  className,
}: CliStatusBarProps) {
  const kind = runnerKind || session?.runner_kind || 'claude_code'
  const target = session?.execution_target ?? 'in_container'
  const sandbox = session?.runtime_profile ?? 'workspace_write'
  const cliId = shortId(cliSessionId ?? session?.cli_session_id)
  const used = usage.inputTokens + usage.outputTokens
  const window = usage.contextWindow ?? null
  const percent = window && window > 0 ? Math.min(100, Math.round((used / window) * 100)) : null
  const running = status === 'running' || session?.status === 'running'

  return (
    <div
      className={cx(
        'flex items-center gap-2 overflow-hidden whitespace-nowrap border-t border-line bg-console-bg px-2.5 py-1 font-mono text-[10px] text-ink-500',
        className,
      )}
    >
      <span className="flex shrink-0 items-center gap-1 text-ink-700">
        <CircleDot
          className={cx('h-3 w-3', running ? 'animate-pulse text-emerald-400' : 'text-ink-300')}
        />
        <span className="font-semibold text-ink-900">{kind}</span>
        <span className="text-ink-500">({target})</span>
      </span>
      <span className="text-ink-300">│</span>
      <Item title="当前模型">
        <Cpu className="mr-1 inline h-3 w-3 align-[-2px]" />
        {model || session?.runner_kind ? (model ?? '—') : '—'}
      </Item>
      <span className="text-ink-300">│</span>
      <Item title="沙箱档位">sandbox: {sandbox.replace(/_/g, '-')}</Item>
      <span className="text-ink-300">│</span>
      <Item title="上下文占用（input+output / 窗口）">
        <HardDrive className="mr-1 inline h-3 w-3 align-[-2px]" />
        ctx: {formatTokens(used)}
        {window ? ` / ${formatTokens(window)}` : ''}
        {percent !== null ? ` (${percent}%)` : ''}
        {usage.source ? (
          <span
            className={cx(
              'ml-1 rounded border px-1 text-[9px]',
              usage.source === 'gateway'
                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                : 'border-line bg-surface text-ink-500',
            )}
            title={
              usage.source === 'gateway'
                ? '网关精确计量（Phase 2 统一 LLM 网关）'
                : 'CLI stdout 估算（网关未介入）'
            }
          >
            {usage.source}
          </span>
        ) : null}
      </Item>
      <span className="text-ink-300">│</span>
      <Item title="CLI 原生会话 id（下一轮用它 resume）">
        <KeyRound className="mr-1 inline h-3 w-3 align-[-2px]" />
        session: {cliId ?? 'new'}
      </Item>
      {view === 'tui' ? (
        <>
          <span className="text-ink-300">│</span>
          <Item title="原生终端 TUI 接管">
            <Timer className="mr-1 inline h-3 w-3 align-[-2px]" />
            tui
          </Item>
        </>
      ) : null}
      {status === 'failed' ? (
        <span className="ml-auto shrink-0 rounded border border-rose-500/40 bg-rose-500/15 px-1 text-rose-300">
          failed
        </span>
      ) : running ? (
        <span className="ml-auto shrink-0 rounded border border-emerald-500/35 bg-emerald-500/10 px-1 text-emerald-300">
          running
        </span>
      ) : null}
    </div>
  )
}

export default CliStatusBar
