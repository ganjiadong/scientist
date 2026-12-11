import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Ban,
  Boxes,
  Cpu,
  FileCode2,
  History,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Skull,
  Square,
  TerminalSquare,
  Trash2,
  Workflow,
} from 'lucide-react'

import {
  containerFindFiles,
  containerGrep,
  containerPatchFile,
  containerRollback,
  containerViewFile,
  createSession,
  deleteSession,
  execCommand,
  fetchGpuLeases,
  getSession,
  killTask,
  listProposals,
  listSessionTasks,
  listSessions,
  listTimeline,
  stopSession,
} from '../api'
import { errorText } from '../api/client'
import type {
  ContainerTemplateView,
  ExecTaskView,
  GpuLeaseView,
  ProposalView,
  SessionDetailResponse,
  SessionView,
  TimelineEventView,
} from '../api/types'
import DiffCard from '../components/DiffCard'
import EnvEditor from '../components/EnvEditor'
import FileExplorer from '../components/FileExplorer'
import Modal from '../components/Modal'
import StatusBadge from '../components/StatusBadge'
import TerminalLogViewer from '../components/TerminalLogViewer'
import type { ToastApi } from '../components/Toast'
import { cx, formatTime, payloadNumber, payloadString } from '../lib/format'

const TIMELINE_PAGE = 100
const LIVE_REFRESH_MS = 6000

export interface ExperimentWorkbenchPageProps {
  projectId: string | null
  sessionId: string | null
  templates: ContainerTemplateView[]
  onSessionChange: (sessionId: string | null) => void
  onOpenPipeline?: (runId: string) => void
  toast: ToastApi
}

type LeftTab = 'timeline' | 'files'

export function ExperimentWorkbenchPage({
  projectId,
  sessionId,
  templates,
  onSessionChange,
  onOpenPipeline,
  toast,
}: ExperimentWorkbenchPageProps) {
  const [sessions, setSessions] = useState<SessionView[]>([])
  const [proposals, setProposals] = useState<ProposalView[]>([])
  const [detail, setDetail] = useState<SessionDetailResponse | null>(null)
  const [tasks, setTasks] = useState<ExecTaskView[]>([])
  const [timeline, setTimeline] = useState<TimelineEventView[]>([])
  const [timelineTotal, setTimelineTotal] = useState(0)
  const [timelineLimit, setTimelineLimit] = useState(TIMELINE_PAGE)
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null)
  const [tab, setTab] = useState<LeftTab>('timeline')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [execForm, setExecForm] = useState({ cmd: '', cwd: '/workspace', waitMs: 5000 })
  const [createOpen, setCreateOpen] = useState(false)
  const [gpuLeases, setGpuLeases] = useState<GpuLeaseView | null>(null)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createForm, setCreateForm] = useState({
    template: '',
    image: '',
    gpu_ids: '',
    shell_prefix: '',
    source_proposal_id: '',
    parent_exp_id: '',
    env: {} as Record<string, string>,
  })

  useEffect(() => {
    if (!createOpen) return
    setCreateError(null)
    void fetchGpuLeases()
      .then((leases) => setGpuLeases(leases))
      .catch(() => undefined)
  }, [createOpen])

  // ------------------------------------------------------------- 会话列表
  const loadSessions = useCallback(async () => {
    if (!projectId) {
      setSessions([])
      setProposals([])
      return
    }
    try {
      const [sessionPage, proposalPage] = await Promise.all([
        listSessions(projectId),
        listProposals(projectId),
      ])
      setSessions(sessionPage.items)
      setProposals(proposalPage.items)
      if (!sessionId && sessionPage.items.length > 0) {
        onSessionChange(sessionPage.items[0].id)
      }
    } catch (caught) {
      setError(errorText(caught))
    }
  }, [onSessionChange, projectId, sessionId])

  useEffect(() => {
    void loadSessions()
  }, [loadSessions])

  // ------------------------------------------------------------- 当前会话数据
  const refreshLive = useCallback(async () => {
    if (!sessionId) {
      setDetail(null)
      setTasks([])
      setTimeline([])
      setTimelineTotal(0)
      return
    }
    try {
      const [taskPage, timelinePage] = await Promise.all([
        listSessionTasks(sessionId),
        listTimeline(projectId ?? '', { sessionId, limit: timelineLimit }),
      ])
      setTasks(taskPage.items)
      setTimeline(timelinePage.items)
      setTimelineTotal(timelinePage.total)
      if (!activeTaskId && taskPage.items.length > 0) {
        setActiveTaskId(taskPage.items[0].id)
      }
    } catch (caught) {
      setError(errorText(caught))
    }
  }, [activeTaskId, projectId, sessionId, timelineLimit])

  useEffect(() => {
    setError(null)
    void refreshLive()
    if (!sessionId) return
    const timer = window.setInterval(() => void refreshLive(), LIVE_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [sessionId, refreshLive])

  useEffect(() => {
    if (!sessionId) {
      setDetail(null)
      return
    }
    let alive = true
    getSession(sessionId)
      .then((result) => {
        if (alive) setDetail(result)
      })
      .catch((caught) => {
        if (alive) setError(errorText(caught))
      })
    return () => {
      alive = false
    }
  }, [sessionId])

  const taskById = useMemo(() => {
    const map = new Map<string, ExecTaskView>()
    tasks.forEach((task) => map.set(task.id, task))
    return map
  }, [tasks])

  const chronological = useMemo(() => [...timeline].reverse(), [timeline])

  // ------------------------------------------------------------- 动作
  const submitExec = async () => {
    if (!sessionId || !execForm.cmd.trim()) return
    setBusy('exec')
    setError(null)
    try {
      const snapshot = await execCommand(sessionId, {
        cmd: execForm.cmd,
        cwd: execForm.cwd || '/workspace',
        wait_ms: execForm.waitMs,
      })
      setActiveTaskId(snapshot.task_id)
      toast.push(
        `命令已提交：${snapshot.status}${snapshot.exit_code !== null ? ` (exit=${snapshot.exit_code})` : ''}`,
        snapshot.status === 'failed' ? 'error' : 'success',
      )
      setExecForm({ ...execForm, cmd: '' })
      await refreshLive()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  const killActive = async () => {
    if (!activeTaskId) return
    setBusy('kill')
    try {
      const result = await killTask(activeTaskId)
      toast.push(`任务已整组终止：${result.status}（signal=${result.signal ?? '—'}）`, 'success')
      await refreshLive()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  const stopContainer = async () => {
    if (!sessionId) return
    setBusy('stop')
    try {
      const result = await stopSession(sessionId, { remove_container: false })
      toast.push(`容器已停止，释放 GPU：${result.released_gpus.join(',') || '无'}`, 'success')
      await loadSessions()
      await refreshLive()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  const removeContainer = async () => {
    if (!sessionId) return
    setBusy('delete')
    try {
      await deleteSession(sessionId)
      toast.push('容器已清理（工作区与日志保留）', 'success')
      await loadSessions()
      onSessionChange(null)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  const rollback = async (commitSha: string) => {
    if (!sessionId) return
    setBusy('rollback')
    try {
      const result = await containerRollback(sessionId, commitSha)
      toast.push(`已回滚到 ${result.commit_sha.slice(0, 10)}`, 'success')
      await refreshLive()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  const submitCreateSession = async () => {
    if (!projectId) return
    setBusy('create')
    setCreateError(null)
    try {
      const gpuIds = createForm.gpu_ids
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
      const created = await createSession(projectId, {
        template: createForm.template || null,
        image: createForm.image || null,
        gpu_ids: gpuIds,
        shell_prefix: createForm.shell_prefix || null,
        env: Object.keys(createForm.env).length ? createForm.env : null,
        source_proposal_id: createForm.source_proposal_id || null,
        parent_exp_id: createForm.parent_exp_id || null,
      })
      toast.push(`实验会话已创建：${created.container_id ?? created.id}`, 'success')
      setCreateOpen(false)
      await loadSessions()
      onSessionChange(created.id)
    } catch (caught) {
      const msg = errorText(caught)
      setCreateError(msg)
      toast.push(msg, 'error')
    } finally {
      setBusy(null)
    }
  }

  const focusTask = (taskId: string) => {
    setActiveTaskId(taskId)
    document.getElementById('scs-task-terminal')?.scrollIntoView({ block: 'nearest' })
  }

  // ------------------------------------------------------------- 渲染
  if (!projectId) {
    return (
      <div className="card m-3 p-4 text-xs text-ink-500">请先在「项目与研究树」选择一个项目。</div>
    )
  }

  const activeTask = activeTaskId ? taskById.get(activeTaskId) : undefined

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶部会话栏 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-3 py-2">
        <Boxes className="h-3.5 w-3.5 text-sky-400" />
        <select
          className="input !w-72 !py-1 font-mono text-[11px]"
          value={sessionId ?? ''}
          onChange={(event) => onSessionChange(event.target.value || null)}
        >
          <option value="">（未选择实验会话）</option>
          {sessions.map((session) => (
            <option key={session.id} value={session.id}>
              {session.id.slice(0, 10)} · {session.status} ·{' '}
              {detail && detail.id === session.id
                ? (detail.effective_config.image ?? '')
                : formatTime(session.created_at)}
            </option>
          ))}
        </select>
        <button type="button" className="btn !py-1" onClick={() => setCreateOpen(true)}>
          <Plus className="h-3 w-3" />
          新建实验会话
        </button>
        {sessionId && (
          <>
            <button
              type="button"
              className="btn !py-1"
              onClick={() => void stopContainer()}
              disabled={busy !== null}
            >
              {busy === 'stop' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
              Stop
            </button>
            <button
              type="button"
              className="btn btn-danger !py-1"
              onClick={() => void removeContainer()}
              disabled={busy !== null}
            >
              {busy === 'delete' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
              Delete
            </button>
            <button type="button" className="btn btn-ghost !py-1" onClick={() => void refreshLive()}>
              <RefreshCw className="h-3 w-3" />
              刷新
            </button>
          </>
        )}
        {detail && (
          <div className="ml-auto flex flex-wrap items-center gap-2 text-[10px] text-ink-500">
            {detail.pipeline_run_id && onOpenPipeline && (
              <button
                type="button"
                className="btn !border-sky-500/35 !bg-sky-500/15 !py-0.5 !text-[10px] !text-sky-300"
                onClick={() => onOpenPipeline(detail.pipeline_run_id!)}
              >
                <Workflow className="h-3 w-3" />
                返回关联流水线 {detail.pipeline_run_id.slice(0, 10)}
              </button>
            )}
            <StatusBadge status={detail.status} />
            <span className="font-mono">容器 {detail.container_id?.slice(0, 12) ?? '—'}</span>
            <span className="font-mono">GPU {detail.gpu_ids.join(',') || '—'}</span>
            <span className="truncate font-mono" title={detail.effective_config.image ?? ''}>
              {detail.effective_config.image ?? '—'}
            </span>
          </div>
        )}
      </div>

      {error && (
        <div className="mx-3 mt-2 rounded-md border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[11px] text-rose-300">
          {error}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* 左栏 */}
        <div className="flex w-[46%] min-w-[400px] flex-col border-r border-line">
          <div className="flex items-center gap-1 border-b border-line bg-panel px-2 py-1.5">
            <button
              type="button"
              className={cx('tab', tab === 'timeline' && 'tab-active')}
              onClick={() => setTab('timeline')}
            >
              <History className="h-3.5 w-3.5" />
              执行时间线
            </button>
            <button
              type="button"
              className={cx('tab', tab === 'files' && 'tab-active')}
              onClick={() => setTab('files')}
            >
              <FileCode2 className="h-3.5 w-3.5" />
              工作区文件
            </button>
            <span className="ml-auto text-[10px] text-ink-500">
              {timeline.length}/{timelineTotal} 事件
            </span>
          </div>

          {tab === 'timeline' ? (
            <div className="min-h-0 flex-1 space-y-1.5 overflow-auto p-2">
              {!sessionId && (
                <div className="card p-3 text-[11px] text-ink-500">
                  请选择或新建一个实验会话。
                </div>
              )}
              {sessionId && chronological.length === 0 && (
                <div className="card p-3 text-[11px] text-ink-500">暂无时间线事件。</div>
              )}
              {chronological.map((event) => renderEvent(event, taskById, focusTask, rollback, busy))}
              {timelineTotal > timeline.length && (
                <button
                  type="button"
                  className="btn w-full justify-center !py-1"
                  onClick={() => setTimelineLimit((value) => Math.min(value + TIMELINE_PAGE, 500))}
                >
                  加载更早事件（+{TIMELINE_PAGE}）
                </button>
              )}
            </div>
          ) : (
            <div className="min-h-0 flex-1 p-2">
              <FileExplorer
                rootLabel={sessionId ? `/workspace（会话 ${sessionId.slice(0, 8)}）` : '/workspace'}
                disabled={!sessionId}
                hint="容器内 /workspace 的相对路径；保存通过 apply_patch（唯一命中）"
                onList={(relDir, pattern) => containerFindFiles(sessionId ?? '', pattern, relDir)}
                onView={(relPath) => containerViewFile(sessionId ?? '', relPath, 1, 20000)}
                onSave={(payload) => containerPatchFile(sessionId ?? '', payload)}
                onGrep={(pattern) => containerGrep(sessionId ?? '', pattern)}
                onSaved={(result) => {
                  toast.push(
                    `已保存 ${result.path}${result.commit_sha ? ` · commit ${result.commit_sha.slice(0, 10)}` : ''}`,
                    'success',
                  )
                  void refreshLive()
                }}
              />
            </div>
          )}
        </div>

        {/* 右栏 */}
        <div className="flex min-w-0 flex-1 flex-col gap-2 p-2">
          <div className="card space-y-1.5 px-2 py-2">
            <div className="flex items-center gap-1.5">
              <TerminalSquare className="h-3.5 w-3.5 text-ink-500" />
              <span className="text-[11px] font-medium text-ink-900">快捷命令</span>
              <span className="text-[10px] text-ink-500">
                wait_ms 内完成则同步返回，否则立即返回 running 并由下方终端流式续传
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                className="input flex-1 font-mono text-[11px]"
                placeholder="例如 python train.py --epochs 3"
                value={execForm.cmd}
                disabled={!sessionId}
                onChange={(event) => setExecForm({ ...execForm, cmd: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void submitExec()
                }}
              />
              <input
                className="input !w-32 font-mono text-[11px]"
                value={execForm.cwd}
                disabled={!sessionId}
                onChange={(event) => setExecForm({ ...execForm, cwd: event.target.value })}
                title="工作目录"
              />
              <input
                className="input !w-20 font-mono text-[11px]"
                type="number"
                min={0}
                max={600000}
                step={500}
                value={execForm.waitMs}
                disabled={!sessionId}
                onChange={(event) =>
                  setExecForm({ ...execForm, waitMs: Number(event.target.value) || 0 })
                }
                title="wait_ms"
              />
              <button
                type="button"
                className="btn btn-primary !py-1"
                disabled={!sessionId || !execForm.cmd.trim() || busy !== null}
                onClick={() => void submitExec()}
              >
                {busy === 'exec' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                执行
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <select
                className="input !w-72 !py-1 font-mono text-[10px]"
                value={activeTaskId ?? ''}
                onChange={(event) => setActiveTaskId(event.target.value || null)}
                disabled={tasks.length === 0}
              >
                <option value="">（选择任务查看日志）</option>
                {tasks.map((task) => (
                  <option key={task.id} value={task.id}>
                    {task.id.slice(0, 8)} · {task.status}
                    {task.exit_code !== null ? ` (${task.exit_code})` : ''} · {task.command.slice(0, 40)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn !py-1"
                disabled={!activeTaskId || busy !== null}
                onClick={() => void killActive()}
              >
                {busy === 'kill' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Skull className="h-3 w-3" />
                )}
                Kill Task
              </button>
              {activeTask && (
                <span className="truncate text-[10px] text-ink-500" title={activeTask.cwd}>
                  {activeTask.status} · {activeTask.cwd}
                </span>
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1">
            <TerminalLogViewer taskId={activeTaskId} command={activeTask?.command} />
          </div>
        </div>
      </div>

      <Modal
        open={createOpen}
        title="新建实验会话"
        description="基于真实 Docker 与本机 NVIDIA GPU 启动实验容器，支持模板覆盖、GPU 选择与工作区挂载"
        onClose={() => setCreateOpen(false)}
        footer={
          <>
            <button type="button" className="btn" onClick={() => setCreateOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy !== null}
              onClick={() => void submitCreateSession()}
            >
              {busy === 'create' && <Loader2 className="h-3 w-3 animate-spin" />}
              创建并启动
            </button>
          </>
        }
      >
        <div className="space-y-2.5">
          {createError && (
            <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-[11px] text-rose-200">
              {createError}
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="label">容器模板</label>
              <select
                className="input"
                value={createForm.template}
                onChange={(event) => {
                  const nextName = event.target.value
                  const tpl = templates.find((t) => t.name === nextName)
                  setCreateForm({
                    ...createForm,
                    template: nextName,
                    gpu_ids: tpl ? tpl.gpu_ids.join(',') : createForm.gpu_ids,
                  })
                }}
              >
                <option value="">（不指定）</option>
                {templates.map((template) => (
                  <option key={template.name} value={template.name}>
                    {template.name} · {template.image}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">覆盖镜像（可选）</label>
              <input
                className="input font-mono text-[11px]"
                placeholder="pytorch/pytorch:2.3.0-cuda12.1"
                value={createForm.image}
                onChange={(event) => setCreateForm({ ...createForm, image: event.target.value })}
              />
            </div>
            <div className="col-span-2 rounded-md border border-line bg-surface/50 p-2">
              <div className="mb-1.5 flex items-center gap-2">
                <Cpu className="h-3.5 w-3.5 text-sky-400" />
                <span className="text-[11px] font-semibold text-ink-900">分配 GPU（留空 = 纯 CPU 容器）</span>
                <button
                  type="button"
                  className="btn ml-auto !px-2 !py-0.5 text-[10px]"
                  onClick={() => setCreateForm({ ...createForm, gpu_ids: '' })}
                >
                  仅用 CPU
                </button>
              </div>
              {gpuLeases && !gpuLeases.nvidia_available ? (
                <div className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200">
                  未检测到 NVIDIA 显卡：{gpuLeases.probe_error ?? 'nvidia-smi 不可用'}。请选择 cpu-debug 模板并留空 GPU。
                </div>
              ) : gpuLeases && gpuLeases.devices.length > 0 ? (
                <div className="mb-2 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                  {gpuLeases.devices.map((dev) => {
                    const selectedList = createForm.gpu_ids
                      .split(',')
                      .map((x) => x.trim())
                      .filter(Boolean)
                    const chosen = selectedList.includes(dev.id)
                    const toggle = () => {
                      const next = chosen
                        ? selectedList.filter((x) => x !== dev.id)
                        : [...selectedList, dev.id]
                      setCreateForm({ ...createForm, gpu_ids: next.join(',') })
                    }
                    return (
                      <button
                        key={dev.id}
                        type="button"
                        disabled={dev.busy}
                        onClick={toggle}
                        className={cx(
                          'rounded border px-2 py-1 text-left text-[10px] transition disabled:cursor-not-allowed disabled:opacity-45',
                          chosen
                            ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                            : 'border-line bg-panel text-ink-700 hover:border-slate-600',
                        )}
                      >
                        <div className="flex items-center justify-between font-mono font-semibold">
                          <span>GPU {dev.id}</span>
                          <span
                            className={
                              dev.busy_reason === 'external'
                                ? 'text-amber-300'
                                : dev.busy
                                  ? 'text-sky-300'
                                  : 'text-emerald-400'
                            }
                          >
                            {dev.busy_reason === 'platform'
                              ? '平台占用'
                              : dev.busy_reason === 'external'
                                ? '外部占用'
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
              ) : null}
              <input
                className="input font-mono text-[11px]"
                placeholder="手动输入 GPU ID（逗号分隔，例如 0,1，留空为 CPU 模式）"
                value={createForm.gpu_ids}
                onChange={(event) => setCreateForm({ ...createForm, gpu_ids: event.target.value })}
              />
            </div>
            <div className="col-span-2">
              <label className="label">shell_prefix（可选）</label>
              <input
                className="input font-mono text-[11px]"
                placeholder="source /opt/conda/etc/profile.d/conda.sh && conda activate py310 && "
                value={createForm.shell_prefix}
                onChange={(event) =>
                  setCreateForm({ ...createForm, shell_prefix: event.target.value })
                }
              />
            </div>
            <div>
              <label className="label">source_proposal_id</label>
              <select
                className="input"
                value={createForm.source_proposal_id}
                onChange={(event) =>
                  setCreateForm({ ...createForm, source_proposal_id: event.target.value })
                }
              >
                <option value="">（不绑定方案）</option>
                {proposals.map((proposal) => (
                  <option key={proposal.id} value={proposal.id}>
                    {proposal.title}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="label">parent_exp_id</label>
              <select
                className="input font-mono text-[11px]"
                value={createForm.parent_exp_id}
                onChange={(event) =>
                  setCreateForm({ ...createForm, parent_exp_id: event.target.value })
                }
              >
                <option value="">（无父实验）</option>
                {sessions.map((session) => (
                  <option key={session.id} value={session.id}>
                    {session.id.slice(0, 8)} · {session.status}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <EnvEditor
            label="env 覆盖"
            hint="逐行 Key-Value 或直接粘贴 .env 文本块"
            value={createForm.env}
            onChange={(env) => setCreateForm({ ...createForm, env })}
          />
        </div>
      </Modal>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 事件渲染
// ---------------------------------------------------------------------------
function renderEvent(
  event: TimelineEventView,
  taskById: Map<string, ExecTaskView>,
  focusTask: (taskId: string) => void,
  rollback: (commitSha: string) => void,
  busy: string | null,
) {
  const time = formatTime(event.created_at)
  const payload = event.payload

  if (event.event_type === 'exec_started') {
    const taskId = payloadString(payload, 'task_id')
    const task = taskId ? taskById.get(taskId) : undefined
    return (
      <button
        key={event.id}
        type="button"
        onClick={() => taskId && focusTask(taskId)}
        className="flex w-full items-start gap-2 rounded-md border border-line bg-panel px-2.5 py-1.5 text-left transition hover:border-sky-500/40"
      >
        <TerminalSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[11px] text-ink-900">
            $ {payloadString(payload, 'command')}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-ink-500">
            <StatusBadge status={task?.status ?? 'running'} />
            {task?.exit_code !== null && task?.exit_code !== undefined && (
              <span className="font-mono">exit={task.exit_code}</span>
            )}
            <span className="font-mono">{payloadString(payload, 'cwd')}</span>
            <span>{time}</span>
            {taskId && <span className="font-mono text-ink-300">{taskId.slice(0, 8)}</span>}
          </div>
        </div>
      </button>
    )
  }

  if (event.event_type === 'exec_finished') {
    const status = payloadString(payload, 'status')
    const exitCode = payloadNumber(payload, 'exit_code')
    return (
      <div
        key={event.id}
        className="flex items-center gap-1.5 rounded-md border border-line bg-surface/60 px-2.5 py-1 text-[10px] text-ink-500"
      >
        <Ban className="h-3 w-3" />
        <span>命令结束</span>
        <StatusBadge status={status} />
        {exitCode !== null && <span className="font-mono">exit={exitCode}</span>}
        <span className="ml-auto">{time}</span>
      </div>
    )
  }

  if (event.event_type === 'file_patched') {
    const diff = payloadString(payload, 'diff')
    const commitSha = payloadString(payload, 'commit_sha')
    return (
      <div key={event.id} className="space-y-1">
        <DiffCard
          path={payloadString(payload, 'path') || '(unknown)'}
          diff={diff}
          commitSha={commitSha || null}
          createdAt={time}
          truncated={Boolean(payload.diff_truncated)}
          onRollback={commitSha ? rollback : undefined}
          busy={busy === 'rollback'}
        />
      </div>
    )
  }

  if (event.event_type === 'file_rolled_back') {
    return (
      <div
        key={event.id}
        className="flex items-center gap-1.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[10px] text-amber-300"
      >
        <History className="h-3 w-3" />
        <span>工作区已回滚</span>
        <span className="font-mono">{payloadString(payload, 'commit_sha').slice(0, 10)}</span>
        <span className="ml-auto">{time}</span>
      </div>
    )
  }

  // 其他事件（session_created / session_started / proposal_* …）统一紧凑展示
  const summary =
    payloadString(payload, 'image') ||
    payloadString(payload, 'container_id') ||
    payloadString(payload, 'title') ||
    payloadString(payload, 'name') ||
    payloadString(payload, 'status')
  return (
    <div
      key={event.id}
      className="flex items-center gap-1.5 rounded-md border border-line bg-panel px-2.5 py-1 text-[10px] text-ink-500"
    >
      <span className="chip border-line bg-surface text-ink-700">{event.event_type}</span>
      {summary && (
        <span className="truncate font-mono" title={summary}>
          {summary}
        </span>
      )}
      <span className="ml-auto shrink-0">{time}</span>
    </div>
  )
}

export default ExperimentWorkbenchPage
