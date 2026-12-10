import '@xterm/xterm/css/xterm.css'

import { useCallback, useEffect, useRef, useState } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import { Download, History, PlugZap } from 'lucide-react'

import { fetchTaskLogs, taskLogsSocketUrl } from '../api'
import { errorText } from '../api/client'
import { cx } from '../lib/format'

type ConnState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'finished' | 'denied' | 'error'

const TAIL_BYTES = 204800
const MAX_BACKOFF_MS = 10000
const HISTORY_LIMIT = 1024 * 1024

const BADGE: Record<ConnState, { text: string; className: string }> = {
  idle: { text: '未选择任务', className: 'border-line bg-surface text-ink-500' },
  connecting: { text: '连接中…', className: 'border-amber-500/35 bg-amber-500/15 text-amber-300' },
  open: { text: '已连接', className: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300' },
  reconnecting: { text: '重连中', className: 'border-amber-500/35 bg-amber-500/15 text-amber-300' },
  finished: { text: '已完成', className: 'border-sky-500/35 bg-sky-500/15 text-sky-300' },
  denied: { text: '鉴权被拒', className: 'border-rose-500/40 bg-rose-500/15 text-rose-300' },
  error: { text: '连接异常', className: 'border-rose-500/40 bg-rose-500/15 text-rose-300' },
}

export interface TerminalLogViewerProps {
  taskId: string | null
  command?: string
}

/**
 * `xterm.js` 实时日志终端（偏移量断线续传）。
 *
 * 性能要点：`onmessage` 里**只**把增量写进 xterm（`term.write`），绝不 `setState`，
 * 因此每秒数千行的日志不会触发 React 重渲染；只有连接状态这种低频信息才进 state。
 */
export function TerminalLogViewer({ taskId, command }: TerminalLogViewerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const openedRef = useRef(false)
  const pendingWritesRef = useRef<string[]>([])
  const wsRef = useRef<WebSocket | null>(null)
  /** 已确认落盘的字节偏移；null 表示尚未收到任何帧（首连用 tail 回看） */
  const offsetRef = useRef<number | null>(null)
  const attemptRef = useRef(0)
  const timerRef = useRef<number | null>(null)
  const activeTaskRef = useRef<string | null>(null)
  const eofRef = useRef(false)
  const manualCloseRef = useRef<Set<WebSocket>>(new Set())
  const connectRef = useRef<(target: string, from: number | null) => void>(() => undefined)

  const [state, setState] = useState<ConnState>('idle')
  const [exitCode, setExitCode] = useState<number | null>(null)
  const [reconnects, setReconnects] = useState(0)
  const [busy, setBusy] = useState(false)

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
      writeTerminal(`\r\n\x1b[38;5;245m[scs] ${text}\x1b[0m\r\n`)
    },
    [writeTerminal],
  )

  // ---------------------------------------------------------------- 终端初始化
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let disposed = false
    let rafId: number | null = null

    const term = new Terminal({
      convertEol: false,
      disableStdin: true,
      cursorBlink: false,
      fontSize: 12,
      lineHeight: 1.25,
      scrollback: 20000,
      fontFamily: '"JetBrains Mono", Consolas, "Cascadia Mono", ui-monospace, monospace',
      theme: {
        background: '#090D14',
        foreground: '#d6deeb',
        cursor: '#090D14',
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
        }
      } catch {
        /* 容器布局尚未就绪时跳过，等待下一次 ResizeObserver/rAF */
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
  const connect = (target: string, fromOffset: number | null) => {
    const socket = new WebSocket(taskLogsSocketUrl(target, fromOffset, TAIL_BYTES))
    wsRef.current = socket
    setState(fromOffset === null ? 'connecting' : 'reconnecting')

    socket.onopen = () => {
      attemptRef.current = 0
      setState('open')
    }

    socket.onmessage = (event: MessageEvent) => {
      let frame: {
        type?: string
        data?: string
        next_offset?: number
        status?: string
        exit_code?: number | null
      }
      try {
        frame = JSON.parse(String(event.data)) as typeof frame
      } catch {
        return
      }
      if (frame.type === 'log') {
        if (typeof frame.next_offset === 'number') offsetRef.current = frame.next_offset
        // 高频路径：直接写 xterm，绝不进入 React state
        writeTerminal(String(frame.data ?? ''))
        return
      }
      if (frame.type === 'heartbeat') {
        if (typeof frame.next_offset === 'number') offsetRef.current = frame.next_offset
        return
      }
      if (frame.type === 'eof') {
        eofRef.current = true
        if (typeof frame.next_offset === 'number') offsetRef.current = frame.next_offset
        setExitCode(typeof frame.exit_code === 'number' ? frame.exit_code : null)
        setState('finished')
        manualCloseRef.current.add(socket)
        socket.close()
      }
    }

    socket.onclose = (event: CloseEvent) => {
      if (wsRef.current === socket) wsRef.current = null
      if (manualCloseRef.current.delete(socket)) return
      if (eofRef.current || activeTaskRef.current !== target) return
      if (event.code === 4401 || event.code === 4403 || event.code === 4404) {
        setState('denied')
        system(
          event.code === 4403
            ? '来源 IP 不在白名单内，日志流被拒绝'
            : event.code === 4404
              ? '任务不存在（可能已被清理）'
              : '会话鉴权失败，请重新登录',
        )
        return
      }
      const attempt = attemptRef.current + 1
      attemptRef.current = attempt
      const delay = Math.min(1000 * 2 ** (attempt - 1), MAX_BACKOFF_MS)
      setState('reconnecting')
      setReconnects((value) => value + 1)
      system(
        `连接中断（code=${event.code || 'n/a'}），${Math.round(delay / 1000)}s 后从 offset=${
          offsetRef.current ?? 'tail'
        } 续传`,
      )
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        connectRef.current(target, offsetRef.current)
      }, delay)
    }
  }
  connectRef.current = connect

  const restart = (target: string, fromOffset: number | null) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const socket = wsRef.current
    wsRef.current = null
    if (socket) {
      manualCloseRef.current.add(socket)
      socket.close()
    }
    eofRef.current = false
    attemptRef.current = 0
    activeTaskRef.current = target
    connectRef.current(target, fromOffset)
  }

  useEffect(() => {
    eofRef.current = false
    offsetRef.current = null
    attemptRef.current = 0
    setExitCode(null)
    setReconnects(0)
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const previous = wsRef.current
    wsRef.current = null
    if (previous) {
      manualCloseRef.current.add(previous)
      previous.close()
    }
    pendingWritesRef.current = []
    if (openedRef.current) {
      try {
        termRef.current?.reset()
      } catch {
        /* ignore */
      }
    }

    if (!taskId) {
      activeTaskRef.current = null
      setState('idle')
      return
    }
    activeTaskRef.current = taskId
    connectRef.current(taskId, null)

    return () => {
      activeTaskRef.current = null
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      const socket = wsRef.current
      wsRef.current = null
      if (socket) {
        manualCloseRef.current.add(socket)
        socket.close()
      }
    }
  }, [taskId])

  // ---------------------------------------------------------------- 工具栏动作
  const loadFullHistory = async () => {
    if (!taskId) return
    setBusy(true)
    try {
      const result = await fetchTaskLogs(taskId, 0, HISTORY_LIMIT)
      const term = termRef.current
      pendingWritesRef.current = []
      if (openedRef.current) {
        try {
          term?.reset()
        } catch {
          /* ignore */
        }
      }
      if (result.data) writeTerminal(result.data)
      offsetRef.current = result.next_offset
      if (result.eof) {
        eofRef.current = true
        setExitCode(result.exit_code)
        setState('finished')
        system(`已加载完整历史（${result.size} 字节，任务 ${result.status}）`)
      } else {
        system(`已加载历史至 offset=${result.next_offset}，从该偏移继续实时续传`)
        restart(taskId, result.next_offset)
      }
    } catch (caught) {
      system(`加载历史日志失败：${errorText(caught)}`)
    } finally {
      setBusy(false)
    }
  }

  const downloadLog = async () => {
    if (!taskId) return
    setBusy(true)
    try {
      const result = await fetchTaskLogs(taskId, 0, HISTORY_LIMIT)
      const blob = new Blob([result.data], { type: 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${taskId}.log`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
    } catch (caught) {
      system(`下载日志失败：${errorText(caught)}`)
    } finally {
      setBusy(false)
    }
  }

  const badge = BADGE[state]
  const badgeText =
    state === 'finished' && exitCode !== null ? `已完成 (exit=${exitCode})` : badge.text

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-console-line bg-console-bg">
      <div className="flex flex-wrap items-center gap-2 border-b border-console-line px-2.5 py-1.5">
        <span className={cx('chip', badge.className)}>
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
          {badgeText}
        </span>
        {reconnects > 0 && state !== 'finished' && (
          <span className="text-[10px] text-console-fg/60">已重连 {reconnects} 次</span>
        )}
        {offsetRef.current !== null && (
          <span className="font-mono text-[10px] text-console-fg/40">offset {offsetRef.current}</span>
        )}
        {command && (
          <span
            className="max-w-[40%] truncate font-mono text-[10px] text-console-fg/60"
            title={command}
          >
            $ {command}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border border-console-line px-1.5 py-0.5 text-[10px] text-console-fg/70 transition hover:bg-white/5 disabled:opacity-40"
            onClick={() => void loadFullHistory()}
            disabled={!taskId || busy}
          >
            <History className="h-3 w-3" />
            加载完整历史日志
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border border-console-line px-1.5 py-0.5 text-[10px] text-console-fg/70 transition hover:bg-white/5 disabled:opacity-40"
            onClick={() => void downloadLog()}
            disabled={!taskId || busy}
          >
            <Download className="h-3 w-3" />
            下载 .log
          </button>
        </div>
      </div>

      <div className="relative min-h-0 flex-1">
        <div ref={hostRef} id="scs-task-terminal" className="h-full w-full px-1.5 py-1" />
        {!taskId && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 text-console-fg/40">
            <PlugZap className="h-5 w-5" />
            <span className="text-[11px]">在左侧时间线选择命令，或在下方提交新命令</span>
          </div>
        )}
      </div>
    </div>
  )
}

export default TerminalLogViewer
