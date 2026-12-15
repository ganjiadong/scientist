import '@xterm/xterm/css/xterm.css'

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { PlugZap } from 'lucide-react'

import type { TerminalClientFrame, TerminalServerFrame } from '../api/terminal'
import { terminalSocketUrl } from '../api/terminal'
import { cx } from '../lib/format'

type ConnState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'exited' | 'denied' | 'error'
type TerminalMode = 'tty' | 'degraded'

const MAX_BACKOFF_MS = 10000
/** 客户端心跳：服务端 15s 一次 `heartbeat`，这里 20s 一次 `ping` 触发空闲计时重置 */
const PING_INTERVAL_MS = 20000

const BADGE: Record<ConnState, { text: string; className: string }> = {
  idle: { text: '未连接', className: 'border-line bg-surface text-ink-500' },
  connecting: { text: '连接中…', className: 'border-amber-500/35 bg-amber-500/15 text-amber-300' },
  open: { text: '已连接', className: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300' },
  reconnecting: { text: '重连中', className: 'border-amber-500/35 bg-amber-500/15 text-amber-300' },
  exited: { text: '会话已结束', className: 'border-sky-500/35 bg-sky-500/15 text-sky-300' },
  denied: { text: '被拒绝', className: 'border-rose-500/40 bg-rose-500/15 text-rose-300' },
  error: { text: '连接异常', className: 'border-rose-500/40 bg-rose-500/15 text-rose-300' },
}

export interface InteractiveTerminalProps {
  sessionId: string
  /** 容器是否在跑；`false` 时不建立连接（避免必然失败的 exec） */
  containerReady?: boolean
}

/** 父组件可复用的终端动作（快捷命令栏通过它向真 PTY 写入命令）。 */
export interface InteractiveTerminalHandle {
  /**
   * 向 PTY 写入一行命令（自动补 `\r`）。
   * @returns 真正写入成功返回 true；WebSocket 未连接 / 发送失败返回 false。
   */
  sendCommand: (cmd: string, options?: { focusTerminal?: boolean }) => boolean
}

/**
 * R2 · 任务容器内交互式 bash（真 PTY，xterm.js + `/api/v1/sessions/:id/terminal/ws`）。
 *
 * 与 `TerminalLogViewer` 的差别：
 * - `disableStdin:false` / `cursorBlink:true`，`term.onData` → `{type:'input'}`；
 * - `FitAddon.fit()` 后发 `{type:'resize'}`，服务端再去 `POST /exec/{id}/resize`；
 * - 断线重连只有退避（1s→10s），**没有 offset 续传**：PTY 的输出无法回放，历史由 xterm 自己保留在 scrollback；
 * - `convertEol:false`：PTY 自己会发 `\r\n`，再做 `\n → \r\n` 会把行距翻倍。
 *
 * 高频路径（`data` 帧）只写 xterm，绝不 `setState`。
 */
export const InteractiveTerminal = forwardRef<InteractiveTerminalHandle, InteractiveTerminalProps>(
  function InteractiveTerminal({ sessionId, containerReady = true }, ref) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const openedRef = useRef(false)
  const pendingWritesRef = useRef<string[]>([])
  const wsRef = useRef<WebSocket | null>(null)
  const manualCloseRef = useRef<Set<WebSocket>>(new Set())
  const attemptRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const pingRef = useRef<number | null>(null)
  const tipTimerRef = useRef<number | null>(null)
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null)
  const connectRef = useRef<(target: string, reconnect: boolean) => void>(() => undefined)
  const sendRef = useRef<(frame: TerminalClientFrame) => boolean>(() => false)

  const [state, setState] = useState<ConnState>('idle')
  const [mode, setMode] = useState<TerminalMode>('tty')
  const [shell, setShell] = useState<string | null>(null)
  const [exitCode, setExitCode] = useState<number | null>(null)
  const [reconnects, setReconnects] = useState(0)
  const [tip, setTip] = useState<string | null>(null)

  const writeTerminal = useCallback((chunk: string) => {
    if (!chunk) return
    if (openedRef.current && termRef.current && hostRef.current?.isConnected) {
      try {
        termRef.current.write(chunk)
      } catch {
        /* ignore write on disposing terminal */
      }
    } else {
      pendingWritesRef.current.push(chunk)
      if (pendingWritesRef.current.length > 500) {
        pendingWritesRef.current.splice(0, pendingWritesRef.current.length - 500)
      }
    }
  }, [])

  const system = useCallback(
    (text: string) => {
      writeTerminal(`\r\n\x1b[38;5;245m[terminal] ${text}\x1b[0m\r\n`)
    },
    [writeTerminal],
  )

  const notify = useCallback((text: string) => {
    setTip(text)
    if (tipTimerRef.current !== null) window.clearTimeout(tipTimerRef.current)
    tipTimerRef.current = window.setTimeout(() => {
      tipTimerRef.current = null
      setTip(null)
    }, 2000)
  }, [])

  const sendFrame = useCallback((frame: TerminalClientFrame) => {
    const socket = wsRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(frame))
      return true
    } catch {
      /* ignore send on closing socket */
      return false
    }
  }, [])
  sendRef.current = sendFrame

  useImperativeHandle(
    ref,
    () => ({
      sendCommand(cmd: string, options?: { focusTerminal?: boolean }) {
        const text = cmd.trim()
        if (!text) return false
        const socket = wsRef.current
        if (!socket || socket.readyState !== WebSocket.OPEN) {
          notify('终端未连接，命令未发送（请等待重连或点击「重连」）')
          return false
        }
        if (!sendRef.current({ type: 'input', data: `${text}\r` })) {
          notify('命令发送失败，请重试')
          return false
        }
        if (options?.focusTerminal !== false) termRef.current?.focus()
        return true
      },
    }),
    [notify],
  )

  // ---------------------------------------------------------------- 终端初始化
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let disposed = false
    let rafId: number | null = null

    const term = new Terminal({
      convertEol: false,
      disableStdin: false,
      cursorBlink: true,
      fontSize: 14,
      lineHeight: 1.35,
      scrollback: 10000,
      fontFamily: '"JetBrains Mono", Consolas, "Cascadia Mono", ui-monospace, monospace',
      theme: {
        background: '#090D14',
        foreground: '#d6deeb',
        cursor: '#7dd3fc',
        selectionBackground: '#25354a',
        black: '#011627',
        brightBlack: '#5f7e97',
      },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    termRef.current = term
    fitRef.current = fit
    openedRef.current = false

    // 键盘 → WS（`onData` 覆盖了 Ctrl-C / Ctrl-D / 方向键 / vim 的全部按键）
    term.onData((data: string) => {
      sendRef.current({ type: 'input', data })
    })

    const pushResize = () => {
      const current = termRef.current
      if (!current) return
      const next = { cols: Math.max(1, current.cols), rows: Math.max(1, current.rows) }
      const previous = lastSizeRef.current
      if (previous && previous.cols === next.cols && previous.rows === next.rows) return
      lastSizeRef.current = next
      sendRef.current({ type: 'resize', cols: next.cols, rows: next.rows })
    }

    const ensureOpenAndFit = () => {
      if (disposed || !host.isConnected) return
      if (host.clientWidth < 16 || host.clientHeight < 16) return
      try {
        if (!openedRef.current) {
          term.open(host)
          openedRef.current = true
          if (pendingWritesRef.current.length > 0) {
            const buffered = pendingWritesRef.current.join('')
            pendingWritesRef.current = []
            if (buffered) term.write(buffered)
          }
        }
        if (term.element && host.clientWidth >= 16 && host.clientHeight >= 16) {
          fit.fit()
          pushResize()
        }
      } catch {
        /* 布局尚未就绪时跳过，等下一次 ResizeObserver/rAF */
      }
    }

    const scheduleFit = () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        ensureOpenAndFit()
      })
    }

    scheduleFit()
    const observer = new ResizeObserver(() => scheduleFit())
    observer.observe(host)

    return () => {
      disposed = true
      openedRef.current = false
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      observer.disconnect()
      termRef.current = null
      fitRef.current = null
      try {
        term.dispose()
      } catch {
        /* ignore dispose cleanup errors */
      }
    }
  }, [])

  // ---------------------------------------------------------------- 连接管理
  const connect = useCallback(
    (target: string, reconnect: boolean) => {
      const term = termRef.current
      const cols = term ? Math.max(1, term.cols) : 80
      const rows = term ? Math.max(1, term.rows) : 24
      lastSizeRef.current = { cols, rows }

      let socket: WebSocket
      try {
        socket = new WebSocket(terminalSocketUrl(target, cols, rows))
      } catch (caught) {
        setState('error')
        system(`无法建立终端连接：${caught instanceof Error ? caught.message : String(caught)}`)
        return
      }
      wsRef.current = socket
      setState(reconnect ? 'reconnecting' : 'connecting')

      socket.onopen = () => {
        attemptRef.current = 0
        setState('open')
        if (pingRef.current !== null) window.clearInterval(pingRef.current)
        pingRef.current = window.setInterval(() => {
          sendRef.current({ type: 'ping' })
        }, PING_INTERVAL_MS)
      }

      socket.onmessage = (event: MessageEvent) => {
        let frame: TerminalServerFrame
        try {
          frame = JSON.parse(String(event.data)) as TerminalServerFrame
        } catch {
          return
        }
        if (frame.type === 'data') {
          // 高频路径：直接写 xterm，绝不进入 React state
          writeTerminal(frame.data)
          return
        }
        if (frame.type === 'heartbeat') return
        if (frame.type === 'ready') {
          setShell(frame.shell)
          setMode(frame.tty === false ? 'degraded' : 'tty')
          setState('open')
          return
        }
        if (frame.type === 'exit') {
          setExitCode(typeof frame.code === 'number' ? frame.code : null)
          setState('exited')
          manualCloseRef.current.add(socket)
          system(
            typeof frame.code === 'number'
              ? `shell 已退出（code=${frame.code}）`
              : 'shell 已退出（退出码未知）',
          )
          try {
            socket.close()
          } catch {
            /* ignore */
          }
          return
        }
        if (frame.type === 'error') {
          setState('error')
          manualCloseRef.current.add(socket)
          system(frame.message)
          try {
            socket.close()
          } catch {
            /* ignore */
          }
        }
      }

      socket.onclose = (event: CloseEvent) => {
        if (wsRef.current === socket) wsRef.current = null
        if (manualCloseRef.current.delete(socket)) return
        if (pingRef.current !== null) {
          window.clearInterval(pingRef.current)
          pingRef.current = null
        }
        if (event.code === 4401 || event.code === 4403 || event.code === 4404) {
          setState('denied')
          system(
            event.code === 4404
              ? '会话不存在或终端已关闭'
              : event.code === 4403
                ? '来源 IP 不在白名单内，终端被拒绝'
                : '鉴权失败，请重新登录',
          )
          return
        }
        if (event.code === 4409) {
          setState('error')
          system('底层容器未运行，请先启动容器再打开终端')
          return
        }
        const attempt = attemptRef.current + 1
        attemptRef.current = attempt
        const delay = Math.min(1000 * 2 ** (attempt - 1), MAX_BACKOFF_MS)
        setState('reconnecting')
        setReconnects((value) => value + 1)
        system(
          `连接中断（code=${event.code || 'n/a'}），${Math.round(delay / 1000)}s 后重连；` +
            'PTY 不可回放，重连不会补历史输出',
        )
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          connectRef.current(target, true)
        }, delay)
      }
    },
    [system, writeTerminal],
  )
  connectRef.current = connect

  useEffect(() => {
    attemptRef.current = 0
    setExitCode(null)
    setReconnects(0)
    setShell(null)
    setMode('tty')
    lastSizeRef.current = null
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (pingRef.current !== null) {
      window.clearInterval(pingRef.current)
      pingRef.current = null
    }
    const previous = wsRef.current
    wsRef.current = null
    if (previous) {
      manualCloseRef.current.add(previous)
      try {
        previous.close()
      } catch {
        /* ignore */
      }
    }
    pendingWritesRef.current = []
    if (openedRef.current) {
      try {
        termRef.current?.reset()
      } catch {
        /* ignore */
      }
    }

    if (!sessionId) {
      setState('idle')
      return
    }
    if (!containerReady) {
      setState('idle')
      system('容器未就绪：启动容器后会自动连接交互终端')
      return
    }
    connectRef.current(sessionId, false)

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      if (pingRef.current !== null) {
        window.clearInterval(pingRef.current)
        pingRef.current = null
      }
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
    }
  }, [containerReady, sessionId, system])

  useEffect(
    () => () => {
      if (tipTimerRef.current !== null) window.clearTimeout(tipTimerRef.current)
      if (pingRef.current !== null) window.clearInterval(pingRef.current)
    },
    [],
  )

  // ---------------------------------------------------------------- 工具条动作
  const copySelection = async () => {
    const text = termRef.current?.getSelection() ?? ''
    if (!text) {
      notify('没有选中内容')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      notify(`已复制 ${text.length} 字符`)
    } catch {
      system('复制失败（浏览器拒绝剪贴板访问）')
    }
  }

  const clearScreen = () => {
    try {
      termRef.current?.clear()
      notify('已清屏')
    } catch {
      /* ignore */
    }
  }

  const reconnectNow = () => {
    if (!sessionId) return
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const previous = wsRef.current
    wsRef.current = null
    if (previous) {
      manualCloseRef.current.add(previous)
      try {
        previous.close()
      } catch {
        /* ignore */
      }
    }
    attemptRef.current = 0
    connectRef.current(sessionId, false)
  }

  const badge = BADGE[state]
  const badgeText =
    state === 'exited' && exitCode !== null ? `会话已结束 (exit=${exitCode})` : badge.text

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-console-line bg-console-bg">
      <div className="flex flex-wrap items-center gap-2 border-b border-console-line px-2.5 py-1.5">
        <span className={cx('chip', badge.className)}>
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
          {badgeText}
        </span>
        {state === 'open' && mode === 'degraded' && (
          <span className="chip border-amber-500/35 bg-amber-500/15 text-amber-300">
            降级模式（无 TUI）
          </span>
        )}
        {reconnects > 0 && state !== 'exited' && (
          <span className="text-xs text-console-fg/60">已重连 {reconnects} 次</span>
        )}
        {shell && (
          <span className="font-mono text-xs text-console-fg/50">{shell}</span>
        )}
        {tip && <span className="text-xs text-emerald-300">{tip}</span>}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border border-console-line px-1.5 py-0.5 text-xs text-console-fg/70 transition hover:bg-white/5 disabled:opacity-40"
            onClick={() => void copySelection()}
            disabled={!sessionId}
          >
            复制选中
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border border-console-line px-1.5 py-0.5 text-xs text-console-fg/70 transition hover:bg-white/5 disabled:opacity-40"
            onClick={clearScreen}
            disabled={!sessionId}
          >
            清屏
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border border-console-line px-1.5 py-0.5 text-xs text-console-fg/70 transition hover:bg-white/5 disabled:opacity-40"
            onClick={reconnectNow}
            disabled={!sessionId || !containerReady || state === 'reconnecting'}
          >
            重连
          </button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div ref={hostRef} className="h-full w-full px-1.5 py-1" />
        {(!sessionId || !containerReady) && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 text-console-fg/40">
            <PlugZap className="h-5 w-5" />
            <span className="text-sm">
              {sessionId ? '容器未就绪，启动后可打开交互终端' : '未选择会话'}
            </span>
          </div>
        )}
      </div>
    </div>
  )
  },
)

export default InteractiveTerminal
