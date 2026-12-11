import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Bot,
  Box,
  Check,
  CheckCircle2,
  ChevronRight,
  FileCode2,
  FolderOpen,
  Loader2,
  MessageSquare,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  SkipForward,
  Sliders,
  Sparkles,
  Square,
  Terminal as TerminalIcon,
  Trash2,
  User,
  Workflow,
  XCircle,
} from 'lucide-react'

import {
  chatPipelineStep,
  controlPipeline,
  createPipeline,
  deletePipeline,
  execCommand,
  fetchAgentRoles,
  fetchPipelineLogs,
  getPipeline,
  getProject,
  listPipelines,
  listSessionTasks,
  patchPipelineAgentModels,
  patchPipelineMode,
  pipelineFindFiles,
  pipelineGrep,
  pipelineLogsSocketUrl,
  pipelinePatchFile,
  pipelineViewFile,
  restartPipeline,
  submitPipelineInput,
  updatePipeline,
  type PipelineAction,
} from '../api'
import { ApiError, errorText } from '../api/client'
import type {
  AgentGroupKey,
  AgentRoleBindingView,
  AgentRoleListResponse,
  AgentRoleParamConfig,
  ContainerTemplateView,
  ExecTaskView,
  LLMProfileView,
  PipelineBudgetConfig,
  PipelineCreateRequest,
  PipelineDetailResponse,
  PipelineExecutionMode,
  PipelineLogEntry,
  PipelineProgressView,
  PipelineMetricView,
  PipelineStepArtifact,
  PipelineView,
  ProjectDetailResponse,
} from '../api/types'
import FileExplorer from '../components/FileExplorer'
import { Modal } from '../components/Modal'
import TerminalLogViewer from '../components/TerminalLogViewer'
import type { ToastApi } from '../components/Toast'
import PolicyTab from '../components/PolicyTab'
import { cx, formatTime } from '../lib/format'

export interface PipelinePageProps {
  projectId: string | null
  initialRunId: string | null
  templates: ContainerTemplateView[]
  profiles: LLMProfileView[]
  onOpenSession: (sessionId: string) => void
  toast: ToastApi
}

type CenterTab = 'chat' | 'logs' | 'files' | 'terminal' | 'coe' | 'policy'

const POLL_MS = 1200

const DEFAULT_BUDGET: PipelineBudgetConfig = {
  max_limitation_rounds: 3,
  n_seed: 3,
  n_eng: 2,
  n_0: 2,
  max_evolve_rounds: 2,
  n_k: 2,
  n_e: 2,
  target_good_ideas: 2,
  h_best: 1,
  n_abl: 2,
  review_accept_threshold: 8,
  n_peer: 2,
  n_meta: 1,
  max_total_agent_calls: 400,
  // R5（§3.8）：成本 / token / 墙钟闸门（0 = 不限）
  max_cost_usd: 0,
  max_tokens_per_step: 0,
  max_tokens_total: 0,
  max_wall_clock_sec: 0,
}

const BUDGET_FIELDS: Array<{ key: keyof PipelineBudgetConfig; label: string; step?: number }> = [
  { key: 'n_seed', label: '种子想法 n_seed' },
  { key: 'n_0', label: '首轮评估 n_0' },
  { key: 'target_good_ideas', label: 'Good 目标数' },
  { key: 'h_best', label: 'h_best' },
  { key: 'max_evolve_rounds', label: '最大进化轮' },
  { key: 'n_k', label: '进化想法 n_k' },
  { key: 'n_e', label: '未测种子 n_e' },
  { key: 'n_eng', label: '工程精修轮 n_eng' },
  { key: 'max_limitation_rounds', label: '局限轮上限' },
  { key: 'n_abl', label: '消融轮 n_abl' },
  { key: 'review_accept_threshold', label: '审稿阈值', step: 0.5 },
  { key: 'n_peer', label: 'Rebuttal 轮 n_peer' },
  { key: 'n_meta', label: '元评审轮 n_meta' },
  { key: 'max_total_agent_calls', label: '总调用硬上限' },
]

const GROUP_LABELS: Record<AgentGroupKey, string> = {
  ideation: '调研与构思组',
  coding: '编程与实验组',
  review: '评审组',
  writing: '写作与终审组',
}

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

const SOURCE_LABEL: Record<string, string> = {
  session_override: '会话覆盖',
  global_default: '全局默认',
  fallback: '兜底',
  unbound: '未绑定',
}

const SOURCE_STYLE: Record<string, string> = {
  session_override: 'border-violet-500/40 bg-violet-500/15 text-violet-300',
  global_default: 'border-sky-500/35 bg-sky-500/15 text-sky-300',
  fallback: 'border-line bg-surface text-ink-500',
  unbound: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
}

const LOG_LEVEL_STYLE: Record<PipelineLogEntry['level'], string> = {
  info: 'text-sky-300',
  stream: 'text-ink-700',
  tool: 'text-cyan-300',
  verdict: 'text-emerald-300 font-semibold',
  warn: 'text-amber-300',
  error: 'text-rose-300',
}

const QUICK_PROMPTS = [
  '解释关键假设与理论依据',
  '检查当前实验边界条件与潜在偏差',
  '补充消融验证依据与量化结论',
]

function statusChip(status: string): string {
  return STATUS_STYLE[status] ?? STATUS_STYLE.pending
}

function verdictTone(verdict: string): string {
  if (
    verdict === 'Good' ||
    verdict === 'Accept' ||
    verdict === 'Passed' ||
    verdict === 'Verified' ||
    verdict === 'StrictlyBetter'
  ) {
    return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
  }
  if (verdict === 'Engineer' || verdict === 'Refine' || verdict === 'Rebuttal' || verdict === 'NotBetter') {
    return 'border-amber-500/40 bg-amber-500/15 text-amber-300'
  }
  if (verdict === 'Bad' || verdict === 'Rejected' || verdict === 'Failed' || verdict === 'Reject') {
    return 'border-rose-500/40 bg-rose-500/15 text-rose-300'
  }
  return 'border-line bg-surface text-ink-700'
}

/** R2 B 波：工具调用参数预览（单行截断，避免撑爆步骤详情） */
function previewToolArgs(args: Record<string, unknown> | undefined, maxChars = 300): string {
  if (!args) return '{}'
  try {
    const text = JSON.stringify(args)
    return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text
  } catch {
    return '{...}'
  }
}

// ---------------------------------------------------------------------------
// R2B · 目标（goal）卡片：objective / status / acceptance 勾选 / budget 用量 / plan 进度
// ---------------------------------------------------------------------------
function GoalCard({
  detail,
  busy,
  onSubmitInput,
}: {
  detail: PipelineDetailResponse
  busy: boolean
  onSubmitInput: (text: string) => void
}) {
  const [draft, setDraft] = useState('')
  const goal = detail.goal ?? detail.state.goal ?? null
  const plan = detail.plan ?? detail.state.plan ?? []
  const planDone = plan.filter((item) => item.status === 'completed').length
  const awaiting = detail.status === 'awaiting_review'

  if (!goal) return null

  const submit = (): void => {
    const text = draft.trim()
    if (!text) return
    onSubmitInput(text)
    setDraft('')
  }

  return (
    <div className="rounded-lg border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-[11px] text-ink-100">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-violet-200">目标（goal）</span>
        <span className={cx('chip font-mono text-[10px]', goal.status === 'complete'
          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
          : goal.status === 'active'
            ? 'border-sky-500/35 bg-sky-500/15 text-sky-300'
            : 'border-rose-500/40 bg-rose-500/15 text-rose-200')}>
          {goal.status}
        </span>
        <span className="chip border-line bg-surface font-mono text-[10px] tabular-nums">
          tokens {goal.tokens_used}
          {goal.token_budget === null ? ' / ∞' : ` / ${goal.token_budget}`}
        </span>
        <span className="chip border-line bg-surface font-mono text-[10px] tabular-nums">
          time {goal.time_used_seconds}s
          {goal.time_budget_sec === null ? ' / ∞' : ` / ${goal.time_budget_sec}s`}
        </span>
        {plan.length > 0 && (
          <span className="chip border-sky-500/35 bg-sky-500/15 font-mono text-[10px] text-sky-300 tabular-nums">
            plan {planDone}/{plan.length}
          </span>
        )}
        {detail.pending_input_count ? (
          <span className="chip border-amber-500/40 bg-amber-500/15 font-mono text-[10px] text-amber-200">
            steer 队列 {detail.pending_input_count}
          </span>
        ) : null}
        {detail.runtime_profile && (
          <span className="ml-auto font-mono text-[10px] text-ink-500">
            档位 approval={detail.runtime_profile.approval_policy} · sandbox={detail.runtime_profile.sandbox_mode}
          </span>
        )}
      </div>

      <div className="mt-1.5 break-all font-mono text-[11px] text-ink-700" title={goal.objective}>
        {goal.objective.length > 400 ? `${goal.objective.slice(0, 400)}…` : goal.objective}
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-ink-500">验收条件（宿主判定）：</span>
        {goal.acceptance.map((criterion) => (
          <span
            key={criterion.id}
            className={cx(
              'chip font-mono text-[10px]',
              criterion.satisfied
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-line bg-surface text-ink-500',
            )}
            title={criterion.satisfied_by ? `证据：${criterion.satisfied_by}` : '尚未满足'}
          >
            {criterion.satisfied ? '☑' : '☐'} {criterion.kind}
            {typeof criterion.spec.node === 'string' ? `: ${criterion.spec.node}` : ''}
            {typeof criterion.spec.metric === 'string'
              ? `: ${criterion.spec.metric} >= ${String(criterion.spec.min ?? '?')}`
              : ''}
          </span>
        ))}
      </div>

      {plan.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-ink-500">
          {plan.map((item, index) => (
            <span
              key={`${item.step}_${index}`}
              className={cx(
                'chip font-mono',
                item.status === 'completed'
                  ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                  : item.status === 'in_progress'
                    ? 'border-sky-500/35 bg-sky-500/15 text-sky-300'
                    : 'border-line bg-surface text-ink-500',
              )}
            >
              {item.status === 'completed' ? '☑' : item.status === 'in_progress' ? '◐' : '☐'} {item.step}
            </span>
          ))}
        </div>
      )}

      {awaiting && (
        <div className="mt-2 flex items-end gap-1.5">
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit()
            }}
            rows={2}
            placeholder="在此继续追问 / 追加指令：会在同一 attempt 内重开执行（保留工具历史与 plan），点「放行」才提交本节点"
            className="min-h-[46px] flex-1 resize-y rounded-md border border-line bg-panel px-2 py-1.5 font-mono text-[11px] text-ink-100 outline-none placeholder:text-ink-500"
          />
          <button
            type="button"
            className="btn border-violet-400/50 bg-violet-500 !py-1 font-semibold text-slate-950 hover:bg-violet-400"
            disabled={busy || !draft.trim()}
            onClick={submit}
            title="发送给当前节点（Ctrl/Cmd+Enter）"
          >
            继续追问
          </button>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 6 阶段进度条
// ---------------------------------------------------------------------------
function StageBar({ progress }: { progress: PipelineProgressView }) {
  return (
    <div className="card flex items-stretch gap-1.5 overflow-x-auto p-2">
      {progress.stages.map((stage, index) => (
        <div key={stage.stage} className="flex min-w-0 flex-1 items-center gap-1">
          <div
            className={cx(
              'min-w-0 flex-1 rounded-md border px-2 py-1.5 transition',
              stage.active
                ? 'border-sky-400/50 bg-sky-500/15 text-sky-100 ring-1 ring-sky-400/35'
                : statusChip(stage.status),
            )}
            title={`${stage.label} · 进入 ${stage.entered} 次${stage.active_role ? ` · 当前角色 ${stage.active_role}` : ''}`}
          >
            <div className="flex items-center gap-1 text-[11px] font-semibold">
              <span className="shrink-0 font-mono">S{stage.stage}</span>
              <span className="truncate">{stage.label.replace(/^Stage \d+ · /, '')}</span>
              {stage.status === 'completed' && !stage.active && (
                <CheckCircle2 className="ml-auto h-3 w-3 shrink-0 text-emerald-400" />
              )}
              {stage.status === 'failed' && (
                <XCircle className="ml-auto h-3 w-3 shrink-0 text-rose-400" />
              )}
              {stage.active && <Loader2 className="ml-auto h-3 w-3 shrink-0 animate-spin text-sky-300" />}
            </div>
            <div className="mt-0.5 truncate text-[10px] opacity-80">{stage.detail}</div>
            {stage.active && stage.active_role && (
              <div className="mt-0.5 truncate font-mono text-[10px] font-medium text-sky-300">
                ▶ {stage.active_role}
              </div>
            )}
          </div>
          {index < progress.stages.length - 1 && (
            <ChevronRight className="h-3 w-3 shrink-0 text-ink-300" />
          )}
        </div>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------------------
// R3 · 步骤「证据」页签（指标台账 + task_id + spill 日志 + repro 摘要）
// ---------------------------------------------------------------------------
function StepEvidencePanel({
  step,
  ledger,
}: {
  step: PipelineStepArtifact
  ledger: PipelineMetricView[]
}) {
  const metrics = ledger.filter((metric) => metric.attempt_id === step.step_id)
  const spillPaths = (step.tool_calls ?? [])
    .map((call) => call.spill_path)
    .filter((path): path is string => Boolean(path))
  const repro = (step.output?.repro ?? null) as Record<string, unknown> | null
  const gpuIds = repro && Array.isArray(repro.gpu_ids) ? (repro.gpu_ids as string[]) : []
  return (
    <details className="mt-1.5 rounded border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-1.5">
      <summary className="cursor-pointer text-[10px] font-semibold text-emerald-300">
        <ShieldCheck className="mr-1 inline h-3 w-3" />
        证据（指标台账 {metrics.length} 条）
      </summary>
      <div className="mt-1 space-y-1">
        {metrics.length === 0 ? (
          <div className="text-[10px] text-ink-500">
            本步没有解析出指标：评测代码需要打印 [PF_METRIC] 或写
            artifacts/**/metrics.json。
          </div>
        ) : (
          metrics.map((metric) => (
            <div
              key={metric.metric_id}
              className="rounded border border-line bg-console-bg px-2 py-1 font-mono text-[10px]"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="chip !px-1 !py-0 text-[9px] border-emerald-500/40 bg-emerald-500/15 text-emerald-300">
                  {metric.name}
                </span>
                <span className="tabular-nums text-ink-900">{metric.value}</span>
                <span className="text-ink-500">split={metric.split}</span>
                <span className="text-ink-500">seed={metric.seed ?? 'null'}</span>
                <span className="text-ink-500">
                  {metric.higher_is_better ? '↑ 越大越好' : '↓ 越小越好'}
                </span>
                <span className="text-ink-500">
                  {metric.source === 'stdout_marker' ? 'stdout' : 'file'}
                </span>
              </div>
              <div className="mt-0.5 text-[9px] text-ink-500">
                task={metric.source_ref} · protocol {metric.protocol_hash.slice(0, 12)} · config{' '}
                {metric.config_hash.slice(0, 8)} · code {metric.code_git_sha.slice(0, 8) || 'n/a'} ·{' '}
                {metric.metric_id}
              </div>
            </div>
          ))
        )}
        {spillPaths.length > 0 && (
          <div className="text-[9px] text-ink-500">spill 日志：{spillPaths.join(', ')}</div>
        )}
        {repro ? (
          <div className="rounded border border-line bg-console-bg px-2 py-1 font-mono text-[9px] text-ink-500">
            <div className="text-ink-700">repro.json</div>
            <div>cmd: {String(repro.command ?? 'n/a')}</div>
            <div>
              sha: {String(repro.code_git_sha ?? '').slice(0, 12) || 'n/a'} · config:{' '}
              {String(repro.config_hash ?? '').slice(0, 12) || 'n/a'} · seed:{' '}
              {String(repro.seed ?? 'null')}
            </div>
            <div>
              image: {String(repro.image ?? 'n/a')} · gpu: {gpuIds.join(',') || 'n/a'} ·{' '}
              {String(repro.duration_sec ?? 0)}s
            </div>
          </div>
        ) : (
          <div className="text-[9px] text-ink-500">本步没有 repro.json（未产生指标）。</div>
        )}
      </div>
    </details>
  )
}

// ---------------------------------------------------------------------------
// Agent 对话与成果精修 Tab
// ---------------------------------------------------------------------------
function AgentChatTab({
  detail,
  selectedStepId,
  onSelectStep,
  onSendChat,
  onAdvance,
  chatBusy,
  controlBusy,
}: {
  detail: PipelineDetailResponse
  selectedStepId: string | null
  onSelectStep: (stepId: string) => void
  onSendChat: (stepId: string, message: string, reviseOutput: boolean) => Promise<void>
  onAdvance: () => void
  chatBusy: boolean
  controlBusy: boolean
}) {
  const [draftMsg, setDraftMsg] = useState('')
  const [reviseOutput, setReviseOutput] = useState(true)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const activeStep: PipelineStepArtifact | null = useMemo(() => {
    if (detail.steps.length === 0) return null
    if (selectedStepId) {
      const found = detail.steps.find((s) => s.step_id === selectedStepId)
      if (found) return found
    }
    if (detail.awaiting_step_id) {
      const awaiting = detail.steps.find((s) => s.step_id === detail.awaiting_step_id)
      if (awaiting) return awaiting
    }
    return detail.steps[detail.steps.length - 1]
  }, [detail.steps, detail.awaiting_step_id, selectedStepId])

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [activeStep?.step_id, activeStep?.conversation.length])

  const submitChat = async () => {
    if (!activeStep || !draftMsg.trim() || chatBusy) return
    const msg = draftMsg.trim()
    setDraftMsg('')
    await onSendChat(activeStep.step_id, msg, reviseOutput)
  }

  if (detail.steps.length === 0) {
    return (
      <div className="card flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <Bot className="h-7 w-7 text-sky-400/70" />
        <div className="text-xs font-medium text-ink-900">流水线尚未产出台账步骤</div>
        <div className="max-w-md text-[11px] text-ink-500">
          点击顶部「启动」推进 26 个子 Agent 流程。
          {detail.execution_mode === 'manual'
            ? '当前为手动审阅模式：每个 Agent 完成自身子任务后会自动停靠在此，等待您追问、精修并手动放行下一 Agent。'
            : '当前为全自动模式：Agent 之间将自动衔接推进直至 Stage 6 CoE 终审。'}
        </div>
      </div>
    )
  }

  const isAwaitingThis =
    detail.status === 'awaiting_review' && activeStep?.step_id === detail.awaiting_step_id
  const summaryText =
    typeof activeStep?.output_summary?.text === 'string'
      ? activeStep.output_summary.text
      : JSON.stringify(activeStep?.output_summary ?? {})

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* 步骤选择器 */}
      <div className="card flex items-center gap-1.5 overflow-x-auto px-2 py-1.5">
        <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-ink-500">
          执行步骤 ({detail.steps.length})
        </span>
        {detail.steps.map((step) => {
          const isSelected = activeStep?.step_id === step.step_id
          const isAwaiting = detail.status === 'awaiting_review' && detail.awaiting_step_id === step.step_id
          return (
            <button
              key={step.step_id}
              type="button"
              onClick={() => onSelectStep(step.step_id)}
              className={cx(
                'inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-[11px] transition',
                isSelected
                  ? 'border-sky-400/50 bg-sky-500/20 text-sky-200 ring-1 ring-sky-400/30'
                  : isAwaiting
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                    : 'border-line bg-surface text-ink-700 hover:border-slate-600 hover:text-ink-900',
              )}
            >
              <span className="font-mono text-[10px] opacity-75">
                #{step.step_index + 1}·S{step.stage}
              </span>
              <span className="font-medium">{step.role_display_name}</span>
              {isAwaiting && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />}
            </button>
          )
        })}
      </div>

      {/* 选中步骤成果与对话区 */}
      {activeStep && (
        <div className="card flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 步骤头与结构化产出 */}
          <div className="border-b border-line bg-surface/60 px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="chip border-line bg-panel font-mono text-[10px] text-ink-700">
                S{activeStep.stage} · #{activeStep.step_index + 1}
              </span>
              <span className="text-xs font-semibold text-ink-900">
                {activeStep.role_display_name}
              </span>
              <span className="font-mono text-[10px] text-ink-500">{activeStep.role_id}</span>
              <span
                className="chip border-emerald-500/40 bg-emerald-500/15 text-[10px] text-emerald-300"
              >
                真实端点
              </span>
              <span className="chip border-indigo-500/35 bg-indigo-500/15 font-mono text-[10px] text-indigo-300">
                {activeStep.llm_profile_name || 'default'} / {activeStep.model}
              </span>
              {activeStep.verdict && (
                <span className={cx('chip text-[10px]', verdictTone(activeStep.verdict))}>
                  {activeStep.verdict}
                </span>
              )}
              <span className="ml-auto font-mono text-[10px] text-ink-500 tabular-nums">
                {activeStep.duration_ms.toFixed(0)} ms · {formatTime(activeStep.updated_at)}
              </span>
            </div>

            <div className="mt-1.5 rounded border border-line bg-console-bg/70 px-2.5 py-1.5 text-[11px] text-ink-700">
              <span className="font-medium text-sky-300">产出摘要：</span>
              {summaryText}
            </div>

            {Array.isArray(activeStep.output?.container_exec_results) &&
              activeStep.output.container_exec_results.length > 0 && (
                <div className="mt-1.5 rounded border border-cyan-500/30 bg-cyan-500/5 px-2.5 py-1.5">
                  <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold text-cyan-300">
                    <TerminalIcon className="h-3 w-3" />
                    <span>docker exec 容器隔离执行记录 ({activeStep.output.container_exec_results.length})</span>
                  </div>
                  <div className="space-y-1">
                    {(activeStep.output.container_exec_results as Array<Record<string, unknown>>).map(
                      (item, idx) => {
                        const isPatch = item.type === 'patch'
                        const ok = item.ok !== false
                        const exitCode =
                          typeof item.exit_code === 'number' ? item.exit_code : null
                        const title = isPatch
                          ? `PATCH /workspace/${String(item.path ?? '')}`
                          : `docker exec ${String(item.command ?? item.cmd ?? item.task_id ?? '')}`
                        const tail = typeof item.tail === 'string' ? item.tail.trim() : ''
                        return (
                          <div
                            key={`${idx}-${String(item.task_id ?? item.path ?? idx)}`}
                            className="rounded border border-line bg-console-bg px-2 py-1 font-mono text-[10px]"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={cx(
                                  'chip !px-1 !py-0 text-[9px]',
                                  ok
                                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                    : 'border-rose-500/40 bg-rose-500/15 text-rose-300',
                                )}
                              >
                                {isPatch ? 'WRITE' : exitCode !== null ? `exit=${exitCode}` : String(item.status ?? 'ok')}
                              </span>
                              <span className="truncate text-ink-900">{title}</span>
                              {typeof item.commit_sha === 'string' && item.commit_sha && (
                                <span className="ml-auto text-[9px] text-ink-500">
                                  git {item.commit_sha.slice(0, 8)}
                                </span>
                              )}
                              {typeof item.task_id === 'string' && item.task_id && (
                                <span className="ml-auto text-[9px] text-ink-500">
                                  task {item.task_id.slice(0, 8)}
                                </span>
                              )}
                            </div>
                            {tail && (
                              <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap text-[9px] leading-relaxed text-ink-500">
                                {tail}
                              </pre>
                            )}
                          </div>
                        )
                      },
                    )}
                  </div>
                </div>
              )}

            {Array.isArray(activeStep.tool_calls) && activeStep.tool_calls.length > 0 && (
              <details className="mt-1.5 rounded border border-indigo-500/30 bg-indigo-500/5 px-2.5 py-1.5">
                <summary className="cursor-pointer text-[10px] font-semibold text-indigo-300">
                  <TerminalIcon className="mr-1 inline h-3 w-3" />
                  工具调用 ({activeStep.tool_calls.length})
                  {typeof activeStep.turns === 'number' ? ` · ${activeStep.turns} 轮` : ''}
                </summary>
                <div className="mt-1 space-y-1">
                  {activeStep.tool_calls.map((call, callIndex) => (
                    <div
                      key={call.call_id || `${call.name}-${callIndex}`}
                      className="rounded border border-line bg-console-bg px-2 py-1 font-mono text-[10px]"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cx(
                            'chip !px-1 !py-0 text-[9px]',
                            call.ok
                              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                              : 'border-rose-500/40 bg-rose-500/15 text-rose-300',
                          )}
                        >
                          {call.ok ? 'ok' : 'fail'}
                        </span>
                        <span className="font-semibold text-ink-900">{call.name}</span>
                        {typeof call.exit_code === 'number' && (
                          <span className="text-ink-500">exit={call.exit_code}</span>
                        )}
                        <span className="text-ink-500 tabular-nums">
                          {Math.round(call.duration_ms)}ms
                        </span>
                        {call.truncated && <span className="text-amber-300">已截断</span>}
                        <span className="ml-auto max-w-[45%] truncate text-[9px] text-ink-500">
                          {previewToolArgs(call.arguments)}
                        </span>
                      </div>
                      {(call.spill_path || call.error || call.hint) && (
                        <div className="mt-0.5 space-y-0.5 text-[9px] leading-relaxed">
                          {call.spill_path && (
                            <div className="text-ink-500">spill: {call.spill_path}</div>
                          )}
                          {call.error && <div className="text-rose-300/80">{call.error}</div>}
                          {call.hint && <div className="text-amber-300/80">hint: {call.hint}</div>}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </details>
            )}

            {/* R3：步骤「证据」页签（指标台账 + task_id + spill + repro） */}
            <StepEvidencePanel step={activeStep} ledger={detail.state.metric_ledger ?? []} />

            {/* R5（§3.9）：本步「上下文与成本」+ run 累计成本曲线（只读，只增不改旧卡片） */}
            <div className="mt-1.5 rounded border border-line bg-surface/50 px-2.5 py-1.5">
              <div className="mb-1 text-[10px] font-semibold text-ink-900">上下文与成本</div>
              <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-ink-700 tabular-nums">
                <span>估算 tokens {activeStep.context_estimated_tokens ?? '—'}</span>
                <span>
                  实际输入 {activeStep.prompt_tokens ?? activeStep.usage?.input_tokens ?? 0}
                </span>
                <span>输出 {activeStep.completion_tokens ?? activeStep.usage?.output_tokens ?? 0}</span>
                <span>
                  缓存 {activeStep.cached_tokens ?? activeStep.usage?.cached_input_tokens ?? 0}
                </span>
                <span>压缩 {activeStep.compactions ?? 0} 次</span>
                <span className="text-emerald-300">
                  ${(activeStep.cost_usd ?? 0).toFixed(4)}
                  {activeStep.cost_estimated ? ' · 估算计价' : ''}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 font-mono text-[9px] text-ink-500 tabular-nums">
                <span>
                  run 累计 $
                  {detail.steps.reduce((sum, step) => sum + (step.cost_usd ?? 0), 0).toFixed(4)}
                </span>
                <span>
                  {(() => {
                    let cumulative = 0
                    const curve = detail.steps.map((step) => {
                      cumulative += step.cost_usd ?? 0
                      return cumulative
                    })
                    if (curve.length === 0) return '（无成本数据）'
                    const max = Math.max(...curve, 0.0001)
                    const blocks = '▁▂▃▄▅▆▇█'
                    return curve
                      .map(
                        (value) =>
                          blocks[
                            Math.min(blocks.length - 1, Math.floor((value / max) * (blocks.length - 1)))
                          ],
                      )
                      .join('')
                  })()}
                </span>
              </div>
            </div>

            <details className="mt-1.5">
              <summary className="cursor-pointer text-[10px] text-ink-500 hover:text-ink-900">
                查看本步结构化输出 JSON（{activeStep.output_type}）
              </summary>
              <pre className="mt-1 max-h-48 overflow-auto rounded border border-line bg-console-bg p-2 font-mono text-[10px] leading-relaxed text-ink-700">
                {JSON.stringify(activeStep.output, null, 2)}
              </pre>
            </details>
          </div>

          {/* 手动等待放行提示条 */}
          {isAwaitingThis && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5">
              <div className="flex items-center gap-1.5 text-[11px] text-amber-200">
                <Sparkles className="h-3.5 w-3.5 text-amber-400" />
                <span>
                  该 Agent 已完成内部流程，正在等待您审阅。您可以继续对话追问/修订，或确认后放行下一 Agent。
                </span>
              </div>
              <button
                type="button"
                className="btn border-emerald-400/40 bg-emerald-500 text-slate-950 font-semibold hover:bg-emerald-400 !py-1"
                disabled={controlBusy}
                onClick={onAdvance}
              >
                {controlBusy ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Check className="h-3 w-3" />
                )}
                确认成果，放行下一 Agent
              </button>
            </div>
          )}

          {/* 对话历史 */}
          <div ref={scrollRef} className="min-h-0 flex-1 space-y-2.5 overflow-auto p-3">
            {activeStep.conversation.map((msg) => (
              <div
                key={msg.id}
                className={cx(
                  'flex gap-2',
                  msg.role === 'user' ? 'justify-end' : 'justify-start',
                )}
              >
                {msg.role === 'assistant' && (
                  <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-sky-500/35 bg-sky-500/15 text-sky-300">
                    <Bot className="h-3.5 w-3.5" />
                  </div>
                )}
                <div
                  className={cx(
                    'max-w-[85%] rounded-lg border px-3 py-2 text-xs leading-relaxed',
                    msg.role === 'user'
                      ? 'border-sky-500/40 bg-sky-500/15 text-sky-100'
                      : 'border-line bg-surface text-ink-900',
                  )}
                >
                  <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10px] text-ink-500">
                    <span className="font-medium text-ink-700">
                      {msg.role === 'user' ? '研究者（您）' : activeStep.role_display_name}
                    </span>
                    {msg.model && <span className="font-mono">{msg.model}</span>}
                    {msg.revised && (
                      <span className="chip border-emerald-500/40 bg-emerald-500/15 !py-0 text-[9px] text-emerald-300">
                        已同步修订产出
                      </span>
                    )}
                    <span className="ml-auto">{formatTime(msg.created_at)}</span>
                  </div>
                  <div className="whitespace-pre-wrap break-words">{msg.content}</div>
                </div>
                {msg.role === 'user' && (
                  <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-ink-700">
                    <User className="h-3.5 w-3.5" />
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 追问与精修输入区 */}
          <div className="border-t border-line bg-surface/50 p-2.5">
            <div className="mb-1.5 flex flex-wrap items-center gap-1">
              {QUICK_PROMPTS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="rounded border border-line bg-panel px-2 py-0.5 text-[10px] text-ink-500 transition hover:border-sky-500/40 hover:text-sky-300"
                  onClick={() => setDraftMsg(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
            <div className="flex items-end gap-2">
              <textarea
                className="input min-h-[52px] flex-1 resize-y text-xs"
                value={draftMsg}
                onChange={(e) => setDraftMsg(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    void submitChat()
                  }
                }}
                placeholder={`向「${activeStep.role_display_name}」追问、要求解释或下达修订意见（Ctrl/Cmd + Enter 发送）…`}
              />
              <button
                type="button"
                className="btn btn-primary h-[52px] shrink-0 px-3"
                disabled={chatBusy || !draftMsg.trim()}
                onClick={() => void submitChat()}
              >
                {chatBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                发送
              </button>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <label className="flex cursor-pointer items-center gap-1.5 text-ink-700">
                <input
                  type="checkbox"
                  checked={reviseOutput}
                  onChange={(e) => setReviseOutput(e.target.checked)}
                />
                <span>同时修订本步产出（写入结构化结果供下游 Agent 继承）</span>
              </label>
              {(detail.status === 'awaiting_review' || detail.status === 'paused') && (
                <button
                  type="button"
                  className="btn border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 !py-1"
                  disabled={controlBusy}
                  onClick={onAdvance}
                >
                  <Check className="h-3 w-3" />
                  确认成果，放行下一 Agent
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 实时 Agent 日志流 Tab
// ---------------------------------------------------------------------------
function LiveLogsTab({ runId }: { runId: string }) {
  const [entries, setEntries] = useState<PipelineLogEntry[]>([])
  const [connStatus, setConnStatus] = useState<'connecting' | 'open' | 'closed'>('connecting')
  const [stageFilter, setStageFilter] = useState<string>('all')
  const [levelFilter, setLevelFilter] = useState<string>('all')
  const [autoScroll, setAutoScroll] = useState(true)
  const listRef = useRef<HTMLDivElement | null>(null)
  const seqRef = useRef(0)

  const appendUnique = useCallback((fresh: PipelineLogEntry[]) => {
    if (fresh.length === 0) return
    setEntries((prev) => {
      const seen = new Set(prev.map((item) => item.seq))
      const merged = [...prev]
      for (const entry of fresh) {
        if (!seen.has(entry.seq)) {
          merged.push(entry)
          if (entry.seq > seqRef.current) seqRef.current = entry.seq
        }
      }
      return merged.slice(-2000)
    })
  }, [])

  useEffect(() => {
    setEntries([])
    seqRef.current = 0
    setConnStatus('connecting')
    let active = true

    void fetchPipelineLogs(runId, 0)
      .then((res) => {
        if (!active) return
        appendUnique(res.items)
      })
      .catch(() => undefined)

    const ws = new WebSocket(pipelineLogsSocketUrl(runId, 0))
    ws.onopen = () => {
      if (active) setConnStatus('open')
    }
    ws.onmessage = (event: MessageEvent) => {
      if (!active) return
      try {
        const frame = JSON.parse(String(event.data)) as {
          type?: string
          entries?: PipelineLogEntry[]
        }
        if (frame.type === 'log' && Array.isArray(frame.entries)) {
          appendUnique(frame.entries)
        }
      } catch {
        /* ignore malformed ws frame */
      }
    }
    ws.onclose = () => {
      if (active) setConnStatus('closed')
    }

    const fallbackPoll = window.setInterval(() => {
      if (!active) return
      void fetchPipelineLogs(runId, seqRef.current)
        .then((res) => {
          if (active && res.items.length > 0) appendUnique(res.items)
        })
        .catch(() => undefined)
    }, 3000)

    return () => {
      active = false
      window.clearInterval(fallbackPoll)
      ws.close()
    }
  }, [runId, appendUnique])

  const filtered = useMemo(() => {
    return entries.filter((entry) => {
      if (stageFilter !== 'all' && String(entry.stage) !== stageFilter) return false
      if (levelFilter !== 'all' && entry.level !== levelFilter) return false
      return true
    })
  }, [entries, stageFilter, levelFilter])

  useEffect(() => {
    if (!autoScroll || !listRef.current) return
    listRef.current.scrollTop = listRef.current.scrollHeight
  }, [filtered.length, autoScroll])

  return (
    <div className="card flex min-h-0 flex-1 flex-col overflow-hidden bg-console-bg">
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-2.5 py-1.5 text-[11px]">
        <span
          className={cx(
            'chip !py-0 text-[10px]',
            connStatus === 'open'
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : connStatus === 'connecting'
                ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                : 'border-line bg-surface text-ink-500',
          )}
        >
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
          {connStatus === 'open' ? 'WS 实时流已连接' : connStatus === 'connecting' ? '连接中…' : '已断开（轮询兜底）'}
        </span>

        <select
          className="input !w-28 !py-0.5 text-[11px]"
          value={stageFilter}
          onChange={(e) => setStageFilter(e.target.value)}
        >
          <option value="all">全部 Stage</option>
          {[1, 2, 3, 4, 5, 6].map((s) => (
            <option key={s} value={String(s)}>
              Stage {s}
            </option>
          ))}
        </select>

        <select
          className="input !w-28 !py-0.5 text-[11px]"
          value={levelFilter}
          onChange={(e) => setLevelFilter(e.target.value)}
        >
          <option value="all">全部级别</option>
          <option value="info">info</option>
          <option value="stream">stream (token)</option>
          <option value="tool">tool (容器)</option>
          <option value="verdict">verdict (判决)</option>
          <option value="warn">warn</option>
          <option value="error">error</option>
        </select>

        <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-[11px] text-ink-500">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
          />
          自动滚动
        </label>
        <span className="font-mono text-[10px] text-ink-500 tabular-nums">{filtered.length} 条</span>
      </div>

      <div ref={listRef} className="min-h-0 flex-1 space-y-0.5 overflow-auto p-2.5 font-mono text-[11px]">
        {filtered.length === 0 && (
          <div className="p-4 text-center text-ink-500">暂无匹配日志，启动流水线后将实时流式输出。</div>
        )}
        {filtered.map((entry) => (
          <div key={entry.seq} className="flex items-start gap-2 rounded px-1 py-0.5 hover:bg-white/[0.03]">
            <span className="shrink-0 text-[10px] text-ink-300 tabular-nums">
              {entry.timestamp.slice(11, 19)}
            </span>
            <span className="shrink-0 rounded bg-surface px-1 text-[10px] text-ink-500">
              S{entry.stage}
            </span>
            <span className="w-32 shrink-0 truncate text-[10px] text-indigo-300">
              {entry.role_id ?? 'system'}
            </span>
            <span className={cx('min-w-0 flex-1 whitespace-pre-wrap break-words', LOG_LEVEL_STYLE[entry.level])}>
              {entry.message}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 绑定容器终端 Tab
// ---------------------------------------------------------------------------
function LinkedContainerTab({
  detail,
  onOpenSession,
  toast,
}: {
  detail: PipelineDetailResponse
  onOpenSession: (sessionId: string) => void
  toast: ToastApi
}) {
  const sessionId = detail.linked_session_id
  const [tasks, setTasks] = useState<ExecTaskView[]>([])
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [cmdInput, setCmdInput] = useState('python train.py --mode smoke --epochs 1')
  const [runningCmd, setRunningCmd] = useState(false)

  const refreshTasks = useCallback(async () => {
    if (!sessionId) return
    try {
      const page = await listSessionTasks(sessionId, 50, 0)
      setTasks(page.items)
      setSelectedTaskId((current) => {
        if (current && page.items.some((t) => t.id === current)) return current
        return page.items[0]?.id ?? null
      })
    } catch (err) {
      toast.push(errorText(err), 'error')
    }
  }, [sessionId, toast])

  useEffect(() => {
    void refreshTasks()
  }, [refreshTasks, detail.steps.length])

  const submitCmd = async () => {
    if (!sessionId || !cmdInput.trim() || runningCmd) return
    setRunningCmd(true)
    try {
      const snap = await execCommand(sessionId, { cmd: cmdInput.trim(), wait_ms: 400 })
      toast.push(`已提交容器命令：${snap.task_id}`, 'success')
      setSelectedTaskId(snap.task_id)
      await refreshTasks()
    } catch (err) {
      toast.push(errorText(err), 'error')
    } finally {
      setRunningCmd(false)
    }
  }

  if (!sessionId || !detail.linked_session) {
    return (
      <div className="card flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <Box className="h-7 w-7 text-ink-300" />
        <div className="text-xs font-medium text-ink-900">当前项目 1:1 沙箱容器尚未就绪</div>
        <div className="max-w-md text-[11px] text-ink-500">
          所有流水线任务自动绑定所属项目的 1:1 隔离容器。启动流水线或前往「项目与容器」启动容器后，所有 Agent 的调研、代码写入与训练任务均在此通过 <code className="font-mono text-sky-300">docker exec</code> 执行。
        </div>
      </div>
    )
  }

  const sess = detail.linked_session
  const selectedTask = tasks.find((t) => t.id === selectedTaskId)

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="card flex flex-wrap items-center gap-2 px-3 py-2 text-[11px]">
        <Box className="h-3.5 w-3.5 text-sky-400" />
        <span className="font-mono font-semibold text-ink-900">
          {sess.effective_config.container_name ?? sess.id}
        </span>
        <span className={cx('chip !py-0 text-[10px]', statusChip(sess.status))}>{sess.status}</span>
        <span className="font-mono text-ink-500">
          镜像 {sess.effective_config.image ?? '—'}
        </span>
        <span className="chip border-sky-500/35 bg-sky-500/15 !py-0 font-mono text-[10px] text-sky-300">
          GPU {(sess.gpu_ids ?? []).join(',') || 'CPU'}
        </span>
        <span className="font-mono text-ink-500">
          容器 {(sess.container_id ?? '—').slice(0, 12)}
        </span>
        <button
          type="button"
          className="btn ml-auto !py-1 text-[11px]"
          onClick={() => onOpenSession(sess.id)}
        >
          在实验工作台打开
          <ArrowUpRight className="h-3 w-3" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 gap-2">
        {/* 左侧任务时间线 */}
        <div className="card flex w-72 shrink-0 flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-line px-2.5 py-1.5">
            <span className="text-[11px] font-semibold text-ink-900">docker exec 记录 ({tasks.length})</span>
            <button
              type="button"
              className="btn-ghost rounded p-1"
              onClick={() => void refreshTasks()}
              title="刷新命令记录"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-1 overflow-auto p-1.5">
            {tasks.length === 0 && (
              <div className="p-2 text-[11px] text-ink-500">暂无 docker exec 记录。</div>
            )}
            {tasks.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setSelectedTaskId(t.id)}
                className={cx(
                  'w-full rounded border px-2 py-1.5 text-left transition',
                  selectedTaskId === t.id
                    ? 'border-sky-500/45 bg-sky-500/15 text-sky-100'
                    : 'border-line bg-surface/60 text-ink-700 hover:bg-surface',
                )}
              >
                <div className="flex items-center justify-between gap-1 text-[10px]">
                  <span
                    className={cx(
                      'chip !px-1 !py-0 font-mono text-[9px]',
                      t.source_role?.startsWith('agent:')
                        ? 'border-violet-500/40 bg-violet-500/15 text-violet-300'
                        : 'border-line bg-panel text-ink-500',
                    )}
                  >
                    {t.source_role || 'terminal'}
                  </span>
                  <span className="font-mono text-ink-500">{t.status}</span>
                  <span className="ml-auto text-ink-300">{formatTime(t.created_at)}</span>
                </div>
                <div className="mt-0.5 truncate font-mono text-[11px]" title={t.command}>
                  $ {t.command}
                </div>
              </button>
            ))}
          </div>
        </div>

        {/* 右侧 xterm 终端 */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
          <div className="min-h-0 flex-1">
            <TerminalLogViewer taskId={selectedTaskId} command={selectedTask?.command} />
          </div>
          <div className="card flex items-center gap-2 px-2.5 py-1.5">
            <span className="font-mono text-xs text-sky-400">$</span>
            <input
              className="input flex-1 font-mono text-xs"
              value={cmdInput}
              onChange={(e) => setCmdInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void submitCmd()
                }
              }}
              placeholder="向绑定容器下发命令（例如 nvidia-smi 或 pytest）"
            />
            <button
              type="button"
              className="btn btn-primary !py-1"
              disabled={runningCmd || !cmdInput.trim()}
              onClick={() => void submitCmd()}
            >
              {runningCmd ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
              执行
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// CoE 审计与手稿 Tab
// ---------------------------------------------------------------------------
function CoeAuditTab({ detail }: { detail: PipelineDetailResponse }) {
  const report = detail.state.coe_audit
  if (!report) {
    return (
      <div className="card flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <BookOpen className="h-7 w-7 text-ink-300" />
        <div className="text-xs font-medium text-ink-900">CoE 审计报告尚未生成</div>
        <div className="max-w-md text-[11px] text-ink-500">
          当流水线推进到 Stage 6（Meta-Reviewer / Ref-Verifier / Method-Code Auditor）后，此处会自动呈现论文手稿各章节、消融指标矩阵、文献核验记录与方法-代码对齐审计表。
        </div>
      </div>
    )
  }

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-auto pr-1">
      {/* 总览头部 */}
      <div className="card flex flex-wrap items-center gap-3 px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[10px] font-medium uppercase tracking-wide text-ink-500">
            Chain-of-Evidence (CoE) 终审手稿
          </div>
          <div className="mt-0.5 truncate text-sm font-semibold text-ink-900">{report.draft_title}</div>
        </div>
        <span className="chip border-line bg-surface font-mono text-ink-700 tabular-nums">
          约 {report.draft_word_count} 词
        </span>
        <span
          className={cx(
            'chip',
            report.integrity_passed
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : 'border-rose-500/40 bg-rose-500/15 text-rose-300',
          )}
        >
          {report.integrity_passed ? '完整性审计通过' : '存在对齐异常'}
        </span>
      </div>

      {/* R3：完整性卡片（numbers_found / aligned / unmatched / citations_verified） */}
      <div className="card p-3">
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs font-semibold text-ink-900">
          <span>完整性</span>
          <span className="chip border-line bg-surface font-mono text-[10px] text-ink-500">
            {report.generated_by === 'legacy' ? '旧记录（无台账，跳过数字对齐）' : '由台账计算'}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div className="rounded border border-line bg-surface px-2.5 py-2">
            <div className="font-mono text-[10px] text-ink-500">numbers_found</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-sky-300 tabular-nums">
              {report.numbers_found ?? 0}
            </div>
          </div>
          <div className="rounded border border-line bg-surface px-2.5 py-2">
            <div className="font-mono text-[10px] text-ink-500">numbers_aligned</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-emerald-300 tabular-nums">
              {report.numbers_aligned ?? 0}
            </div>
          </div>
          <div className="rounded border border-line bg-surface px-2.5 py-2">
            <div className="font-mono text-[10px] text-ink-500">unmatched</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-rose-300 tabular-nums">
              {(report.unmatched_numbers ?? []).length}
            </div>
          </div>
          <div className="rounded border border-line bg-surface px-2.5 py-2">
            <div className="font-mono text-[10px] text-ink-500">citations_verified</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-ink-900 tabular-nums">
              {report.citation_verified ?? 0}/{ (report.citation_verified ?? 0) + (report.citation_unverified ?? 0)}
            </div>
          </div>
        </div>
        {(report.unmatched_numbers ?? []).length > 0 && (
          <div className="mt-2 space-y-1">
            {(report.unmatched_numbers ?? []).slice(0, 8).map((item, index) => (
              <div key={`${item.raw}-${index}`} className="font-mono text-[10px] text-rose-300">
                {item.raw} · {item.context}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 消融矩阵 */}
      <div className="card p-3">
        <div className="mb-2 text-xs font-semibold text-ink-900">消融与基线评测矩阵</div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {Object.entries(report.ablation_metrics).map(([name, val]) => (
            <div key={name} className="rounded border border-line bg-surface px-2.5 py-2">
              <div className="font-mono text-[10px] text-ink-500">{name}</div>
              <div className="mt-0.5 font-mono text-base font-semibold text-sky-300 tabular-nums">
                {Number(val).toFixed(3)}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* 论文草稿章节 */}
      <div className="card p-3">
        <div className="mb-2 text-xs font-semibold text-ink-900">手稿核心章节摘要</div>
        <div className="grid gap-2 md:grid-cols-2">
          {Object.entries(report.draft_sections).map(([sec, text]) => (
            <div key={sec} className="rounded border border-line bg-console-bg/70 p-2.5">
              <div className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-wide text-sky-400">
                {sec}
              </div>
              <p className="text-[11px] leading-relaxed text-ink-700">{text}</p>
            </div>
          ))}
        </div>
      </div>

      {/* 方法-代码一致性对齐表 */}
      <div className="card overflow-hidden">
        <div className="border-b border-line px-3 py-2 text-xs font-semibold text-ink-900">
          方法-代码一致性审计（Method-Code Alignment）
        </div>
        <table className="w-full text-left text-[11px]">
          <thead className="border-b border-line bg-surface text-[10px] uppercase text-ink-500">
            <tr>
              <th className="px-3 py-1.5">组件</th>
              <th className="px-3 py-1.5">论文公式/声明</th>
              <th className="px-3 py-1.5">代码符号</th>
              <th className="px-3 py-1.5">状态</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {report.method_code_alignments.map((row) => (
              <tr key={row.component} className="hover:bg-surface/40">
                <td className="px-3 py-2 font-medium text-ink-900">{row.component}</td>
                <td className="px-3 py-2 text-ink-700">
                  <div>{row.paper_claim}</div>
                  <div className="mt-0.5 text-[10px] text-ink-500">{row.note}</div>
                </td>
                <td className="px-3 py-2 font-mono text-[10px] text-sky-300">{row.code_symbol}</td>
                <td className="px-3 py-2">
                  <span
                    className={cx(
                      'chip !py-0 text-[10px]',
                      row.aligned
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                        : 'border-rose-500/40 bg-rose-500/15 text-rose-300',
                    )}
                  >
                    {row.aligned ? '对齐' : '偏差'}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 参考文献幻觉核验 */}
      <div className="card overflow-hidden">
        <div className="border-b border-line px-3 py-2 text-xs font-semibold text-ink-900">
          文献核验结果（Ref-Verifier）
        </div>
        <div className="divide-y divide-line">
          {report.citation_checks.map((ref) => (
            <div key={ref.ref_id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-[11px]">
              <span className="font-mono text-[10px] text-sky-300">{ref.ref_id}</span>
              <span className="font-medium text-ink-900">{ref.title}</span>
              <span className="text-[10px] text-ink-500">({ref.venue})</span>
              <span
                className={cx(
                  'chip ml-auto !py-0 text-[10px]',
                  ref.verified
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-rose-500/40 bg-rose-500/15 text-rose-300',
                )}
              >
                {ref.verified ? '已核验' : '存疑'}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* 同行评议与元评审 */}
      {(detail.state.peer_reviews.length > 0 || detail.state.meta_reviews.length > 0) && (
        <div className="card p-3">
          <div className="mb-2 text-xs font-semibold text-ink-900">评审意见归档</div>
          <div className="grid gap-2 md:grid-cols-2">
            {detail.state.peer_reviews.map((rev, idx) => (
              <div key={idx} className="rounded border border-line bg-surface p-2 text-[11px]">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-ink-900">Peer Review #{idx + 1}</span>
                  <span className="font-mono text-sky-300">
                    {rev.score ?? '—'} · {rev.decision ?? '—'}
                  </span>
                </div>
                {rev.weaknesses && rev.weaknesses.length > 0 && (
                  <div className="mt-1 text-[10px] text-ink-500">
                    改进建议：{rev.weaknesses.join('；')}
                  </div>
                )}
              </div>
            ))}
            {detail.state.meta_reviews.map((meta, idx) => (
              <div key={idx} className="rounded border border-emerald-500/30 bg-emerald-500/10 p-2 text-[11px]">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-emerald-200">Meta Review #{idx + 1}</span>
                  <span className="font-mono text-emerald-300">
                    {meta.score ?? '—'} · {meta.decision ?? '—'}
                  </span>
                </div>
                {meta.rationale && (
                  <div className="mt-1 text-[10px] text-emerald-100/80">{meta.rationale}</div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 右栏：会话级模型与 Prompt 热切换
// ---------------------------------------------------------------------------
function ModelAndPromptPanel({
  detail,
  roles,
  busy,
  onSwitchRole,
  onSwitchGroup,
  onSavePromptOverride,
  onResetAll,
}: {
  detail: PipelineDetailResponse
  roles: AgentRoleListResponse | null
  busy: boolean
  onSwitchRole: (roleId: string, profile: string | null) => void
  onSwitchGroup: (group: AgentGroupKey, profile: string | null) => void
  onSavePromptOverride: (roleId: string, patch: Partial<AgentRoleParamConfig> | null) => void
  onResetAll: () => void
}) {
  const profileItems = useMemo(() => {
    if (roles?.profile_items && roles.profile_items.length > 0) return roles.profile_items
    return (roles?.profiles ?? []).map((name) => ({ name, enabled: true }))
  }, [roles])
  const overrides = detail.overrides ?? {}
  const groups = roles?.groups ?? []
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null)
  const [promptDraft, setPromptDraft] = useState('')
  const [tempDraft, setTempDraft] = useState(0.3)
  const [maxTokensDraft, setMaxTokensDraft] = useState(2048)

  const openEditor = (item: AgentRoleBindingView) => {
    if (editingRoleId === item.role_id) {
      setEditingRoleId(null)
      return
    }
    setEditingRoleId(item.role_id)
    setPromptDraft(item.system_prompt)
    setTempDraft(item.temperature)
    setMaxTokensDraft(item.max_tokens)
  }

  const effectiveByRole = new Map(detail.agent_models.map((item) => [item.role_id, item]))
  const overrideCount =
    Object.keys(overrides).length + Object.keys(detail.prompt_overrides ?? {}).length

  const groupSelection = (roleIds: string[]): string => {
    const values = roleIds.map((roleId) => effectiveByRole.get(roleId)?.llm_profile_name ?? '')
    const unique = new Set(values)
    return unique.size === 1 ? (values[0] ?? '') : ''
  }

  const stageIds = Array.from(new Set(detail.agent_models.map((item) => item.stage))).sort(
    (a, b) => a - b,
  )

  return (
    <div className="flex min-h-0 w-[380px] shrink-0 flex-col gap-2">
      <div className="card flex items-center gap-2 px-2.5 py-2">
        <Sliders className="h-3.5 w-3.5 text-violet-400" />
        <span className="text-xs font-semibold text-ink-900">模型与 Prompt 热切换</span>
        <span className="chip ml-auto border-violet-500/35 bg-violet-500/15 text-[10px] text-violet-300 tabular-nums">
          覆盖 {overrideCount}
        </span>
        <button
          type="button"
          className="btn !px-1.5 !py-0.5 text-[10px]"
          disabled={busy || overrideCount === 0}
          onClick={onResetAll}
          title="清空本会话全部模型与提示词覆盖"
        >
          <RotateCcw className="h-3 w-3" /> 重置
        </button>
      </div>

      <div className="card p-2">
        <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-ink-500">
          按能力分组一键切换
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          {groups.map((group) => (
            <label key={group.key} className="block">
              <span className="text-[10px] text-ink-500">
                {GROUP_LABELS[group.key] ?? group.label}
              </span>
              <select
                className="input !py-0.5 font-mono text-[10px]"
                value={groupSelection(group.role_ids)}
                disabled={busy}
                onChange={(event) => {
                  const value = event.target.value
                  onSwitchGroup(group.key, value === '' ? null : value)
                }}
              >
                <option value="">（跟随全局）</option>
                {profileItems.map((profile) => (
                  <option key={profile.name} value={profile.name}>
                    {profile.name}
                    {profile.enabled === false ? ' (已停用)' : ''}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </div>

      <div className="card min-h-0 flex-1 overflow-auto p-1.5">
        {stageIds.map((stage) => (
          <details key={stage} open className="mb-1.5">
            <summary className="cursor-pointer rounded px-1.5 py-1 text-[11px] font-semibold text-ink-700 hover:bg-surface">
              Stage {stage} · {detail.agent_models.filter((item) => item.stage === stage).length} 个角色
            </summary>
            <div className="mt-0.5 space-y-1">
              {detail.agent_models
                .filter((item) => item.stage === stage)
                .map((item) => {
                  const isEditing = editingRoleId === item.role_id
                  const hasPromptOverride = Boolean(detail.prompt_overrides?.[item.role_id])
                  return (
                    <div
                      key={item.role_id}
                      className="rounded border border-transparent bg-surface/40 px-1.5 py-1 transition hover:border-line"
                    >
                      <div className="flex items-center gap-1">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1">
                            <span className="truncate text-[11px] font-medium text-ink-900">
                              {item.display_name}
                            </span>
                            {hasPromptOverride && (
                              <span className="rounded bg-amber-500/20 px-1 text-[9px] text-amber-300">
                                Prompt已调
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1">
                            <span
                              className={cx(
                                'chip !px-1 !py-0 text-[9px]',
                                SOURCE_STYLE[item.source] ?? SOURCE_STYLE.fallback,
                              )}
                            >
                              {SOURCE_LABEL[item.source] ?? item.source}
                            </span>
                            <span className="truncate font-mono text-[9px] text-ink-500">
                              {item.llm_profile_name ?? '—'} · T={item.temperature}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className={cx(
                            'btn !px-1.5 !py-0.5 text-[10px]',
                            isEditing && 'border-sky-400/50 text-sky-300',
                          )}
                          onClick={() => openEditor(item)}
                          title="微调当前会话该角色的 System Prompt 与参数"
                        >
                          调参
                        </button>
                        <select
                          className={cx(
                            'input !w-[106px] !py-0.5 font-mono text-[10px]',
                            item.configured_profile_disabled && 'border-amber-500/50 text-amber-200',
                          )}
                          value={overrides[item.role_id] ?? ''}
                          disabled={busy}
                          onChange={(event) => {
                            const value = event.target.value
                            onSwitchRole(item.role_id, value === '' ? null : value)
                          }}
                          title="切换该角色模型（下一次调用生效）"
                        >
                          <option value="">跟随全局</option>
                          {profileItems.map((profile) => (
                            <option key={profile.name} value={profile.name}>
                              {profile.name}
                              {profile.enabled === false ? ' (已停用)' : ''}
                            </option>
                          ))}
                        </select>
                      </div>

                      {item.configured_profile_disabled && (
                        <div className="mt-1 flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-200">
                          <AlertTriangle className="h-3 w-3 shrink-0 text-amber-400" />
                          <span className="truncate">
                            原绑定「{item.configured_profile_name ?? '—'}」已停用 → 自动回退至「
                            {item.llm_profile_name ?? '无可用启用端点'}」
                          </span>
                        </div>
                      )}

                      {isEditing && (
                        <div className="mt-1.5 space-y-1.5 rounded border border-line bg-console-bg p-2">
                          <div>
                            <label className="text-[10px] text-ink-500">会话级 System Prompt</label>
                            <textarea
                              className="input mt-0.5 h-20 resize-y font-mono text-[10px]"
                              value={promptDraft}
                              onChange={(e) => setPromptDraft(e.target.value)}
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-1.5">
                            <label className="block">
                              <span className="text-[10px] text-ink-500">Temperature</span>
                              <input
                                type="number"
                                step={0.05}
                                min={0}
                                max={2}
                                className="input !py-0.5 font-mono text-[10px]"
                                value={tempDraft}
                                onChange={(e) => setTempDraft(Number(e.target.value))}
                              />
                            </label>
                            <label className="block">
                              <span className="text-[10px] text-ink-500">Max Tokens</span>
                              <input
                                type="number"
                                step={128}
                                min={128}
                                max={32768}
                                className="input !py-0.5 font-mono text-[10px]"
                                value={maxTokensDraft}
                                onChange={(e) => setMaxTokensDraft(Number(e.target.value))}
                              />
                            </label>
                          </div>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              className="btn !px-2 !py-0.5 text-[10px]"
                              disabled={busy}
                              onClick={() => {
                                onSavePromptOverride(item.role_id, null)
                                setEditingRoleId(null)
                              }}
                            >
                              恢复默认
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary !px-2 !py-0.5 text-[10px]"
                              disabled={busy}
                              onClick={() => {
                                onSavePromptOverride(item.role_id, {
                                  system_prompt: promptDraft,
                                  temperature: tempDraft,
                                  max_tokens: maxTokensDraft,
                                })
                                setEditingRoleId(null)
                              }}
                            >
                              应用参数
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
            </div>
          </details>
        ))}
        {detail.agent_models.length === 0 && (
          <div className="p-2 text-[11px] text-ink-500">暂无角色（请先在配置中心创建 LLM Profile）</div>
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 新建流水线会话弹窗（自动绑定当前项目 1:1 隔离容器）
// ---------------------------------------------------------------------------
function CreatePipelineModal({
  open,
  busy,
  projectId,
  profiles,
  roles,
  onClose,
  onCreate,
}: {
  open: boolean
  busy: boolean
  projectId: string | null
  templates?: ContainerTemplateView[]
  profiles: LLMProfileView[]
  roles: AgentRoleListResponse | null
  onClose: () => void
  onCreate: (payload: PipelineCreateRequest) => void
}) {
  const [title, setTitle] = useState('')
  const [problem, setProblem] = useState('')
  const [executionMode, setExecutionMode] = useState<PipelineExecutionMode>('manual')
  const [projectDetail, setProjectDetail] = useState<ProjectDetailResponse | null>(null)
  const [budget, setBudget] = useState<PipelineBudgetConfig>(DEFAULT_BUDGET)
  const [groupProfiles, setGroupProfiles] = useState<Record<string, string>>({})

  const profileOptions = useMemo(() => {
    if (profiles.length > 0) return profiles.map((item) => ({ name: item.name, enabled: item.enabled }))
    if (roles?.profile_items && roles.profile_items.length > 0) {
      return roles.profile_items.map((item) => ({ name: item.name, enabled: item.enabled }))
    }
    return (roles?.profiles ?? []).map((name) => ({ name, enabled: true }))
  }, [profiles, roles])

  useEffect(() => {
    if (!open) return
    setTitle(`Paper Factory 科研任务 ${new Date().toLocaleTimeString()}`)
    setProblem('')
    setExecutionMode('manual')
    setBudget(DEFAULT_BUDGET)
    const seeded: Record<string, string> = {}
    ;(roles?.groups ?? []).forEach((group) => {
      seeded[group.key] = ''
    })
    setGroupProfiles(seeded)

    if (projectId) {
      void getProject(projectId)
        .then((proj) => setProjectDetail(proj))
        .catch(() => setProjectDetail(null))
    } else {
      setProjectDetail(null)
    }
  }, [open, projectId, roles])

  const submit = () => {
    const trimmed = title.trim()
    if (!trimmed) return
    const overrides: Record<string, string | null> = {}
    Object.entries(groupProfiles).forEach(([group, profile]) => {
      if (!profile) return
      const roleIds = roles?.groups.find((item) => item.key === group)?.role_ids ?? []
      roleIds.forEach((roleId) => {
        overrides[roleId] = profile
      })
    })
    onCreate({
      title: trimmed,
      problem_statement: problem.trim(),
      execution_mode: executionMode,
      step_mode: false,
      budget_config: budget,
      agent_model_overrides: Object.keys(overrides).length ? overrides : null,
      container_binding: {
        mode: 'project_container',
      },
    })
  }

  return (
    <Modal
      open={open}
      title="新建 Paper Factory 流水线任务"
      description="自动绑定所属项目的 1:1 隔离 Docker 容器，全部 Agent 操作通过 docker exec 在 /workspace 与 /share 内安全执行"
      onClose={onClose}
      width="max-w-3xl"
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={submit} disabled={busy}>
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
            创建会话
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div>
          <label className="label">任务标题</label>
          <input
            className="input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：长尾样本下的动态路由稀疏注意力"
          />
        </div>

        <div>
          <label className="label">研究问题 / 问题陈述</label>
          <textarea
            className="input h-16 resize-y text-xs"
            value={problem}
            onChange={(event) => setProblem(event.target.value)}
            placeholder="明确待突破的技术瓶颈与实验评估指标，供各 Stage Agent 共享使用"
          />
        </div>

        {/* 运行协作模式 */}
        <div>
          <label className="label">流水线推进模式</label>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setExecutionMode('manual')}
              className={cx(
                'rounded-md border p-2.5 text-left transition',
                executionMode === 'manual'
                  ? 'border-amber-400/60 bg-amber-500/15 text-amber-100'
                  : 'border-line bg-surface text-ink-700 hover:border-slate-600',
              )}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                <MessageSquare className="h-3.5 w-3.5 text-amber-400" />
                手动审阅对话模式（Manual）
              </div>
              <div className="mt-1 text-[10px] leading-relaxed text-ink-500">
                Agent 内部流程全自动完成；每个 Agent 完成产出后暂停，支持您与其多轮追问、修订产出，满意后手动放行下一 Agent。
              </div>
            </button>

            <button
              type="button"
              onClick={() => setExecutionMode('auto')}
              className={cx(
                'rounded-md border p-2.5 text-left transition',
                executionMode === 'auto'
                  ? 'border-sky-400/60 bg-sky-500/15 text-sky-100'
                  : 'border-line bg-surface text-ink-700 hover:border-slate-600',
              )}
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold">
                <Play className="h-3.5 w-3.5 text-sky-400" />
                全自动模式（Auto）
              </div>
              <div className="mt-1 text-[10px] leading-relaxed text-ink-500">
                Agent 内部与 Agent 之间全部自动推进，从研究构思、编码实验、消融对比一路直达 Stage 6 CoE 审计报告。
              </div>
            </button>
          </div>
        </div>

        {/* 1:1 项目隔离容器自动绑定卡 */}
        <div className="rounded-md border border-sky-500/35 bg-sky-500/5 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            <span className="text-xs font-semibold text-ink-900">
              1:1 项目沙箱容器自动绑定（docker exec）
            </span>
            {projectDetail && (
              <span className="ml-auto chip border-line bg-surface font-mono text-[10px] text-sky-300">
                {projectDetail.container_name} · {projectDetail.container_status}
              </span>
            )}
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-ink-500">
            本流水线所有 Stage（Stage 1~6）的调研脚本、代码补丁、训练与消融实验均自动执行在所属项目的 1:1 隔离容器中；若容器当前处于停止状态，启动流水线时将自动拉起容器。
          </p>
          {projectDetail && (
            <div className="mt-2 grid grid-cols-2 gap-2 rounded border border-line bg-panel/80 px-2.5 py-2 font-mono text-[10px] text-ink-700">
              <div className="truncate">
                镜像：{projectDetail.container_spec.image}
              </div>
              <div>
                GPU：{projectDetail.container_spec.gpu_ids.join(',') || 'CPU'}
              </div>
              <div className="truncate" title={projectDetail.workspace.task_dir}>
                /workspace ← {projectDetail.workspace.task_dir}
              </div>
              <div className="truncate" title={projectDetail.workspace.shared_dir}>
                /share ← {projectDetail.workspace.shared_dir}
              </div>
            </div>
          )}
        </div>

        <details>
          <summary className="cursor-pointer text-[11px] font-medium text-ink-700">
            初始模型选配（按能力分组，可留空跟随全局默认）
          </summary>
          <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {(roles?.groups ?? []).map((group) => (
              <label key={group.key} className="block">
                <span className="text-[10px] text-ink-500">{group.label}</span>
                <select
                  className="input !py-0.5 font-mono text-[10px]"
                  value={groupProfiles[group.key] ?? ''}
                  onChange={(event) =>
                    setGroupProfiles((previous) => ({
                      ...previous,
                      [group.key]: event.target.value,
                    }))
                  }
                >
                  <option value="">跟随全局</option>
                  {profileOptions.map((item) => (
                    <option key={item.name} value={item.name}>
                      {item.name}
                      {item.enabled === false ? ' (已停用)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        </details>

        <details>
          <summary className="cursor-pointer text-[11px] font-medium text-ink-700">
            预算参数（硬预算守卫）
          </summary>
          <div className="mt-1.5 grid grid-cols-4 gap-1.5">
            {BUDGET_FIELDS.map((field) => (
              <label key={field.key} className="block">
                <span className="text-[10px] text-ink-500">{field.label}</span>
                <input
                  className="input !py-0.5"
                  type="number"
                  step={field.step ?? 1}
                  min={0}
                  value={Number(budget[field.key] ?? 0)}
                  onChange={(event) =>
                    setBudget((previous) => ({
                      ...previous,
                      [field.key]: Number(event.target.value),
                    }))
                  }
                />
              </label>
            ))}
          </div>
        </details>
      </div>
    </Modal>
  )
}

// ---------------------------------------------------------------------------
// 页面主体
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// R4 · 节点 / 作用域看板（stage × idea 状态格 + attempt 列表，只增不改既有布局）
// ---------------------------------------------------------------------------
function WorkflowBoard({ detail }: { detail: PipelineDetailResponse }) {
  const [attemptsOpen, setAttemptsOpen] = useState(false)
  const scopes = detail.state.idea_scopes ?? []
  const nodeStatus = detail.state.node_status ?? {}
  const attempts = detail.attempts ?? []
  const frontier = Object.entries(nodeStatus)
    .filter(([, status]) => status === 'pending' || status === 'running')
    .map(([key]) => key)
  const statusTone = (status: string): string => {
    if (status === 'completed') return 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
    if (status === 'running') return 'border-sky-400/40 bg-sky-500/15 text-sky-200'
    if (status === 'pending') return 'border-amber-500/35 bg-amber-500/15 text-amber-200'
    if (status === 'eliminated') return 'border-rose-500/35 bg-rose-500/15 text-rose-300'
    return 'border-line bg-surface text-ink-700'
  }
  if (scopes.length === 0 && attempts.length === 0) return null
  return (
    <div className="card space-y-2 p-2">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-700">
        <span className="font-semibold text-ink-100">R4 · 节点 / 作用域</span>
        <span className="chip border-line bg-surface font-mono">
          workflow {detail.workflow_version === 1 ? 'v1（旧流程·只读推进）' : 'v2（声明式）'}
        </span>
        {frontier.length > 0 && (
          <span className="chip border-amber-500/35 bg-amber-500/15 font-mono text-amber-200">
            ready: {frontier.slice(0, 4).join(' · ')}
          </span>
        )}
        {detail.state.current_scope_key && detail.state.current_scope_key !== '__run__' && (
          <span className="chip border-violet-500/35 bg-violet-500/15 text-violet-300">
            当前作用域 {detail.state.current_scope_key}
          </span>
        )}
        {detail.state.low_score && (
          <span className="chip border-rose-500/35 bg-rose-500/15 text-rose-300">low_score</span>
        )}
      </div>

      {scopes.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {scopes.map((scope) => {
            const loops = Object.entries(scope.loops ?? {}).filter(([key]) => key.includes('::'))
            const nodes = Object.entries(nodeStatus)
              .filter(([key]) => key.endsWith(`::${scope.idea_id}`))
              .map(([key, status]) => ({ node: key.split('::')[0], status }))
            return (
              <div
                key={scope.idea_id}
                className={cx('min-w-[190px] rounded-md border px-2 py-1.5', statusTone(scope.status))}
                title={scope.eliminate_reason ?? scope.title}
              >
                <div className="flex items-center gap-1 text-[11px] font-semibold">
                  <span className="truncate font-mono">{scope.idea_id}</span>
                  <span className="ml-auto shrink-0 text-[10px] opacity-80">{scope.status}</span>
                </div>
                <div className="mt-0.5 truncate text-[10px] opacity-80">{scope.title}</div>
                {nodes.length > 0 && (
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {nodes.slice(0, 6).map((item) => (
                      <span
                        key={`${scope.idea_id}-${item.node}`}
                        className={cx('rounded border px-1 font-mono text-[9px]', statusTone(item.status))}
                      >
                        {item.node}·{item.status}
                      </span>
                    ))}
                  </div>
                )}
                {loops.length > 0 && (
                  <div className="mt-0.5 truncate font-mono text-[9px] opacity-70">
                    {loops.map(([key, value]) => `${key.split('::')[0]}=${value}`).join(' ')}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {attempts.length > 0 && (
        <div>
          <button
            type="button"
            className="flex items-center gap-1 text-[11px] text-ink-500 hover:text-ink-100"
            onClick={() => setAttemptsOpen((prev) => !prev)}
          >
            <ChevronRight className={cx('h-3 w-3 transition', attemptsOpen && 'rotate-90')} />
            attempt 记录（{attempts.length}）
          </button>
          {attemptsOpen && (
            <div className="mt-1 max-h-48 overflow-auto rounded border border-line">
              <table className="w-full text-left text-[10px]">
                <thead className="bg-surface text-ink-500">
                  <tr>
                    <th className="px-1.5 py-0.5">#</th>
                    <th className="px-1.5 py-0.5">节点</th>
                    <th className="px-1.5 py-0.5">作用域</th>
                    <th className="px-1.5 py-0.5">状态</th>
                    <th className="px-1.5 py-0.5">开始</th>
                    <th className="px-1.5 py-0.5">工具</th>
                  </tr>
                </thead>
                <tbody>
                  {attempts.slice(-40).reverse().map((attempt) => (
                    <tr key={attempt.attempt_id} className="border-t border-line/60">
                      <td className="px-1.5 py-0.5 font-mono">{attempt.attempt_no}</td>
                      <td className="px-1.5 py-0.5 font-mono">{attempt.node_id}</td>
                      <td className="px-1.5 py-0.5 font-mono">{attempt.scope_key}</td>
                      <td className="px-1.5 py-0.5">
                        <span className={cx('rounded border px-1', statusTone(
                          attempt.status === 'succeeded'
                            ? 'completed'
                            : attempt.status === 'running'
                              ? 'running'
                              : attempt.status === 'interrupted'
                                ? 'pending'
                                : 'eliminated',
                        ))}>
                          {attempt.status}
                        </span>
                      </td>
                      <td className="px-1.5 py-0.5 opacity-70">{formatTime(attempt.started_at)}</td>
                      <td className="px-1.5 py-0.5 font-mono">{attempt.tool_call_count ?? 0}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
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
  const [centerTab, setCenterTab] = useState<CenterTab>('chat')
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [chatBusy, setChatBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [showCreate, setShowCreate] = useState(false)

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

  useEffect(() => {
    if (initialRunId) {
      setRunId(initialRunId)
    }
  }, [initialRunId])

  const loadRoles = useCallback(async () => {
    try {
      setRoles(await fetchAgentRoles())
    } catch (error) {
      toast.push(errorText(error), 'error')
    }
  }, [toast])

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
        if (res.awaiting_step_id) {
          setSelectedStepId((prev) => prev || res.awaiting_step_id)
        }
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
      setSelectedStepId(null)
      return
    }
    setSelectedStepId(null)
    void loadDetail(runId)
  }, [runId, loadDetail])

  // 轮询：未终结状态持续刷新进度
  useEffect(() => {
    if (!runId || !detail) return
    if (!['pending', 'running', 'paused', 'awaiting_review'].includes(detail.status)) return
    const timer = window.setInterval(() => void loadDetail(runId), POLL_MS)
    return () => window.clearInterval(timer)
  }, [runId, detail, loadDetail])

  const runAction = useCallback(
    async (action: PipelineAction) => {
      if (!runId) return
      setBusy(true)
      try {
        await controlPipeline(runId, action)
        toast.push(`已下发指令：${action}`, 'success')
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

  const handleChat = useCallback(
    async (stepId: string, message: string, reviseOutput: boolean) => {
      if (!runId) return
      setChatBusy(true)
      try {
        await chatPipelineStep(runId, stepId, { message, revise_output: reviseOutput })
        toast.push(reviseOutput ? '已对话并更新本步产出' : '已收到 Agent 回复', 'success')
        await loadDetail(runId)
      } catch (error) {
        toast.push(errorText(error), 'error')
      } finally {
        setChatBusy(false)
      }
    },
    [runId, toast, loadDetail],
  )

  /** R2B · steer：把手动模式下用户的追问作为 TurnInput 投递给当前节点（重开同一 attempt） */
  const handleSubmitInput = useCallback(
    async (text: string) => {
      if (!runId) return
      setChatBusy(true)
      try {
        const res = await submitPipelineInput(runId, { text, kind: 'user_message' })
        toast.push(
          res.reopened
            ? '已重开当前节点继续执行（保留工具历史与 plan）'
            : `已入队（队列 ${res.queue_length}），Agent 会在下一个工具批次边界处理`,
          'success',
        )
        await loadDetail(runId)
      } catch (error) {
        toast.push(errorText(error), 'error')
      } finally {
        setChatBusy(false)
      }
    },
    [runId, toast, loadDetail],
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
      setSelectedStepId(null)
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

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      {/* 顶部控制栏 */}
      <div className="card flex flex-wrap items-center gap-2 px-2.5 py-2">
        <Workflow className="h-4 w-4 text-sky-400" />
        <span className="text-xs font-semibold text-ink-900">Agent 流水线</span>
        <select
          className="input !w-60 !py-1"
          value={runId ?? ''}
          onChange={(event) => setRunId(event.target.value || null)}
        >
          {runs.length === 0 && <option value="">（暂无流水线会话）</option>}
          {runs.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title} · {STATUS_LABEL[item.status] ?? item.status}
            </option>
          ))}
        </select>

        <button
          type="button"
          className="btn !py-1"
          onClick={() => setShowCreate(true)}
          disabled={!projectId}
        >
          <Plus className="h-3 w-3" /> 新建会话
        </button>

        {detail && (
          <>
            <span className="mx-0.5 h-4 w-px bg-line" />
            {/* 全自动 / 手动模式切换 */}
            <div className="inline-flex rounded-md border border-line bg-canvas p-0.5 text-[11px]">
              <button
                type="button"
                disabled={busy}
                onClick={() => void switchMode('manual')}
                className={cx(
                  'rounded px-2 py-0.5 transition',
                  detail.execution_mode === 'manual'
                    ? 'bg-amber-500/20 text-amber-200 font-medium'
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
                  'rounded px-2 py-0.5 transition',
                  detail.execution_mode === 'auto'
                    ? 'bg-sky-500/20 text-sky-200 font-medium'
                    : 'text-ink-500 hover:text-ink-900',
                )}
              >
                全自动
              </button>
            </div>
          </>
        )}

        <span className="mx-0.5 h-4 w-px bg-line" />

        <button
          type="button"
          className="btn btn-primary !py-1"
          disabled={
            !runId ||
            busy ||
            !detail ||
            detail.status === 'running' ||
            ['completed', 'failed', 'cancelled', 'no_improvement'].includes(detail.status)
          }
          onClick={() => void runAction('start')}
        >
          <Play className="h-3 w-3" /> 启动
        </button>

        {detail?.status === 'paused' && detail?.error_message ? (
          <button
            type="button"
            className="btn border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400 !py-1"
            disabled={!runId || busy}
            onClick={() => void runAction('retry')}
          >
            <RotateCcw className="h-3 w-3" /> 重试当前步骤
          </button>
        ) : (
          (detail?.status === 'awaiting_review' || detail?.status === 'paused') && (
            <button
              type="button"
              className="btn border-emerald-400/40 bg-emerald-500 text-slate-950 font-semibold hover:bg-emerald-400 !py-1"
              disabled={!runId || busy}
              onClick={() => void runAction('advance')}
            >
              <Check className="h-3 w-3" /> 确认成果，放行下一 Agent
            </button>
          )
        )}

        <button
          type="button"
          className="btn !py-1"
          disabled={
            !runId ||
            busy ||
            !detail ||
            (detail.status !== 'running' && detail.status !== 'awaiting_review')
          }
          onClick={() => void runAction('pause')}
        >
          <Pause className="h-3 w-3" /> 暂停
        </button>

        <button
          type="button"
          className="btn !py-1"
          disabled={
            !runId ||
            busy ||
            !detail ||
            !['pending', 'paused', 'awaiting_review'].includes(detail.status)
          }
          onClick={() => void runAction('step')}
        >
          <SkipForward className="h-3 w-3" /> 单步
        </button>

        <button
          type="button"
          className="btn !py-1"
          disabled={!runId || busy || detail?.status !== 'paused'}
          onClick={() => void runAction('resume')}
        >
          <Play className="h-3 w-3" /> 继续
        </button>

        <button
          type="button"
          className="btn !py-1 border-amber-500/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20"
          disabled={!runId || busy || !detail}
          onClick={() => {
            setRestartAutoStart(false)
            setRestartCleanCode(false)
            setRestartOpen(true)
          }}
          title="清空历史对话、步骤、日志及任务阶段产出并重启任务"
        >
          <RotateCcw className="h-3 w-3" /> 重启
        </button>

        <button
          type="button"
          className="btn !py-1"
          disabled={!runId || busy || !detail}
          onClick={openEditModal}
          title="编辑任务标题、问题陈述与预算参数"
        >
          <Pencil className="h-3 w-3" /> 编辑
        </button>

        <button
          type="button"
          className="btn btn-danger !py-1"
          disabled={
            !runId ||
            busy ||
            !detail ||
            ['completed', 'failed', 'cancelled', 'no_improvement'].includes(detail.status)
          }
          onClick={() => void runAction('cancel')}
        >
          <Square className="h-3 w-3" /> 取消
        </button>

        <button
          type="button"
          className="btn btn-danger !py-1"
          disabled={!runId || busy || !detail}
          onClick={() => setDeleteOpen(true)}
          title="彻底删除当前任务及其目录文件"
        >
          <Trash2 className="h-3 w-3" /> 删除
        </button>

        <button
          type="button"
          className="btn !py-1"
          disabled={loading}
          onClick={() => {
            void loadRuns()
            if (runId) void loadDetail(runId)
          }}
        >
          {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
        </button>

        <div className="ml-auto flex items-center gap-1.5">
          {detail?.linked_session_id && (
            <button
              type="button"
              onClick={() => onOpenSession(detail.linked_session_id!)}
              className="chip border-sky-500/35 bg-sky-500/15 font-mono text-[10px] text-sky-300 hover:bg-sky-500/25"
              title="跳转到关联容器实验工作台"
            >
              <Box className="h-3 w-3" />
              容器 {detail.linked_session_id.slice(0, 10)}
              {detail.linked_session?.gpu_ids?.length
                ? ` · GPU ${detail.linked_session.gpu_ids.join(',')}`
                : ''}
            </button>
          )}
          {detail && (
            <span className={cx('chip font-mono text-[11px]', statusChip(detail.status))}>
              {STATUS_LABEL[detail.status] ?? detail.status} · S{detail.current_stage}
            </span>
          )}
        </div>
      </div>

      {detail?.error_message && (
        <div className="flex flex-wrap items-start gap-2.5 rounded-md border border-rose-500/45 bg-rose-500/15 px-3 py-2.5 text-[11px] text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2 font-semibold text-rose-100">
              <span>实机执行异常 · 流水线已暂停</span>
              {detail.failed_role_id && (
                <span className="chip border-rose-400/40 bg-rose-500/20 font-mono text-[10px] text-rose-200">
                  失败角色：{detail.failed_role_id}
                </span>
              )}
            </div>
            <div className="whitespace-pre-wrap break-all font-mono text-[11px] text-rose-200/95">
              {detail.error_message}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {detail.status === 'paused' && (
              <button
                type="button"
                className="btn border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400 !py-1"
                disabled={busy}
                onClick={() => void runAction('retry')}
              >
                <RotateCcw className="h-3 w-3" /> 重试当前步骤
              </button>
            )}
            {detail.linked_session_id && (
              <button
                type="button"
                className="btn !py-1"
                onClick={() => setCenterTab('terminal')}
              >
                <TerminalIcon className="h-3 w-3" /> 查看容器终端
              </button>
            )}
          </div>
        </div>
      )}

      {detail ? (
        <>
          <StageBar progress={detail.progress} />
          {/* R4：节点 / 作用域看板 + attempt 列表（只增） */}
          <WorkflowBoard detail={detail} />

          {/* Telemetry 指标条 */}
          <div className="flex flex-wrap items-center gap-1.5 px-0.5 text-[11px] text-ink-700">
            <span className="chip border-line bg-surface tabular-nums">
              局限 {detail.progress.limitations} 条
            </span>
            <span className="chip border-line bg-surface tabular-nums">
              种子 {detail.progress.seed_ideas}
            </span>
            <span className="chip border-emerald-500/35 bg-emerald-500/15 text-emerald-300 tabular-nums">
              Good {detail.progress.good_ideas}
            </span>
            <span className="chip border-line bg-surface tabular-nums">
              淘汰 {detail.progress.eliminated_ideas}
            </span>
            <span className="chip border-sky-500/35 bg-sky-500/15 text-sky-300 tabular-nums">
              审稿分 {detail.progress.best_review_score ?? '—'}
            </span>
            <span className="chip border-line bg-surface font-mono tabular-nums">
              Calls {detail.progress.agent_calls}/{detail.progress.total_agent_budget}
            </span>
            {detail.progress.h_best_title && (
              <span className="chip border-violet-500/35 bg-violet-500/15 text-violet-300">
                h_best: {detail.progress.h_best_title}
              </span>
            )}
            {detail.progress.finished_reason && (
              <span className="ml-auto text-[11px] text-ink-500">
                结因：{detail.progress.finished_reason}
              </span>
            )}
          </div>

          <GoalCard detail={detail} busy={chatBusy || busy} onSubmitInput={(text) => void handleSubmitInput(text)} />

          <div className="flex min-h-0 flex-1 gap-2.5">
            {/* 左中工作区：4 页签切换 */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-1 rounded-lg border border-line bg-panel p-1">
                <button
                  type="button"
                  onClick={() => setCenterTab('chat')}
                  className={cx('tab', centerTab === 'chat' && 'tab-active')}
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  Agent 对话与成果精修
                  {detail.status === 'awaiting_review' && (
                    <span className="ml-1 h-2 w-2 rounded-full bg-amber-400" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setCenterTab('logs')}
                  className={cx('tab', centerTab === 'logs' && 'tab-active')}
                >
                  <FileCode2 className="h-3.5 w-3.5" />
                  实时 Agent 日志流
                  <span className="font-mono text-[10px] text-ink-500 tabular-nums">
                    ({detail.logs_count})
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setCenterTab('files')}
                  className={cx('tab', centerTab === 'files' && 'tab-active')}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  任务共享目录
                </button>
                <button
                  type="button"
                  onClick={() => setCenterTab('terminal')}
                  className={cx('tab', centerTab === 'terminal' && 'tab-active')}
                >
                  <TerminalIcon className="h-3.5 w-3.5" />
                  绑定容器终端
                  {detail.linked_session_id && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setCenterTab('coe')}
                  className={cx('tab', centerTab === 'coe' && 'tab-active')}
                >
                  <BookOpen className="h-3.5 w-3.5" />
                  CoE 审计与手稿
                  {detail.state.coe_audit && (
                    <span className="rounded bg-emerald-500/20 px-1 font-mono text-[9px] text-emerald-300">
                      READY
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setCenterTab('policy')}
                  className={cx('tab', centerTab === 'policy' && 'tab-active')}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  策略
                </button>
              </div>

              {centerTab === 'chat' && (
                <AgentChatTab
                  detail={detail}
                  selectedStepId={selectedStepId}
                  onSelectStep={setSelectedStepId}
                  onSendChat={handleChat}
                  onAdvance={() => void runAction('advance')}
                  chatBusy={chatBusy}
                  controlBusy={busy}
                />
              )}

              {centerTab === 'logs' && <LiveLogsTab runId={detail.id} />}

              {centerTab === 'files' && (
                <div className="min-h-0 flex-1">
                  <FileExplorer
                    key={detail.id}
                    rootLabel={detail.workspace_path || `tasks/${detail.project_id}`}
                    hint="任务内全部 26 个 Agent 共享此项目目录（stages/ 阶段产出、artifacts/ CoE 手稿、workspace/ 实验代码，容器内 /share 为跨任务共享缓存）"
                    onList={(relDir, pattern) => pipelineFindFiles(detail.id, pattern, relDir)}
                    onView={(relPath) => pipelineViewFile(detail.id, relPath, 1, 20000)}
                    onSave={(payload) => pipelinePatchFile(detail.id, payload)}
                    onGrep={(pattern) => pipelineGrep(detail.id, pattern)}
                    onSaved={(result) => {
                      toast.push(`已保存任务共享文件：${result.path}`, 'success')
                    }}
                  />
                </div>
              )}

              {centerTab === 'terminal' && (
                <LinkedContainerTab detail={detail} onOpenSession={onOpenSession} toast={toast} />
              )}

              {centerTab === 'coe' && <CoeAuditTab detail={detail} />}

              {centerTab === 'policy' && <PolicyTab runId={detail.id} />}
            </div>

            {/* 右栏：会话内模型与 Prompt 参数热切换 */}
            <ModelAndPromptPanel
              detail={detail}
              roles={roles}
              busy={busy}
              onSwitchRole={(roleId, profile) =>
                void switchModels({ overrides: { [roleId]: profile } }, `已更新 ${roleId} 模型`)
              }
              onSwitchGroup={(group, profile) =>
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
          </div>
        </>
      ) : (
        <div className="card flex flex-1 flex-col items-center justify-center gap-2 text-xs text-ink-500">
          <Workflow className="h-7 w-7 text-sky-400/60" />
          <div>
            {projectId
              ? '当前项目还没有流水线任务：点击「新建会话」启动 Paper Factory 六阶段自动科研或手动审阅任务。'
              : '请先在顶部选择一个科研项目。'}
          </div>
        </div>
      )}

      <CreatePipelineModal
        open={showCreate}
        busy={creating}
        projectId={projectId}
        templates={templates}
        profiles={profiles}
        roles={roles}
        onClose={() => setShowCreate(false)}
        onCreate={(payload) => void handleCreate(payload)}
      />

      {/* 编辑任务弹窗 */}
      <Modal
        open={editOpen}
        title="编辑流水线任务"
        description="修改任务标题、研究问题陈述、推进模式及预算参数"
        onClose={() => setEditOpen(false)}
        width="max-w-2xl"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setEditOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={savingEdit || !editForm.title.trim()}
              onClick={() => void submitEdit()}
            >
              {savingEdit && <Loader2 className="h-3 w-3 animate-spin" />}
              保存修改
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="label">任务标题</label>
            <input
              className="input"
              value={editForm.title}
              onChange={(event) => setEditForm({ ...editForm, title: event.target.value })}
            />
          </div>
          <div>
            <label className="label">研究问题 / 问题陈述</label>
            <textarea
              className="input h-20 resize-y text-xs"
              value={editForm.problem_statement}
              onChange={(event) =>
                setEditForm({ ...editForm, problem_statement: event.target.value })
              }
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">推进模式</label>
              <select
                className="input text-xs"
                value={editForm.execution_mode}
                onChange={(event) =>
                  setEditForm({
                    ...editForm,
                    execution_mode: event.target.value as PipelineExecutionMode,
                  })
                }
              >
                <option value="manual">手动审阅对话模式（Manual）</option>
                <option value="auto">全自动模式（Auto）</option>
              </select>
            </div>
            <label className="flex cursor-pointer items-center gap-2 pt-5 text-xs text-ink-700">
              <input
                type="checkbox"
                checked={editForm.step_mode}
                onChange={(event) => setEditForm({ ...editForm, step_mode: event.target.checked })}
              />
              <span>启用 Stage 级单步断点</span>
            </label>
          </div>
          <details>
            <summary className="cursor-pointer text-[11px] font-medium text-ink-700">
              预算参数（硬预算守卫）
            </summary>
            <div className="mt-1.5 grid grid-cols-4 gap-1.5">
              {BUDGET_FIELDS.map((field) => (
                <label key={field.key} className="block">
                  <span className="text-[10px] text-ink-500">{field.label}</span>
                  <input
                    className="input !py-0.5"
                    type="number"
                    step={field.step ?? 1}
                    min={0}
                    value={Number(editForm.budget_config[field.key] ?? 0)}
                    onChange={(event) =>
                      setEditForm((prev) => ({
                        ...prev,
                        budget_config: {
                          ...prev.budget_config,
                          [field.key]: Number(event.target.value),
                        },
                      }))
                    }
                  />
                </label>
              ))}
            </div>
          </details>
        </div>
      </Modal>

      {/* 重启任务确认弹窗 */}
      <Modal
        open={restartOpen}
        title="确认重启流水线任务"
        description="将清空该任务全部历史会话、步骤产出与日志记录"
        onClose={() => setRestartOpen(false)}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={restarting}
              onClick={() => setRestartOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400"
              disabled={restarting}
              onClick={() => void confirmRestart()}
            >
              {restarting ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RotateCcw className="h-3 w-3" />
              )}
              确认清空并重启
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="flex items-start gap-2.5 rounded-md border border-amber-500/45 bg-amber-500/10 p-3 text-xs text-amber-100">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div className="space-y-1">
              <div className="font-semibold">即将重置任务「{detail?.title}」</div>
              <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-amber-200/90">
                <li>清空全部历史步骤产出、Agent 多轮对话记录、CoE 报告与实时日志；</li>
                <li>保持项目 1:1 隔离容器继续绑定，跨任务共享缓存 <code className="font-mono">/share</code> 不受影响；</li>
                <li>
                  清空 <code className="font-mono">{detail?.workspace_path}</code> 下的{' '}
                  <code className="font-mono">stages/</code>、<code className="font-mono">artifacts/</code>、{' '}
                  <code className="font-mono">logs/</code> 阶段产物并重建标准目录结构。
                </li>
              </ul>
            </div>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-700">
            <input
              type="checkbox"
              checked={restartCleanCode}
              onChange={(event) => setRestartCleanCode(event.target.checked)}
            />
            <span>
              同时清空 <code className="font-mono text-amber-300">workspace/</code> 实验代码与{' '}
              <code className="font-mono text-amber-300">research/</code>（勾选将彻底擦除代码沙箱文件）
            </span>
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-700">
            <input
              type="checkbox"
              checked={restartAutoStart}
              onChange={(event) => setRestartAutoStart(event.target.checked)}
            />
            <span>清空重置完成后立即从 Stage 1 重新启动流水线</span>
          </label>
        </div>
      </Modal>

      {/* 删除任务确认弹窗 */}
      <Modal
        open={deleteOpen}
        title="确认删除流水线任务"
        description="此操作不可恢复"
        onClose={() => setDeleteOpen(false)}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={deleting}
              onClick={() => setDeleteOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Trash2 className="h-3 w-3" />
              )}
              确认彻底删除
            </button>
          </>
        }
      >
        <div className="flex items-start gap-2.5 rounded-md border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div className="space-y-1">
            <div className="font-semibold">即将删除流水线任务「{detail?.title}」</div>
            <p className="text-[11px] leading-relaxed text-rose-200/85">
              删除将终止任务运行、清理绑定容器会话及任务独立工作目录{' '}
              <code className="font-mono">{detail?.workspace_path}</code> 下的全部历史文件。
            </p>
          </div>
        </div>
      </Modal>
    </div>
  )
}

export default PipelinePage
