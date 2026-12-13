import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  Boxes,
  Check,
  Copy,
  Cpu,
  FileText,
  FolderPlus,
  GitBranch,
  HardDrive,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  Workflow,
} from 'lucide-react'

import {
  createProject,
  createProposal,
  deleteProject,
  deleteProposal,
  fetchContainerBaseline,
  getProject,
  listPipelines,
  listProposals,
  listSessions,
  listTimeline,
  rebuildProjectContainer,
  startProjectContainer,
  stopProjectContainer,
  updateProject,
  updateProposal,
} from '../api'
import { errorText } from '../api/client'
import type {
  ContainerProxyConfig,
  ContainerTemplateView,
  GpuLeaseView,
  LLMProfileView,
  PipelineView,
  ProjectContainerSpec,
  ProjectDetailResponse,
  ProjectView,
  ProposalView,
  SessionView,
} from '../api/types'
import EnvEditor from '../components/EnvEditor'
import Modal from '../components/Modal'
import StatusBadge, { PROPOSAL_STATUSES } from '../components/StatusBadge'
import type { ToastApi } from '../components/Toast'
import { cx, formatTime, payloadString } from '../lib/format'

export interface ProjectsPageProps {
  projectId: string | null
  projects: ProjectView[]
  templates: ContainerTemplateView[]
  profiles: LLMProfileView[]
  gpuLeases: GpuLeaseView | null
  onSelectProject: (projectId: string) => void
  onProjectsChanged: () => void
  onOpenSession: (sessionId: string) => void
  /** 打开该项目的流水线（科研驾驶舱）视图 —— 新建项目后的「一键直达」落点 */
  onOpenProjectPipelines: (projectId: string) => void
  onOpenPipeline: (runId: string) => void
  toast: ToastApi
}

interface LineageGroup {
  key: string
  proposal: ProposalView | null
  sessions: SessionView[]
}

const EMPTY_PROXY: ContainerProxyConfig = {
  http_proxy: '',
  https_proxy: '',
  all_proxy: '',
  no_proxy: 'localhost,127.0.0.1,host.docker.internal',
}

interface ProjectFormState {
  name: string
  description: string
  default_template: string
  default_llm_profile: string
  image: string
  gpu_ids: string[]
  shm_size: string
  mem_limit: string
  shell_prefix: string
  proxy: ContainerProxyConfig
  env: Record<string, string>
  auto_start: boolean
}

function emptyProjectForm(
  templates: ContainerTemplateView[],
  defaultProxy: ContainerProxyConfig = EMPTY_PROXY,
): ProjectFormState {
  const firstTpl = templates[0]
  return {
    name: '',
    description: '',
    default_template: firstTpl?.name ?? '',
    default_llm_profile: '',
    image: firstTpl?.image ?? 'python:3.11-slim',
    gpu_ids: firstTpl ? [...firstTpl.gpu_ids] : [],
    shm_size: firstTpl?.shm_size ?? '16g',
    mem_limit: firstTpl?.mem_limit ?? '',
    shell_prefix: firstTpl?.shell_prefix ?? '',
    proxy: { ...defaultProxy },
    env: firstTpl ? { ...firstTpl.env } : {},
    auto_start: true,
  }
}

function specFromForm(form: ProjectFormState): Partial<ProjectContainerSpec> {
  return {
    template: form.default_template || null,
    image: form.image.trim() || 'python:3.11-slim',
    gpu_ids: form.gpu_ids,
    shm_size: form.shm_size.trim() || '16g',
    mem_limit: form.mem_limit.trim() || null,
    shell_prefix: form.shell_prefix,
    default_cwd: '/workspace',
    proxy: {
      http_proxy: form.proxy.http_proxy.trim(),
      https_proxy: form.proxy.https_proxy.trim(),
      all_proxy: form.proxy.all_proxy.trim(),
      no_proxy: form.proxy.no_proxy.trim(),
    },
    env: form.env,
  }
}

function ContainerSpecEditor({
  form,
  onChange,
  templates,
  profiles,
  gpuLeases,
  currentOwnerSessionId,
  showAutoStart = false,
}: {
  form: ProjectFormState
  onChange: (next: ProjectFormState) => void
  templates: ContainerTemplateView[]
  profiles: LLMProfileView[]
  gpuLeases: GpuLeaseView | null
  currentOwnerSessionId?: string | null
  showAutoStart?: boolean
}) {
  const applyTemplate = (templateName: string) => {
    const tpl = templates.find((item) => item.name === templateName)
    if (!tpl) {
      onChange({ ...form, default_template: templateName })
      return
    }
    onChange({
      ...form,
      default_template: templateName,
      image: tpl.image,
      shm_size: tpl.shm_size || form.shm_size,
      mem_limit: tpl.mem_limit ?? '',
      gpu_ids: [...tpl.gpu_ids],
      shell_prefix: tpl.shell_prefix ?? '',
      env: { ...tpl.env },
    })
  }

  const toggleGpu = (id: string) => {
    const exists = form.gpu_ids.includes(id)
    onChange({
      ...form,
      gpu_ids: exists ? form.gpu_ids.filter((x) => x !== id) : [...form.gpu_ids, id],
    })
  }

  const fillHostGatewayProxy = () => {
    onChange({
      ...form,
      proxy: {
        http_proxy: 'http://host.docker.internal:7890',
        https_proxy: 'http://host.docker.internal:7890',
        all_proxy: form.proxy.all_proxy || 'socks5://host.docker.internal:7890',
        no_proxy: form.proxy.no_proxy || 'localhost,127.0.0.1,host.docker.internal',
      },
    })
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="label">容器模板（可选预填）</label>
          <select
            className="input"
            value={form.default_template}
            onChange={(event) => applyTemplate(event.target.value)}
          >
            <option value="">（自定义配置）</option>
            {templates.map((template) => (
              <option key={template.name} value={template.name}>
                {template.name} · {template.image}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="label">默认 LLM 端点</label>
          <select
            className="input"
            value={form.default_llm_profile}
            onChange={(event) => onChange({ ...form, default_llm_profile: event.target.value })}
          >
            <option value="">（跟随全局默认）</option>
            {profiles.map((profile) => (
              <option key={profile.name} value={profile.name}>
                {profile.name}
                {profile.enabled === false ? ' (已停用)' : ''}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* 1:1 容器镜像与资源 */}
      <div className="rounded-md border border-line bg-surface/50 p-2.5 space-y-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-ink-900">
          <Boxes className="h-3.5 w-3.5 text-sky-400" />
          <span>1:1 容器镜像、资源与安全沙箱</span>
          <span className="ml-auto font-mono text-[10px] font-normal text-ink-500">
            自动挂载 /share (rw) 与 /workspace (rw)
          </span>
        </div>

        <div className="grid grid-cols-4 gap-2">
          <div className="col-span-2">
            <label className="label">Docker 镜像</label>
            <input
              className="input font-mono text-[11px]"
              value={form.image}
              onChange={(event) => onChange({ ...form, image: event.target.value })}
              placeholder="pytorch/pytorch:2.3.0-cuda12.1-cudnn8-devel"
            />
          </div>
          <div>
            <label className="label">shm_size</label>
            <input
              className="input font-mono text-[11px]"
              value={form.shm_size}
              onChange={(event) => onChange({ ...form, shm_size: event.target.value })}
              placeholder="16g"
            />
          </div>
          <div>
            <label className="label">mem_limit（可选）</label>
            <input
              className="input font-mono text-[11px]"
              value={form.mem_limit}
              onChange={(event) => onChange({ ...form, mem_limit: event.target.value })}
              placeholder="不限制"
            />
          </div>
        </div>

        <div>
          <label className="label">shell_prefix（环境激活前缀，可选）</label>
          <input
            className="input font-mono text-[11px]"
            value={form.shell_prefix}
            onChange={(event) => onChange({ ...form, shell_prefix: event.target.value })}
            placeholder="source /opt/conda/etc/profile.d/conda.sh && conda activate py310 && "
          />
        </div>

        {/* GPU 选择器 */}
        <div className="rounded border border-line bg-panel/60 p-2">
          <div className="mb-1.5 flex items-center gap-2">
            <Cpu className="h-3.5 w-3.5 text-sky-400" />
            <span className="text-[11px] font-semibold text-ink-900">
              GPU 挂载选择（留空 = 纯 CPU 模式）
            </span>
            <button
              type="button"
              className="btn ml-auto !px-2 !py-0.5 text-[10px]"
              onClick={() => onChange({ ...form, gpu_ids: [] })}
            >
              仅用 CPU
            </button>
          </div>
          {gpuLeases && !gpuLeases.nvidia_available ? (
            <div className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200">
              未检测到 NVIDIA 显卡（{gpuLeases.probe_error ?? 'nvidia-smi 不可用'}），将以 CPU 模式运行容器。
            </div>
          ) : gpuLeases && gpuLeases.devices.length > 0 ? (
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {gpuLeases.devices.map((dev) => {
                const chosen = form.gpu_ids.includes(dev.id)
                const ownedBySelf =
                  Boolean(currentOwnerSessionId) && dev.owner_session_id === currentOwnerSessionId
                const disabled = dev.busy && !ownedBySelf
                return (
                  <button
                    key={dev.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => toggleGpu(dev.id)}
                    className={cx(
                      'rounded border px-2 py-1 text-left text-[10px] transition disabled:cursor-not-allowed disabled:opacity-45',
                      chosen
                        ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                        : 'border-line bg-surface text-ink-700 hover:border-slate-600',
                    )}
                  >
                    <div className="flex items-center justify-between font-mono font-semibold">
                      <span>GPU {dev.id}</span>
                      <span
                        className={
                          dev.busy_reason === 'external'
                            ? 'text-amber-300'
                            : disabled
                              ? 'text-sky-300'
                              : chosen
                                ? 'text-sky-300'
                                : 'text-emerald-400'
                        }
                      >
                        {dev.busy_reason === 'external'
                          ? '外部占用'
                          : disabled
                            ? '其他项目占用'
                            : chosen
                              ? '已选'
                              : '空闲'}
                      </span>
                    </div>
                    <div className="truncate text-[9px] text-ink-500">
                      {dev.memory_used_mb}/{dev.memory_total_mb}M · {dev.name}
                    </div>
                  </button>
                )
              })}
            </div>
          ) : (
            <div className="text-[10px] text-ink-500">暂无 GPU 探测信息，可手动留空使用 CPU 模式。</div>
          )}
        </div>

        {/* 网络代理 */}
        <div className="rounded border border-line bg-panel/60 p-2 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-semibold text-ink-900">容器网络代理配置</span>
            <button
              type="button"
              className="btn ml-auto !px-2 !py-0.5 text-[10px]"
              onClick={fillHostGatewayProxy}
            >
              填充宿主机网关代理 (host.docker.internal:7890)
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">HTTP_PROXY</label>
              <input
                className="input font-mono text-[10px]"
                value={form.proxy.http_proxy}
                onChange={(e) =>
                  onChange({ ...form, proxy: { ...form.proxy, http_proxy: e.target.value } })
                }
                placeholder="http://host.docker.internal:7890"
              />
            </div>
            <div>
              <label className="label">HTTPS_PROXY</label>
              <input
                className="input font-mono text-[10px]"
                value={form.proxy.https_proxy}
                onChange={(e) =>
                  onChange({ ...form, proxy: { ...form.proxy, https_proxy: e.target.value } })
                }
                placeholder="http://host.docker.internal:7890"
              />
            </div>
            <div>
              <label className="label">ALL_PROXY</label>
              <input
                className="input font-mono text-[10px]"
                value={form.proxy.all_proxy}
                onChange={(e) =>
                  onChange({ ...form, proxy: { ...form.proxy, all_proxy: e.target.value } })
                }
                placeholder="socks5://host.docker.internal:7890"
              />
            </div>
            <div>
              <label className="label">NO_PROXY</label>
              <input
                className="input font-mono text-[10px]"
                value={form.proxy.no_proxy}
                onChange={(e) =>
                  onChange({ ...form, proxy: { ...form.proxy, no_proxy: e.target.value } })
                }
                placeholder="localhost,127.0.0.1,host.docker.internal"
              />
            </div>
          </div>
        </div>

        <EnvEditor
          label="自定义容器环境变量（非密钥配置；LLM API Key 仅保留在宿主机不注入容器）"
          hint="逐行 Key-Value 或粘贴 .env 文本块（HF_HOME / TORCH_HOME 已自动指向 /share）"
          value={form.env}
          onChange={(env) => onChange({ ...form, env })}
        />

        {showAutoStart && (
          <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-xs text-ink-700">
            <input
              type="checkbox"
              checked={form.auto_start}
              onChange={(event) => onChange({ ...form, auto_start: event.target.checked })}
            />
            <span>创建项目与 task 目录后立即启动 1:1 隔离 Docker 容器</span>
          </label>
        )}
      </div>
    </div>
  )
}

export function ProjectsPage({
  projectId,
  projects,
  templates,
  profiles,
  gpuLeases,
  onSelectProject,
  onProjectsChanged,
  onOpenSession,
  onOpenPipeline,
  onOpenProjectPipelines,
  toast,
}: ProjectsPageProps) {
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null)
  const [proposals, setProposals] = useState<ProposalView[]>([])
  const [sessions, setSessions] = useState<SessionView[]>([])
  const [pipelines, setPipelines] = useState<PipelineView[]>([])
  const [loading, setLoading] = useState(false)
  const [containerBusy, setContainerBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [recentEvents, setRecentEvents] = useState<string[]>([])
  const [defaultProxy, setDefaultProxy] = useState<ContainerProxyConfig>(EMPTY_PROXY)
  const [copiedCli, setCopiedCli] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [form, setForm] = useState<ProjectFormState>(() => emptyProjectForm(templates))
  const [creating, setCreating] = useState(false)
  /** 「创建后自动启动容器并进入 Agent 流程」——默认勾选，把冷启动压成一步 */
  const [gotoAgentPipeline, setGotoAgentPipeline] = useState(true)

  const [proposalForm, setProposalForm] = useState({
    title: '',
    doc_path: 'research/proposals/',
    status: 'draft',
  })
  const [proposalBusy, setProposalBusy] = useState(false)

  const [editOpen, setEditOpen] = useState(false)
  const [editForm, setEditForm] = useState<ProjectFormState>(() => emptyProjectForm(templates))
  const [editingProject, setEditingProject] = useState(false)

  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deletingProject, setDeletingProject] = useState(false)

  const [editProposalTarget, setEditProposalTarget] = useState<ProposalView | null>(null)
  const [editProposalForm, setEditProposalForm] = useState({
    title: '',
    doc_path: '',
    status: 'draft',
  })
  const [savingProposal, setSavingProposal] = useState(false)

  const [deleteProposalTarget, setDeleteProposalTarget] = useState<ProposalView | null>(null)
  const [deletingProposal, setDeletingProposal] = useState(false)

  useEffect(() => {
    void fetchContainerBaseline()
      .then((baseline) => {
        setDefaultProxy({ ...EMPTY_PROXY, ...baseline.default_proxy })
      })
      .catch(() => undefined)
  }, [])

  const load = useCallback(async () => {
    if (!projectId) {
      setDetail(null)
      setProposals([])
      setSessions([])
      setPipelines([])
      return
    }
    setLoading(true)
    setError(null)
    try {
      const [projectDetail, proposalPage, sessionPage, pipelinePage, timelinePage] =
        await Promise.all([
          getProject(projectId),
          listProposals(projectId),
          listSessions(projectId),
          listPipelines(projectId, 20),
          listTimeline(projectId, { limit: 6 }),
        ])
      setDetail(projectDetail)
      setProposals(proposalPage.items)
      setSessions(sessionPage.items)
      setPipelines(pipelinePage.items)
      setRecentEvents(
        timelinePage.items.map(
          (item) =>
            `${item.event_type} · ${payloadString(item.payload, 'name') || payloadString(item.payload, 'title') || payloadString(item.payload, 'command') || ''}`.trim(),
        ),
      )
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load])

  const groups = useMemo<LineageGroup[]>(() => {
    const byProposal = new Map<string, SessionView[]>()
    const orphans: SessionView[] = []
    sessions.forEach((session) => {
      if (session.source_proposal_id) {
        const list = byProposal.get(session.source_proposal_id) ?? []
        list.push(session)
        byProposal.set(session.source_proposal_id, list)
      } else {
        orphans.push(session)
      }
    })
    const result: LineageGroup[] = proposals.map((proposal) => ({
      key: proposal.id,
      proposal,
      sessions: byProposal.get(proposal.id) ?? [],
    }))
    result.push({ key: '__orphans__', proposal: null, sessions: orphans })
    return result
  }, [proposals, sessions])

  const openCreateModal = () => {
    setForm(emptyProjectForm(templates, defaultProxy))
    setCreateOpen(true)
  }

  const submitProject = async () => {
    if (!form.name.trim()) return
    setCreating(true)
    try {
      const created = await createProject({
        name: form.name.trim(),
        description: form.description,
        default_template: form.default_template || null,
        default_llm_profile: form.default_llm_profile || null,
        container_spec: specFromForm(form),
        auto_start: form.auto_start,
      })
      setCreateOpen(false)
      onProjectsChanged()
      onSelectProject(created.id)
      if (!gotoAgentPipeline) {
        toast.push(
          created.container_status === 'running'
            ? `项目已创建并启动 1:1 容器：${created.container_name}`
            : `项目与独立 task 目录已创建：${created.name}`,
          'success',
        )
        return
      }
      // 一键直达科研驾驶舱：容器不可用**不阻塞**跳转（Docker 未装/未授权也能先建课题）
      if (created.container_status === 'running') {
        toast.push(`项目已创建，容器 ${created.container_name} 运行中 → 进入科研驾驶舱`, 'success')
      } else {
        try {
          const started = await startProjectContainer(created.id)
          const running = started.status === 'running' || started.container_id !== null
          toast.push(
            running
              ? '项目已创建，1:1 容器已启动 → 进入科研驾驶舱'
              : `项目已创建；容器未就绪（${started.detail || started.status}），可在项目页手动启动`,
            running ? 'success' : 'info',
          )
        } catch (containerError) {
          // 友好提示：容器启动失败不影响已经建好的课题与工作区
          toast.push(
            `项目已创建；容器启动失败（Docker 不可用？）：${errorText(containerError)}`,
            'info',
          )
        }
      }
      onOpenProjectPipelines(created.id)
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setCreating(false)
    }
  }

  const handleContainerAction = async (action: 'start' | 'stop' | 'rebuild') => {
    if (!projectId) return
    setContainerBusy(action)
    try {
      const res =
        action === 'start'
          ? await startProjectContainer(projectId)
          : action === 'stop'
            ? await stopProjectContainer(projectId)
            : await rebuildProjectContainer(projectId)
      if (res.error) {
        toast.push(`${res.detail}：${res.error}`, 'error')
      } else {
        toast.push(res.detail, 'success')
      }
      onProjectsChanged()
      await load()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setContainerBusy(null)
    }
  }

  const copyCliCmd = () => {
    if (!detail?.workspace.external_cli_cmd) return
    void navigator.clipboard.writeText(detail.workspace.external_cli_cmd)
    setCopiedCli(true)
    toast.push('已复制 docker exec 沙箱接入命令', 'success')
    window.setTimeout(() => setCopiedCli(false), 1800)
  }

  const submitProposal = async () => {
    if (!projectId || !proposalForm.title.trim()) return
    setProposalBusy(true)
    try {
      await createProposal(projectId, {
        title: proposalForm.title.trim(),
        doc_path: proposalForm.doc_path.trim(),
        status: proposalForm.status,
      })
      toast.push('方案已创建', 'success')
      setProposalForm({ title: '', doc_path: 'research/proposals/', status: 'draft' })
      await load()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setProposalBusy(false)
    }
  }

  const changeProposalStatus = async (proposal: ProposalView, status: string) => {
    if (!projectId) return
    try {
      await updateProposal(projectId, proposal.id, { status })
      toast.push(`方案状态已更新为 ${status}`, 'success')
      await load()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    }
  }

  const openEditProject = () => {
    if (!detail) return
    const spec = detail.container_spec
    setEditForm({
      name: detail.name,
      description: detail.description ?? '',
      default_template: detail.default_template ?? spec.template ?? '',
      default_llm_profile: detail.default_llm_profile ?? '',
      image: spec.image || 'python:3.11-slim',
      gpu_ids: [...(spec.gpu_ids ?? [])],
      shm_size: spec.shm_size || '16g',
      mem_limit: spec.mem_limit ?? '',
      shell_prefix: spec.shell_prefix ?? '',
      proxy: { ...EMPTY_PROXY, ...(spec.proxy ?? {}) },
      env: { ...(spec.env ?? {}) },
      auto_start: false,
    })
    setEditOpen(true)
  }

  const submitEditProject = async () => {
    if (!projectId || !editForm.name.trim()) return
    setEditingProject(true)
    try {
      const updated = await updateProject(projectId, {
        name: editForm.name.trim(),
        description: editForm.description,
        default_template: editForm.default_template || null,
        default_llm_profile: editForm.default_llm_profile || null,
        container_spec: specFromForm(editForm),
      })
      toast.push(
        updated.config_dirty
          ? '项目配置已保存；请点击「应用配置并重建容器」使容器参数生效'
          : `项目已更新：${updated.name}`,
        updated.config_dirty ? 'info' : 'success',
      )
      setEditOpen(false)
      onProjectsChanged()
      await load()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setEditingProject(false)
    }
  }

  const confirmDeleteProject = async () => {
    if (!projectId) return
    setDeletingProject(true)
    try {
      await deleteProject(projectId)
      toast.push(`项目已删除：${detail?.name ?? projectId}`, 'success')
      setDeleteOpen(false)
      onProjectsChanged()
      const next = projects.find((item) => item.id !== projectId)
      onSelectProject(next ? next.id : '')
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setDeletingProject(false)
    }
  }

  const openEditProposal = (proposal: ProposalView) => {
    setEditProposalTarget(proposal)
    setEditProposalForm({
      title: proposal.title,
      doc_path: proposal.doc_path,
      status: proposal.status,
    })
  }

  const submitEditProposal = async () => {
    if (!projectId || !editProposalTarget || !editProposalForm.title.trim()) return
    setSavingProposal(true)
    try {
      await updateProposal(projectId, editProposalTarget.id, {
        title: editProposalForm.title.trim(),
        doc_path: editProposalForm.doc_path.trim(),
        status: editProposalForm.status,
      })
      toast.push('研究方案已更新', 'success')
      setEditProposalTarget(null)
      await load()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setSavingProposal(false)
    }
  }

  const confirmDeleteProposal = async () => {
    if (!projectId || !deleteProposalTarget) return
    setDeletingProposal(true)
    try {
      await deleteProposal(projectId, deleteProposalTarget.id)
      toast.push(`已删除研究方案：${deleteProposalTarget.title}`, 'success')
      setDeleteProposalTarget(null)
      await load()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setDeletingProposal(false)
    }
  }

  return (
    <div className="flex h-full min-h-0">
      {/* 左：1:1 项目列表 */}
      <aside className="flex w-72 shrink-0 flex-col border-r border-line bg-panel">
        <div className="flex items-center gap-2 border-b border-line px-3 py-2">
          <Boxes className="h-3.5 w-3.5 text-sky-400" />
          <span className="text-xs font-semibold text-ink-900">科研项目（1:1 容器）</span>
          <span className="font-mono text-[11px] text-ink-500 tabular-nums">{projects.length}</span>
          <button
            type="button"
            className="btn ml-auto !px-1.5 !py-1"
            onClick={openCreateModal}
            title="新建项目（自动创建 task 目录与 1:1 容器）"
          >
            <Plus className="h-3 w-3" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-1 overflow-auto p-1.5">
          {projects.length === 0 && (
            <div className="p-2 text-[11px] text-ink-500">还没有项目，点击右上角 + 新建</div>
          )}
          {projects.map((project) => {
            const gpus = project.container_spec?.gpu_ids ?? []
            const statusDot = project.config_dirty
              ? 'bg-amber-400'
              : project.container_status === 'running'
                ? 'bg-emerald-400'
                : project.container_status === 'failed'
                  ? 'bg-rose-400'
                  : 'bg-slate-500'
            return (
              <button
                key={project.id}
                type="button"
                onClick={() => onSelectProject(project.id)}
                className={cx(
                  'w-full rounded-md px-2.5 py-2 text-left transition',
                  projectId === project.id
                    ? 'bg-sky-500/15 text-sky-200 ring-1 ring-sky-500/35'
                    : 'text-ink-700 hover:bg-surface',
                )}
              >
                <div className="flex items-center gap-1.5">
                  <span
                    className={cx('h-2 w-2 shrink-0 rounded-full', statusDot)}
                    title={
                      project.config_dirty
                        ? '配置已变更待重建'
                        : `容器状态: ${project.container_status}`
                    }
                  />
                  <span className="truncate text-[12px] font-medium">{project.name}</span>
                  <span className="ml-auto shrink-0 rounded border border-line bg-canvas px-1 py-0 font-mono text-[9px] text-ink-500">
                    {gpus.length > 0 ? `GPU ${gpus.join(',')}` : 'CPU'}
                  </span>
                </div>
                <div className="mt-0.5 truncate font-mono text-[10px] text-ink-500">
                  {project.container_name} · {project.description || project.task_dir_path}
                </div>
              </button>
            )
          })}
        </div>
      </aside>

      {/* 右：项目 1:1 容器详情、磁盘映射与 GPU 调度 */}
      <section className="min-h-0 flex-1 overflow-auto p-3">
        {!projectId && (
          <div className="card p-4 text-xs text-ink-500">
            请先在左侧选择或创建一个项目（每个项目拥有独立的 task 目录与 1:1 沙箱容器）。
          </div>
        )}

        {projectId && (
          <div className="space-y-3">
            {/* 头部：1:1 容器身份与启停/重建操作 */}
            <div className="card flex flex-wrap items-center gap-2.5 px-3 py-2.5">
              <div className="flex items-center gap-1.5">
                <GitBranch className="h-3.5 w-3.5 text-sky-400" />
                <span className="text-sm font-semibold text-ink-900">{detail?.name ?? '—'}</span>
              </div>
              {detail && (
                <>
                  <StatusBadge status={detail.container_status} />
                  <span className="chip border-line bg-surface font-mono text-[10px] text-sky-300">
                    {detail.container_name}
                  </span>
                  {detail.config_dirty && (
                    <span className="chip border-amber-500/45 bg-amber-500/15 text-[10px] text-amber-200">
                      配置待重建生效
                    </span>
                  )}
                  <span className="text-[11px] text-ink-500">
                    镜像 <span className="font-mono text-ink-700">{detail.container_spec.image}</span> · GPU{' '}
                    <span className="font-mono text-ink-700">
                      {detail.container_spec.gpu_ids.join(',') || 'CPU'}
                    </span>
                  </span>
                </>
              )}

              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                {detail && (
                  <>
                    {detail.container_status === 'running' ? (
                      <button
                        type="button"
                        className="btn !py-1"
                        disabled={containerBusy !== null}
                        onClick={() => void handleContainerAction('stop')}
                      >
                        {containerBusy === 'stop' ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Square className="h-3 w-3" />
                        )}
                        停止容器
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary !py-1"
                        disabled={containerBusy !== null}
                        onClick={() => void handleContainerAction('start')}
                      >
                        {containerBusy === 'start' ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Play className="h-3 w-3" />
                        )}
                        启动容器
                      </button>
                    )}

                    <button
                      type="button"
                      className={cx(
                        'btn !py-1',
                        detail.config_dirty &&
                          'border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400',
                      )}
                      disabled={containerBusy !== null}
                      onClick={() => void handleContainerAction('rebuild')}
                      title="使用最新 GPU/代理/环境变量重建 1:1 容器（保留 /workspace 与 /share 文件）"
                    >
                      {containerBusy === 'rebuild' ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <RotateCw className="h-3 w-3" />
                      )}
                      {detail.config_dirty ? '应用配置并重建容器' : '重建容器'}
                    </button>

                    {detail.container_session_id && (
                      <button
                        type="button"
                        className="btn !border-sky-500/40 !bg-sky-500/15 !py-1 text-sky-200"
                        onClick={() => onOpenSession(detail.container_session_id!)}
                      >
                        <Terminal className="h-3 w-3" />
                        实验工作台
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn !py-1"
                      onClick={openEditProject}
                      title="编辑项目信息、GPU、代理与环境变量"
                    >
                      <Pencil className="h-3 w-3" />
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger !py-1"
                      onClick={() => setDeleteOpen(true)}
                      title="销毁 1:1 容器并删除项目与 task 目录"
                    >
                      <Trash2 className="h-3 w-3" />
                      删除
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="btn !py-1"
                  onClick={() => void load()}
                  disabled={loading}
                >
                  {loading ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3 w-3" />
                  )}
                  刷新
                </button>
              </div>
            </div>

            {detail?.config_dirty && (
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/45 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                <span>
                  该项目的容器镜像、GPU、代理或环境变量已修改，当前运行中的容器仍沿用旧参数。点击「应用配置并重建容器」即可无损保留{' '}
                  <code className="font-mono">/workspace</code> 与 <code className="font-mono">/share</code> 并重建容器。
                </span>
                <button
                  type="button"
                  className="btn ml-auto border-amber-400/50 bg-amber-500 !py-1 font-semibold text-slate-950 hover:bg-amber-400"
                  disabled={containerBusy !== null}
                  onClick={() => void handleContainerAction('rebuild')}
                >
                  立即重建生效
                </button>
              </div>
            )}

            {error && (
              <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-[11px] text-rose-300">
                {error}
              </div>
            )}

            {/* 宿主机 <-> 1:1 容器磁盘挂载与外部 CLI 接入指引 */}
            {detail && (
              <div className="grid gap-3 xl:grid-cols-2">
                <div className="card overflow-hidden">
                  <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                    <HardDrive className="h-3.5 w-3.5 text-sky-400" />
                    <span className="text-xs font-semibold text-ink-900">
                      宿主机 ↔ 容器磁盘自动挂载映射
                    </span>
                  </div>
                  <table className="w-full text-left text-[11px]">
                    <thead className="border-b border-line bg-surface/60 text-[10px] text-ink-500">
                      <tr>
                        <th className="px-3 py-1.5">容器路径</th>
                        <th className="px-2 py-1.5">权限</th>
                        <th className="px-3 py-1.5">宿主机路径 / 作用</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold text-sky-300">
                          {detail.workspace.container_workspace}
                        </td>
                        <td className="px-2 py-2">
                          <span className="chip border-emerald-500/35 bg-emerald-500/10 !py-0 font-mono text-[9px] text-emerald-300">
                            rw
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          <div className="break-all font-mono text-[10px] text-ink-900">
                            {detail.workspace.task_dir}
                          </div>
                          <div className="mt-0.5 text-[10px] text-ink-500">
                            本项目独立 task 目录，所有阶段产出与代码均在此目录内由各 Agent 共享
                          </div>
                        </td>
                      </tr>
                      <tr>
                        <td className="px-3 py-2 font-mono font-semibold text-violet-300">
                          {detail.workspace.container_share}
                        </td>
                        <td className="px-2 py-2">
                          <span className="chip border-emerald-500/35 bg-emerald-500/10 !py-0 font-mono text-[9px] text-emerald-300">
                            rw
                          </span>
                        </td>
                        <td className="px-3 py-2">
                          <div className="break-all font-mono text-[10px] text-ink-900">
                            {detail.workspace.shared_dir}
                          </div>
                          <div className="mt-0.5 text-[10px] text-ink-500">
                            跨任务共享缓存目录（HF_HOME / TORCH_HOME / datasets 自动指向 /share）
                          </div>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div className="card flex flex-col gap-2 px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                    <span className="text-xs font-semibold text-ink-900">
                      外部 CLI &amp; Agent 沙箱执行规范（docker exec）
                    </span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-ink-500">
                    Codex CLI / Claude Code / Antigravity CLI 运行在宿主机，LLM API Key 仅存宿主机 SQLite（不注入容器）；所有 Agent 代码改动、调研脚本与训练任务均通过{' '}
                    <code className="font-mono text-sky-300">docker exec</code> 在容器{' '}
                    <code className="font-mono text-sky-300">{detail.container_name}</code> 内隔离执行。
                  </p>
                  <div className="flex items-center gap-2 rounded border border-line bg-console-bg px-2.5 py-2">
                    <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-emerald-300">
                      {detail.workspace.external_cli_cmd}
                    </code>
                    <button
                      type="button"
                      className="btn shrink-0 !px-2 !py-1 text-[10px]"
                      onClick={copyCliCmd}
                    >
                      {copiedCli ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                      {copiedCli ? '已复制' : '复制'}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-[10px]">
                    {detail.container_spec.proxy.http_proxy && (
                      <span className="chip border-line bg-surface font-mono text-ink-700">
                        HTTP_PROXY={detail.container_spec.proxy.http_proxy}
                      </span>
                    )}
                    {detail.container_spec.proxy.https_proxy && (
                      <span className="chip border-line bg-surface font-mono text-ink-700">
                        HTTPS_PROXY={detail.container_spec.proxy.https_proxy}
                      </span>
                    )}
                    {(detail.container_session?.effective_config.security_flags ?? []).map((flag) => (
                      <span
                        key={flag}
                        className="chip border-emerald-500/30 bg-emerald-500/10 font-mono text-[9px] text-emerald-300"
                      >
                        {flag}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* GPU 占卡调度概览 */}
            {gpuLeases && (
              <div className="card px-3 py-2.5">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <Cpu className="h-3.5 w-3.5 text-sky-400" />
                  <span className="text-xs font-semibold text-ink-900">本机 GPU 实时状态与占卡调度</span>
                  <span className="font-mono text-[11px] text-ink-500 tabular-nums">
                    {(gpuLeases.devices ?? []).filter((d) => d.busy).length}/{gpuLeases.device_count ?? 0} 卡忙碌
                  </span>
                  {gpuLeases.driver_version && (
                    <span className="chip border-line bg-surface font-mono text-[10px] text-ink-700">
                      Driver {gpuLeases.driver_version}
                    </span>
                  )}
                  {gpuLeases.cuda_version && (
                    <span className="chip border-line bg-surface font-mono text-[10px] text-ink-700">
                      CUDA {gpuLeases.cuda_version}
                    </span>
                  )}
                </div>

                {!gpuLeases.nvidia_available ? (
                  <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                    未检测到可用 NVIDIA GPU 环境：{gpuLeases.probe_error ?? 'nvidia-smi 不可用'}。仍可使用 CPU 模式运行容器。
                  </div>
                ) : (gpuLeases.devices ?? []).length === 0 ? (
                  <div className="rounded-md border border-line bg-surface/50 px-3 py-2 text-[11px] text-ink-500">
                    nvidia-smi 未返回任何 GPU 设备。
                  </div>
                ) : (
                  <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                    {(gpuLeases.devices ?? []).map((dev) => {
                      const memPct =
                        dev.memory_total_mb > 0
                          ? Math.min(100, Math.round((dev.memory_used_mb / dev.memory_total_mb) * 100))
                          : 0
                      return (
                        <div
                          key={dev.id}
                          className={cx(
                            'rounded-md border px-2.5 py-2 transition',
                            dev.busy_reason === 'platform'
                              ? 'border-sky-500/40 bg-sky-500/10'
                              : dev.busy_reason === 'external'
                                ? 'border-amber-500/45 bg-amber-500/10'
                                : 'border-line bg-surface/60',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[11px] font-semibold text-ink-900">
                              GPU {dev.id}
                            </span>
                            <span
                              className={cx(
                                'font-mono text-[10px] font-medium',
                                dev.busy_reason === 'platform'
                                  ? 'text-sky-300'
                                  : dev.busy_reason === 'external'
                                    ? 'text-amber-300'
                                    : 'text-emerald-400',
                              )}
                            >
                              {dev.busy_reason === 'platform'
                                ? '平台占用'
                                : dev.busy_reason === 'external'
                                  ? '外部占用'
                                  : '空闲'}
                            </span>
                          </div>

                          <div className="mt-0.5 truncate text-[10px] text-ink-500" title={dev.name}>
                            {dev.name}
                          </div>

                          <div className="mt-1.5 space-y-1">
                            <div className="flex items-center justify-between font-mono text-[10px] text-ink-700 tabular-nums">
                              <span>
                                显存 {dev.memory_used_mb}/{dev.memory_total_mb} MiB
                              </span>
                              <span>
                                {dev.utilization_pct !== null ? `${dev.utilization_pct}%` : '—'}
                                {dev.temperature_c !== null ? ` · ${dev.temperature_c}°C` : ''}
                              </span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-canvas">
                              <div
                                className={cx(
                                  'h-full transition-all',
                                  dev.busy_reason === 'external'
                                    ? 'bg-amber-400'
                                    : dev.busy_reason === 'platform'
                                      ? 'bg-sky-400'
                                      : 'bg-emerald-400/70',
                                )}
                                style={{ width: `${memPct}%` }}
                              />
                            </div>
                          </div>

                          {dev.owner_session_id ? (
                            <div className="mt-1.5 flex items-center gap-1.5 text-[10px]">
                              <button
                                type="button"
                                className="font-mono text-sky-300 hover:underline"
                                onClick={() => onOpenSession(dev.owner_session_id!)}
                              >
                                容器 {dev.owner_session_id.slice(0, 12)}
                              </button>
                              {dev.owner_pipeline_id && (
                                <button
                                  type="button"
                                  className="ml-auto font-mono text-amber-300 hover:underline"
                                  onClick={() => onOpenPipeline(dev.owner_pipeline_id!)}
                                >
                                  流水线
                                </button>
                              )}
                            </div>
                          ) : dev.external_busy ? (
                            <div className="mt-1.5 space-y-0.5 text-[10px] text-amber-200">
                              {dev.external_processes.length > 0 ? (
                                dev.external_processes.slice(0, 2).map((proc) => (
                                  <div
                                    key={proc.pid}
                                    className="truncate font-mono"
                                    title={`PID ${proc.pid} ${proc.process_name} (${proc.used_memory_mb} MiB)`}
                                  >
                                    PID {proc.pid} · {proc.process_name.split('/').pop()} ({proc.used_memory_mb}M)
                                  </div>
                                ))
                              ) : (
                                <div className="font-mono">
                                  外部显存占用 ≥{gpuLeases.external_busy_threshold_mb} MiB，禁止冲突分配
                                </div>
                              )}
                            </div>
                          ) : (
                            <div className="mt-1.5 text-[10px] text-ink-300">可绑定至项目容器</div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 关联流水线任务速览 */}
            {pipelines.length > 0 && (
              <div className="card px-3 py-2.5">
                <div className="mb-2 flex items-center gap-2">
                  <Workflow className="h-3.5 w-3.5 text-sky-400" />
                  <span className="text-xs font-semibold text-ink-900">项目内 Agent 流水线任务</span>
                  <span className="font-mono text-[10px] text-ink-500">({pipelines.length})</span>
                </div>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {pipelines.map((run) => (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => onOpenPipeline(run.id)}
                      className="flex flex-col gap-1 rounded border border-line bg-surface/60 px-2.5 py-2 text-left transition hover:border-sky-500/45"
                    >
                      <div className="flex items-center gap-1.5">
                        <StatusBadge status={run.status} />
                        <span className="truncate text-xs font-medium text-ink-900">{run.title}</span>
                        <ArrowUpRight className="ml-auto h-3 w-3 shrink-0 text-sky-400" />
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10px] text-ink-500">
                        <span>Stage {run.current_stage}</span>
                        <span>{formatTime(run.updated_at)}</span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* 新建方案 */}
            <div className="card px-3 py-2.5">
              <div className="mb-1.5 flex items-center gap-1.5">
                <FolderPlus className="h-3.5 w-3.5 text-sky-400" />
                <span className="text-xs font-semibold text-ink-900">新建研究方案</span>
                <span className="text-[10px] text-ink-500">
                  方案记录挂接在当前项目的 task_dir/research/proposals 下，共享给 1:1 容器内 Agent
                </span>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-[200px] flex-1">
                  <label className="label">标题</label>
                  <input
                    className="input"
                    placeholder="例如：验证 MoE 路由的负载均衡假设"
                    value={proposalForm.title}
                    onChange={(event) =>
                      setProposalForm({ ...proposalForm, title: event.target.value })
                    }
                  />
                </div>
                <div className="min-w-[220px] flex-1">
                  <label className="label">文档路径</label>
                  <input
                    className="input font-mono text-[11px]"
                    placeholder="research/proposals/xxx.md"
                    value={proposalForm.doc_path}
                    onChange={(event) =>
                      setProposalForm({ ...proposalForm, doc_path: event.target.value })
                    }
                  />
                </div>
                <div className="w-32">
                  <label className="label">状态</label>
                  <select
                    className="input"
                    value={proposalForm.status}
                    onChange={(event) =>
                      setProposalForm({ ...proposalForm, status: event.target.value })
                    }
                  >
                    {PROPOSAL_STATUSES.map((status) => (
                      <option key={status} value={status}>
                        {status}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={proposalBusy || !proposalForm.title.trim()}
                  onClick={() => void submitProposal()}
                >
                  {proposalBusy ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Plus className="h-3 w-3" />
                  )}
                  创建方案
                </button>
              </div>
            </div>

            {/* 研究方案与容器血缘 */}
            {groups.map((group) => (
              <div key={group.key} className="card">
                <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
                  <FileText className="h-3.5 w-3.5 text-ink-500" />
                  <span className="text-xs font-semibold text-ink-900">
                    {group.proposal ? group.proposal.title : '项目专属 1:1 沙箱容器'}
                  </span>
                  {group.proposal && <StatusBadge status={group.proposal.status} />}
                  {group.proposal?.doc_path && (
                    <span className="truncate font-mono text-[10px] text-ink-500">
                      {group.proposal.doc_path}
                    </span>
                  )}
                  {group.proposal && (
                    <div className="ml-auto flex items-center gap-1.5">
                      <select
                        className="input !w-28 !py-0.5 text-[11px]"
                        value={group.proposal.status}
                        onChange={(event) =>
                          void changeProposalStatus(group.proposal as ProposalView, event.target.value)
                        }
                      >
                        {PROPOSAL_STATUSES.map((status) => (
                          <option key={status} value={status}>
                            {status}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn !px-1.5 !py-0.5 text-[10px]"
                        onClick={() => openEditProposal(group.proposal as ProposalView)}
                        title="编辑方案"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger !px-1.5 !py-0.5 text-[10px]"
                        onClick={() => setDeleteProposalTarget(group.proposal)}
                        title="删除方案"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
                <div className="grid gap-2 p-2.5 md:grid-cols-2 xl:grid-cols-3">
                  {group.sessions.length === 0 && (
                    <div className="px-1 py-1 text-[11px] text-ink-500">
                      {group.proposal ? '与项目共享同一 1:1 容器执行实验' : '暂无绑定容器'}
                    </div>
                  )}
                  {group.sessions.map((session) => (
                    <div
                      key={session.id}
                      className="rounded-md border border-line bg-surface/60 px-2.5 py-2 transition hover:border-sky-500/40"
                    >
                      <div className="flex items-center gap-1.5">
                        <StatusBadge status={session.status} />
                        <span className="truncate font-mono text-[10px] text-ink-500">
                          {session.id}
                        </span>
                        <button
                          type="button"
                          className="btn ml-auto !px-1.5 !py-0.5 text-[10px]"
                          onClick={() => onOpenSession(session.id)}
                        >
                          工作台
                          <ArrowUpRight className="h-3 w-3" />
                        </button>
                      </div>
                      <div className="mt-1.5 space-y-0.5 text-[10px] text-ink-700">
                        <div className="truncate font-mono">
                          容器名 {detail?.container_name ?? '—'} · ID {(session.container_id ?? '—').slice(0, 12)}
                        </div>
                        <div className="flex items-center justify-between pt-0.5 text-ink-500">
                          <span>创建 {formatTime(session.created_at)}</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}

            {recentEvents.length > 0 && (
              <div className="card px-3 py-2">
                <p className="label">最近时间线事件</p>
                <div className="space-y-0.5">
                  {recentEvents.map((text, index) => (
                    <div key={`${index}-${text}`} className="truncate font-mono text-[10px] text-ink-500">
                      {text}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 新建项目弹窗（1:1 task dir + Docker 容器配置） */}
      <Modal
        open={createOpen}
        title="新建科研项目（1:1 任务目录 & Docker 容器）"
        description="系统将在 {root_dir}/tasks/{id}/ 创建专属工作区并绑定 1:1 沙箱容器，同时自动挂载 /share 共享缓存目录"
        onClose={() => setCreateOpen(false)}
        width="max-w-3xl"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCreateOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={creating || !form.name.trim()}
              onClick={() => void submitProject()}
            >
              {creating && <Loader2 className="h-3 w-3 animate-spin" />}
              创建项目
            </button>
          </>
        }
      >
        <div className="space-y-2.5">
          <div>
            <label className="label">项目名称</label>
            <input
              className="input"
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
              placeholder="例如：MoE 路由效率研究"
            />
          </div>
          <div>
            <label className="label">研究目标描述</label>
            <textarea
              className="input h-14 resize-y"
              value={form.description}
              onChange={(event) => setForm({ ...form, description: event.target.value })}
              placeholder="一句话说明研究目标"
            />
          </div>
          <ContainerSpecEditor
            form={form}
            onChange={setForm}
            templates={templates}
            profiles={profiles}
            gpuLeases={gpuLeases}
            showAutoStart
          />
          {/* 一键直达：把「新建课题 → 启动容器 → 进驾驶舱」压成一次点击 */}
          <label className="flex cursor-pointer items-start gap-2 rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-1.5 text-xs text-ink-700">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={gotoAgentPipeline}
              onChange={(event) => setGotoAgentPipeline(event.target.checked)}
            />
            <span>
              <span className="font-medium text-ink-900">创建后自动启动容器并进入 Agent 流程</span>
              <span className="ml-1 text-ink-500">
                （Docker 不可用时只提示、仍会进入科研驾驶舱，可稍后再启动容器）
              </span>
            </span>
          </label>
        </div>
      </Modal>

      {/* 编辑项目弹窗 */}
      <Modal
        open={editOpen}
        title="编辑项目与 1:1 容器配置"
        description="修改镜像、GPU 分配、网络代理或环境变量；保存容器配置变更后需重建容器生效（保留 /workspace 与 /share 文件）"
        onClose={() => setEditOpen(false)}
        width="max-w-3xl"
        footer={
          <>
            <button type="button" className="btn" onClick={() => setEditOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={editingProject || !editForm.name.trim()}
              onClick={() => void submitEditProject()}
            >
              {editingProject && <Loader2 className="h-3 w-3 animate-spin" />}
              保存修改
            </button>
          </>
        }
      >
        <div className="space-y-2.5">
          <div>
            <label className="label">项目名称</label>
            <input
              className="input"
              value={editForm.name}
              onChange={(event) => setEditForm({ ...editForm, name: event.target.value })}
            />
          </div>
          <div>
            <label className="label">描述</label>
            <textarea
              className="input h-14 resize-y"
              value={editForm.description}
              onChange={(event) => setEditForm({ ...editForm, description: event.target.value })}
            />
          </div>
          <ContainerSpecEditor
            form={editForm}
            onChange={setEditForm}
            templates={templates}
            profiles={profiles}
            gpuLeases={gpuLeases}
            currentOwnerSessionId={detail?.container_session_id}
          />
        </div>
      </Modal>

      {/* 删除项目确认弹窗 */}
      <Modal
        open={deleteOpen}
        title="确认删除项目"
        description="此操作不可恢复"
        onClose={() => setDeleteOpen(false)}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={deletingProject}
              onClick={() => setDeleteOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deletingProject}
              onClick={() => void confirmDeleteProject()}
            >
              {deletingProject ? (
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
            <div className="font-semibold">
              即将删除项目「{detail?.name ?? projectId}」
            </div>
            <p className="text-[11px] leading-relaxed text-rose-200/85">
              删除项目将同步销毁该项目对应的 1:1 容器（{detail?.container_name}）、清空全部流水线任务、研究方案及独立任务目录{' '}
              <code className="font-mono">{detail?.task_dir_path}</code>（跨任务共享缓存目录{' '}
              <code className="font-mono">/share</code> 不受影响）。
            </p>
          </div>
        </div>
      </Modal>

      {/* 编辑研究方案弹窗 */}
      <Modal
        open={editProposalTarget !== null}
        title="编辑研究方案"
        onClose={() => setEditProposalTarget(null)}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setEditProposalTarget(null)}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={savingProposal || !editProposalForm.title.trim()}
              onClick={() => void submitEditProposal()}
            >
              {savingProposal && <Loader2 className="h-3 w-3 animate-spin" />}
              保存
            </button>
          </>
        }
      >
        <div className="space-y-2">
          <div>
            <label className="label">方案标题</label>
            <input
              className="input"
              value={editProposalForm.title}
              onChange={(event) =>
                setEditProposalForm({ ...editProposalForm, title: event.target.value })
              }
            />
          </div>
          <div>
            <label className="label">文档路径</label>
            <input
              className="input font-mono text-[11px]"
              value={editProposalForm.doc_path}
              onChange={(event) =>
                setEditProposalForm({ ...editProposalForm, doc_path: event.target.value })
              }
            />
          </div>
          <div>
            <label className="label">状态</label>
            <select
              className="input"
              value={editProposalForm.status}
              onChange={(event) =>
                setEditProposalForm({ ...editProposalForm, status: event.target.value })
              }
            >
              {PROPOSAL_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {status}
                </option>
              ))}
            </select>
          </div>
        </div>
      </Modal>

      {/* 删除研究方案确认弹窗 */}
      <Modal
        open={deleteProposalTarget !== null}
        title="确认删除研究方案"
        onClose={() => setDeleteProposalTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={deletingProposal}
              onClick={() => setDeleteProposalTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deletingProposal}
              onClick={() => void confirmDeleteProposal()}
            >
              {deletingProposal ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Trash2 className="h-3 w-3" />
              )}
              删除方案
            </button>
          </>
        }
      >
        <div className="text-xs text-ink-700">
          确定删除研究方案「
          <span className="font-semibold text-ink-900">{deleteProposalTarget?.title}</span>
          」？
        </div>
      </Modal>
    </div>
  )
}

export default ProjectsPage
