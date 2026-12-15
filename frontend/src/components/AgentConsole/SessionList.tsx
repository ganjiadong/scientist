import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Loader2, Plus, RefreshCw } from 'lucide-react'

import { fetchAgentRoles } from '../../api'
import { createAgentSession, listAgentSessions } from '../../api/agentSessions'
import { errorText } from '../../api/client'
import type {
  AgentRunnerExecutionTargetView,
  AgentRunnerKindView,
  AgentSessionView,
} from '../../api/types'
import { cx } from '../../lib/format'
import { EXECUTION_TARGET_OPTIONS, RUNNER_KIND_OPTIONS } from '../runnerMeta'
import RunnerBadge from './RunnerBadge'

/** 与 `PipelinePage` 的 `POLL_MS` 一致的轮询节奏（列表只做摘要，不建 WS） */
export const SESSION_LIST_POLL_MS = 1200

export interface SessionListProps {
  pipelineId?: string | null
  projectId?: string | null
  selectedId: string | null
  onSelect: (sessionId: string) => void
  /** 每次轮询拿到列表后回调（面板用它自动选中「最需要看的会话」） */
  onItemsChange?: (items: AgentSessionView[]) => void
  /** 覆盖轮询间隔（测试 / 手工验收用；默认 {@link SESSION_LIST_POLL_MS}） */
  pollMs?: number
  /** 折叠为窄条（默认展开 260px） */
  collapsed?: boolean
  onToggleCollapse?: () => void
  /** 自动跟随当前阶段（默认开启） */
  autoFollow: boolean
  onToggleAutoFollow: () => void
  /** 用户正在查看历史阶段会话 */
  viewingHistorical?: boolean
  onBackToCurrent?: () => void
  /** 运行在自动模式（Agent 不停靠等审批） */
  autoMode?: boolean
}

const STATUS_DOT: Record<string, string> = {
  created: 'bg-slate-500',
  running: 'bg-emerald-400',
  idle: 'bg-sky-400',
  awaiting_input: 'bg-amber-400',
  paused: 'bg-amber-500',
  stopped: 'bg-slate-600',
  failed: 'bg-rose-500',
}

const STATUS_TEXT: Record<string, string> = {
  created: '待启动',
  running: '进行中',
  idle: '已完成',
  awaiting_input: '待你确认',
  paused: '已暂停',
  stopped: '已完成',
  failed: '失败',
}

function statusLabelOf(status: string): string {
  return STATUS_TEXT[status] ?? status
}

function tokensOf(session: AgentSessionView): number {
  return session.usage.input_tokens + session.usage.output_tokens
}

/**
 * 会话列表：按 `stage` 分组的摘要卡片，1.2s 轮询 `GET /api/v1/agent-sessions`。
 *
 * 刻意不建 WS：一页里可能有十几个会话，列表用轮询就够（`round-06` §风险表「WS 连接数膨胀」），
 * 真正的实时性由选中会话的详情页签负责。
 *
 * 展示层只保留「阶段 + 角色名 + 中文状态」，`session_id` / `node_id` / `scope_key` 等
 * 开发字段不再出现在列表上。
 */
export function SessionList({
  pipelineId,
  projectId,
  selectedId,
  onSelect,
  onItemsChange,
  pollMs = SESSION_LIST_POLL_MS,
  collapsed = false,
  onToggleCollapse,
  autoFollow,
  onToggleAutoFollow,
  viewingHistorical = false,
  onBackToCurrent,
  autoMode = false,
}: SessionListProps) {
  const [items, setItems] = useState<AgentSessionView[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [concurrency, setConcurrency] = useState<Record<string, unknown> | null>(null)
  /** 用 ref 持有回调，避免上层每次渲染都重建 load（否则轮询 effect 会被反复重启） */
  const onItemsRef = useRef(onItemsChange)
  onItemsRef.current = onItemsChange
  /** 角色显示名：列表只展示中文可读名称 */
  const [roleNames, setRoleNames] = useState<Record<string, string>>({})
  /** 独立调试会话表单（Runner 层：可显式绑定执行引擎与执行位置） */
  const [showCreate, setShowCreate] = useState(false)
  const [roleOptions, setRoleOptions] = useState<Array<{ role_id: string; display_name: string }>>([])
  const [createRole, setCreateRole] = useState('')
  const [runnerMode, setRunnerMode] = useState<AgentRunnerKindView | 'inherit'>('inherit')
  const [runnerTarget, setRunnerTarget] = useState<AgentRunnerExecutionTargetView>('in_container')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!pipelineId && !projectId) {
      setItems([])
      return
    }
    setLoading(true)
    try {
      const page = await listAgentSessions({
        pipelineId: pipelineId ?? undefined,
        projectId: projectId ?? undefined,
        limit: 200,
      })
      setItems(page.items)
      setConcurrency(page.concurrency)
      onItemsRef.current?.(page.items)
      setError(null)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [pipelineId, projectId])

  useEffect(() => {
    setItems([])
    setError(null)
    void load()
    const timer = window.setInterval(() => void load(), pollMs)
    return () => window.clearInterval(timer)
  }, [load, pollMs])

  /** 角色表只拉一次：列表展示与新建调试会话共用（失败不影响列表） */
  useEffect(() => {
    let alive = true
    void fetchAgentRoles()
      .then((response) => {
        if (!alive) return
        const options = (response.items ?? []).map((item) => ({
          role_id: item.role_id,
          display_name: item.display_name || item.role_id,
        }))
        setRoleOptions(options)
        setRoleNames(Object.fromEntries(options.map((item) => [item.role_id, item.display_name])))
        setCreateRole((current) => current || options[0]?.role_id || '')
      })
      .catch(() => {
        /* 角色表是可选增强：失败就退回 role_id */
      })
    return () => {
      alive = false
    }
  }, [])

  /**
   * 新建 `standalone` 调试会话：Runner 层允许显式指定执行引擎，
   * 选「继承全局」就不传 `runner`（后端按角色/分组路由解析，落空即默认引擎 claude_code）。
   */
  const createStandalone = useCallback(async () => {
    if (!projectId || !createRole.trim()) return
    setCreating(true)
    setCreateError(null)
    try {
      const created = await createAgentSession({
        project_id: projectId,
        role_id: createRole.trim(),
        stage: 0,
        mode: 'standalone',
        ...(runnerMode === 'inherit'
          ? {}
          : { runner: { kind: runnerMode, execution_target: runnerTarget } }),
      })
      setShowCreate(false)
      onSelect(created.session.session_id)
      await load()
    } catch (caught) {
      setCreateError(errorText(caught))
    } finally {
      setCreating(false)
    }
  }, [projectId, createRole, runnerMode, runnerTarget, onSelect, load])

  const grouped = useMemo(() => {
    const byStage = new Map<number, AgentSessionView[]>()
    for (const item of items) {
      const bucket = byStage.get(item.stage) ?? []
      bucket.push(item)
      byStage.set(item.stage, bucket)
    }
    return [...byStage.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([stage, list]) => ({
        stage,
        list: [...list].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)),
      }))
  }, [items])

  const pending = items.filter((item) => item.status === 'awaiting_input').length

  if (collapsed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center gap-2 py-1">
        <button
          type="button"
          className="btn btn-ghost !px-1.5 !py-1"
          onClick={onToggleCollapse}
          title="展开阶段会话栏"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
        <span className="text-xs tracking-widest text-ink-500 [writing-mode:vertical-rl]">
          阶段会话
        </span>
        <button
          type="button"
          onClick={onToggleAutoFollow}
          className={cx(
            'h-2.5 w-2.5 rounded-full transition',
            viewingHistorical ? 'bg-amber-400' : autoFollow ? 'bg-emerald-400' : 'bg-ink-300',
          )}
          title={
            viewingHistorical
              ? '正在查看历史阶段，点击回到当前阶段'
              : autoFollow
                ? '自动跟随当前阶段：开启'
                : '自动跟随当前阶段：已暂停（点击恢复）'
          }
        />
        <span className="font-mono text-xs text-ink-300">{items.length}</span>
        {pending > 0 && (
          <span
            className="flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-400 px-1 font-mono text-xs font-semibold text-slate-950"
            title={`${pending} 个会话等待你确认`}
          >
            {pending}
          </span>
        )}
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-300" />}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-500">
        <span className="text-sm font-semibold text-ink-700">阶段会话</span>
        {concurrency && typeof concurrency.in_flight === 'number' && (
          <span className="font-mono tabular-nums">运行 {String(concurrency.in_flight)}</span>
        )}
        {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-300" />}
        {onToggleCollapse && (
          <button
            type="button"
            className="btn btn-ghost !px-1.5 !py-1"
            onClick={onToggleCollapse}
            title="折叠阶段会话栏"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
        )}
        {projectId && (
          <button
            type="button"
            className={cx('btn btn-ghost !px-1.5 !py-1 !text-xs', showCreate && 'text-sky-300')}
            onClick={() => {
              setShowCreate((open) => !open)
              setCreateError(null)
            }}
            title="新建一个独立（standalone）调试会话，可指定执行引擎"
          >
            <Plus className="h-3.5 w-3.5" />
            新建
          </button>
        )}
        <button
          type="button"
          className="btn btn-ghost !px-1.5 !py-1 !text-xs"
          onClick={() => void load()}
          title={`轮询 GET /api/v1/agent-sessions（${pollMs}ms）`}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          刷新
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-500">
        <button
          type="button"
          onClick={onToggleAutoFollow}
          className={cx(
            'chip transition',
            viewingHistorical
              ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
              : autoFollow
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-line bg-surface text-ink-500 hover:text-ink-900',
          )}
          title="开启后会自动跟随当前阶段正在运行 / 待确认的 Agent 会话"
        >
          <span
            className={cx(
              'h-1.5 w-1.5 rounded-full',
              viewingHistorical ? 'bg-amber-400' : autoFollow ? 'bg-emerald-400' : 'bg-ink-300',
            )}
          />
          {autoFollow ? '自动跟随当前阶段' : '已暂停自动跟随'}
        </button>
        <span>
          共 {items.length} 个会话 · 待确认 {pending}
        </span>
        {autoMode && (
          <span className="chip border-line bg-surface text-ink-500" title="自动模式下 Agent 不会停靠等审批">
            自动模式
          </span>
        )}
      </div>

      {viewingHistorical && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-200">
          <span>正在查看历史阶段</span>
          <button type="button" className="btn !py-0.5 !text-xs" onClick={onBackToCurrent}>
            回到当前阶段
          </button>
        </div>
      )}

      {projectId && showCreate && (
        <div className="space-y-1.5 rounded-md border border-line bg-panel px-2 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <select
              className="input !py-1 font-mono text-sm"
              value={createRole}
              onChange={(event) => setCreateRole(event.target.value)}
              title="会话角色（决定 Prompt / 工具白名单 / 只读契约）"
            >
              {roleOptions.length === 0 && <option value="">（角色表不可用）</option>}
              {roleOptions.map((role) => (
                <option key={role.role_id} value={role.role_id}>
                  {role.display_name}
                </option>
              ))}
            </select>
            <select
              className="input !py-1 font-mono text-sm"
              value={runnerMode}
              onChange={(event) => setRunnerMode(event.target.value as AgentRunnerKindView | 'inherit')}
              title="执行引擎：继承全局 = 按配置中心的角色/分组路由解析（默认 claude_code）"
            >
              <option value="inherit">继承全局 Runner</option>
              {RUNNER_KIND_OPTIONS.map((option) => (
                <option key={option.kind} value={option.kind}>
                  {option.label}
                </option>
              ))}
            </select>
            {runnerMode !== 'inherit' && (
              <select
                className="input !py-1 font-mono text-sm"
                value={runnerTarget}
                onChange={(event) =>
                  setRunnerTarget(event.target.value as AgentRunnerExecutionTargetView)
                }
                title="执行位置：宿主机工作区 / 项目容器内（需要运行中的容器）"
              >
                {EXECUTION_TARGET_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="btn btn-primary !px-2 !py-1 !text-xs"
              onClick={() => void createStandalone()}
              disabled={creating || !createRole.trim()}
            >
              {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              创建会话
            </button>
          </div>
          <div className="text-xs text-ink-500">
            standalone 会话不参与流水线编排；可直接在右侧对话里下发任务。
          </div>
          {createError && <div className="text-xs text-rose-300">{createError}</div>}
        </div>
      )}

      {error && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-xs text-rose-300">
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-2 overflow-auto pr-0.5">
        {!pipelineId && !projectId && (
          <div className="p-2 text-sm text-ink-500">没有 pipelineId / projectId，无法列会话。</div>
        )}
        {!pipelineId && projectId && items.length === 0 && !loading && (
          <div className="p-2 text-sm leading-relaxed text-ink-500">
            该项目的 Agent 会话会在流水线节点开始执行后出现（含 standalone 调试会话）。
          </div>
        )}
        {pipelineId && items.length === 0 && !loading && (
          <div className="p-2 text-sm leading-relaxed text-ink-500">
            当前任务还没有 Agent 会话：流水线启动并推进到第一个节点后会自动建立。
          </div>
        )}

        {grouped.map((group) => (
          <div key={group.stage} className="space-y-1">
            <div className="flex items-center gap-1.5 px-0.5 text-xs uppercase tracking-wide text-ink-500">
              <span>{group.stage === 0 ? '调试会话' : `阶段 S${group.stage}`}</span>
              <span className="font-mono">{group.list.length}</span>
            </div>
            {group.list.map((session) => {
              const active = session.session_id === selectedId
              return (
                <button
                  key={session.session_id}
                  type="button"
                  onClick={() => onSelect(session.session_id)}
                  className={cx(
                    'w-full rounded-md border px-2.5 py-2 text-left transition',
                    active
                      ? 'border-sky-400/50 bg-sky-500/15 ring-1 ring-sky-400/30'
                      : 'border-line bg-panel hover:border-slate-600 hover:bg-surface',
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className={cx(
                        'h-2 w-2 shrink-0 rounded-full',
                        STATUS_DOT[session.status] ?? 'bg-slate-500',
                      )}
                    />
                    <span className="truncate text-sm font-medium text-ink-900">
                      {roleNames[session.role_id] ?? session.role_id}
                    </span>
                    <RunnerBadge compact kind={session.runner_kind} target={session.execution_target} />
                    <span
                      className={cx(
                        'ml-auto shrink-0 text-xs',
                        session.status === 'awaiting_input'
                          ? 'font-semibold text-amber-300'
                          : session.status === 'running'
                            ? 'text-emerald-300'
                            : session.status === 'failed'
                              ? 'text-rose-300'
                              : 'text-ink-500',
                      )}
                    >
                      {statusLabelOf(session.status)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-500">
                    <span>{session.stage === 0 ? '调试' : `阶段 S${session.stage}`}</span>
                    <span className="ml-auto tabular-nums">{tokensOf(session)} tok</span>
                    <span className="tabular-nums">turn {session.turn_count}</span>
                  </div>
                  {session.pause_requested && (
                    <div className="mt-1 text-xs text-amber-300">暂停已请求（当前 turn 结束后生效）</div>
                  )}
                </button>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}

export default SessionList
