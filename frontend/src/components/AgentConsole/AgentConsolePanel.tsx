/**
 * Agent 控制台（当前阶段 Agent）：左列表 / 右详情。
 *
 * Phase 2 交互优化：
 * - 默认「自动跟随当前阶段」：轮询发现新的 running / awaiting_input 会话时自动切过去；
 * - 用户手动点开历史阶段会话后暂停自动跳转，并给出一键「回到当前阶段」；
 * - 左侧阶段会话栏可一键折叠（默认 260px）；
 * - 流水线尚未启动且没有会话时，展示大号「立即启动流水线」主按钮。
 */
import { useMemo, useRef, useState } from 'react'
import { Bot, Play } from 'lucide-react'

import type {
  AgentRoleListResponse,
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
  /** 流水线尚未启动时的空态主按钮（一键启动） */
  onStartPipeline?: () => void
  /** 流水线当前状态（用于空态文案：pending = 尚未启动） */
  pipelineStatus?: string | null
  /** 角色表（把 role_id 映射成中文角色名；可选） */
  roles?: AgentRoleListResponse | null
  /** 顶层 toast（approve / reject 的反馈文案） */
  toast?: ToastApi
  className?: string
}

function isActiveSession(session: AgentSessionView): boolean {
  return session.status === 'running' || session.status === 'awaiting_input'
}

/** 「当前最需要看的会话」：待确认 > 进行中 > 最高阶段 > 最新 */
function pickCurrentSession(items: AgentSessionView[]): AgentSessionView | null {
  if (items.length === 0) return null
  const active = items.filter(isActiveSession)
  const pool = active.length > 0 ? active : items
  return [...pool].sort((a, b) => {
    if (isActiveSession(a) !== isActiveSession(b)) return isActiveSession(a) ? -1 : 1
    if (a.status !== b.status) {
      if (a.status === 'awaiting_input') return -1
      if (b.status === 'awaiting_input') return 1
    }
    if (a.stage !== b.stage) return b.stage - a.stage
    return a.created_at < b.created_at ? 1 : -1
  })[0]!
}

export function AgentConsolePanel({
  pipelineId,
  projectId,
  containerSessionId,
  executionMode,
  onPendingCountChange,
  onStartPipeline,
  pipelineStatus,
  roles,
  toast,
  className,
}: AgentConsolePanelProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [items, setItems] = useState<AgentSessionView[]>([])
  /** 默认开启自动跟随当前阶段；手动查看历史会话后暂停 */
  const [autoFollow, setAutoFollow] = useState(true)
  const [listCollapsed, setListCollapsed] = useState(false)
  /** 上一轮出现过的活跃会话 id：用来识别「新出现」的 running / awaiting_input */
  const seenActiveRef = useRef<Set<string>>(new Set())

  const pendingCount = useMemo(
    () => items.filter((item) => item.status === 'awaiting_input').length,
    [items],
  )
  const currentSession = useMemo(() => pickCurrentSession(items), [items])
  const selectedSession = items.find((item) => item.session_id === selectedId) ?? null
  const selectedRoleName =
    roles?.items.find((role) => role.role_id === selectedSession?.role_id)?.display_name ?? null
  const viewingHistorical = Boolean(
    !autoFollow && currentSession && selectedId && selectedId !== currentSession.session_id,
  )

  const handleItems = (fresh: AgentSessionView[]) => {
    setItems(fresh)
    const pending = fresh.filter((item) => item.status === 'awaiting_input').length
    onPendingCountChange?.(pending)
    if (fresh.length === 0) {
      setSelectedId(null)
      return
    }

    const activeIds = fresh.filter(isActiveSession).map((item) => item.session_id)
    const hasNewActive = activeIds.some((id) => !seenActiveRef.current.has(id))
    seenActiveRef.current = new Set(activeIds)

    if (!autoFollow) {
      // 暂停跟随：保留用户选中的历史会话；会话消失时回落到当前阶段
      if (!selectedId || !fresh.some((item) => item.session_id === selectedId)) {
        setSelectedId(pickCurrentSession(fresh)?.session_id ?? null)
      }
      return
    }

    const selected = selectedId ? fresh.find((item) => item.session_id === selectedId) ?? null : null
    // 待确认优先：出现 awaiting_input 时立刻切过去，避免审批被漏看
    const awaiting = pickCurrentSession(fresh.filter((item) => item.status === 'awaiting_input'))
    if (awaiting && selected?.status !== 'awaiting_input') {
      setSelectedId(awaiting.session_id)
      return
    }
    // 当前选中的仍是活跃会话、且没有新会话出现：保持不动，避免并发 Agent 来回跳
    if (selected && isActiveSession(selected) && !hasNewActive) return
    // 新出现的 running / awaiting_input，或当前选中已结束：切到当前阶段
    const next = pickCurrentSession(fresh)
    if (next && next.session_id !== selectedId) setSelectedId(next.session_id)
  }

  const handleManualSelect = (sessionId: string) => {
    setSelectedId(sessionId)
    const target = items.find((item) => item.session_id === sessionId) ?? null
    // 只有查看非活跃（历史/已完成）会话时才暂停自动跳转
    if (target && !isActiveSession(target)) setAutoFollow(false)
  }

  const backToCurrent = () => {
    setAutoFollow(true)
    if (currentSession) setSelectedId(currentSession.session_id)
  }

  /** 「通过并继续」：有 `next_session` 就切过去（下一节点已就绪） */
  const handleApproved = (result: AgentSessionApproveResponse) => {
    const next = result.next_session
    if (next) {
      setAutoFollow(true)
      setSelectedId(next.session_id)
      toast?.push('已放行，下一节点已就绪', 'success')
      return
    }
    toast?.push('已放行', 'success')
  }

  /** 「退回重做」：切到重做会话（`session.session_id`） */
  const handleRejected = (result: AgentSessionRejectResponse) => {
    setAutoFollow(true)
    setSelectedId(result.session.session_id)
    toast?.push('已退回重做', 'success')
  }

  return (
    <div className={cx('flex min-h-0 flex-1 flex-col gap-2', className)}>
      <div className="flex flex-wrap items-center gap-2 px-0.5">
        <Bot className="h-4 w-4 text-violet-400" />
        <span className="text-sm font-semibold text-ink-900">当前阶段 Agent</span>
        <span className="text-xs text-ink-500">
          共 {items.length} 个会话 · 待你确认 {pendingCount}
        </span>
        <button
          type="button"
          onClick={() => {
            if (autoFollow) {
              setAutoFollow(false)
            } else {
              backToCurrent()
            }
          }}
          className={cx(
            'chip transition',
            autoFollow
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : 'border-line bg-surface text-ink-500 hover:text-ink-900',
          )}
          title="开启后会自动跟随当前阶段正在运行 / 待确认的 Agent 会话"
        >
          <span className={cx('h-1.5 w-1.5 rounded-full', autoFollow ? 'bg-emerald-400' : 'bg-ink-300')} />
          {autoFollow ? '自动跟随当前阶段' : '已暂停自动跟随'}
        </button>
        {viewingHistorical && (
          <span className="flex flex-wrap items-center gap-2 text-xs text-amber-200">
            <span className="chip border-amber-500/40 bg-amber-500/15 text-amber-200">
              正在查看历史阶段
            </span>
            <button type="button" className="btn !py-1 !text-xs" onClick={backToCurrent}>
              回到当前阶段
            </button>
          </span>
        )}
      </div>

      {executionMode !== undefined && executionMode !== null && executionMode !== 'manual' && (
        <div className="rounded-md border border-line bg-surface/40 px-2.5 py-1.5 text-xs leading-relaxed text-ink-500">
          当前为自动模式；若要逐个 Agent 审批，请切到手动审阅。
        </div>
      )}

      <div className="flex min-h-0 flex-1 gap-2">
        <div
          className={cx(
            'card flex min-h-0 shrink-0 flex-col overflow-hidden p-1.5 transition-all',
            listCollapsed ? 'w-10' : 'w-[260px]',
          )}
        >
          <SessionList
            pipelineId={pipelineId ?? null}
            projectId={projectId ?? null}
            selectedId={selectedId}
            onSelect={handleManualSelect}
            onItemsChange={handleItems}
            collapsed={listCollapsed}
            onToggleCollapse={() => setListCollapsed((value) => !value)}
          />
        </div>

        <div className="card flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden p-2.5">
          {selectedId ? (
            <SessionDetail
              key={selectedId}
              sessionId={selectedId}
              containerSessionId={containerSessionId ?? null}
              roleDisplayName={selectedRoleName}
              onApproved={handleApproved}
              onRejected={handleRejected}
            />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
              <Bot className="h-9 w-9 text-violet-400/60" />
              {items.length === 0 ? (
                <>
                  <div className="text-base font-semibold text-ink-900">
                    {onStartPipeline
                      ? '流水线还没有启动'
                      : pipelineStatus === 'running'
                        ? '正在等待第一个 Agent'
                        : '还没有 Agent 会话'}
                  </div>
                  <p className="max-w-md text-sm leading-relaxed text-ink-500">
                    {onStartPipeline
                      ? '启动后，当前阶段的 Agent 会自动出现在这里，你可以实时查看它的输出、补充指令并在需要时确认成果。'
                      : pipelineStatus === 'running'
                        ? '流水线已经启动；首个 Agent 会话建立后会自动显示在这里，无需手动刷新。'
                        : '流水线推进到第一个节点后，Agent 会话会自动出现在这里。'}
                  </p>
                  {onStartPipeline && (
                    <button
                      type="button"
                      className="btn btn-primary mt-1 !px-5 !py-2.5 !text-base"
                      onClick={onStartPipeline}
                    >
                      <Play className="h-5 w-5" />
                      立即启动流水线
                    </button>
                  )}
                </>
              ) : (
                <>
                  <div className="text-base font-semibold text-ink-900">
                    {listCollapsed ? '阶段会话已折叠' : '左侧选择一个 Agent 会话'}
                  </div>
                  <p className="max-w-md text-sm leading-relaxed text-ink-500">
                    会话列表会实时刷新；点击「自动跟随当前阶段」可随时回到正在运行的 Agent。
                  </p>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export default AgentConsolePanel
