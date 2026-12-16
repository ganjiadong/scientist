import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  FolderOpen,
  Globe2,
  Loader2,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  SkipForward,
  Sliders,
  Square,
  Target,
  Terminal as TerminalIcon,
  Trash2,
  Workflow,
} from 'lucide-react'

import {
  controlPipeline,
  createPipeline,
  deletePipeline,
  fetchAgentRoles,
  fetchRunApprovals,
  fetchRunnerConfig,
  getPipeline,
  listPipelines,
  patchPipelineAgentModels,
  patchPipelineMode,
  pipelineFindFiles,
  pipelineGrep,
  pipelinePatchFile,
  pipelineViewFile,
  findShareFiles,
  viewShareFile,
  restartPipeline,
  updatePipeline,
  type PipelineAction,
} from '../api'
import { ApiError, errorText } from '../api/client'
import type {
  AgentGroupKey,
  AgentRoleListResponse,
  AgentRoleParamConfig,
  AgentRunnerConfigStateView,
  AgentRunnerOverridesView,
  ContainerTemplateView,
  LLMProfileView,
  PipelineBudgetConfig,
  PipelineCreateRequest,
  PipelineDetailResponse,
  PipelineExecutionMode,
  PipelineView,
} from '../api/types'
import AgentConsolePanel from '../components/AgentConsole/AgentConsolePanel'
import FileExplorer from '../components/FileExplorer'
import type { ToastApi } from '../components/Toast'
import ActionNeededBanner from './pipeline/ActionNeededBanner'
import ContainerStatusBar from './pipeline/ContainerStatusBar'
import GoalModal from './pipeline/GoalModal'
import LinkedContainerTab from './pipeline/LinkedContainerTab'
import ModelPromptModal from './pipeline/ModelPromptModal'
import PipelineCreateModal from './pipeline/PipelineCreateModal'
import PipelineRunnerModal from './pipeline/PipelineRunnerModal'
import StageBar from './pipeline/StageBar'
import { mergeRunnerState } from './pipeline/runnerLabel'
import { DeletePipelineModal, EditPipelineModal, RestartPipelineModal } from './pipeline/PipelineModals'
import { DEFAULT_BUDGET } from './pipeline/budgetPresets'
import { cx } from '../lib/format'

export interface PipelinePageProps {
  projectId: string | null
  initialRunId: string | null
  templates: ContainerTemplateView[]
  profiles: LLMProfileView[]
  onOpenSession: (sessionId: string) => void
  toast: ToastApi
}

/** 主工作区只有 4 个平级页签 */
type CenterTab = 'agent' | 'workspace' | 'share' | 'terminal'

const POLL_MS = 1200

const STATUS_STYLE: Record<string, string> = {
  pending: 'border-line bg-surface text-ink-500',
  running: 'border-sky-500/35 bg-sky-500/15 text-sky-300',
  awaiting_review: 'border-amber-500/45 bg-amber-500/15 text-amber-300',
  paused: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
  completed: 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300',
  failed: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
  cancelled: 'border-line bg-surface text-ink-500',
  no_improvement: 'border-orange-500/40 bg-orange-500/15 text-orange-300',
  /** R2B：goal=blocked 的 run 级投影 */
  blocked: 'border-rose-500/45 bg-rose-500/20 text-rose-200',
  /** R2B：goal=usage_limited / budget_limited 的 run 级投影 */
  budget_exhausted: 'border-orange-500/45 bg-orange-500/15 text-orange-200',
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待启动',
  running: '运行中',
  awaiting_review: '等待人工审阅/放行',
  paused: '已暂停',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
  no_improvement: '无改进终止',
  blocked: '目标阻塞（待用户干预）',
  budget_exhausted: '预算耗尽（优雅停止）',
}

const ACTION_LABEL: Record<PipelineAction, string> = {
  start: '启动任务',
  pause: '暂停',
  resume: '继续',
  step: '单步执行',
  advance: '确认并继续',
  cancel: '取消任务',
  retry: '重试当前步骤',
}

function statusChip(status: string): string {
  return STATUS_STYLE[status] ?? STATUS_STYLE.pending
}

const TERMINAL_STATUSES = ['completed', 'failed', 'cancelled', 'no_improvement']

type PrimaryTone = 'primary' | 'emerald' | 'amber' | 'default'

interface PrimaryAction {
  label: string
  action: PipelineAction
  icon: typeof Play
  tone: PrimaryTone
}

const PRIMARY_STYLE: Record<PrimaryTone, string> = {
  primary: 'btn-primary',
  emerald: 'border-emerald-400/40 bg-emerald-500 font-semibold text-slate-950 hover:bg-emerald-400',
  amber: 'border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400',
  default: '',
}

function PrimaryIconButton({
  action,
  busy,
  onClick,
}: {
  action: PrimaryAction
  busy: boolean
  onClick: () => void
}) {
  const Icon = action.icon
  return (
    <button
      type="button"
      className={cx('btn', PRIMARY_STYLE[action.tone])}
      disabled={busy}
      onClick={onClick}
      data-primary-action={action.action}
    >
      <Icon className="h-4 w-4" />
      {action.label}
    </button>
  )
}

function MoreMenuItem({
  icon: Icon,
  label,
  hint,
  disabled,
  danger,
  onClick,
}: {
  icon: typeof Play
  label: string
  hint?: string
  disabled?: boolean
  danger?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cx(
        'flex w-full items-center gap-2 px-3 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-40',
        danger ? 'text-rose-300 hover:bg-rose-500/10' : 'text-ink-700 hover:bg-surface hover:text-ink-900',
      )}
    >
      <Icon className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="shrink-0 text-xs text-ink-300">{hint}</span>}
    </button>
  )
}

export function PipelinePage({
  projectId,
  initialRunId,
  templates,
  profiles,
  onOpenSession,
  toast,
}: PipelinePageProps) {
  const [runs, setRuns] = useState<PipelineView[]>([])
  const [runId, setRunId] = useState<string | null>(initialRunId)
  const [detail, setDetail] = useState<PipelineDetailResponse | null>(null)
  const [roles, setRoles] = useState<AgentRoleListResponse | null>(null)
  const [centerTab, setCenterTab] = useState<CenterTab>('agent')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [showCreate, setShowCreate] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [goalOpen, setGoalOpen] = useState(false)
  const [modelOpen, setModelOpen] = useState(false)

  const [editOpen, setEditOpen] = useState(false)
  const [editForm, setEditForm] = useState<{
    title: string
    problem_statement: string
    execution_mode: PipelineExecutionMode
    step_mode: boolean
    budget_config: PipelineBudgetConfig
  }>({
    title: '',
    problem_statement: '',
    execution_mode: 'manual',
    step_mode: false,
    budget_config: DEFAULT_BUDGET,
  })
  const [savingEdit, setSavingEdit] = useState(false)

  const [restartOpen, setRestartOpen] = useState(false)
  const [restartAutoStart, setRestartAutoStart] = useState(false)
  const [restartCleanCode, setRestartCleanCode] = useState(false)
  const [restarting, setRestarting] = useState(false)

  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)

  /** Runner 层：配置中心全局绑定 / 流水线覆盖弹窗 / 审批计数 */
  const [runnerState, setRunnerState] = useState<AgentRunnerConfigStateView | null>(null)
  const [runnerModalOpen, setRunnerModalOpen] = useState(false)
  const [runnerHighlightRole, setRunnerHighlightRole] = useState<string | null>(null)
  const [savingRunners, setSavingRunners] = useState(false)
  const [approvalsPending, setApprovalsPending] = useState(0)
  /** 「绑定容器终端」首次打开后保活：记录已挂载的 detail.id，切页签只隐藏不卸载 */
  const [terminalMountId, setTerminalMountId] = useState<string | null>(null)
  /** StageBar 点击后要聚焦的阶段（nonce 递增以支持重复点击同一阶段） */
  const [focusStage, setFocusStage] = useState<{ stage: number; nonce: number } | null>(null)

  useEffect(() => {
    if (initialRunId) {
      setRunId(initialRunId)
    }
  }, [initialRunId])

  // 切换任务时卸载旧终端；当前就在终端页签则立即挂载新任务的终端
  useEffect(() => {
    const detailId = detail?.id ?? null
    setTerminalMountId((current) => (current && current !== detailId ? null : current))
    if (centerTab === 'terminal' && detailId) setTerminalMountId(detailId)
  }, [centerTab, detail?.id])

  // 切换任务时清空阶段聚焦，避免把上一个任务的阶段带到新任务
  useEffect(() => {
    setFocusStage(null)
  }, [detail?.id])

  // 「更多操作」打开时支持 Esc 关闭（与 SessionToolbar 等下拉保持一致）
  useEffect(() => {
    if (!moreOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMoreOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [moreOpen])

  const loadRoles = useCallback(async () => {
    try {
      setRoles(await fetchAgentRoles())
    } catch (error) {
      toast.push(errorText(error), 'error')
    }
  }, [toast])

  /** 配置中心的全局 Runner 绑定（节点徽标 / 「继承」预览用；失败不阻塞页面） */
  const loadRunnerState = useCallback(async () => {
    try {
      const config = await fetchRunnerConfig()
      setRunnerState({ default: config.default, groups: config.groups, roles: config.roles })
    } catch {
      setRunnerState(null)
    }
  }, [])

  /** 未处理的人工审批数（Action Needed 横幅右侧计数） */
  const loadApprovalsPending = useCallback(async (id: string) => {
    try {
      const response = await fetchRunApprovals(id)
      setApprovalsPending(Number(response.pending ?? 0))
    } catch {
      setApprovalsPending(0)
    }
  }, [])

  const loadRuns = useCallback(async () => {
    if (!projectId) {
      setRuns([])
      setRunId(null)
      setDetail(null)
      return
    }
    setLoading(true)
    try {
      const page = await listPipelines(projectId)
      setRuns(page.items)
      setRunId((current) => {
        if (initialRunId && page.items.some((item) => item.id === initialRunId)) return initialRunId
        if (current && page.items.some((item) => item.id === current)) return current
        return page.items[0]?.id ?? null
      })
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setLoading(false)
    }
  }, [projectId, initialRunId, toast])

  const loadDetail = useCallback(
    async (id: string) => {
      try {
        const res = await getPipeline(id)
        setDetail(res)
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
          setDetail(null)
          setRunId(null)
          return
        }
        toast.push(errorText(error), 'error')
      }
    },
    [toast],
  )

  useEffect(() => {
    void loadRoles()
  }, [loadRoles])

  useEffect(() => {
    void loadRuns()
  }, [loadRuns])

  useEffect(() => {
    if (!runId) {
      setDetail(null)
      return
    }
    void loadDetail(runId)
  }, [runId, loadDetail])

  // 轮询：未终结状态持续刷新进度
  useEffect(() => {
    if (!runId || !detail) return
    if (!['pending', 'running', 'paused', 'awaiting_review'].includes(detail.status)) return
    const timer = window.setInterval(() => void loadDetail(runId), POLL_MS)
    return () => window.clearInterval(timer)
  }, [runId, detail, loadDetail])

  useEffect(() => {
    void loadRunnerState()
  }, [loadRunnerState])

  // 未处理审批数：随流水线切换 / 状态变化刷新
  useEffect(() => {
    if (!runId) {
      setApprovalsPending(0)
      return
    }
    void loadApprovalsPending(runId)
  }, [runId, detail?.status, loadApprovalsPending])

  /** 合并「配置中心 + 本流水线覆盖」后，是否真的有角色在容器内执行（驱动容器胶囊警告） */
  const containerRequiredForRun = useMemo(() => {
    const state = mergeRunnerState(runnerState, detail?.runner_overrides ?? null)
    if (!state) return false
    const configs = [
      state.default,
      ...Object.values(state.groups ?? {}),
      ...Object.values(state.roles ?? {}),
    ]
    return configs.some((config) => config?.execution_target === 'in_container')
  }, [runnerState, detail])

  const runAction = useCallback(
    async (action: PipelineAction) => {
      if (!runId) return
      setBusy(true)
      try {
        await controlPipeline(runId, action)
        toast.push(`已下发：${ACTION_LABEL[action] ?? action}`, 'success')
        await loadDetail(runId)
        await loadRuns()
      } catch (error) {
        toast.push(errorText(error), 'error')
      } finally {
        setBusy(false)
      }
    },
    [runId, toast, loadDetail, loadRuns],
  )

  const switchMode = useCallback(
    async (mode: PipelineExecutionMode) => {
      if (!runId) return
      setBusy(true)
      try {
        await patchPipelineMode(runId, mode)
        toast.push(
          mode === 'manual' ? '已切换为手动审阅对话模式' : '已切换为全自动推进模式',
          'success',
        )
        await loadDetail(runId)
        await loadRuns()
      } catch (error) {
        toast.push(errorText(error), 'error')
      } finally {
        setBusy(false)
      }
    },
    [runId, toast, loadDetail, loadRuns],
  )

  const switchModels = useCallback(
    async (
      payload:
        | { overrides?: Record<string, string | null> }
        | { group_overrides?: Record<string, string | null> }
        | { prompt_overrides?: Record<string, Partial<AgentRoleParamConfig> | null> }
        | { reset: true },
      message: string,
    ) => {
      if (!runId) return
      setBusy(true)
      try {
        const result = await patchPipelineAgentModels(runId, payload)
        toast.push(`${message}（${result.affected_roles.length} 个角色）`, 'success')
        await loadDetail(runId)
      } catch (error) {
        toast.push(errorText(error), 'error')
      } finally {
        setBusy(false)
      }
    },
    [runId, toast, loadDetail],
  )

  /**
   * 流水线级 Runner 覆盖热切换：`null` = 清空（回到继承配置中心）。
   * `alsoRetry` 为真时保存成功后立刻重试当前失败步骤（「切换 Runner 后重试」的闭环）。
   */
  const saveRunnerOverrides = useCallback(
    async (overrides: AgentRunnerOverridesView | null, alsoRetry: boolean) => {
      if (!runId) return
      setSavingRunners(true)
      try {
        const updated = await updatePipeline(runId, { runner_overrides: overrides })
        setDetail(updated)
        toast.push(
          overrides
            ? '已保存本流水线的 Runner 覆盖'
            : '已清空本流水线的 Runner 覆盖（恢复继承配置中心）',
          'success',
        )
        setRunnerModalOpen(false)
        setRunnerHighlightRole(null)
        if (alsoRetry) {
          await controlPipeline(runId, 'retry')
          toast.push('已按新的 Runner 配置重试当前步骤', 'success')
          await loadDetail(runId)
          await loadRuns()
        }
      } catch (error) {
        toast.push(errorText(error), 'error')
      } finally {
        setSavingRunners(false)
      }
    },
    [runId, toast, loadDetail, loadRuns],
  )

  const handleCreate = useCallback(
    async (payload: PipelineCreateRequest) => {
      if (!projectId) return
      setCreating(true)
      try {
        const created = await createPipeline(projectId, payload)
        toast.push(`已创建流水线会话：${created.title}`, 'success')
        setShowCreate(false)
        await loadRuns()
        setRunId(created.id)
        setDetail(created)
        setCenterTab('agent')
      } catch (error) {
        toast.push(errorText(error), 'error')
      } finally {
        setCreating(false)
      }
    },
    [projectId, toast, loadRuns],
  )

  const openEditModal = () => {
    if (!detail) return
    setEditForm({
      title: detail.title,
      problem_statement: detail.problem_statement,
      execution_mode: detail.execution_mode,
      step_mode: detail.step_mode,
      budget_config: { ...DEFAULT_BUDGET, ...detail.budget },
    })
    setEditOpen(true)
    setMoreOpen(false)
  }

  const submitEdit = async () => {
    if (!runId || !editForm.title.trim()) return
    setSavingEdit(true)
    try {
      const updated = await updatePipeline(runId, {
        title: editForm.title.trim(),
        problem_statement: editForm.problem_statement.trim(),
        execution_mode: editForm.execution_mode,
        step_mode: editForm.step_mode,
        budget_config: editForm.budget_config,
      })
      toast.push(`任务已更新：${updated.title}`, 'success')
      setEditOpen(false)
      setDetail(updated)
      await loadRuns()
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setSavingEdit(false)
    }
  }

  const confirmRestart = async () => {
    if (!runId) return
    setRestarting(true)
    try {
      const resetDetail = await restartPipeline(runId, {
        auto_start: restartAutoStart,
        clean_code_workspace: restartCleanCode,
      })
      toast.push(
        restartAutoStart
          ? '已清空历史记录并从 Stage 1 重新启动任务'
          : '已清空历史会话、阶段产出与日志，任务已重置为待启动',
        'success',
      )
      setRestartOpen(false)
      setDetail(resetDetail)
      await loadRuns()
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setRestarting(false)
    }
  }

  const confirmDelete = async () => {
    if (!runId) return
    setDeleting(true)
    try {
      await deletePipeline(runId)
      toast.push(`已删除流水线任务：${detail?.title ?? runId}`, 'success')
      setDeleteOpen(false)
      setRunId(null)
      setDetail(null)
      await loadRuns()
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setDeleting(false)
    }
  }

  /** 顶部只留 1 个「状态感知」主按钮：用户不必理解全部生命周期动作 */
  const primaryAction = useMemo<PrimaryAction | null>(() => {
    if (!detail) return null
    if (detail.status === 'pending') {
      return { label: '启动任务', action: 'start', icon: Play, tone: 'primary' }
    }
    if (detail.status === 'running') {
      return { label: '暂停', action: 'pause', icon: Pause, tone: 'default' }
    }
    if (detail.status === 'paused') {
      return detail.error_message
        ? { label: '重试当前步骤', action: 'retry', icon: RotateCcw, tone: 'amber' }
        : { label: '继续', action: 'resume', icon: Play, tone: 'primary' }
    }
    if (detail.status === 'awaiting_review') {
      return { label: '确认并继续', action: 'advance', icon: Check, tone: 'emerald' }
    }
    if (detail.status === 'failed' || detail.status === 'blocked') {
      return { label: '重试当前步骤', action: 'retry', icon: RotateCcw, tone: 'amber' }
    }
    return null
  }, [detail])

  const focusAgentTab = useCallback(() => {
    setCenterTab('agent')
    toast.push('请到「当前阶段 Agent」中处理补充指令与审批', 'info')
  }, [toast])

  const closeMoreAnd = (fn: () => void) => {
    setMoreOpen(false)
    fn()
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      {/* 顶部第 1 层：任务主栏（状态感知主按钮 + 容器胶囊 + 更多操作） */}
      <div className="card flex flex-wrap items-center gap-2 px-2.5 py-1.5">
        <Workflow className="h-4 w-4 shrink-0 text-sky-400" />
        <span className="shrink-0 text-sm font-semibold text-ink-900">Agent 流程</span>
        <select
          className="input !w-64 !py-1.5"
          value={runId ?? ''}
          onChange={(event) => setRunId(event.target.value || null)}
          title="切换流水线任务"
        >
          {runs.length === 0 && <option value="">（暂无流水线任务）</option>}
          {runs.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title} · {STATUS_LABEL[item.status] ?? item.status}
            </option>
          ))}
        </select>

        <button
          type="button"
          className="btn shrink-0"
          onClick={() => setShowCreate(true)}
          disabled={!projectId}
        >
          <Plus className="h-4 w-4" /> 新建任务
        </button>

        {detail && (
          <div className="inline-flex shrink-0 rounded-md border border-line bg-canvas p-0.5 text-sm">
            <button
              type="button"
              disabled={busy}
              onClick={() => void switchMode('manual')}
              className={cx(
                'rounded px-3 py-1.5 transition',
                detail.execution_mode === 'manual'
                  ? 'bg-amber-500/20 font-medium text-amber-200'
                  : 'text-ink-500 hover:text-ink-900',
              )}
            >
              手动审阅
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void switchMode('auto')}
              className={cx(
                'rounded px-3 py-1.5 transition',
                detail.execution_mode === 'auto'
                  ? 'bg-sky-500/20 font-medium text-sky-200'
                  : 'text-ink-500 hover:text-ink-900',
              )}
            >
              全自动
            </button>
          </div>
        )}

        {/* 中间：当前状态最核心的 1 个主按钮 */}
        {primaryAction && (
          <PrimaryIconButton
            action={primaryAction}
            busy={busy || !runId}
            onClick={() => void runAction(primaryAction.action)}
          />
        )}

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {detail && (
            <span className={cx('chip font-mono', statusChip(detail.status))}>
              {STATUS_LABEL[detail.status] ?? detail.status} · S{detail.current_stage}
            </span>
          )}
          <ContainerStatusBar
            projectId={projectId}
            toast={toast}
            linkedSessionId={detail?.linked_session_id ?? null}
            onOpenSession={onOpenSession}
            containerRequired={containerRequiredForRun}
            refreshToken={detail?.linked_session_id ?? null}
            onContainerChanged={() => {
              if (runId) void loadDetail(runId)
            }}
          />
          <button
            type="button"
            className="btn btn-ghost !px-2"
            disabled={loading}
            onClick={() => {
              void loadRuns()
              if (runId) void loadDetail(runId)
            }}
            title="刷新任务状态"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="h-4 w-4" />
            )}
          </button>

          {/* 更多操作：收纳低频/危险动作，避免顶部堆叠 */}
          <div className="relative">
            <button
              type="button"
              className={cx('btn', moreOpen && 'border-sky-400/50 text-sky-300')}
              onClick={() => setMoreOpen((value) => !value)}
              disabled={!detail}
            >
              <MoreHorizontal className="h-4 w-4" />
              更多操作
              <ChevronDown className={cx('h-3.5 w-3.5 transition', moreOpen && 'rotate-180')} />
            </button>
            {moreOpen && detail && (
              <>
                <div className="fixed inset-0 z-20" onClick={() => setMoreOpen(false)} />
                <div className="absolute right-0 top-full z-30 mt-1 w-64 overflow-hidden rounded-lg border border-line bg-panel py-1 shadow-card">
                  <MoreMenuItem
                    icon={SkipForward}
                    label="单步执行"
                    hint="逐个节点推进"
                    disabled={
                      busy || !['pending', 'paused', 'awaiting_review'].includes(detail.status)
                    }
                    onClick={() => closeMoreAnd(() => void runAction('step'))}
                  />
                  <MoreMenuItem
                    icon={RotateCcw}
                    label="重启任务"
                    hint="清空历史"
                    disabled={busy}
                    onClick={() =>
                      closeMoreAnd(() => {
                        setRestartAutoStart(false)
                        setRestartCleanCode(false)
                        setRestartOpen(true)
                      })
                    }
                  />
                  <MoreMenuItem
                    icon={Pencil}
                    label="编辑任务"
                    disabled={busy}
                    onClick={openEditModal}
                  />
                  <MoreMenuItem
                    icon={Sliders}
                    label="模型与 Prompt 设置"
                    disabled={busy}
                    onClick={() => closeMoreAnd(() => setModelOpen(true))}
                  />
                  <MoreMenuItem
                    icon={TerminalIcon}
                    label="Runner 覆盖"
                    hint="执行引擎"
                    disabled={busy}
                    onClick={() =>
                      closeMoreAnd(() => {
                        setRunnerHighlightRole(null)
                        setRunnerModalOpen(true)
                      })
                    }
                  />
                  <MoreMenuItem
                    icon={Target}
                    label="查看任务目标"
                    onClick={() => closeMoreAnd(() => setGoalOpen(true))}
                  />
                  <div className="my-1 border-t border-line" />
                  <MoreMenuItem
                    icon={Square}
                    label="取消任务"
                    danger
                    disabled={busy || TERMINAL_STATUSES.includes(detail.status)}
                    onClick={() => closeMoreAnd(() => void runAction('cancel'))}
                  />
                  <MoreMenuItem
                    icon={Trash2}
                    label="删除任务"
                    danger
                    disabled={busy}
                    onClick={() => closeMoreAnd(() => setDeleteOpen(true))}
                  />
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* 顶部第 2 层：6 阶段进度条（紧凑，主工作区占据剩余高度） */}
      {detail && (
        <StageBar
          progress={detail.progress}
          selectedStage={focusStage?.stage ?? null}
          onSelectStage={(stage) => {
            setCenterTab('agent')
            setFocusStage((previous) => ({ stage, nonce: (previous?.nonce ?? 0) + 1 }))
          }}
        />
      )}

      {/* 待处理事项：只在需要人决策时出现 */}
      {detail && (
        <ActionNeededBanner
          detail={detail}
          roles={roles}
          busy={busy}
          approvalsPending={approvalsPending}
          onAdvance={() => void runAction('advance')}
          onRetry={() => void runAction('retry')}
          onResume={() => void runAction('resume')}
          onStep={() => void runAction('step')}
          onFocusAgent={focusAgentTab}
          onSwitchRunner={() => {
            setRunnerHighlightRole(detail.failed_role_id ?? detail.current_role ?? null)
            setRunnerModalOpen(true)
          }}
        />
      )}

      {detail?.error_message && (
        <div className="flex flex-wrap items-start gap-2.5 rounded-md border border-rose-500/45 bg-rose-500/15 px-3 py-2.5 text-sm text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2 font-semibold text-rose-100">
              <span>实机执行异常 · 流水线已暂停</span>
              {detail.failed_role_id && (
                <span className="chip border-rose-400/40 bg-rose-500/20 font-mono text-rose-200">
                  失败角色：{detail.failed_role_id}
                </span>
              )}
            </div>
            <div className="whitespace-pre-wrap break-all font-mono text-xs text-rose-200/95">
              {detail.error_message}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {detail.status === 'paused' && (
              <button
                type="button"
                className={cx('btn', PRIMARY_STYLE.amber)}
                disabled={busy}
                onClick={() => void runAction('retry')}
              >
                <RotateCcw className="h-4 w-4" /> 重试当前步骤
              </button>
            )}
            {detail.linked_session_id && (
              <button
                type="button"
                className="btn"
                onClick={() => setCenterTab('terminal')}
              >
                <TerminalIcon className="h-4 w-4" /> 查看容器终端
              </button>
            )}
          </div>
        </div>
      )}

      {detail ? (
        <>
          {/* 4 大核心页签：100% 宽度，不再有右侧常驻面板 */}
          <div className="grid grid-cols-2 gap-1 rounded-lg border border-line bg-panel p-1 lg:grid-cols-4">
            <button
              type="button"
              onClick={() => setCenterTab('agent')}
              className={cx('tab justify-center', centerTab === 'agent' && 'tab-active')}
            >
              <Bot className="h-4 w-4" />
              当前阶段 Agent
              {(detail.status === 'awaiting_review' || approvalsPending > 0) && (
                <span className="h-2 w-2 rounded-full bg-amber-400" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setCenterTab('workspace')}
              className={cx('tab justify-center', centerTab === 'workspace' && 'tab-active')}
            >
              <FolderOpen className="h-4 w-4" />
              任务工作目录
            </button>
            <button
              type="button"
              onClick={() => setCenterTab('share')}
              className={cx('tab justify-center', centerTab === 'share' && 'tab-active')}
            >
              <Globe2 className="h-4 w-4" />
              任务共享目录
            </button>
            <button
              type="button"
              onClick={() => setCenterTab('terminal')}
              className={cx('tab justify-center', centerTab === 'terminal' && 'tab-active')}
            >
              <TerminalIcon className="h-4 w-4" />
              绑定容器终端
              {detail.linked_session?.status === 'running' && (
                <span className="h-2 w-2 rounded-full bg-emerald-400" />
              )}
            </button>
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {centerTab === 'agent' && (
              <AgentConsolePanel
                key={detail.id}
                pipelineId={detail.id}
                containerSessionId={detail.linked_session_id}
                executionMode={detail.execution_mode}
                pipelineStatus={detail.status}
                roles={roles}
                focusStage={focusStage}
                toast={toast}
                {...(detail.status === 'pending' ? { onStartPipeline: () => void runAction('start') } : {})}
              />
            )}

            {centerTab === 'workspace' && (
              <FileExplorer
                key={detail.id}
                rootLabel={detail.workspace_path || `tasks/${detail.project_id}`}
                hint="任务内全部 Agent 共享此目录（stages/ 阶段产出、artifacts/ CoE 手稿、workspace/ 实验代码）"
                onList={(relDir, pattern) => pipelineFindFiles(detail.id, pattern, relDir, 20000)}
                onView={(relPath) => pipelineViewFile(detail.id, relPath, 1, 20000)}
                onSave={(payload) => pipelinePatchFile(detail.id, payload)}
                onGrep={(pattern) => pipelineGrep(detail.id, pattern)}
                onSaved={(result) => {
                  toast.push(`已保存任务文件：${result.path}`, 'success')
                }}
              />
            )}

            {centerTab === 'share' && (
              <FileExplorer
                key="share"
                readOnly
                rootLabel="/share（跨任务共享目录）"
                hint="跨任务共享缓存：只读预览；任务通过显式 pull/push 搬运文件"
                onList={(relDir, pattern) => findShareFiles(pattern, relDir, 5000)}
                onView={(relPath) => viewShareFile(relPath, 1, 20000)}
              />
            )}

            {terminalMountId === detail.id && (
              <div
                key={detail.id}
                className={cx(
                  'flex min-h-0 min-w-0 flex-1 flex-col',
                  centerTab !== 'terminal' && 'hidden',
                )}
              >
                <LinkedContainerTab detail={detail} onOpenSession={onOpenSession} />
              </div>
            )}
          </div>
        </>
      ) : (
        <div className="card flex flex-1 flex-col items-center justify-center gap-2 text-sm text-ink-500">
          <Workflow className="h-8 w-8 text-sky-400/60" />
          <div>
            {projectId
              ? '当前项目还没有流水线任务：点击「新建任务」启动 Paper Factory 六阶段自动科研或手动审阅任务。'
              : '请先在顶部选择一个科研项目。'}
          </div>
          {projectId && (
            <button type="button" className="btn btn-primary mt-1" onClick={() => setShowCreate(true)}>
              <Plus className="h-4 w-4" /> 新建任务
            </button>
          )}
        </div>
      )}

      {/* 流水线级运行时覆盖（Runner 热切换） */}
      <PipelineRunnerModal
        open={runnerModalOpen}
        detail={detail}
        globalState={runnerState}
        roles={roles}
        highlightRoleId={runnerHighlightRole}
        saving={savingRunners}
        onClose={() => {
          setRunnerModalOpen(false)
          setRunnerHighlightRole(null)
        }}
        onSave={(overrides) => void saveRunnerOverrides(overrides, false)}
        onSaveAndRetry={(overrides) => void saveRunnerOverrides(overrides, true)}
      />

      {/* 模型 / Prompt 与目标详情：收纳为弹窗，不再占据主屏 */}
      <ModelPromptModal
        open={modelOpen}
        detail={detail}
        roles={roles}
        busy={busy}
        onClose={() => setModelOpen(false)}
        onSwitchRole={(roleId, profile) =>
          void switchModels({ overrides: { [roleId]: profile } }, `已更新 ${roleId} 模型`)
        }
        onSwitchGroup={(group: AgentGroupKey, profile) =>
          void switchModels({ group_overrides: { [group]: profile } }, `已更新 ${group} 分组模型`)
        }
        onSavePromptOverride={(roleId, patch) =>
          void switchModels(
            { prompt_overrides: { [roleId]: patch } },
            patch ? `已保存 ${roleId} 会话 Prompt 参数` : `已恢复 ${roleId} 默认参数`,
          )
        }
        onResetAll={() => void switchModels({ reset: true }, '已重置全部会话覆盖')}
      />
      <GoalModal open={goalOpen} detail={detail} onClose={() => setGoalOpen(false)} />

      <PipelineCreateModal
        open={showCreate}
        busy={creating}
        projectId={projectId}
        templates={templates}
        profiles={profiles}
        roles={roles}
        onClose={() => setShowCreate(false)}
        onCreate={(payload) => void handleCreate(payload)}
      />

      {/* 编辑 / 重启 / 删除确认弹窗（已抽到 pages/pipeline/PipelineModals.tsx） */}
      <EditPipelineModal
        open={editOpen}
        saving={savingEdit}
        draft={editForm}
        onChange={setEditForm}
        onClose={() => setEditOpen(false)}
        onSubmit={() => void submitEdit()}
      />

      <RestartPipelineModal
        open={restartOpen}
        busy={restarting}
        title={detail?.title}
        workspacePath={detail?.workspace_path}
        cleanCode={restartCleanCode}
        autoStart={restartAutoStart}
        onCleanCodeChange={setRestartCleanCode}
        onAutoStartChange={setRestartAutoStart}
        onClose={() => setRestartOpen(false)}
        onConfirm={() => void confirmRestart()}
      />

      <DeletePipelineModal
        open={deleteOpen}
        busy={deleting}
        title={detail?.title}
        workspacePath={detail?.workspace_path}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  )
}

export default PipelinePage
