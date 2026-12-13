/**
 * 新建流水线弹窗（从 `PipelinePage.tsx` 抽出并升级为「向导式预设」）。
 *
 * - 三档科研规模预设一键切换（快速原型 / 标准流程 / 完整冲顶）；
 * - 14 项高级预算参数默认折叠；
 * - 可选的「本次流水线 Runner 覆盖」（继承配置中心 / 指定 Runner + 执行位置）。
 */
import { useEffect, useMemo, useState } from 'react'
import { Loader2, MessageSquare, Play, Plus, ShieldCheck, Sparkles } from 'lucide-react'

import { getProject } from '../../api'
import type {
  AgentRoleListResponse,
  ContainerTemplateView,
  LLMProfileView,
  PipelineBudgetConfig,
  PipelineCreateRequest,
  PipelineExecutionMode,
  ProjectDetailResponse,
  AgentRunnerExecutionTargetView,
  AgentRunnerKindView,
} from '../../api/types'
import { Modal } from '../../components/Modal'
import { RUNNER_KIND_OPTIONS, EXECUTION_TARGET_OPTIONS } from '../../components/runnerMeta'
import { cx } from '../../lib/format'
import { BUDGET_FIELDS, BUDGET_PRESETS, DEFAULT_BUDGET, matchPresetKey } from './budgetPresets'

export interface PipelineCreateModalProps {
  open: boolean
  busy: boolean
  projectId: string | null
  templates?: ContainerTemplateView[]
  profiles: LLMProfileView[]
  roles: AgentRoleListResponse | null
  onClose: () => void
  onCreate: (payload: PipelineCreateRequest) => void
}

export default function PipelineCreateModal({
  open,
  busy,
  projectId,
  profiles,
  roles,
  onClose,
  onCreate,
}: PipelineCreateModalProps) {
  const [title, setTitle] = useState('')
  const [problem, setProblem] = useState('')
  const [executionMode, setExecutionMode] = useState<PipelineExecutionMode>('manual')
  const [projectDetail, setProjectDetail] = useState<ProjectDetailResponse | null>(null)
  const [budget, setBudget] = useState<PipelineBudgetConfig>(DEFAULT_BUDGET)
  const [presetKey, setPresetKey] = useState<(typeof BUDGET_PRESETS)[number]['key']>('standard')
  const [groupProfiles, setGroupProfiles] = useState<Record<string, string>>({})
  const [runnerKind, setRunnerKind] = useState<AgentRunnerKindView | ''>('')
  const [runnerTarget, setRunnerTarget] = useState<AgentRunnerExecutionTargetView>('host_workspace')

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
    setBudget({ ...DEFAULT_BUDGET })
    setPresetKey('standard')
    setRunnerKind('')
    setRunnerTarget('host_workspace')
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

  const applyPreset = (key: (typeof BUDGET_PRESETS)[number]['key']) => {
    const preset = BUDGET_PRESETS.find((item) => item.key === key)
    if (!preset) return
    setPresetKey(key)
    setBudget({ ...preset.budget })
  }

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
      // 选了「继承配置中心」就不传 runner_overrides（保持后端默认槽位语义）
      ...(runnerKind
        ? { runner_overrides: { default: { kind: runnerKind, execution_target: runnerTarget } } }
        : {}),
      container_binding: {
        mode: 'project_container',
      },
    })
  }

  const activePreset = matchPresetKey(budget) ?? presetKey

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

        {/* 科研规模预设 */}
        <div>
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <label className="label !mb-0">科研规模预设</label>
            <span className="text-[10px] text-ink-500">
              选定后仍可在下方「高级预算参数」逐项微调
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {BUDGET_PRESETS.map((preset) => {
              const active = activePreset === preset.key
              return (
                <button
                  key={preset.key}
                  type="button"
                  onClick={() => applyPreset(preset.key)}
                  className={cx(
                    'rounded-md border p-2 text-left transition',
                    active
                      ? 'border-sky-400/60 bg-sky-500/15 text-sky-100'
                      : 'border-line bg-surface text-ink-700 hover:border-slate-600',
                  )}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold">
                    <Sparkles className={cx('h-3.5 w-3.5', active ? 'text-sky-300' : 'text-ink-500')} />
                    {preset.label}
                  </div>
                  <div className="mt-1 text-[10px] leading-relaxed text-ink-500">{preset.hint}</div>
                  <div className="mt-1 font-mono text-[10px] text-ink-500">{preset.badge}</div>
                </button>
              )
            })}
          </div>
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
              <div className="truncate">镜像：{projectDetail.container_spec.image}</div>
              <div>GPU：{projectDetail.container_spec.gpu_ids.join(',') || 'CPU'}</div>
              <div className="truncate" title={projectDetail.workspace.task_dir}>
                /workspace ← {projectDetail.workspace.task_dir}
              </div>
              <div className="truncate" title={projectDetail.workspace.shared_dir}>
                /share ← {projectDetail.workspace.shared_dir}
              </div>
            </div>
          )}
        </div>

        {/* 本次流水线的 CLI Runner 覆盖 */}
        <details className="rounded border border-line bg-canvas/40 px-2.5 py-1.5">
          <summary className="cursor-pointer text-[11px] font-medium text-ink-700">
            本次流水线的 CLI Runner 覆盖（可选，默认继承配置中心）
          </summary>
          <div className="mt-1.5 grid grid-cols-2 gap-2">
            <label className="block">
              <span className="text-[10px] text-ink-500">执行引擎</span>
              <select
                className="input !py-0.5 font-mono text-[10px]"
                value={runnerKind}
                onChange={(event) => setRunnerKind(event.target.value as AgentRunnerKindView | '')}
              >
                <option value="">继承配置中心（推荐）</option>
                {RUNNER_KIND_OPTIONS.map((option) => (
                  <option key={option.kind} value={option.kind}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[10px] text-ink-500">执行位置</span>
              <select
                className="input !py-0.5 font-mono text-[10px]"
                disabled={!runnerKind}
                value={runnerTarget}
                onChange={(event) =>
                  setRunnerTarget(event.target.value as AgentRunnerExecutionTargetView)
                }
              >
                {EXECUTION_TARGET_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="mt-1 text-[10px] leading-relaxed text-ink-500">
            仅覆盖「全局默认槽位」；分组 / 单角色的 Runner 绑定仍以配置中心为准，可在流水线页「运行时覆盖」里继续微调。
          </p>
        </details>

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
            高级预算参数（14 项）
            {activePreset !== 'standard' && (
              <span className="ml-1.5 font-mono text-[10px] text-sky-300">
                {BUDGET_PRESETS.find((item) => item.key === activePreset)?.label}
              </span>
            )}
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
