import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowUpRight,
  Boxes,
  Cpu,
  FileText,
  FolderPlus,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Workflow,
} from 'lucide-react'

import {
  createProject,
  createProposal,
  getProject,
  getSession,
  listProposals,
  listSessions,
  listTimeline,
  updateProposal,
} from '../api'
import { errorText } from '../api/client'
import type {
  ContainerTemplateView,
  GpuLeaseView,
  LLMProfileView,
  ProjectDetailResponse,
  ProjectView,
  ProposalView,
  SessionDetailResponse,
  SessionView,
} from '../api/types'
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
  onOpenPipeline: (runId: string) => void
  toast: ToastApi
}

interface LineageGroup {
  key: string
  proposal: ProposalView | null
  sessions: SessionView[]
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
  toast,
}: ProjectsPageProps) {
  const [detail, setDetail] = useState<ProjectDetailResponse | null>(null)
  const [proposals, setProposals] = useState<ProposalView[]>([])
  const [sessions, setSessions] = useState<SessionView[]>([])
  const [sessionDetails, setSessionDetails] = useState<Record<string, SessionDetailResponse>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recentEvents, setRecentEvents] = useState<string[]>([])

  const [createOpen, setCreateOpen] = useState(false)
  const [form, setForm] = useState({
    name: '',
    description: '',
    default_template: '',
    default_llm_profile: '',
  })
  const [creating, setCreating] = useState(false)

  const [proposalForm, setProposalForm] = useState({
    title: '',
    doc_path: 'research/proposals/',
    status: 'draft',
  })
  const [proposalBusy, setProposalBusy] = useState(false)

  const load = useCallback(async () => {
    if (!projectId) {
      setDetail(null)
      setProposals([])
      setSessions([])
      setSessionDetails({})
      return
    }
    setLoading(true)
    setError(null)
    try {
      const [projectDetail, proposalPage, sessionPage, timelinePage] = await Promise.all([
        getProject(projectId),
        listProposals(projectId),
        listSessions(projectId),
        listTimeline(projectId, { limit: 6 }),
      ])
      setDetail(projectDetail)
      setProposals(proposalPage.items)
      setSessions(sessionPage.items)
      setRecentEvents(
        timelinePage.items.map(
          (item) =>
            `${item.event_type} · ${payloadString(item.payload, 'name') || payloadString(item.payload, 'title') || payloadString(item.payload, 'command') || ''}`.trim(),
        ),
      )

      const limited = sessionPage.items.slice(0, 20)
      const results = await Promise.allSettled(limited.map((item) => getSession(item.id)))
      const next: Record<string, SessionDetailResponse> = {}
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') next[limited[index].id] = result.value
      })
      setSessionDetails(next)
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

  const submitProject = async () => {
    if (!form.name.trim()) return
    setCreating(true)
    try {
      const created = await createProject({
        name: form.name.trim(),
        description: form.description,
        default_template: form.default_template || null,
        default_llm_profile: form.default_llm_profile || null,
      })
      toast.push(`项目已创建：${created.name}`, 'success')
      setCreateOpen(false)
      setForm({ name: '', description: '', default_template: '', default_llm_profile: '' })
      onProjectsChanged()
      onSelectProject(created.id)
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setCreating(false)
    }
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

  return (
    <div className="flex h-full min-h-0">
      {/* 左：项目列表 */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-line bg-panel">
        <div className="flex items-center gap-2 border-b border-line px-3 py-2">
          <Boxes className="h-3.5 w-3.5 text-sky-400" />
          <span className="text-xs font-semibold text-ink-900">科研项目</span>
          <span className="font-mono text-[11px] text-ink-500 tabular-nums">{projects.length}</span>
          <button
            type="button"
            className="btn ml-auto !px-1.5 !py-1"
            onClick={() => setCreateOpen(true)}
            title="新建项目"
          >
            <Plus className="h-3 w-3" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-0.5 overflow-auto p-1.5">
          {projects.length === 0 && (
            <div className="p-2 text-[11px] text-ink-500">还没有项目，点击右上角 + 新建</div>
          )}
          {projects.map((project) => (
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
              <div className="truncate text-[12px] font-medium">{project.name}</div>
              <div className="mt-0.5 truncate text-[10px] text-ink-500">
                {project.description || project.root_path}
              </div>
            </button>
          ))}
        </div>
      </aside>

      {/* 右：研究血缘与 GPU 调度视图 */}
      <section className="min-h-0 flex-1 overflow-auto p-3">
        {!projectId && (
          <div className="card p-4 text-xs text-ink-500">请先创建或选择一个项目。</div>
        )}

        {projectId && (
          <div className="space-y-3">
            <div className="card flex flex-wrap items-center gap-3 px-3 py-2">
              <div className="flex items-center gap-1.5">
                <GitBranch className="h-3.5 w-3.5 text-sky-400" />
                <span className="text-sm font-semibold text-ink-900">{detail?.name ?? '—'}</span>
              </div>
              {detail && (
                <span className="text-[11px] text-ink-500">
                  模板 <span className="font-mono text-ink-700">{detail.default_template ?? '—'}</span> · LLM{' '}
                  <span className="font-mono text-ink-700">{detail.default_llm_profile ?? '—'}</span>
                </span>
              )}
              <span className="truncate font-mono text-[10px] text-ink-300" title={detail?.root_path}>
                {detail?.root_path}
              </span>
              <button
                type="button"
                className="btn ml-auto !py-1"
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

            {error && (
              <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-[11px] text-rose-300">
                {error}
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
                    未检测到可用 NVIDIA GPU 环境：{gpuLeases.probe_error ?? 'nvidia-smi 不可用'}。仍可使用 CPU 模板运行容器。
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
                                容器 {dev.owner_session_id.slice(0, 10)}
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
                            <div className="mt-1.5 text-[10px] text-ink-300">可绑定新容器任务</div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}

            {detail && detail.workspace.directories.length > 0 && (
              <div className="card px-3 py-2">
                <p className="label">工作区目录</p>
                <div className="flex flex-wrap gap-1.5">
                  {detail.workspace.directories.map((directory) => (
                    <span
                      key={directory}
                      className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-700"
                    >
                      {directory}
                    </span>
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
                  方案节点挂接到研究树，实验会话通过 source_proposal_id 关联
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

            {/* 血缘分组 */}
            {groups.map((group) => (
              <div key={group.key} className="card">
                <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
                  <FileText className="h-3.5 w-3.5 text-ink-500" />
                  <span className="text-xs font-semibold text-ink-900">
                    {group.proposal ? group.proposal.title : '未关联方案的实验'}
                  </span>
                  {group.proposal && <StatusBadge status={group.proposal.status} />}
                  {group.proposal?.doc_path && (
                    <span className="truncate font-mono text-[10px] text-ink-500">
                      {group.proposal.doc_path}
                    </span>
                  )}
                  <span className="text-[10px] text-ink-500">
                    {group.sessions.length} 个实验会话
                  </span>
                  {group.proposal && (
                    <select
                      className="input ml-auto !w-28 !py-0.5 text-[11px]"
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
                  )}
                </div>
                <div className="grid gap-2 p-2.5 md:grid-cols-2 xl:grid-cols-3">
                  {group.sessions.length === 0 && (
                    <div className="px-1 py-1 text-[11px] text-ink-500">暂无关联实验会话</div>
                  )}
                  {group.sessions.map((session) => {
                    const info = sessionDetails[session.id]
                    return (
                      <div
                        key={session.id}
                        className="rounded-md border border-line bg-surface/60 px-2.5 py-2 transition hover:border-sky-500/40"
                      >
                        <div className="flex items-center gap-1.5">
                          <StatusBadge status={session.status} />
                          <span className="truncate font-mono text-[10px] text-ink-500">
                            {session.id.slice(0, 10)}
                          </span>
                          {session.parent_exp_id && (
                            <span
                              className="chip border-line bg-panel text-ink-500"
                              title={`parent_exp_id=${session.parent_exp_id}`}
                            >
                              <GitBranch className="h-2.5 w-2.5" />
                              {session.parent_exp_id.slice(0, 6)}
                            </span>
                          )}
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
                          <div className="truncate font-mono" title={info?.effective_config.image ?? ''}>
                            镜像 {info?.effective_config.image ?? '—'}
                          </div>
                          <div className="flex items-center gap-2">
                            <span>GPU {(info?.gpu_ids ?? []).join(',') || '—'}</span>
                            <span className="font-mono text-ink-500">
                              容器 {(session.container_id ?? '—').slice(0, 12)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between pt-0.5 text-ink-500">
                            <span>创建 {formatTime(session.created_at)}</span>
                            {session.pipeline_run_id && (
                              <button
                                type="button"
                                className="inline-flex items-center gap-1 font-mono text-sky-400 hover:underline"
                                onClick={() => onOpenPipeline(session.pipeline_run_id!)}
                              >
                                <Workflow className="h-2.5 w-2.5" />
                                {session.pipeline_run_id.slice(0, 10)}
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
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

      <Modal
        open={createOpen}
        title="新建项目"
        description="项目会在 {data_dir}/projects/{id}/ 下生成 research/ 与 experiments/ 双工作区"
        onClose={() => setCreateOpen(false)}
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
              创建
            </button>
          </>
        }
      >
        <div className="space-y-2">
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
            <label className="label">描述</label>
            <textarea
              className="input h-16 resize-y"
              value={form.description}
              onChange={(event) => setForm({ ...form, description: event.target.value })}
              placeholder="一句话说明研究目标"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">默认容器模板</label>
              <select
                className="input"
                value={form.default_template}
                onChange={(event) => setForm({ ...form, default_template: event.target.value })}
              >
                <option value="">（不指定）</option>
                {templates.map((template) => (
                  <option key={template.name} value={template.name}>
                    {template.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">默认 LLM Profile</label>
              <select
                className="input"
                value={form.default_llm_profile}
                onChange={(event) => setForm({ ...form, default_llm_profile: event.target.value })}
              >
                <option value="">（不指定）</option>
                {profiles.map((profile) => (
                  <option key={profile.name} value={profile.name}>
                    {profile.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      </Modal>
    </div>
  )
}

export default ProjectsPage
