/**
 * Phase 3 · CLI 原生交互视口（`<CliAgentViewport />`）
 *
 * 把 Agent Console 与流水线步骤详情统一到**一份 CLI 原生体验**上：
 *
 * ```
 * ┌ 头部：CLI 徽标（可点切换）· in_container · cli_session_id · [结构化流 | 原生终端 TUI] · 抽屉 ┐
 * │ 主区：CliStreamTimeline  |  CliRawTuiTerminal                                             │
 * ├ 底部：CliComposer（/ 命令、@ 文件、Esc 中断）                                              │
 * └ 状态条：CliStatusBar（model / sandbox / ctx / session）                                    ┘
 * ```
 *
 * 数据来源：`AgentSessionEventBus`（WS `event` 帧）+ `GET /:id/messages`（历史），
 * 归约在 `ucipReducer.ts`（纯函数）。高频帧先入 ref 缓冲、按 ~100ms 节流刷新，
 * 避免每个 chunk 都重渲整棵树。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, Layers, Loader2, MoreHorizontal, Terminal, X } from 'lucide-react'

import { containerFindFiles } from '../../api'
import {
  decideAgentSessionApproval,
  fetchAgentSessionMessages,
  interruptAgentSession,
  patchAgentSessionRunner,
  restartAgentSession,
  sendAgentSessionInput,
} from '../../api/agentSessions'
import { errorText } from '../../api/client'
import type { AgentSessionView } from '../../api/types'
import { cx, formatTime } from '../../lib/format'
import RunnerBadge from '../AgentConsole/RunnerBadge'
import { peekAgentSessionLastSeq, subscribeAgentSessionEvents } from '../AgentConsole/sessionEventHub'
import CliComposer, { type CliSlashCommand } from './CliComposer'
import CliRawTuiTerminal from './CliRawTuiTerminal'
import CliStatusBar from './CliStatusBar'
import CliStreamTimeline from './CliStreamTimeline'
import {
  applySessionFrame,
  emptyCliStreamState,
  withHistory,
  type CliApprovalBlock,
  type CliStreamState,
} from './ucipReducer'

export const CLI_RUNNER_KINDS = ['claude_code', 'codex', 'dsh', 'antigravity', 'custom_cli'] as const
export const CLI_SANDBOX_MODES = ['read_only', 'workspace_write', 'danger_full_access'] as const

/** 事件批量刷新间隔（高频 delta 合并到一次 setState） */
const FLUSH_INTERVAL_MS = 100

export interface CliAgentViewportProps {
  /** 会话 id（`session` 还没加载时也能订阅事件） */
  sessionId: string
  session: AgentSessionView | null
  /** 会话视图更新（切换引擎 / 中断 / 发消息后回传，由上层决定怎么存） */
  onSessionUpdated?: (session: AgentSessionView) => void
  /** 已发送一条用户输入（用于上层乐观消息 / 刷新） */
  onSent?: () => void
  /** 顶部额外操作（流水线场景：查看 CLI 任务包） */
  extraHeader?: ReactNode
  /** 紧凑模式（流水线内嵌）：隐藏重启 / 危险动作 */
  compact?: boolean
  initialView?: 'stream' | 'tui'
  className?: string
  /** 覆盖 `@` 文件检索（缺省用 `containerFindFiles`） */
  searchFiles?: (query: string) => Promise<string[]>
}

export function CliAgentViewport({
  sessionId,
  session,
  onSessionUpdated,
  onSent,
  extraHeader,
  compact = false,
  initialView = 'stream',
  className,
  searchFiles,
}: CliAgentViewportProps) {
  const [view, setView] = useState<'stream' | 'tui'>(initialView)
  const [stream, setStream] = useState<CliStreamState>(() => emptyCliStreamState())
  const [historyLoaded, setHistoryLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [drawer, setDrawer] = useState(false)
  const [runnerMenu, setRunnerMenu] = useState(false)
  const [rawFrames, setRawFrames] = useState<string[]>([])

  const streamRef = useRef<CliStreamState>(stream)
  const pendingRef = useRef<Array<{ event_type: string; payload: Record<string, unknown>; seq: number; at: string }>>([])
  const flushTimerRef = useRef<number | null>(null)

  const applyState = useCallback((next: CliStreamState) => {
    streamRef.current = next
    setStream(next)
  }, [])

  const flush = useCallback(() => {
    flushTimerRef.current = null
    const frames = pendingRef.current
    if (frames.length === 0) return
    pendingRef.current = []
    let next = streamRef.current
    for (const frame of frames) {
      next = applySessionFrame(next, { type: 'event', ...frame })
    }
    applyState(next)
  }, [applyState])

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return
    flushTimerRef.current = window.setTimeout(flush, FLUSH_INTERVAL_MS)
  }, [flush])

  // 历史 transcript 铺底（只做一次；切换会话时重来）
  useEffect(() => {
    let disposed = false
    setHistoryLoaded(false)
    applyState(emptyCliStreamState())
    setRawFrames([])
    setError(null)
    setNotice(null)
    void (async () => {
      try {
        const history = await fetchAgentSessionMessages(sessionId, { limit: 120 })
        if (disposed) return
        applyState(withHistory(streamRef.current, history.items))
      } catch (caught) {
        if (!disposed) setError(errorText(caught))
      } finally {
        if (!disposed) setHistoryLoaded(true)
      }
    })()
    return () => {
      disposed = true
    }
  }, [applyState, sessionId])

  // 事件流：UCIP + 会话事件
  useEffect(() => {
    const unsubscribe = subscribeAgentSessionEvents(sessionId, {
      onFrame: (frame) => {
        pendingRef.current.push({
          event_type: frame.event_type,
          payload: frame.payload,
          seq: frame.seq,
          at: frame.at,
        })
        scheduleFlush()
        // 原始事件抽屉只留低频结构化事件
        if (!frame.event_type.endsWith('.delta') && frame.event_type !== 'cli.tool.exec.output') {
          setRawFrames((current) => [...current, `${frame.seq} ${frame.event_type}`].slice(-200))
        }
      },
      onError: (message) => setError(message),
    })
    return () => {
      unsubscribe()
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
    }
  }, [scheduleFlush, sessionId])

  // 会话视图里已经有的原生会话 id / 引擎，先同步到状态条（避免等第一个 turn.started）
  useEffect(() => {
    if (!session) return
    applyState({
      ...streamRef.current,
      runnerKind: streamRef.current.runnerKind ?? session.runner_kind ?? null,
      cliSessionId: streamRef.current.cliSessionId ?? session.cli_session_id ?? null,
    })
  }, [applyState, session])

  const running = stream.status === 'running' || session?.status === 'running' || Boolean(session?.in_flight)

  // ---------------------------------------------------------------- 动作
  const send = async (text: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await sendAgentSessionInput(sessionId, { text, kind: 'user_message' })
      setNotice(
        result.started_turn
          ? '已开启新 turn'
          : result.deferred
            ? '已插话：当前 turn 的下一个检查点生效'
            : `已入队（队列 ${result.queue_length} 条）`,
      )
      onSent?.()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const interrupt = async () => {
    setBusy(true)
    setError(null)
    try {
      const result = await interruptAgentSession(sessionId)
      setNotice('已发送 SIGINT：当前 turn 收口后会话仍可继续')
      onSessionUpdated?.(result.session)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const switchRunner = async (runnerKind: string) => {
    setRunnerMenu(false)
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await patchAgentSessionRunner(sessionId, { runnerKind })
      setNotice(
        `已切换到 ${runnerKind}${result.handoff ? ' · 上下文已自动交接' : ''}`,
      )
      onSessionUpdated?.(result.session)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  const slash = async (command: CliSlashCommand, argument: string) => {
    const argument_ = argument.trim()
    if (command.name === 'help') {
      setNotice('/runner <kind> · /sandbox <mode> · /interrupt · /tui · /restart · /help')
      return
    }
    if (command.name === 'tui') {
      setView('tui')
      return
    }
    if (command.name === 'interrupt') {
      await interrupt()
      return
    }
    if (command.name === 'runner') {
      if (!argument_) {
        setRunnerMenu(true)
        return
      }
      if (!(CLI_RUNNER_KINDS as readonly string[]).includes(argument_)) {
        setError(`未知引擎：${argument_}（允许 ${CLI_RUNNER_KINDS.join(' / ')}）`)
        return
      }
      await switchRunner(argument_)
      return
    }
    if (command.name === 'sandbox') {
      if (!(CLI_SANDBOX_MODES as readonly string[]).includes(argument_)) {
        setError(`未知沙箱档位：${argument_ || '(空)'}（允许 ${CLI_SANDBOX_MODES.join(' / ')}）`)
        return
      }
      setBusy(true)
      try {
        const result = await patchAgentSessionRunner(sessionId, { sandbox: argument_ })
        setNotice(`沙箱档位已更新：${argument_}`)
        onSessionUpdated?.(result.session)
      } catch (caught) {
        setError(errorText(caught))
      } finally {
        setBusy(false)
      }
      return
    }
    if (command.name === 'restart') {
      setBusy(true)
      try {
        const result = await restartAgentSession(sessionId, { keepTranscript: true })
        setNotice(`已重置会话（新会话 ${result.session.session_id.slice(0, 10)}）`)
        onSessionUpdated?.(result.session)
      } catch (caught) {
        setError(errorText(caught))
      } finally {
        setBusy(false)
      }
    }
  }

  const decide = async (
    block: CliApprovalBlock,
    decision: 'allow_once' | 'allow_session' | 'deny',
    feedback?: string,
  ) => {
    const choice = decision === 'allow_session' ? 'allow_for_run' : decision
    try {
      await decideAgentSessionApproval(sessionId, block.approvalId, {
        choice,
        ...(feedback ? { note: feedback } : {}),
      })
      applyState({
        ...streamRef.current,
        blocks: streamRef.current.blocks.map((item) =>
          item.kind === 'approval' && item.approvalId === block.approvalId
            ? { ...item, decision, ...(feedback ? { feedback } : {}) }
            : item,
        ),
      })
      setNotice('审批已提交')
    } catch (caught) {
      setError(errorText(caught))
    }
  }

  // Phase 6 · 行内审批栏的键盘快捷键：有 pending 审批且焦点不在输入框时，[Y]/[A]/[N] 直接生效
  const pendingApproval = useMemo(
    () =>
      stream.blocks.find(
        (block): block is CliApprovalBlock => block.kind === 'approval' && !block.decision,
      ) ?? null,
    [stream.blocks],
  )
  const pendingApprovalRef = useRef<CliApprovalBlock | null>(pendingApproval)
  pendingApprovalRef.current = pendingApproval
  const decideRef = useRef(decide)
  decideRef.current = decide
  const composerRef = useRef<HTMLDivElement | null>(null)

  const focusComposer = useCallback(() => {
    const scope = composerRef.current
    if (!scope) return
    const field = scope.querySelector('textarea, input')
    if (field instanceof HTMLElement) field.focus()
  }, [])

  useEffect(() => {
    if (view !== 'stream') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target) {
        const tag = target.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return
      }
      const block = pendingApprovalRef.current
      if (!block) return
      const key = event.key.toLowerCase()
      if (key !== 'y' && key !== 'a' && key !== 'n') return
      event.preventDefault()
      void decideRef.current(block, key === 'y' ? 'allow_once' : key === 'a' ? 'allow_session' : 'deny')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [view])

  const search = useMemo(() => {
    if (searchFiles) return searchFiles
    const containerSessionId = session?.container_id ?? null
    if (!containerSessionId) return undefined
    return async (query: string): Promise<string[]> => {
      const glob = query ? `*${query}*` : '*'
      const found = await containerFindFiles(containerSessionId, glob)
      return (found.entries ?? [])
        .map((entry) => String((entry as { path?: string }).path ?? ''))
        .filter((path) => path.length > 0)
    }
  }, [searchFiles, session?.container_id])

  const cliSessionShort = (stream.cliSessionId ?? session?.cli_session_id ?? '').slice(0, 10)
  const containerReady = Boolean(session?.container_id)
  const lastSeq = peekAgentSessionLastSeq(sessionId)

  return (
    <div className={cx('flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-line bg-panel', className)}>
      {/* ------------------------------------------------------------ 头部 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-panel px-2 py-1.5">
        <div className="relative">
          <button
            type="button"
            className="btn !px-1.5 !py-0.5 !text-[11px]"
            onClick={() => setRunnerMenu((value) => !value)}
            title="切换执行引擎（会生成 Handoff Digest）"
          >
            <RunnerBadge kind={session?.runner_kind ?? stream.runnerKind} target={session?.execution_target} />
            <ChevronDown className="h-3 w-3" />
          </button>
          {runnerMenu ? (
            <div className="absolute left-0 top-full z-20 mt-1 w-56 overflow-hidden rounded-md border border-line bg-panel shadow-card">
              {CLI_RUNNER_KINDS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className={cx(
                    'flex w-full items-center justify-between px-2 py-1 text-left font-mono text-[11px] hover:bg-surface',
                    kind === (session?.runner_kind ?? stream.runnerKind) ? 'text-sky-300' : 'text-ink-700',
                  )}
                  onClick={() => void switchRunner(kind)}
                >
                  <span>{kind}</span>
                  {running ? <span className="text-[10px] text-amber-300">需先中断</span> : null}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <span className="chip border-line bg-surface font-mono text-[10px] text-ink-500">
          {session?.execution_target ?? 'in_container'}
        </span>
        <span
          className="chip border-line bg-surface font-mono text-[10px] text-ink-500"
          title="CLI 原生会话 id（下一轮用它 resume）"
        >
          {cliSessionShort || 'new session'}
        </span>
        {session ? (
          <span className="font-mono text-[10px] text-ink-300">
            S{session.stage} · {session.role_id}
          </span>
        ) : null}
        {extraHeader}
        <div className="ml-auto flex items-center gap-1">
          <div className="flex overflow-hidden rounded-md border border-line">
            <button
              type="button"
              className={cx('px-2 py-0.5 text-[10px] font-medium', view === 'stream' ? 'bg-surface text-sky-300' : 'text-ink-500 hover:text-ink-900')}
              onClick={() => setView('stream')}
              title="结构化 CLI 块级流（Plan / Exec / Diff / 审批）"
            >
              <Layers className="mr-1 inline h-3 w-3 align-[-2px]" />
              结构化流
            </button>
            <button
              type="button"
              className={cx('border-l border-line px-2 py-0.5 text-[10px] font-medium', view === 'tui' ? 'bg-surface text-sky-300' : 'text-ink-500 hover:text-ink-900')}
              onClick={() => setView('tui')}
              title="容器 PTY 里直接接管真实 CLI（claude / codex / dsh）"
            >
              <Terminal className="mr-1 inline h-3 w-3 align-[-2px]" />
              原生终端 TUI
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
            onClick={() => setDrawer((value) => !value)}
            title="上下文 / 原始事件 / 诊断"
          >
            {drawer ? <X className="h-3 w-3" /> : <MoreHorizontal className="h-3 w-3" />}
            诊断
          </button>
        </div>
      </div>

      {/* -------------------------------------------------------- 诊断抽屉 */}
      {drawer ? (
        <div className="grid shrink-0 grid-cols-1 gap-1 border-b border-line bg-console-bg px-2 py-1.5 font-mono text-[10px] text-ink-500 md:grid-cols-3">
          <div>
            <div className="text-ink-300">session</div>
            <div>id {sessionId.slice(0, 14)}</div>
            <div>status {session?.status ?? '—'}</div>
            <div>turn {session?.turn_count ?? 0}</div>
            <div>last_seq {lastSeq}</div>
          </div>
          <div>
            <div className="text-ink-300">cli / runner</div>
            <div>kind {session?.runner_kind ?? '—'}</div>
            <div>cli_session_id {session?.cli_session_id ?? '—'}</div>
            <div>cli_runner_kind {session?.cli_runner_kind ?? '—'}</div>
            <div>container {session?.container_id ?? '—'}</div>
          </div>
          <div>
            <div className="text-ink-300">usage / events</div>
            <div>
              in {session?.usage.input_tokens ?? 0} · out {session?.usage.output_tokens ?? 0} · tools{' '}
              {session?.usage.tool_calls ?? 0}
            </div>
            <div>updated {session ? formatTime(session.updated_at) : '—'}</div>
            <div className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap">
              {rawFrames.length === 0 ? '（暂无结构化事件）' : rawFrames.slice(-40).join('\n')}
            </div>
          </div>
        </div>
      ) : null}

      {/* ------------------------------------------------------------ 提示条 */}
      {error ? (
        <div className="shrink-0 border-b border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[10px] text-rose-300">
          {error}
        </div>
      ) : null}
      {busy && !error ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line bg-surface/60 px-2 py-0.5 text-[10px] text-ink-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          处理中…
        </div>
      ) : null}

      {/* -------------------------------------------------------------- 主区 */}
      {view === 'tui' ? (
        <CliRawTuiTerminal sessionId={sessionId} ready={containerReady} />
      ) : historyLoaded ? (
        <CliStreamTimeline
          blocks={stream.blocks}
          plan={stream.plan}
          running={running}
          onApprovalDecision={(block, decision, feedback) => void decide(block, decision, feedback)}
          onComposerFocus={focusComposer}
          onOpenTui={() => setView('tui')}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center gap-1.5 text-[11px] text-ink-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          读取 CLI 会话历史…
        </div>
      )}

      {/* -------------------------------------------------------------- 输入区 */}
      {compact ? null : (
        <div ref={composerRef}>
          <CliComposer
            session={session}
            busy={busy}
            running={running}
            onSend={send}
            onInterrupt={interrupt}
            onSlash={slash}
            {...(search ? { onSearchFiles: search } : {})}
            notice={notice}
            error={null}
          />
        </div>
      )}

      <CliStatusBar
        session={session}
        usage={stream.usage}
        status={stream.status}
        runnerKind={stream.runnerKind}
        model={stream.model}
        cliSessionId={stream.cliSessionId}
        view={view}
      />
    </div>
  )
}

export default CliAgentViewport
