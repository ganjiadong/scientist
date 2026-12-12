import { useState } from 'react'
import { Bot } from 'lucide-react'

import type {
  AgentSessionApproveResponse,
  AgentSessionRejectResponse,
  AgentSessionView,
} from '../../api/types'
import { cx } from '../../lib/format'
import type { ToastApi } from '../Toast'
import SessionDetail from './SessionDetail'
import SessionList from './SessionList'

export interface AgentConsolePanelProps {
  /** 任务级：只看该 run 的会话（PipelinePage 用） */
  pipelineId?: string
  /** 项目级：该项目的全部会话，含 standalone（ExperimentWorkbenchPage 用） */
  projectId?: string
  /** 已知容器会话 id（工作台传），终端页签省一次查表 */
  containerSessionId?: string | null
  /**
   * 编排推进模式（`PipelinePage` 传 `detail.execution_mode`）。
   * 非 `manual` 时顶部给一行淡色提示：自动模式下 Agent 不会停靠等审批。
   */
  executionMode?: string | null
  /** 列表轮询里 `status==='awaiting_input'` 的会话数（收起按钮的琥珀色徽标用） */
  onPendingCountChange?: (count: number) => void
  /** 顶层 toast（approve / reject 的反馈文案） */
  toast?: ToastApi
  className?: string
}

/**
 * Agent 控制台（节点审批台）容器：左列表 / 右详情。
 *
 * - 列表：1.2s 轮询摘要（不建 WS）；
 * - 详情：首次 REST + 事件流 WS（`/api/v1/agent-sessions/:id/events/ws`），
 *   多个打开过的会话由 `sessionEventHub` 保留至多 3 条连接（LRU）；
 * - 审批：「通过并继续」/「退回重做」成功后按后端返回切会话（`next_session` /
 *   `result.session.session_id`），并把提示交给顶层 toast。
 */
export function AgentConsolePanel({
  pipelineId,
  projectId,
  containerSessionId,
  executionMode,
  onPendingCountChange,
  toast,
  className,
}: AgentConsolePanelProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null)

  /** 列表首次有数据时自动选中「最需要看的那个」：running → awaiting_input → 最新 */
  const handleItems = (items: AgentSessionView[]) => {
    onPendingCountChange?.(items.filter((item) => item.status === 'awaiting_input').length)
    if (selectedId && items.some((item) => item.session_id === selectedId)) return
    if (items.length === 0) {
      if (selectedId !== null) setSelectedId(null)
      return
    }
    const pick =
      items.find((item) => item.status === 'running') ??
      items.find((item) => item.status === 'awaiting_input') ??
      items[0]
    if (pick) setSelectedId(pick.session_id)
  }

  /** 「通过并继续」：有 `next_session` 就切过去（下一节点已就绪） */
  const handleApproved = (result: AgentSessionApproveResponse) => {
    const next = result.next_session
    if (next) {
      setSelectedId(next.session_id)
      toast?.push('已放行，下一节点已就绪', 'success')
      return
    }
    toast?.push('已放行', 'success')
  }

  /** 「退回重做」：切到重做会话（`session.session_id`） */
  const handleRejected = (result: AgentSessionRejectResponse) => {
    setSelectedId(result.session.session_id)
    toast?.push('已退回重做', 'success')
  }

  return (
    <div className={cx('flex min-h-0 flex-1 flex-col gap-1.5', className)}>
      {executionMode !== undefined && executionMode !== null && executionMode !== 'manual' && (
        <div className="rounded-md border border-line bg-surface/40 px-2 py-1 text-[10px] leading-relaxed text-ink-500">
          当前为自动模式；若要逐个 Agent 审批，请切到手动审阅
        </div>
      )}

      <div className="flex min-h-0 flex-1 gap-2">
        <div className="card flex w-[240px] min-w-[200px] shrink-0 flex-col overflow-hidden p-1.5">
          <SessionList
            pipelineId={pipelineId ?? null}
            projectId={projectId ?? null}
            selectedId={selectedId}
            onSelect={setSelectedId}
            onItemsChange={handleItems}
          />
        </div>

        <div className="card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-2">
          {selectedId ? (
            <SessionDetail
              key={selectedId}
              sessionId={selectedId}
              containerSessionId={containerSessionId ?? null}
              onApproved={handleApproved}
              onRejected={handleRejected}
            />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 text-center text-[11px] text-ink-500">
              <Bot className="h-6 w-6 text-violet-400/60" />
              <span>左侧选择一个 Agent 会话</span>
              <span className="max-w-sm leading-relaxed text-ink-300">
                控制台提供：流式对话与回执、工具调用记录、会话上下文与用量、节点审批（通过并继续 /
                退回重做）、生命周期按钮（start/pause/resume/stop/restart）、容器内交互终端、原始事件帧。
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default AgentConsolePanel
