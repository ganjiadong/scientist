/**
 * 「绑定容器终端」页签（Phase 1 重构）
 *
 * 直接挂载项目已有的真 PTY 交互终端（`<InteractiveTerminal />` →
 * `/api/v1/sessions/:id/terminal/ws`），不再展示历史命令任务列表，
 * 也不再依赖轮询式日志查看器。
 *
 * 快捷命令栏只做一件事：把命令通过 `InteractiveTerminalHandle.sendCommand`
 * 写入 PTY（自动补 `\r`），并在提交后立即清空输入框、把焦点交还输入区。
 */
import { useRef, useState } from 'react'
import { ArrowUpRight, Box, CornerDownLeft, Send, Terminal as TerminalIcon } from 'lucide-react'

import type { PipelineDetailResponse } from '../../api/types'
import InteractiveTerminal, {
  type InteractiveTerminalHandle,
} from '../../components/InteractiveTerminal'
import { cx } from '../../lib/format'

const QUICK_COMMANDS = ['nvidia-smi', 'ls -la /workspace', 'df -h'] as const

const CONTAINER_STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  created: '已创建',
  pending: '启动中',
  stopped: '已停止',
  exited: '已退出',
  failed: '启动失败',
}

export interface LinkedContainerTabProps {
  detail: PipelineDetailResponse
  onOpenSession: (sessionId: string) => void
}

export default function LinkedContainerTab({ detail, onOpenSession }: LinkedContainerTabProps) {
  const terminalRef = useRef<InteractiveTerminalHandle | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  /** 初始必须为空：不再预填任何示例命令 */
  const [cmdInput, setCmdInput] = useState('')

  const sess = detail.linked_session
  const running = sess?.status === 'running'

  /** 提交一行命令：写入 PTY 后立刻清空输入框并把焦点交还输入区 */
  const submitCommand = () => {
    const cmd = cmdInput.trim()
    if (!cmd) return
    terminalRef.current?.sendCommand(cmd)
    setCmdInput('')
    inputRef.current?.focus()
  }

  /** 快捷命令直接执行（保留用户正在输入的内容，不覆盖草稿） */
  const runQuickCommand = (cmd: string) => {
    terminalRef.current?.sendCommand(cmd)
    inputRef.current?.focus()
  }

  if (!detail.linked_session_id || !sess) {
    return (
      <div className="card flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <Box className="h-9 w-9 text-ink-300" />
        <div className="text-base font-semibold text-ink-900">当前任务还没有绑定容器</div>
        <div className="max-w-xl text-sm leading-relaxed text-ink-500">
          流水线任务会绑定所属项目的 1:1 隔离容器。启动流水线（或先在「项目与容器」中启动项目容器）后，
          这里会自动出现可交互的真 PTY 终端。
        </div>
      </div>
    )
  }

  const containerName = sess.effective_config.container_name ?? sess.id
  const image = sess.effective_config.image ?? '—'
  const gpuIds = sess.gpu_ids ?? []
  const statusLabel = CONTAINER_STATUS_LABEL[sess.status] ?? sess.status

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      {/* 精简容器信息条 */}
      <div className="card flex flex-wrap items-center gap-2.5 px-3 py-2">
        <Box className={cx('h-4 w-4 shrink-0', running ? 'text-emerald-400' : 'text-ink-400')} />
        <span className="font-mono text-sm font-semibold text-ink-900" title={containerName}>
          {containerName}
        </span>
        <span
          className={cx(
            'chip',
            running
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : sess.status === 'failed'
                ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                : 'border-amber-500/40 bg-amber-500/15 text-amber-300',
          )}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
          {statusLabel}
        </span>
        <span className="chip border-sky-500/35 bg-sky-500/15 font-mono text-sky-300">
          GPU {gpuIds.length > 0 ? gpuIds.join(',') : 'CPU'}
        </span>
        <span className="hidden truncate font-mono text-xs text-ink-500 md:inline" title={image}>
          镜像 {image}
        </span>
        <button
          type="button"
          className="btn ml-auto !py-1.5"
          onClick={() => onOpenSession(sess.id)}
          title="在实验工作台查看该容器的文件、日志与终端"
        >
          在实验工作台打开
          <ArrowUpRight className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 真 PTY 交互终端（全宽） */}
      <div className="min-h-0 min-w-0 flex-1">
        <InteractiveTerminal
          ref={terminalRef}
          sessionId={sess.id}
          containerReady={running}
        />
      </div>

      {/* 快捷命令栏：输入为空起始，提交后立即清空 */}
      <div className="card flex flex-wrap items-center gap-2 px-3 py-2">
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-ink-500">
          <TerminalIcon className="h-3.5 w-3.5" />
          快捷命令
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {QUICK_COMMANDS.map((command) => (
            <button
              key={command}
              type="button"
              className="btn !px-2.5 !py-1 font-mono !text-xs"
              disabled={!running}
              onClick={() => runQuickCommand(command)}
              title={running ? `发送到容器终端：${command}` : '容器未运行，无法发送命令'}
            >
              {command}
            </button>
          ))}
        </div>
        <div className="ml-auto flex min-w-[260px] flex-1 items-center gap-2 sm:max-w-xl">
          <span className="font-mono text-sm text-sky-400">$</span>
          <input
            ref={inputRef}
            className="input flex-1 font-mono"
            value={cmdInput}
            onChange={(event) => setCmdInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                submitCommand()
              }
            }}
            placeholder={running ? '输入命令，回车发送到容器终端' : '容器运行后即可下发命令'}
            disabled={!running}
            spellCheck={false}
          />
          <button
            type="button"
            className="btn btn-primary shrink-0"
            disabled={!running || !cmdInput.trim()}
            onClick={submitCommand}
            title="回车发送；发送后输入框会自动清空"
          >
            {running ? <Send className="h-3.5 w-3.5" /> : <TerminalIcon className="h-3.5 w-3.5" />}
            发送
          </button>
        </div>
        <span className="inline-flex w-full items-center gap-1 text-xs text-ink-300">
          <CornerDownLeft className="h-3 w-3" />
          命令会直接写入容器 PTY 执行；发送后输入框立即清空，可继续输入下一条。
        </span>
      </div>
    </div>
  )
}
