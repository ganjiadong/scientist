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
import { Layers, Loader2, MoreHorizontal, Terminal, X } from 'lucide-react'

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
  /** 角色中文显示名（可选；缺省展示 role_id） */
  roleDisplayName?: string | null
  /** 上层已经渲染过「阶段 + 角色」身份时置 true，避免重复头部 */
  hideHeaderIdentity?: boolean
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
  roleDisplayName,
  hideHeaderIdentity = false,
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
        setDrawer(true)
        setNotice('已在「上下文与诊断」抽屉中打开执行引擎切换')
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
      const found = await containerFindFiles(containerSessionId, glob, '.', 20000)
      return (found.entries ?? [])
        .map((entry) => String((entry as { path?: string }).path ?? ''))
        .filter((path) => path.length > 0)
        .filter((path) => !path.split('/').some((segment) => segment.startsWith('.')))
    }
  }, [searchFiles, session?.container_id])

  const containerReady = Boolean(session?.container_id)
  const lastSeq = peekAgentSessionLastSeq(sessionId)

  return (
    <div className={cx('flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-line bg-panel', className)}>
      {/* ------------------------------------------------------------ 头部 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-panel px-2.5 py-2">
        {!hideHeaderIdentity && session ? (
          <span className="text-sm font-medium text-ink-700">
            S{session.stage} · {roleDisplayName?.trim() || session.role_id}
          </span>
        ) : null}
        {extraHeader}
        <div className="ml-auto flex items-center gap-1.5">
          <div className="flex overflow-hidden rounded-md border border-line">
            <button
              type="button"
              className={cx('px-2.5 py-1 text-xs font-medium', view === 'stream' ? 'bg-surface text-sky-300' : 'text-ink-500 hover:text-ink-900')}
              onClick={() => setView('stream')}
              title="块级对话流（Plan / Exec / Diff / 审批）"
            >
              <Layers className="mr-1 inline h-3.5 w-3.5 align-[-2px]" />
              对话流
            </button>
            <button
              type="button"
              className={cx('border-l border-line px-2.5 py-1 text-xs font-medium', view === 'tui' ? 'bg-surface text-sky-300' : 'text-ink-500 hover:text-ink-900')}
              onClick={() => setView('tui')}
              title="容器 PTY 里直接接管真实 CLI（claude / codex / dsh）"
            >
              <Terminal className="mr-1 inline h-3.5 w-3.5 align-[-2px]" />
              终端画面
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost !px-2 !py-1 !text-xs"
            onClick={() => setDrawer((value) => !value)}
            title="上下文 / 原始事件 / 诊断（session_id、runner_kind、last_event_seq 等）"
          >
            {drawer ? <X className="h-3.5 w-3.5" /> : <MoreHorizontal className="h-3.5 w-3.5" />}
            上下文与诊断
          </button>
        </div>
      </div>

      {/* -------------------------------------------------------- 诊断抽屉 */}
      {drawer ? (
        <div className="grid shrink-0 grid-cols-1 gap-2 border-b border-line bg-console-bg px-3 py-2 font-mono text-xs text-ink-500 md:grid-cols-4">
          <div>
            <div className="text-ink-300">session</div>
            <div className="break-all">session_id {sessionId}</div>
            <div className="break-all">node_id {session?.node_id ?? '—'}</div>
            <div className="break-all">scope_key {session?.scope_key ?? '—'}</div>
            <div>status {session?.status ?? '—'}</div>
            <div>turn {session?.turn_count ?? 0}</div>
            <div>last_event_seq {lastSeq}</div>
            <div>created {session ? formatTime(session.created_at) : '—'}</div>
            <div>updated {session ? formatTime(session.updated_at) : '—'}</div>
            <div>closed {session?.closed_at ? formatTime(session.closed_at) : '—'}</div>
          </div>
          <div>
            <div className="text-ink-300">cli / runner</div>
            <div>runner_kind {session?.runner_kind ?? '—'}</div>
            <div>execution_target {session?.execution_target ?? '—'}</div>
            <div className="break-all">cli_session_id {session?.cli_session_id ?? '—'}</div>
            <div>cli_runner_kind {session?.cli_runner_kind ?? '—'}</div>
            <div className="break-all">container {session?.container_id ?? '—'}</div>
            <label className="mt-1.5 block">
              <span className="text-ink-300">切换执行引擎</span>
              <select
                className="input mt-0.5 !py-1 font-mono text-xs"
                value={session?.runner_kind ?? stream.runnerKind ?? ''}
                disabled={running || busy}
                onChange={(event) => {
                  if (event.target.value) void switchRunner(event.target.value)
                }}
                title={running ? '运行中需先中断才能切换执行引擎' : '热切换执行引擎（会生成 Handoff Digest）'}
              >
                {CLI_RUNNER_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind}
                  </option>
                ))}
              </select>
              {running ? <span className="text-amber-300">运行中需先中断才能切换</span> : null}
            </label>
          </div>
          <div>
            <div className="text-ink-300">context</div>
            <div className="break-all">pipeline {session?.pipeline_id ?? '—'}</div>
            <div className="break-all">project {session?.project_id ?? '—'}</div>
            <div className="break-all">parent {session?.parent_session_id ?? '—'}</div>
            <div>attempt {session?.attempt_no ?? '—'}</div>
            <div>mode {session?.mode ?? '—'}</div>
            <div>execution_mode {session?.execution_mode ?? '—'}</div>
            <div>runtime_profile {session?.runtime_profile ?? '—'}</div>
            <div className="break-all">workspace {session?.workspace_path ?? '—'}</div>
            <div className="break-all">allowed {session?.allowed_actions.join(' / ') ?? '—'}</div>
          </div>
          <div>
            <div className="text-ink-300">usage / events</div>
            <div>
              in {session?.usage.input_tokens ?? 0} · out {session?.usage.output_tokens ?? 0} · tools{' '}
              {session?.usage.tool_calls ?? 0}
            </div>
            <div>
              budget{' '}
              {session?.budget
                ? `tokens ${session.budget.max_tokens ?? '∞'} · wall ${session.budget.max_wall_ms ?? '∞'}ms`
                : '继承 run'}
            </div>
            <div className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap">
              {rawFrames.length === 0 ? '（暂无结构化事件）' : rawFrames.slice(-40).join('\n')}
            </div>
          </div>
        </div>
      ) : null}

      {/* ------------------------------------------------------------ 提示条 */}
      {error ? (
        <div className="shrink-0 border-b border-rose-500/40 bg-rose-500/15 px-2 py-1 text-xs text-rose-300">
          {error}
        </div>
      ) : null}
      {busy && !error ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line bg-surface/60 px-2 py-0.5 text-xs text-ink-500">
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
        <div className="flex flex-1 items-center justify-center gap-1.5 text-sm text-ink-500">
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
