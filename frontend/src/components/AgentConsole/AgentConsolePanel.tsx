import { useState } from 'react'
import { Bot } from 'lucide-react'

import type { AgentSessionView } from '../../api/types'
import { cx } from '../../lib/format'
import SessionDetail from './SessionDetail'
import SessionList from './SessionList'

export interface AgentConsolePanelProps {
  /** 任务级：只看该 run 的会话（PipelinePage 用） */
  pipelineId?: string
  /** 项目级：该项目的全部会话，含 standalone（ExperimentWorkbenchPage 用） */
  projectId?: string
  /** 已知容器会话 id（工作台传），终端页签省一次查表 */
  containerSessionId?: string | null
  className?: string
}

/**
 * Agent 控制台容器：左列表 / 右详情。
 *
 * - 列表：1.2s 轮询摘要（不建 WS）；
 * - 详情：首次 REST + 事件流 WS（`/api/v1/agent-sessions/:id/events/ws`），
 *   多个打开过的会话由 `sessionEventHub` 保留至多 3 条连接（LRU）。
 */
export function AgentConsolePanel({
  pipelineId,
  projectId,
  containerSessionId,
  className,
}: AgentConsolePanelProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null)

  /** 列表首次有数据时自动选中「最需要看的那个」：running → awaiting_input → 最新 */
  const handleItems = (items: AgentSessionView[]) => {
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

  return (
    <div className={cx('flex min-h-0 flex-1 gap-2', className)}>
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
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 text-center text-[11px] text-ink-500">
            <Bot className="h-6 w-6 text-violet-400/60" />
            <span>左侧选择一个 Agent 会话</span>
            <span className="max-w-sm leading-relaxed text-ink-300">
              控制台提供：流式对话与回执、工具调用记录、会话上下文与用量、生命周期按钮
              （start/pause/resume/stop/restart）、容器内交互终端、原始事件帧。
            </span>
          </div>
        )}
      </div>
    </div>
  )
}

export default AgentConsolePanel
