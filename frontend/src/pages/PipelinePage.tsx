import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Gauge,
  History,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  SkipForward,
  Square,
  Workflow,
  XCircle,
} from 'lucide-react'

import {
  controlPipeline,
  createPipeline,
  fetchAgentRoles,
  getPipeline,
  listPipelines,
  patchPipelineAgentModels,
  type PipelineAction,
} from '../api'
import { ApiError, errorText } from '../api/client'
import type {
  AgentGroupKey,
  AgentRoleListResponse,
  LLMProfileView,
  PipelineBudgetConfig,
  PipelineCreateRequest,
  PipelineDetailResponse,
  PipelineEventView,
  PipelineProgressView,
  PipelineView,
} from '../api/types'
import { Modal } from '../components/Modal'
import type { ToastApi } from '../components/Toast'
import { cx, formatTime, payloadNumber, payloadString } from '../lib/format'

export interface PipelinePageProps {
  projectId: string | null
  toast: ToastApi
  profiles: LLMProfileView[]
}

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
  pending: 'border-line bg-canvas text-ink-500',
  running: 'border-sky-200 bg-sky-50 text-sky-700',
  paused: 'border-amber-200 bg-amber-50 text-amber-700',
  completed: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  failed: 'border-rose-200 bg-rose-50 text-rose-700',
  cancelled: 'border-line bg-canvas text-ink-500',
  no_improvement: 'border-orange-200 bg-orange-50 text-orange-700',
}

const STATUS_LABEL: Record<string, string> = {
  pending: '待启动',
  running: '运行中',
  paused: '已暂停',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
  no_improvement: '无改进终止',
}

const SOURCE_LABEL: Record<string, string> = {
  session_override: '会话覆盖',
  global_default: '全局默认',
  fallback: '兜底 Profile',
  unbound: '未绑定',
}

const SOURCE_STYLE: Record<string, string> = {
  session_override: 'border-violet-200 bg-violet-50 text-violet-700',
  global_default: 'border-sky-200 bg-sky-50 text-sky-700',
  fallback: 'border-line bg-canvas text-ink-500',
  unbound: 'border-amber-200 bg-amber-50 text-amber-700',
}

function statusChip(status: string): string {
  return STATUS_STYLE[status] ?? STATUS_STYLE.pending
}

function verdictTone(verdict: string): string {
  if (verdict === 'Good' || verdict === 'Accept' || verdict === 'Passed' || verdict === 'Verified' || verdict === 'StrictlyBetter') {
    return 'border-emerald-200 bg-emerald-50 text-emerald-700'
  }
  if (verdict === 'Engineer' || verdict === 'Refine' || verdict === 'NotBetter') {
    return 'border-amber-200 bg-amber-50 text-amber-700'
  }
  if (verdict === 'Bad' || verdict === 'Rejected' || verdict === 'Failed' || verdict === 'Reject') {
    return 'border-rose-200 bg-rose-50 text-rose-700'
  }
  return 'border-line bg-canvas text-ink-600'
}

/** 从事件 payload 里抽取判决词（Good / Engineer / Refine / Accept …） */
function eventVerdict(event: PipelineEventView): string {
  const summary = event.payload.output_summary
  if (summary && typeof summary === 'object') {
    const record = summary as Record<string, unknown>
    for (const key of ['verdict', 'decision', 'strictly_better', 'passed', 'verified']) {
      const value = record[key]
      if (typeof value === 'string' && value) return value
      if (typeof value === 'boolean') return value ? 'Passed' : 'Failed'
    }
  }
  const direct = event.payload.verdict
  return typeof direct === 'string' ? direct : ''
}

// ---------------------------------------------------------------------------
// 6 阶段进度条
// ---------------------------------------------------------------------------
function StageBar({ progress }: { progress: PipelineProgressView }) {
  return (
    <div className="card flex items-stretch gap-1 overflow-x-auto p-2">
      {progress.stages.map((stage, index) => (
        <div key={stage.stage} className="flex min-w-0 flex-1 items-center gap-1">
          <div
            className={cx(
              'min-w-0 flex-1 rounded-lg border px-2 py-1.5',
              stage.active
                ? 'border-sky-300 bg-sky-50 ring-2 ring-sky-200'
                : statusChip(stage.status),
            )}
            title={`${stage.label} · 进入 ${stage.entered} 次${stage.active_role ? ` · 当前角色 ${stage.active_role}` : ''}`}
          >
            <div className="flex items-center gap-1 text-[11px] font-semibold">
              <span className="shrink-0">S{stage.stage}</span>
              <span className="truncate">{stage.label.replace(/^Stage \d+ · /, '')}</span>
              {stage.status === 'completed' && <CheckCircle2 className="ml-auto h-3 w-3 shrink-0" />}
              {stage.status === 'failed' && <XCircle className="ml-auto h-3 w-3 shrink-0" />}
              {stage.active && <Loader2 className="ml-auto h-3 w-3 shrink-0 animate-spin" />}
            </div>
            <div className="mt-0.5 truncate text-[10px] opacity-80">{stage.detail}</div>
            {stage.active && stage.active_role && (
              <div className="mt-0.5 truncate text-[10px] font-medium text-sky-700">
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
// 时间线卡片
// ---------------------------------------------------------------------------
function TimelineCard({ event }: { event: PipelineEventView }) {
  const payload = event.payload
  if (event.event_type === 'stage_entered') {
    return (
      <div className="flex items-center gap-2 px-1 py-0.5 text-[11px] text-ink-500">
        <ChevronRight className="h-3 w-3" />
        进入 Stage {payloadNumber(payload, 'stage') ?? '?'}
        <span className="text-ink-400">{formatTime(event.created_at)}</span>
      </div>
    )
  }
  if (event.event_type === 'pipeline_started') {
    return (
      <div className="rounded-md border border-sky-200 bg-sky-50 px-2 py-1.5 text-[11px] text-sky-800">
        <div className="flex items-center gap-1 font-semibold">
          <Play className="h-3 w-3" /> 流水线启动
          {payload.step_mode ? '（单步调试）' : '（自动运行）'}
          <span className="ml-auto text-ink-500">{formatTime(event.created_at)}</span>
        </div>
        <div className="mt-0.5 truncate">{payloadString(payload, 'problem_statement') || '—'}</div>
      </div>
    )
  }
  if (event.event_type === 'pipeline_paused') {
    return (
      <div className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-800">
        <Pause className="h-3 w-3" /> 已暂停在 Stage {payloadNumber(payload, 'stage') ?? '?'} ·{' '}
        {payloadString(payload, 'current_role') || '—'}
        <span className="ml-auto text-ink-500">{formatTime(event.created_at)}</span>
      </div>
    )
  }
  if (event.event_type === 'pipeline_finished') {
    const status = payloadString(payload, 'status')
    return (
      <div
        className={cx(
          'rounded-md border px-2 py-1.5 text-[11px]',
          status === 'completed'
            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
            : 'border-rose-200 bg-rose-50 text-rose-800',
        )}
      >
        <div className="flex items-center gap-1 font-semibold">
          <CheckCircle2 className="h-3 w-3" /> 流水线结束：{STATUS_LABEL[status] ?? status}
          <span className="ml-auto text-ink-500">{formatTime(event.created_at)}</span>
        </div>
        <div className="mt-0.5">
          {payloadString(payload, 'finished_reason') || '—'} · 子 Agent 调用{' '}
          {payloadNumber(payload, 'total_agent_calls') ?? 0} 次
        </div>
      </div>
    )
  }
  if (event.event_type === 'model_switched') {
    const affected = Array.isArray(payload.affected_roles) ? payload.affected_roles.length : 0
    return (
      <div className="rounded-md border border-violet-200 bg-violet-50 px-2 py-1.5 text-[11px] text-violet-800">
        <div className="flex items-center gap-1 font-semibold">
          <RefreshCw className="h-3 w-3" /> 会话内模型热切换（{affected} 个角色）
          <span className="ml-auto text-ink-500">{formatTime(event.created_at)}</span>
        </div>
        <div className="mt-0.5 truncate">
          操作者 {payloadString(payload, 'switched_by') || '—'} · 下一次该角色被调度时生效
        </div>
      </div>
    )
  }
  if (event.event_type !== 'agent_completed') return null

  const roleId = payloadString(payload, 'role_id')
  const roleName = payloadString(payload, 'role_display_name') || roleId
  const profile = payloadString(payload, 'llm_profile_name')
  const model = payloadString(payload, 'model')
  const source = payloadString(payload, 'model_source')
  const verdict = eventVerdict(event)
  const duration = payloadNumber(payload, 'duration_ms')
  const summary = payload.output_summary
  const summaryText =
    summary && typeof summary === 'object'
      ? typeof (summary as Record<string, unknown>).text === 'string'
        ? ((summary as Record<string, unknown>).text as string)
        : ''
      : ''

  return (
    <div className="card p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="chip border-line bg-canvas text-ink-600">
          S{payloadNumber(payload, 'stage') ?? '?'}
        </span>
        <span className="text-xs font-semibold text-ink-900">{roleName}</span>
        <span className="font-mono text-[10px] text-ink-400">{roleId}</span>
        <span className="chip border-indigo-200 bg-indigo-50 font-mono text-[10px] text-indigo-700">
          {profile || '—'} / {model || '—'}
        </span>
        {source && (
          <span className={cx('chip text-[10px]', SOURCE_STYLE[source] ?? SOURCE_STYLE.fallback)}>
            {SOURCE_LABEL[source] ?? source}
          </span>
        )}
        {verdict && (
          <span className={cx('chip text-[10px]', verdictTone(verdict))}>{verdict}</span>
        )}
        <span className="ml-auto flex items-center gap-1 text-[10px] text-ink-400">
          {duration !== null && <Gauge className="h-3 w-3" />}
          {duration !== null ? `${duration.toFixed(1)} ms` : ''}
          <span className="ml-1">{formatTime(event.created_at)}</span>
        </span>
      </div>
      {summaryText && <div className="mt-1 line-clamp-2 text-[11px] text-ink-500">{summaryText}</div>}
      <details className="mt-1">
        <summary className="cursor-pointer text-[10px] text-ink-400 hover:text-ink-700">
          展开结构化输出 JSON（{payloadString(payload, 'output_type') || 'unknown'}）
        </summary>
        <pre className="mt-1 max-h-72 overflow-auto rounded bg-canvas p-2 font-mono text-[10px] leading-relaxed text-ink-700">
          {JSON.stringify(payload.output ?? {}, null, 2)}
        </pre>
      </details>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 右栏：会话内模型热切换
// ---------------------------------------------------------------------------
function ModelPanel({
  detail,
  roles,
  busy,
  onSwitchRole,
  onSwitchGroup,
  onReset,
}: {
  detail: PipelineDetailResponse
  roles: AgentRoleListResponse | null
  busy: boolean
  onSwitchRole: (roleId: string, profile: string | null) => void
  onSwitchGroup: (group: AgentGroupKey, profile: string | null) => void
  onReset: () => void
}) {
  const profileNames = roles?.profiles ?? []
  const overrides = detail.overrides ?? {}
  const groups = roles?.groups ?? []
  const groupLabels: Record<string, string> = { ...GROUP_LABELS }

  const effectiveByRole = new Map(detail.agent_models.map((item) => [item.role_id, item]))
  const overrideCount = Object.keys(overrides).length

  const groupSelection = (roleIds: string[]): string => {
    const values = roleIds.map((roleId) => effectiveByRole.get(roleId)?.llm_profile_name ?? '')
    const unique = new Set(values)
    return unique.size === 1 ? (values[0] ?? '') : ''
  }

  const stageIds = Array.from(new Set(detail.agent_models.map((item) => item.stage))).sort(
    (a, b) => a - b,
  )

  return (
    <div className="flex min-h-0 w-[360px] shrink-0 flex-col gap-2">
      <div className="card flex items-center gap-2 px-2 py-1.5">
        <RefreshCw className="h-3.5 w-3.5 text-violet-500" />
        <span className="text-xs font-semibold text-ink-900">会话内模型热切换</span>
        <span className="chip ml-auto border-violet-200 bg-violet-50 text-[10px] text-violet-700">
          覆盖 {overrideCount}/{detail.agent_models.length}
        </span>
        <button
          type="button"
          className="btn !px-1.5 !py-0.5 text-[10px]"
          disabled={busy || overrideCount === 0}
          onClick={onReset}
          title="清空本会话全部覆盖，回退到全局默认"
        >
          <RotateCcw className="h-3 w-3" /> 重置
        </button>
      </div>

      <div className="card p-2">
        <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-ink-500">
          按能力分组一键切换
        </div>
        <div className="grid grid-cols-2 gap-1">
          {groups.map((group) => (
            <label key={group.key} className="block">
              <span className="text-[10px] text-ink-500">{groupLabels[group.key] ?? group.label}</span>
              <select
                className="input !py-0.5 font-mono text-[10px]"
                value={groupSelection(group.role_ids)}
                disabled={busy}
                onChange={(event) => {
                  const value = event.target.value
                  onSwitchGroup(group.key, value === '' ? null : value)
                }}
              >
                <option value="">（各自跟随全局）</option>
                {profileNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
      </div>

      <div className="card min-h-0 flex-1 overflow-auto p-1">
        {stageIds.map((stage) => (
          <details key={stage} open className="mb-1">
            <summary className="cursor-pointer px-1 py-1 text-[11px] font-semibold text-ink-700">
              Stage {stage} · {detail.agent_models.filter((item) => item.stage === stage).length} 个角色
            </summary>
            <div className="space-y-0.5">
              {detail.agent_models
                .filter((item) => item.stage === stage)
                .map((item) => (
                  <div
                    key={item.role_id}
                    className="flex items-center gap-1 rounded px-1 py-0.5 hover:bg-canvas"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1">
                        <span className="truncate text-[11px] font-medium text-ink-900">
                          {item.display_name}
                        </span>
                        <span className="shrink-0 truncate font-mono text-[9px] text-ink-400">
                          {item.role_id}
                        </span>
                      </div>
                      <div className="flex items-center gap-1">
                        <span
                          className={cx('chip !px-1 !py-0 text-[9px]', SOURCE_STYLE[item.source] ?? SOURCE_STYLE.fallback)}
                        >
                          {SOURCE_LABEL[item.source] ?? item.source}
                        </span>
                        <span className="truncate font-mono text-[9px] text-ink-500">
                          {item.llm_profile_name ?? '—'} / {item.model || '—'}
                        </span>
                      </div>
                    </div>
                    <select
                      className="input !w-[104px] !py-0.5 font-mono text-[10px]"
                      value={overrides[item.role_id] ?? ''}
                      disabled={busy}
                      onChange={(event) => {
                        const value = event.target.value
                        onSwitchRole(item.role_id, value === '' ? null : value)
                      }}
                      title="切换该角色模型（下一次调用生效）"
                    >
                      <option value="">跟随全局</option>
                      {profileNames.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </div>
                ))}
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
// 新建会话弹窗
// ---------------------------------------------------------------------------
function CreatePipelineModal({
  open,
  busy,
  profiles,
  roles,
  onClose,
  onCreate,
}: {
  open: boolean
  busy: boolean
  profiles: LLMProfileView[]
  roles: AgentRoleListResponse | null
  onClose: () => void
  onCreate: (payload: PipelineCreateRequest) => void
}) {
  const [title, setTitle] = useState('')
  const [problem, setProblem] = useState('')
  const [stepMode, setStepMode] = useState(false)
  const [budget, setBudget] = useState<PipelineBudgetConfig>(DEFAULT_BUDGET)
  const [groupProfiles, setGroupProfiles] = useState<Record<string, string>>({})
  const [stubScriptText, setStubScriptText] = useState('')

  const profileNames = useMemo(
    () => (profiles.length > 0 ? profiles.map((item) => item.name) : (roles?.profiles ?? [])),
    [profiles, roles],
  )

  useEffect(() => {
    if (!open) return
    setTitle(`ScientistTwo 六阶段演练 ${new Date().toLocaleTimeString()}`)
    setProblem('')
    setStepMode(false)
    setBudget(DEFAULT_BUDGET)
    const seeded: Record<string, string> = {}
    ;(roles?.groups ?? []).forEach((group) => {
      seeded[group.key] = ''
    })
    setGroupProfiles(seeded)
    setStubScriptText('')
  }, [open, roles])

  const submit = () => {
    const trimmed = title.trim()
    if (!trimmed) return
    let stubScript: Record<string, unknown> | null = null
    if (stubScriptText.trim()) {
      try {
        stubScript = JSON.parse(stubScriptText) as Record<string, unknown>
      } catch {
        stubScript = { __invalid__: true }
      }
    }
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
      step_mode: stepMode,
      budget_config: budget,
      agent_model_overrides: Object.keys(overrides).length ? overrides : null,
      stub_script: stubScript,
    })
  }

  return (
    <Modal
      open={open}
      title="新建 ScientistTwo 流水线会话"
      description="创建后可随时启动 / 暂停 / 单步推进，并在右栏热切换任意角色的模型"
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
      <div className="space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="label">标题</label>
            <input
              className="input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：长尾样本下的稀疏适配"
            />
          </div>
          <div className="flex items-end gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-ink-700">
              <input
                type="checkbox"
                checked={stepMode}
                onChange={(event) => setStepMode(event.target.checked)}
              />
              开启单步调试（每步后自动暂停）
            </label>
          </div>
        </div>
        <div>
          <label className="label">研究问题 / 问题陈述</label>
          <textarea
            className="input h-20 resize-y font-mono text-[11px]"
            value={problem}
            onChange={(event) => setProblem(event.target.value)}
            placeholder="把要解决的科研问题写清楚，供 limitation_extractor 使用"
          />
        </div>

        <details>
          <summary className="cursor-pointer text-[11px] font-medium text-ink-700">
            预算参数（硬预算守卫）
          </summary>
          <div className="mt-1 grid grid-cols-4 gap-1.5">
            {BUDGET_FIELDS.map((field) => (
              <label key={field.key} className="block">
                <span className="text-[10px] text-ink-500">{field.label}</span>
                <input
                  className="input !py-0.5"
                  type="number"
                  step={field.step ?? 1}
                  min={0}
                  value={budget[field.key]}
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

        <details>
          <summary className="cursor-pointer text-[11px] font-medium text-ink-700">
            初始模型选配（按能力分组，可留空跟随全局默认）
          </summary>
          <div className="mt-1 grid grid-cols-4 gap-1.5">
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
                  {profileNames.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        </details>

        <details>
          <summary className="cursor-pointer text-[11px] font-medium text-ink-700">
            高级：Stub 判决脚本（JSON，用于演练全部分支）
          </summary>
          <textarea
            className="input mt-1 h-24 resize-y font-mono text-[10px]"
            value={stubScriptText}
            onChange={(event) => setStubScriptText(event.target.value)}
            placeholder={'{\n  "subset_critic": [{"verdict": "Engineer"}, {"verdict": "Good", "sticky": true}],\n  "meta_reviewer": [{"decision": "Refine"}, {"decision": "Accept"}]\n}'}
          />
        </details>
      </div>
    </Modal>
  )
}

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------
export function PipelinePage({ projectId, toast, profiles }: PipelinePageProps) {
  const [runs, setRuns] = useState<PipelineView[]>([])
  const [runId, setRunId] = useState<string | null>(null)
  const [detail, setDetail] = useState<PipelineDetailResponse | null>(null)
  const [roles, setRoles] = useState<AgentRoleListResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [showCreate, setShowCreate] = useState(false)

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
        if (current && page.items.some((item) => item.id === current)) return current
        return page.items[0]?.id ?? null
      })
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setLoading(false)
    }
  }, [projectId, toast])

  const loadDetail = useCallback(
    async (id: string) => {
      try {
        setDetail(await getPipeline(id))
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

  // 轮询：仅在未终结时刷新
  useEffect(() => {
    if (!runId || !detail) return
    if (!['pending', 'running', 'paused'].includes(detail.status)) return
    const timer = window.setInterval(() => void loadDetail(runId), POLL_MS)
    return () => window.clearInterval(timer)
  }, [runId, detail, loadDetail])

  const run = useCallback(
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

  const switchModels = useCallback(
    async (
      payload: { overrides?: Record<string, string | null> } | { group_overrides?: Record<string, string | null> } | { reset: true },
      message: string,
    ) => {
      if (!runId) return
      setBusy(true)
      try {
        const result = await patchPipelineAgentModels(runId, payload)
        toast.push(`${message}（${result.affected_roles.length} 个角色），将于下一次调用生效`, 'success')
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
      if (payload.stub_script && (payload.stub_script as Record<string, unknown>).__invalid__) {
        toast.push('Stub 判决脚本不是合法 JSON', 'error')
        return
      }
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

  const events = detail?.events ?? []
  const visibleEvents = useMemo(() => {
    const allowed = new Set([
      'pipeline_started',
      'stage_entered',
      'agent_completed',
      'model_switched',
      'pipeline_paused',
      'pipeline_finished',
    ])
    return [...events].filter((event) => allowed.has(event.event_type)).reverse()
  }, [events])

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      {/* 顶部控制栏 */}
      <div className="card flex flex-wrap items-center gap-2 px-2 py-1.5">
        <Workflow className="h-4 w-4 text-ink-500" />
        <span className="text-sm font-semibold text-ink-900">Agent 流程（ScientistTwo 6 阶段）</span>
        <select
          className="input !w-64 !py-1"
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
        <button type="button" className="btn !py-1" onClick={() => setShowCreate(true)}>
          <Plus className="h-3 w-3" /> 新建会话
        </button>
        <span className="mx-1 h-4 w-px bg-line" />
        <button
          type="button"
          className="btn btn-primary !py-1"
          disabled={!runId || busy || detail?.status === 'running'}
          onClick={() => void run('start')}
        >
          <Play className="h-3 w-3" /> 启动
        </button>
        <button
          type="button"
          className="btn !py-1"
          disabled={!runId || busy || detail?.status !== 'running'}
          onClick={() => void run('pause')}
        >
          <Pause className="h-3 w-3" /> 暂停
        </button>
        <button
          type="button"
          className="btn !py-1"
          disabled={!runId || busy || detail?.status !== 'paused'}
          onClick={() => void run('step')}
        >
          <SkipForward className="h-3 w-3" /> 单步推进
        </button>
        <button
          type="button"
          className="btn !py-1"
          disabled={!runId || busy || detail?.status !== 'paused'}
          onClick={() => void run('resume')}
        >
          <Play className="h-3 w-3" /> 继续自动
        </button>
        <button
          type="button"
          className="btn btn-danger !py-1"
          disabled={
            !runId ||
            busy ||
            (detail ? ['completed', 'failed', 'cancelled', 'no_improvement'].includes(detail.status) : true)
          }
          onClick={() => void run('cancel')}
        >
          <Square className="h-3 w-3" /> 取消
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
          刷新
        </button>
        {detail && (
          <span className={cx('chip ml-auto', statusChip(detail.status))}>
            {STATUS_LABEL[detail.status] ?? detail.status} · Stage {detail.current_stage}
            {detail.step_mode ? ' · 单步模式' : ''}
          </span>
        )}
      </div>

      {detail?.error_message && (
        <div className="flex items-start gap-1 rounded-md border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] text-rose-800">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          <div>
            <div className="font-semibold">执行失败</div>
            <div className="break-all">{detail.error_message}</div>
          </div>
        </div>
      )}

      {detail ? (
        <>
          <StageBar progress={detail.progress} />

          <div className="flex flex-wrap items-center gap-2 px-1 text-[11px] text-ink-600">
            <span className="chip border-line bg-canvas">
              局限 {detail.progress.limitations} 条
            </span>
            <span className="chip border-line bg-canvas">种子 {detail.progress.seed_ideas}</span>
            <span className="chip border-emerald-200 bg-emerald-50 text-emerald-700">
              Good {detail.progress.good_ideas}
            </span>
            <span className="chip border-line bg-canvas">
              淘汰 {detail.progress.eliminated_ideas}
            </span>
            <span className="chip border-sky-200 bg-sky-50 text-sky-700">
              审稿分 {detail.progress.best_review_score ?? '—'}
            </span>
            <span className="chip border-line bg-canvas">
              子 Agent 调用 {detail.progress.agent_calls}/{detail.progress.total_agent_budget}
            </span>
            {detail.progress.h_best_title && (
              <span className="chip border-violet-200 bg-violet-50 text-violet-700">
                h_best：{detail.progress.h_best_title}
              </span>
            )}
            {detail.progress.finished_reason && (
              <span className="text-ink-500">结因：{detail.progress.finished_reason}</span>
            )}
          </div>

          <div className="flex min-h-0 flex-1 gap-2">
            {/* 左栏：执行时间线 */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1">
              <div className="flex items-center gap-1 px-1 text-[11px] text-ink-500">
                <History className="h-3 w-3" />
                流程执行时间线（最新在上，共 {events.length} 条事件）
              </div>
              <div className="min-h-0 flex-1 space-y-1 overflow-auto pr-1">
                {visibleEvents.length === 0 && (
                  <div className="card p-3 text-[11px] text-ink-500">
                    还没有事件：点击顶部「启动」开始推进 6 阶段流程。
                  </div>
                )}
                {visibleEvents.map((event) => (
                  <TimelineCard key={event.id} event={event} />
                ))}
              </div>
            </div>

            {/* 右栏：模型热切换 */}
            <ModelPanel
              detail={detail}
              roles={roles}
              busy={busy}
              onSwitchRole={(roleId, profile) =>
                void switchModels({ overrides: { [roleId]: profile } }, `已更新角色 ${roleId} 的模型`)
              }
              onSwitchGroup={(group, profile) =>
                void switchModels({ group_overrides: { [group]: profile } }, `已更新 ${group} 分组模型`)
              }
              onReset={() => void switchModels({ reset: true }, '已重置为全局默认')}
            />
          </div>
        </>
      ) : (
        <div className="card flex flex-1 items-center justify-center text-[11px] text-ink-500">
          {projectId
            ? '当前项目还没有流水线会话：点击「新建会话」开始 6 阶段演练。'
            : '请先在顶部选择一个项目。'}
        </div>
      )}

      <CreatePipelineModal
        open={showCreate}
        busy={creating}
        profiles={profiles}
        roles={roles}
        onClose={() => setShowCreate(false)}
        onCreate={(payload) => void handleCreate(payload)}
      />
    </div>
  )
}

export default PipelinePage
