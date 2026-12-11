import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Ban,
  Bot,
  Boxes,
  FileCode2,
  FolderArchive,
  History,
  Loader2,
  Play,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Skull,
  Square,
  TerminalSquare,
  Workflow,
} from 'lucide-react'

import {
  containerFindFiles,
  containerGrep,
  containerPatchFile,
  containerRollback,
  containerViewFile,
  execCommand,
  findShareFiles,
  getProject,
  getSession,
  killTask,
  listPipelines,
  listSessionTasks,
  listTimeline,
  rebuildProjectContainer,
  startProjectContainer,
  stopProjectContainer,
  viewShareFile,
} from '../api'
import { errorText } from '../api/client'
import type {
  ContainerTemplateView,
  ExecTaskView,
  FindResult,
  PipelineView,
  ProjectDetailResponse,
  SessionDetailResponse,
  TimelineEventView,
  ViewFileResult,
} from '../api/types'
import DiffCard from '../components/DiffCard'
import FileExplorer from '../components/FileExplorer'
import StatusBadge from '../components/StatusBadge'
import TerminalLogViewer from '../components/TerminalLogViewer'
import type { ToastApi } from '../components/Toast'
import { cx, formatBytes, formatTime, payloadNumber, payloadString, stripLineNumbers } from '../lib/format'

const TIMELINE_PAGE = 100
const LIVE_REFRESH_MS = 6000

export interface ExperimentWorkbenchPageProps {
  projectId: string | null
  sessionId: string | null
  templates?: ContainerTemplateView[]
  onSessionChange: (sessionId: string | null) => void
  onProjectsChanged?: () => void
  onOpenPipeline?: (runId: string) => void
  toast: ToastApi
}

type LeftTab = 'timeline' | 'files' | 'share'
type SourceFilter = 'all' | 'terminal' | 'agent'

function isAgentSource(sourceRole?: string | null): boolean {
  return Boolean(sourceRole && sourceRole.startsWith('agent:'))
}

function sourceLabel(sourceRole?: string | null): string {
  if (!sourceRole || sourceRole === 'terminal') return '手动终端'
  if (sourceRole.startsWith('agent:')) return sourceRole
  return sourceRole
}

export function ExperimentWorkbenchPage({
  projectId,
  sessionId,
  onSessionChange,
  onProjectsChanged,
  onOpenPipeline,
  toast,
}: ExperimentWorkbenchPageProps) {
  const [projectDetail, setProjectDetail] = useState<ProjectDetailResponse | null>(null)
  const [detail, setDetail] = useState<SessionDetailResponse | null>(null)
  const [pipelines, setPipelines] = useState<PipelineView[]>([])
  const [tasks, setTasks] = useState<ExecTaskView[]>([])
  const [timeline, setTimeline] = useState<TimelineEventView[]>([])
  const [timelineTotal, setTimelineTotal] = useState(0)
  const [timelineLimit, setTimelineLimit] = useState(TIMELINE_PAGE)
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null)
  const [tab, setTab] = useState<LeftTab>('timeline')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [execForm, setExecForm] = useState({ cmd: '', cwd: '/workspace', waitMs: 5000 })

  // Read-only /share explorer state
  const [shareDir, setShareDir] = useState('.')
  const [shareGlob, setShareGlob] = useState('*')
  const [shareEntries, setShareEntries] = useState<FindResult | null>(null)
  const [shareLoading, setShareLoading] = useState(false)
  const [shareError, setShareError] = useState<string | null>(null)
  const [shareSelected, setShareSelected] = useState<string | null>(null)
  const [shareView, setShareView] = useState<ViewFileResult | null>(null)

  const activeSessionId = projectDetail?.container_session_id ?? sessionId

  // ------------------------------------------------------------- 加载 1:1 项目与容器会话
  const loadProjectContext = useCallback(async () => {
    if (!projectId) {
      setProjectDetail(null)
      setDetail(null)
      setPipelines([])
      return
    }
    try {
      const [proj, pipePage] = await Promise.all([
        getProject(projectId),
        listPipelines(projectId, 10),
      ])
      setProjectDetail(proj)
      setPipelines(pipePage.items)
      const targetSessId = proj.container_session_id
      if (targetSessId && sessionId !== targetSessId) {
        onSessionChange(targetSessId)
      }
      if (proj.container_session) {
        setDetail(proj.container_session)
      } else if (targetSessId) {
        const sess = await getSession(targetSessId)
        setDetail(sess)
      }
    } catch (caught) {
      setError(errorText(caught))
    }
  }, [onSessionChange, projectId, sessionId])

  useEffect(() => {
    setActiveTaskId(null)
    void loadProjectContext()
  }, [loadProjectContext])

  // ------------------------------------------------------------- 实时任务与时间线
  const refreshLive = useCallback(async () => {
    if (!projectId || !activeSessionId) {
      setTasks([])
      setTimeline([])
      setTimelineTotal(0)
      return
    }
    try {
      const [taskPage, timelinePage, sess] = await Promise.all([
        listSessionTasks(activeSessionId, 80, 0),
        listTimeline(projectId, { sessionId: activeSessionId, limit: timelineLimit }),
        getSession(activeSessionId),
      ])
      setDetail(sess)
      setTasks(taskPage.items)
      setTimeline(timelinePage.items)
      setTimelineTotal(timelinePage.total)
      if (!activeTaskId && taskPage.items.length > 0) {
        setActiveTaskId(taskPage.items[0].id)
      }
    } catch (caught) {
      setError(errorText(caught))
    }
  }, [activeSessionId, activeTaskId, projectId, timelineLimit])

  useEffect(() => {
    setError(null)
    void refreshLive()
    if (!activeSessionId) return
    const timer = window.setInterval(() => void refreshLive(), LIVE_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [activeSessionId, refreshLive])

  // ------------------------------------------------------------- 只读 /share 目录列表
  const loadShareFiles = useCallback(
    async (dir = shareDir, glob = shareGlob) => {
      setShareLoading(true)
      setShareError(null)
      try {
        const res = await findShareFiles(glob || '*', dir || '.')
        setShareEntries(res)
      } catch (caught) {
        setShareError(errorText(caught))
      } finally {
        setShareLoading(false)
      }
    },
    [shareDir, shareGlob],
  )

  useEffect(() => {
    if (tab === 'share' && !shareEntries && !shareLoading) {
      void loadShareFiles('.', '*')
    }
  }, [loadShareFiles, shareEntries, shareLoading, tab])

  const openShareFile = async (relPath: string) => {
    setShareSelected(relPath)
    setShareError(null)
    try {
      const result = await viewShareFile(relPath, 1, 2000)
      setShareView(result)
    } catch (caught) {
      setShareView(null)
      setShareError(errorText(caught))
    }
  }

  const taskById = useMemo(() => {
    const map = new Map<string, ExecTaskView>()
    tasks.forEach((task) => map.set(task.id, task))
    return map
  }, [tasks])

  const chronological = useMemo(() => {
    const ordered = [...timeline].reverse()
    if (sourceFilter === 'all') return ordered
    return ordered.filter((event) => {
      if (event.event_type !== 'exec_started' && event.event_type !== 'exec_finished') {
        return sourceFilter === 'terminal' ? false : true
      }
      const taskId = payloadString(event.payload, 'task_id')
      const payloadRole = payloadString(event.payload, 'source_role')
      const role = payloadRole || taskById.get(taskId)?.source_role || 'terminal'
      return sourceFilter === 'agent' ? isAgentSource(role) : !isAgentSource(role)
    })
  }, [sourceFilter, taskById, timeline])

  // ------------------------------------------------------------- 1:1 容器启停与重建
  const runContainerAction = async (action: 'start' | 'stop' | 'rebuild') => {
    if (!projectId) return
    setBusy(action)
    setError(null)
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
      onProjectsChanged?.()
      await loadProjectContext()
      await refreshLive()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(null)
    }
  }

  // ------------------------------------------------------------- 执行与终止
  const submitExec = async () => {
    if (!activeSessionId || !execForm.cmd.trim()) return
    setBusy('exec')
    setError(null)
    try {
      const snapshot = await execCommand(activeSessionId, {
        cmd: execForm.cmd,
        cwd: execForm.cwd || '/workspace',
        wait_ms: execForm.waitMs,
        source_role: 'terminal',
      })
      setActiveTaskId(snapshot.task_id)
      toast.push(
        `docker exec 已提交：${snapshot.status}${snapshot.exit_code !== null ? ` (exit=${snapshot.exit_code})` : ''}`,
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

  const rollback = async (commitSha: string) => {
    if (!activeSessionId) return
    setBusy('rollback')
    try {
      const result = await containerRollback(activeSessionId, commitSha)
      toast.push(`已回滚到 ${result.commit_sha.slice(0, 10)}`, 'success')
      await refreshLive()
    } catch (caught) {
      setError(errorText(caught))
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
      <div className="card m-3 p-4 text-xs text-ink-500">请先在「项目与容器」选择一个科研项目。</div>
    )
  }

  const activeTask = activeTaskId ? taskById.get(activeTaskId) : undefined
  const activePipeline = pipelines[0] ?? null
  const containerStatus = projectDetail?.container_status ?? detail?.status ?? 'stopped'
  const proxyCfg = projectDetail?.container_spec?.proxy

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 顶部：1:1 项目容器栏 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-3 py-2">
        <Boxes className="h-3.5 w-3.5 text-sky-400" />
        <span className="text-xs font-semibold text-ink-900">
          {projectDetail?.name ?? projectId}
        </span>
        <span className="chip border-line bg-surface font-mono text-[10px] text-sky-300">
          {projectDetail?.container_name ?? `pf_${projectId}`}
        </span>
        <StatusBadge status={containerStatus} />

        {projectDetail?.config_dirty && (
          <span className="chip border-amber-500/45 bg-amber-500/15 text-[10px] text-amber-200">
            <AlertTriangle className="h-3 w-3 text-amber-400" />
            配置已修改待重建
          </span>
        )}

        {containerStatus === 'running' ? (
          <button
            type="button"
            className="btn !py-1"
            onClick={() => void runContainerAction('stop')}
            disabled={busy !== null}
          >
            {busy === 'stop' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
            停止容器
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary !py-1"
            onClick={() => void runContainerAction('start')}
            disabled={busy !== null}
          >
            {busy === 'start' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
            启动容器
          </button>
        )}

        <button
          type="button"
          className={cx(
            'btn !py-1',
            projectDetail?.config_dirty &&
              'border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400',
          )}
          onClick={() => void runContainerAction('rebuild')}
          disabled={busy !== null}
          title="应用最新 GPU/代理/环境变量并重建容器（保留 /workspace 与 /share 文件）"
        >
          {busy === 'rebuild' ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <RotateCw className="h-3 w-3" />
          )}
          {projectDetail?.config_dirty ? '应用配置并重建容器' : '重建容器'}
        </button>

        <button
          type="button"
          className="btn btn-ghost !py-1"
          onClick={() => {
            void loadProjectContext()
            void refreshLive()
          }}
        >
          <RefreshCw className="h-3 w-3" />
          刷新
        </button>

        <div className="ml-auto flex flex-wrap items-center gap-2 text-[10px] text-ink-500">
          {activePipeline && onOpenPipeline && (
            <button
              type="button"
              className="btn !border-sky-500/35 !bg-sky-500/15 !py-0.5 !text-[10px] !text-sky-300"
              onClick={() => onOpenPipeline(activePipeline.id)}
            >
              <Workflow className="h-3 w-3" />
              流水线：{activePipeline.title}
            </button>
          )}
          <span className="inline-flex items-center gap-1 font-mono text-emerald-300">
            <ShieldCheck className="h-3 w-3" />
            docker exec 沙箱
          </span>
          <span className="font-mono">
            GPU {(detail?.gpu_ids ?? projectDetail?.container_spec?.gpu_ids ?? []).join(',') || 'CPU'}
          </span>
          {(proxyCfg?.http_proxy || proxyCfg?.https_proxy) && (
            <span className="chip border-line bg-surface !py-0 font-mono text-[9px] text-ink-700">
              Proxy 已启用
            </span>
          )}
          <span
            className="max-w-[200px] truncate font-mono"
            title={detail?.effective_config.image ?? projectDetail?.container_spec.image ?? ''}
          >
            {detail?.effective_config.image ?? projectDetail?.container_spec.image ?? '—'}
          </span>
        </div>
      </div>

      {error && (
        <div className="mx-3 mt-2 rounded-md border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[11px] text-rose-300">
          {error}
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {/* 左栏：执行时间线 / 工作区 / 只读共享缓存 */}
        <div className="flex w-[47%] min-w-[420px] flex-col border-r border-line">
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
              工作区 (/workspace)
            </button>
            <button
              type="button"
              className={cx('tab', tab === 'share' && 'tab-active')}
              onClick={() => setTab('share')}
            >
              <FolderArchive className="h-3.5 w-3.5" />
              共享缓存 (/share 只读)
            </button>
            {tab === 'timeline' && (
              <span className="ml-auto text-[10px] text-ink-500">
                {chronological.length}/{timelineTotal} 事件
              </span>
            )}
          </div>

          {tab === 'timeline' && (
            <>
              <div className="flex items-center gap-1.5 border-b border-line bg-surface/40 px-2.5 py-1.5 text-[10px]">
                <span className="text-ink-500">来源筛选：</span>
                {(
                  [
                    ['all', '全部'],
                    ['agent', 'Agent docker exec'],
                    ['terminal', '手动终端'],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setSourceFilter(key)}
                    className={cx(
                      'rounded border px-2 py-0.5 transition',
                      sourceFilter === key
                        ? 'border-sky-400/50 bg-sky-500/20 text-sky-200'
                        : 'border-line bg-panel text-ink-500 hover:text-ink-900',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="min-h-0 flex-1 space-y-1.5 overflow-auto p-2">
                {chronological.length === 0 && (
                  <div className="card p-3 text-[11px] text-ink-500">
                    暂无匹配的容器执行事件。在右侧运行命令或启动 Agent 流水线后，所有 docker exec 与文件改动将实时显示在此。
                  </div>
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
            </>
          )}

          {tab === 'files' && (
            <div className="min-h-0 flex-1 p-2">
              <FileExplorer
                rootLabel={projectDetail?.workspace.task_dir || '/workspace'}
                disabled={!activeSessionId}
                hint="读写容器挂载的 /workspace（含 research / workspace / stages / artifacts / logs），Agent 同享此目录"
                onList={(relDir, pattern) => containerFindFiles(activeSessionId ?? '', pattern, relDir)}
                onView={(relPath) => containerViewFile(activeSessionId ?? '', relPath, 1, 20000)}
                onSave={(payload) => containerPatchFile(activeSessionId ?? '', payload)}
                onGrep={(pattern) => containerGrep(activeSessionId ?? '', pattern)}
                onSaved={(result) => {
                  toast.push(
                    `已保存 /workspace/${result.path}${result.commit_sha ? ` · commit ${result.commit_sha.slice(0, 10)}` : ''}`,
                    'success',
                  )
                  void refreshLive()
                }}
              />
            </div>
          )}

          {tab === 'share' && (
            <div className="flex min-h-0 flex-1 gap-2 p-2">
              <div className="flex w-60 shrink-0 flex-col gap-2">
                <div className="card p-2">
                  <div className="mb-1 flex items-center gap-1 text-[11px] font-medium text-ink-700">
                    <FolderArchive className="h-3.5 w-3.5 text-violet-400" />
                    <span>/share（只读检视）</span>
                  </div>
                  <div className="flex gap-1">
                    <input
                      className="input !py-1 font-mono text-[11px]"
                      value={shareDir}
                      onChange={(e) => setShareDir(e.target.value)}
                      placeholder="."
                      title="相对路径（如 huggingface 或 datasets）"
                    />
                    <input
                      className="input !w-16 !py-1 font-mono text-[11px]"
                      value={shareGlob}
                      onChange={(e) => setShareGlob(e.target.value)}
                      placeholder="*"
                      title="glob 模式"
                    />
                    <button
                      type="button"
                      className="btn !px-1.5 !py-1"
                      onClick={() => void loadShareFiles()}
                      disabled={shareLoading}
                      title="刷新共享缓存列表"
                    >
                      <RefreshCw className={cx('h-3 w-3', shareLoading && 'animate-spin')} />
                    </button>
                  </div>
                  <p className="mt-1 text-[10px] leading-snug text-ink-500">
                    宿主机共享目录在容器内以 <code className="font-mono text-violet-300">/share</code> (rw) 挂载供下载 HF 模型与数据集；此处界面仅提供安全只读检视。
                  </p>
                </div>

                <div className="card min-h-0 flex-1 overflow-auto p-1">
                  {shareLoading && <div className="p-2 text-[11px] text-ink-500">检索 /share 中…</div>}
                  {!shareLoading && shareEntries && shareEntries.entries.length === 0 && (
                    <div className="p-2 text-[11px] text-ink-500">
                      共享缓存目录暂无文件（容器内运行 huggingface / datasets 后自动写入）
                    </div>
                  )}
                  {shareEntries?.entries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => void openShareFile(entry.path)}
                      className={cx(
                        'flex w-full items-center gap-1 truncate rounded px-1.5 py-1 text-left font-mono text-[11px] transition',
                        shareSelected === entry.path
                          ? 'bg-violet-500/20 text-violet-200 ring-1 ring-violet-500/35'
                          : 'text-ink-700 hover:bg-surface',
                      )}
                      title={entry.path}
                    >
                      <span className="truncate">{entry.path}</span>
                      <span className="ml-auto shrink-0 text-[10px] text-ink-300">
                        {formatBytes(entry.size_bytes)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="card flex items-center gap-2 px-2.5 py-1.5">
                  <span className="truncate font-mono text-[11px] text-ink-700">
                    {shareSelected ? `/share/${shareSelected}` : '未选择文件'}
                  </span>
                  {shareView && (
                    <span className="ml-auto shrink-0 text-[10px] text-ink-500">
                      {shareView.total_lines} 行 · {formatBytes(shareView.size_bytes)} · 只读
                    </span>
                  )}
                </div>
                {shareError && (
                  <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1.5 text-[11px] text-rose-300">
                    {shareError}
                  </div>
                )}
                <div className="card min-h-0 flex-1 overflow-hidden">
                  <textarea
                    className="h-full w-full resize-none border-0 bg-console-bg p-3 font-mono text-[11px] leading-[1.6] text-ink-900 outline-none placeholder:text-ink-300"
                    readOnly
                    spellCheck={false}
                    value={shareView ? stripLineNumbers(shareView.content) : ''}
                    placeholder="从左侧选择 /share 中的模型配置或元数据文件进行只读预览"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 右栏：docker exec 控制台与实时终端 */}
        <div className="flex min-w-0 flex-1 flex-col gap-2 p-2">
          <div className="card space-y-1.5 px-2.5 py-2">
            <div className="flex items-center gap-1.5">
              <TerminalSquare className="h-3.5 w-3.5 text-sky-400" />
              <span className="text-[11px] font-medium text-ink-900">
                docker exec 容器内指令执行
              </span>
              <span className="text-[10px] text-ink-500">
                所有命令均严格封装于当前项目 1:1 容器内执行；若容器尚未启动将拒绝执行并提示先启动
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                className="input flex-1 font-mono text-[11px]"
                placeholder="例如 nvidia-smi && python workspace/train.py --epochs 1"
                value={execForm.cmd}
                disabled={!activeSessionId}
                onChange={(event) => setExecForm({ ...execForm, cmd: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void submitExec()
                }}
              />
              <input
                className="input !w-32 font-mono text-[11px]"
                value={execForm.cwd}
                disabled={!activeSessionId}
                onChange={(event) => setExecForm({ ...execForm, cwd: event.target.value })}
                title="容器内工作目录（/workspace 或 /share）"
              />
              <input
                className="input !w-20 font-mono text-[11px]"
                type="number"
                min={0}
                max={600000}
                step={500}
                value={execForm.waitMs}
                disabled={!activeSessionId}
                onChange={(event) =>
                  setExecForm({ ...execForm, waitMs: Number(event.target.value) || 0 })
                }
                title="wait_ms"
              />
              <button
                type="button"
                className="btn btn-primary !py-1"
                disabled={!activeSessionId || !execForm.cmd.trim() || busy !== null}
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
                className="input !w-80 !py-1 font-mono text-[10px]"
                value={activeTaskId ?? ''}
                onChange={(event) => setActiveTaskId(event.target.value || null)}
                disabled={tasks.length === 0}
              >
                <option value="">（选择历史 exec 任务查看终端流）</option>
                {tasks.map((task) => (
                  <option key={task.id} value={task.id}>
                    [{sourceLabel(task.source_role)}] {task.id.slice(0, 8)} · {task.status}
                    {task.exit_code !== null ? ` (${task.exit_code})` : ''} · {task.command.slice(0, 36)}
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
                  [{sourceLabel(activeTask.source_role)}] {activeTask.status} · {activeTask.cwd}
                </span>
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1">
            <TerminalLogViewer taskId={activeTaskId} command={activeTask?.command} />
          </div>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 时间线事件渲染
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
    const role = payloadString(payload, 'source_role') || task?.source_role || 'terminal'
    const fromAgent = isAgentSource(role)
    return (
      <button
        key={event.id}
        type="button"
        onClick={() => taskId && focusTask(taskId)}
        className="flex w-full items-start gap-2 rounded-md border border-line bg-panel px-2.5 py-1.5 text-left transition hover:border-sky-500/40"
      >
        {fromAgent ? (
          <Bot className="mt-0.5 h-3.5 w-3.5 shrink-0 text-violet-400" />
        ) : (
          <TerminalSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate font-mono text-[11px] text-ink-900">
            $ {payloadString(payload, 'command')}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-ink-500">
            <span
              className={cx(
                'chip !px-1 !py-0 font-mono text-[9px]',
                fromAgent
                  ? 'border-violet-500/40 bg-violet-500/15 text-violet-300'
                  : 'border-line bg-surface text-ink-700',
              )}
            >
              {sourceLabel(role)}
            </span>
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
        <span>docker exec 结束</span>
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

  const summary =
    payloadString(payload, 'image') ||
    payloadString(payload, 'container_name') ||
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
