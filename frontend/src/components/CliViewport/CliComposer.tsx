/**
 * Phase 3 · CLI 原生输入区（`<CliComposer />`）
 *
 * 三个 CLI 原生交互能力：
 * 1. **`/` Slash 命令补全**：上下键选择 + 回车执行（`/runner` `/sandbox` `/interrupt` `/tui`
 *    `/restart` `/help`），执行逻辑由上层注入（`onSlash`）；
 * 2. **`@` 工作区文件补全**：输入 `@` 触发检索（`onSearchFiles`，缺省不启用），方向键插入相对路径；
 * 3. **优雅中断**：会话 running 时右侧显示红色 `中断 (Esc / Ctrl+C)`，输入框里按 `Esc` / `Ctrl+C`
 *    直接触发 `POST /:id/interrupt`（不销毁会话）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CornerDownLeft, Loader2, Send, SquareSlash, StopCircle } from 'lucide-react'

import type { AgentSessionView } from '../../api/types'
import { cx } from '../../lib/format'

export interface CliSlashCommand {
  name: string
  /** 展示用参数提示（`<codex|claude_code|dsh>`） */
  args?: string
  description: string
}

const SESSION_STATUS_LABEL: Record<string, string> = {
  created: '待启动',
  running: '进行中',
  idle: '已完成',
  awaiting_input: '待你确认',
  paused: '已暂停',
  stopped: '已完成',
  failed: '失败',
}

/** 内置命令表（`/help` 与补全菜单共用一份） */
export const CLI_SLASH_COMMANDS: readonly CliSlashCommand[] = [
  { name: 'runner', args: '<codex|claude_code|dsh|antigravity|custom_cli>', description: '热切换 CLI（会话运行中需先中断）' },
  { name: 'sandbox', args: '<read_only|workspace_write|danger_full_access>', description: '更新本会话沙箱档位' },
  { name: 'interrupt', description: '优雅中断当前 turn（SIGINT，保留会话）' },
  { name: 'tui', description: '切到「原生终端 TUI」视图（容器内真实 CLI）' },
  { name: 'restart', description: '重置会话（派生新会话，可选保留 transcript）' },
  { name: 'help', description: '显示内置命令说明' },
]

export interface CliComposerProps {
  session: AgentSessionView | null
  /** 正在发送 */
  busy?: boolean
  /** 当前 turn 是否在跑（决定「中断」按钮） */
  running: boolean
  onSend: (text: string) => void | Promise<void>
  onInterrupt: () => void | Promise<void>
  onSlash: (command: CliSlashCommand, argument: string) => void | Promise<void>
  /** `@` 补全：返回工作区相对路径（缺省不启用） */
  onSearchFiles?: (query: string) => Promise<string[]>
  disabled?: boolean
  placeholder?: string
  notice?: string | null
  error?: string | null
}

interface Trigger {
  kind: 'slash' | 'file'
  /** 触发字符的下标 */
  start: number
  /** 触发字符之后的查询串 */
  query: string
}

/** 从 `(text, caret)` 推断当前是否在补全上下文中 */
export function detectTrigger(text: string, caret: number): Trigger | null {
  const before = text.slice(0, caret)
  const slash = before.lastIndexOf('/')
  if (slash >= 0) {
    const head = before.slice(0, slash)
    const isStart = head.trim().length === 0
    const query = before.slice(slash + 1)
    if (isStart && !/\s/.test(query)) return { kind: 'slash', start: slash, query }
  }
  const at = before.lastIndexOf('@')
  if (at >= 0 && (at === 0 || /\s/.test(before.slice(at - 1, at)))) {
    const query = before.slice(at + 1)
    if (!/\s/.test(query)) return { kind: 'file', start: at, query }
  }
  return null
}

export function CliComposer({
  session,
  busy = false,
  running,
  onSend,
  onInterrupt,
  onSlash,
  onSearchFiles,
  disabled = false,
  placeholder,
  notice,
  error,
}: CliComposerProps) {
  const [draft, setDraft] = useState('')
  const [caret, setCaret] = useState(0)
  const [active, setActive] = useState(0)
  const [files, setFiles] = useState<string[]>([])
  const [loadingFiles, setLoadingFiles] = useState(false)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const trigger = useMemo(() => detectTrigger(draft, caret), [draft, caret])

  const slashMatches = useMemo(() => {
    if (!trigger || trigger.kind !== 'slash') return []
    const query = trigger.query.toLowerCase()
    return CLI_SLASH_COMMANDS.filter((command) => command.name.startsWith(query))
  }, [trigger])

  useEffect(() => {
    setActive(0)
  }, [trigger?.kind, trigger?.query])

  // `@` 补全：查询串变化时检索（300ms 去抖）
  useEffect(() => {
    if (!trigger || trigger.kind !== 'file' || !onSearchFiles) {
      setFiles([])
      return
    }
    const query = trigger.query
    let disposed = false
    setLoadingFiles(true)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const found = await onSearchFiles(query)
          if (!disposed) setFiles(found.slice(0, 12))
        } catch {
          if (!disposed) setFiles([])
        } finally {
          if (!disposed) setLoadingFiles(false)
        }
      })()
    }, 300)
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [trigger, onSearchFiles])

  const applyCompletion = useCallback(
    (value: string, replaceTo: number) => {
      const current = trigger
      if (!current) return
      const head = draft.slice(0, current.start)
      const tail = draft.slice(replaceTo)
      const next = `${head}${value}${tail}`
      setDraft(next)
      const nextCaret = head.length + value.length
      setCaret(nextCaret)
      requestAnimationFrame(() => {
        const area = areaRef.current
        if (!area) return
        area.focus()
        area.setSelectionRange(nextCaret, nextCaret)
      })
    },
    [draft, trigger],
  )

  const runSlash = async (command: CliSlashCommand) => {
    const rest = trigger && trigger.kind === 'slash' ? draft.slice(trigger.start).replace(/^\/\S*\s*/, '') : ''
    setDraft('')
    setCaret(0)
    await onSlash(command, rest.trim())
  }

  const submit = async () => {
    const text = draft.trim()
    if (!text || busy || disabled) return
    setDraft('')
    setCaret(0)
    await onSend(text)
  }

  const onKeyDown = async (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 优雅中断：Esc / Ctrl+C（会话在跑时）
    if ((event.key === 'Escape' || (event.key === 'c' && event.ctrlKey)) && running) {
      event.preventDefault()
      await onInterrupt()
      return
    }
    const menuOpen = slashMatches.length > 0 || files.length > 0
    if (menuOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const length = slashMatches.length > 0 ? slashMatches.length : files.length
      setActive((value) => (event.key === 'ArrowDown' ? (value + 1) % length : (value - 1 + length) % length))
      return
    }
    if (event.key === 'Tab' && trigger) {
      event.preventDefault()
      if (trigger.kind === 'slash' && slashMatches[0]) {
        applyCompletion(`/${slashMatches[Math.min(active, slashMatches.length - 1)]!.name} `, caret)
      } else if (trigger.kind === 'file' && files.length > 0) {
        applyCompletion(`@${files[Math.min(active, files.length - 1)]} `, caret)
      }
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (slashMatches.length > 0) {
        await runSlash(slashMatches[Math.min(active, slashMatches.length - 1)]!)
        return
      }
      if (files.length > 0 && trigger?.kind === 'file') {
        applyCompletion(`@${files[Math.min(active, files.length - 1)]} `, caret)
        return
      }
      await submit()
    }
  }

  const canSend = session ? session.allowed_actions.includes('input') : false
  const sendDisabled = disabled || busy || (!canSend && !running)

  return (
    <div className="border-t border-line bg-panel">
      {(slashMatches.length > 0 || files.length > 0) && (
        <div className="max-h-52 overflow-auto border-b border-line bg-console-bg py-1">
          {slashMatches.map((command, index) => (
            <button
              key={command.name}
              type="button"
              className={cx(
                'flex w-full items-center gap-2 px-2 py-1 text-left font-mono text-sm',
                index === active ? 'bg-surface text-sky-300' : 'text-ink-700 hover:bg-surface/60',
              )}
              onMouseDown={(event) => {
                event.preventDefault()
                void runSlash(command)
              }}
            >
              <SquareSlash className="h-3 w-3 shrink-0 text-ink-500" />
              <span className="shrink-0">/{command.name}</span>
              {command.args ? <span className="shrink-0 text-ink-300">{command.args}</span> : null}
              <span className="ml-auto truncate text-xs text-ink-500">{command.description}</span>
            </button>
          ))}
          {files.map((file, index) => (
            <button
              key={file}
              type="button"
              className={cx(
                'flex w-full items-center gap-2 px-2 py-1 text-left font-mono text-sm',
                index === active ? 'bg-surface text-sky-300' : 'text-ink-700 hover:bg-surface/60',
              )}
              onMouseDown={(event) => {
                event.preventDefault()
                applyCompletion(`@${file} `, caret)
              }}
            >
              <span className="truncate">{file}</span>
            </button>
          ))}
          {loadingFiles ? (
            <div className="flex items-center gap-1.5 px-2 py-1 font-mono text-xs text-ink-500">
              <Loader2 className="h-3 w-3 animate-spin" />
              检索工作区文件…
            </div>
          ) : null}
        </div>
      )}

      <div className="flex items-end gap-2 px-2 py-1.5">
        <textarea
          ref={areaRef}
          className="input min-h-[38px] max-h-40 flex-1 resize-y font-mono text-sm leading-[1.5]"
          rows={draft.includes('\n') ? undefined : 1}
          value={draft}
          placeholder={
            placeholder ??
            (running
              ? '运行中：输入补充指令或修改意见，回车发送（下一个检查点生效）'
              : '直接输入指令或修改意见，回车发送')
          }
          onChange={(event) => {
            setDraft(event.target.value)
            setCaret(event.target.selectionStart ?? event.target.value.length)
          }}
          onKeyDown={(event) => void onKeyDown(event)}
          onClick={(event) => setCaret((event.target as HTMLTextAreaElement).selectionStart ?? 0)}
          disabled={disabled}
        />
        {running ? (
          <button
            type="button"
            className="btn btn-danger shrink-0 !py-2"
            onClick={() => void onInterrupt()}
            title="向 CLI 子进程发 SIGINT（也可以按 Esc / Ctrl+C）"
          >
            <StopCircle className="h-4 w-4" />
            停止 / 中断
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-primary shrink-0 !py-1.5"
          disabled={sendDisabled || !draft.trim()}
          onClick={() => void submit()}
          title="Enter 发送 · Shift+Enter 换行"
        >
          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
          {running ? '插话' : '发送'}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 px-2 pb-1 font-mono text-xs text-ink-300">
        <span className="inline-flex items-center gap-1">
          <CornerDownLeft className="h-3 w-3" />
          Enter 发送 · Shift+Enter 换行
        </span>
        <span>/ 命令</span>
        <span>@ 文件</span>
        {running ? <span className="text-rose-300">Esc 中断</span> : null}
        {notice ? <span className="ml-auto text-emerald-300">{notice}</span> : null}
        {error ? <span className="ml-auto text-rose-300">{error}</span> : null}
        {!notice && !error && !canSend ? (
          <span className="ml-auto text-ink-300">
            当前状态「{SESSION_STATUS_LABEL[session?.status ?? ''] ?? session?.status ?? '—'}」不接受输入
            （可先点「恢复」或使用 /interrupt）
          </span>
        ) : null}
      </div>
    </div>
  )
}

export default CliComposer
