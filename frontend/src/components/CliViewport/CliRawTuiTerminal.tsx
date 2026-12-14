/**
 * Phase 3 · 原生终端 TUI 视图（`<CliRawTuiTerminal />`）
 *
 * 直接在容器 PTY 里渲染该会话真实的交互式 CLI（`codex resume` / `claude --resume` / `dsh --resume`），
 * 复用 `@xterm/xterm` + `FitAddon`（与 `InteractiveTerminal` 同款能力，但连接
 * `/api/v1/agent-sessions/:id/tui/ws`，由后端注入 `pf_gw_` 令牌与持久化 CLI Home）。
 *
 * 高频 `data` 帧**只写 xterm**，绝不 `setState`（一次 `ls -R` 能有上万帧）。
 */
import '@xterm/xterm/css/xterm.css'

import { useCallback, useEffect, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { Loader2, PlugZap, RotateCcw } from 'lucide-react'

import { agentSessionTuiSocketUrl } from '../../api/agentSessions'
import type { AgentTuiClientFrame, AgentTuiServerFrame } from './tuiFrames'
import { cx } from '../../lib/format'

export interface CliRawTuiTerminalProps {
  sessionId: string
  /** 会话是否有可用容器（`false` 时不建连，避免必然失败的 exec） */
  ready?: boolean
  className?: string
}

type TuiState = 'idle' | 'connecting' | 'open' | 'exited' | 'error'

const MAX_BACKOFF_MS = 10_000
const PING_INTERVAL_MS = 20_000

const BADGE: Record<TuiState, { text: string; className: string }> = {
  idle: { text: '未连接', className: 'border-line bg-surface text-ink-500' },
  connecting: { text: '连接中…', className: 'border-amber-500/35 bg-amber-500/15 text-amber-300' },
  open: { text: '已接管', className: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300' },
  exited: { text: 'CLI 已退出', className: 'border-sky-500/35 bg-sky-500/15 text-sky-300' },
  error: { text: '连接异常', className: 'border-rose-500/40 bg-rose-500/15 text-rose-300' },
}

export function CliRawTuiTerminal({ sessionId, ready = true, className }: CliRawTuiTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const manualCloseRef = useRef<Set<WebSocket>>(new Set())
  const attemptRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const pingRef = useRef<number | null>(null)
  const openedRef = useRef(false)
  const pendingRef = useRef<string[]>([])
  const sendRef = useRef<(frame: AgentTuiClientFrame) => void>(() => undefined)
  const connectRef = useRef<(reconnect: boolean) => void>(() => undefined)

  const [state, setState] = useState<TuiState>('idle')
  const [label, setLabel] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [exitCode, setExitCode] = useState<number | null>(null)

  const send = useCallback((frame: AgentTuiClientFrame) => {
    const socket = wsRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) return
    try {
      socket.send(JSON.stringify(frame))
    } catch {
      /* ignore */
    }
  }, [])
  sendRef.current = send

  const doFit = useCallback(() => {
    const term = termRef.current
    const fit = fitRef.current
    if (!term || !fit) return
    try {
      fit.fit()
    } catch {
      /* 容器尺寸为 0 时忽略 */
    }
    sendRef.current({ type: 'resize', cols: term.cols, rows: term.rows })
  }, [])

  const connect = useCallback(
    (reconnect: boolean) => {
      if (!ready || !sessionId) return
      const term = termRef.current
      if (!term) return
      const previous = wsRef.current
      if (previous) {
        manualCloseRef.current.add(previous)
        try {
          previous.close()
        } catch {
          /* ignore */
        }
        wsRef.current = null
      }
      setState('connecting')
      if (reconnect) term.write('\r\n\x1b[33m[重新接管 CLI 会话…]\x1b[0m\r\n')

      let socket: WebSocket
      try {
        socket = new WebSocket(agentSessionTuiSocketUrl(sessionId, { cols: term.cols, rows: term.rows }))
      } catch (caught) {
        setState('error')
        setNotice(caught instanceof Error ? caught.message : String(caught))
        return
      }
      wsRef.current = socket

      socket.onopen = () => {
        attemptRef.current = 0
        setState('open')
        setNotice(null)
        if (pingRef.current !== null) window.clearInterval(pingRef.current)
        pingRef.current = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) sendRef.current({ type: 'ping' })
        }, PING_INTERVAL_MS)
      }

      socket.onmessage = (event: MessageEvent) => {
        let frame: AgentTuiServerFrame
        try {
          frame = JSON.parse(String(event.data)) as AgentTuiServerFrame
        } catch {
          return
        }
        if (frame.type === 'data') {
          const current = termRef.current
          if (!current) return
          if (openedRef.current) current.write(frame.data)
          else pendingRef.current.push(frame.data)
          return
        }
        if (frame.type === 'ready') {
          openedRef.current = true
          setLabel(
            frame.label
              ? `${frame.label}${frame.resume ? '（续接原生会话）' : '（新会话）'}`
              : (frame.kind ?? null),
          )
          const buffered = pendingRef.current.join('')
          pendingRef.current = []
          if (buffered) termRef.current?.write(buffered)
          doFit()
          return
        }
        if (frame.type === 'exit') {
          setExitCode(typeof frame.code === 'number' ? frame.code : null)
          setState('exited')
          return
        }
        if (frame.type === 'error') {
          setNotice(frame.message)
          setState('error')
        }
      }

      socket.onclose = (event: CloseEvent) => {
        if (wsRef.current === socket) wsRef.current = null
        if (pingRef.current !== null) {
          window.clearInterval(pingRef.current)
          pingRef.current = null
        }
        if (manualCloseRef.current.delete(socket)) return
        if (event.code === 1000) {
          setState('exited')
          return
        }
        if (!ready) return
        const attempt = attemptRef.current + 1
        attemptRef.current = attempt
        const delay = Math.min(1000 * 2 ** (attempt - 1), MAX_BACKOFF_MS)
        setState('connecting')
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => connectRef.current(true), delay)
      }

      socket.onerror = () => {
        /* 细节交给 onclose 统一处理 */
      }
    },
    [doFit, ready, sessionId],
  )
  connectRef.current = connect

  // xterm 初始化（只做一次）
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontSize: 12,
      lineHeight: 1.35,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      scrollback: 8000,
      theme: {
        background: '#0a0f1a',
        foreground: '#cbd5e1',
        cursor: '#38bdf8',
        selectionBackground: '#1e3a5f',
      },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(host)
    termRef.current = term
    fitRef.current = fit
    try {
      fit.fit()
    } catch {
      /* 首次布局未就绪 */
    }
    const dataSub = term.onData((data) => sendRef.current({ type: 'input', data }))

    const onResize = () => doFit()
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      dataSub.dispose()
      if (pingRef.current !== null) window.clearInterval(pingRef.current)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      const socket = wsRef.current
      wsRef.current = null
      if (socket) {
        manualCloseRef.current.add(socket)
        try {
          socket.close()
        } catch {
          /* ignore */
        }
      }
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [doFit])

  // 会话切换 / 容器就绪后建连
  useEffect(() => {
    openedRef.current = false
    pendingRef.current = []
    setLabel(null)
    setExitCode(null)
    setNotice(null)
    termRef.current?.reset()
    if (ready) connect(false)
    return () => {
      if (pingRef.current !== null) window.clearInterval(pingRef.current)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [connect, ready, sessionId])

  const badge = BADGE[state]

  return (
    <div className={cx('flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-line bg-[#0a0f1a]', className)}>
      <div className="flex shrink-0 items-center gap-2 border-b border-line/70 bg-panel/80 px-2 py-1 font-mono text-[10px]">
        <PlugZap className="h-3.5 w-3.5 text-ink-500" />
        <span className="text-ink-700">原生终端 TUI</span>
        {label ? <span className="text-ink-500">· {label}</span> : null}
        <span
          className={cx('ml-1 rounded border px-1', state === 'open' ? badge.className : badge.className)}
        >
          {state === 'connecting' ? (
            <span className="inline-flex items-center gap-1">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              {badge.text}
            </span>
          ) : (
            badge.text
          )}
        </span>
        {exitCode !== null ? <span className="text-ink-300">exit {exitCode}</span> : null}
        {notice ? <span className="truncate text-rose-300">{notice}</span> : null}
        <button
          type="button"
          className="btn btn-ghost ml-auto !px-1 !py-0.5 !text-[10px]"
          onClick={() => connect(true)}
          title="重新接管（会重新注入 pf_gw_ 令牌）"
        >
          <RotateCcw className="h-3 w-3" />
          重连
        </button>
      </div>
      {!ready ? (
        <div className="flex flex-1 items-center justify-center px-3 text-center font-mono text-[11px] text-amber-300">
          该会话没有关联正在运行的容器：请先启动项目容器，再切到原生终端 TUI。
        </div>
      ) : (
        <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden px-1 py-0.5" />
      )}
    </div>
  )
}

export default CliRawTuiTerminal
