import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, ShieldAlert } from 'lucide-react'

import {
  fetchGpuLeases,
  fetchHealth,
  fetchMe,
  listLlmProfiles,
  listProjects,
  listTemplates,
} from './api'
import { ApiError, errorText } from './api/client'
import type {
  ContainerTemplateView,
  GpuLeaseView,
  HealthResponse,
  LLMProfileView,
  ProjectView,
} from './api/types'
import AppHeader, { type ViewKey } from './components/AppHeader'
import { ToastStack, useToasts } from './components/Toast'
import ConfigCenterPage from './pages/ConfigCenterPage'
import ExperimentWorkbenchPage from './pages/ExperimentWorkbenchPage'
import PipelinePage from './pages/PipelinePage'
import ProjectsPage from './pages/ProjectsPage'

const STATUS_POLL_MS = 12000

export default function App() {
  const toasts = useToasts()
  const [ready, setReady] = useState(false)
  const [clientIp, setClientIp] = useState('')
  const [ipBlocked, setIpBlocked] = useState(false)
  const [ipBlockedDetail, setIpBlockedDetail] = useState('')

  const [projects, setProjects] = useState<ProjectView[]>([])
  const [projectId, setProjectId] = useState<string | null>(null)
  const [templates, setTemplates] = useState<ContainerTemplateView[]>([])
  const [profiles, setProfiles] = useState<LLMProfileView[]>([])

  const [view, setView] = useState<ViewKey>('projects')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [pipelineRunId, setPipelineRunId] = useState<string | null>(null)

  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [gpuLeases, setGpuLeases] = useState<GpuLeaseView | null>(null)

  const [configVersion, setConfigVersion] = useState(0)
  const [projectsVersion, setProjectsVersion] = useState(0)

  const bootstrap = useCallback(async () => {
    try {
      const me = await fetchMe()
      setClientIp(me.client_ip)
      setIpBlocked(false)
      setIpBlockedDetail('')
      setReady(true)
    } catch (error) {
      if (error instanceof ApiError && error.isIpBlocked) {
        setIpBlocked(true)
        setIpBlockedDetail(error.message)
      }
      setReady(true)
    }
  }, [])

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  useEffect(() => {
    if (!ready || ipBlocked) return
    let alive = true
    ;(async () => {
      try {
        const [projectPage, templateResponse, profileResponse] = await Promise.all([
          listProjects(),
          listTemplates(),
          listLlmProfiles(),
        ])
        if (!alive) return
        setProjects(projectPage.items)
        setTemplates(templateResponse.items)
        setProfiles(profileResponse.items)
        setProjectId((current) => {
          if (current && projectPage.items.some((item) => item.id === current)) return current
          return projectPage.items[0]?.id ?? null
        })
      } catch (error) {
        if (!alive) return
        if (error instanceof ApiError && error.isIpBlocked) {
          setIpBlocked(true)
          setIpBlockedDetail(error.message)
        } else {
          toasts.push(errorText(error), 'error')
        }
      }
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, ipBlocked, projectsVersion, configVersion])

  useEffect(() => {
    if (!ready || ipBlocked) return
    let alive = true
    const tick = async () => {
      try {
        const [healthResponse, leases] = await Promise.all([fetchHealth(), fetchGpuLeases()])
        if (!alive) return
        setHealth(healthResponse)
        setClientIp(healthResponse.client_ip)
        setGpuLeases(leases)
      } catch (error) {
        if (!alive) return
        if (error instanceof ApiError && error.isIpBlocked) {
          setIpBlocked(true)
          setIpBlockedDetail(error.message)
        }
      }
    }
    void tick()
    const timer = window.setInterval(() => void tick(), STATUS_POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [ready, ipBlocked, configVersion])

  const openSession = (id: string) => {
    setSessionId(id)
    setView('workbench')
  }

  const openPipeline = (runId: string) => {
    setPipelineRunId(runId)
    setView('pipelines')
  }

  /** 新建项目后「一键直达科研驾驶舱」：选中新项目、清掉旧会话/流水线、切到 Agent 流程视图 */
  const openProjectPipelines = (nextProjectId: string) => {
    setProjectId(nextProjectId)
    setSessionId(null)
    setPipelineRunId(null)
    setView('pipelines')
  }

  if (!ready) {
    return (
      <div className="flex h-full items-center justify-center bg-canvas text-xs text-ink-500">
        正在连接 Paper Factory 服务…
      </div>
    )
  }

  if (ipBlocked) {
    return (
      <div className="flex h-full items-center justify-center bg-canvas p-6">
        <div className="card w-full max-w-lg border-rose-500/40 p-6">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-rose-500/35 bg-rose-500/15 text-rose-300">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold text-ink-900">访问受限：来源 IP 不在白名单内</h1>
              <p className="mt-1 text-xs leading-relaxed text-ink-500">
                服务端已启用动态 IP 白名单过滤。{ipBlockedDetail || '当前客户端 IP 未被允许访问此控制台。'}
              </p>
              <div className="mt-3 rounded-md border border-line bg-console-bg p-3 font-mono text-[11px] text-ink-700">
                如需放行，请在部署机器编辑存储根目录下的{' '}
                <span className="text-sky-400">.meta/security.json</span> 添加您的 IP/CIDR 或将{' '}
                <span className="text-sky-400">"enabled": false</span>，保存后即刻热生效，无需重启服务。
              </div>
              <button
                type="button"
                className="btn btn-primary mt-4"
                onClick={() => void bootstrap()}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                重新检测访问权限
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const gpuBusy = (gpuLeases?.devices ?? []).filter((device) => device.busy).length
  const gpuTotal = gpuLeases?.device_count ?? 0

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas text-ink-900">
      <AppHeader
        clientIp={clientIp}
        projects={projects}
        projectId={projectId}
        view={view}
        health={health}
        gpuBusy={gpuBusy}
        gpuTotal={gpuTotal}
        onSelectProject={(next) => {
          setProjectId(next)
          setSessionId(null)
          setPipelineRunId(null)
        }}
        onSelectView={setView}
      />

      <main className="min-h-0 flex-1 overflow-hidden">
        {view === 'projects' && (
          <ProjectsPage
            projectId={projectId}
            projects={projects}
            templates={templates}
            profiles={profiles}
            gpuLeases={gpuLeases}
            onSelectProject={(next) => {
              setProjectId(next)
              setSessionId(null)
              setPipelineRunId(null)
            }}
            onProjectsChanged={() => setProjectsVersion((value) => value + 1)}
            onOpenSession={openSession}
            onOpenProjectPipelines={openProjectPipelines}
            onOpenPipeline={openPipeline}
            toast={toasts}
          />
        )}
        {view === 'workbench' && (
          <ExperimentWorkbenchPage
            projectId={projectId}
            sessionId={sessionId}
            templates={templates}
            onSessionChange={setSessionId}
            onProjectsChanged={() => setProjectsVersion((value) => value + 1)}
            onOpenPipeline={openPipeline}
            toast={toasts}
          />
        )}
        {view === 'pipelines' && (
          <PipelinePage
            projectId={projectId}
            initialRunId={pipelineRunId}
            templates={templates}
            profiles={profiles}
            onOpenSession={openSession}
            toast={toasts}
          />
        )}
        {view === 'config' && (
          <ConfigCenterPage
            toast={toasts}
            onConfigChanged={() => setConfigVersion((value) => value + 1)}
          />
        )}
      </main>

      <ToastStack toasts={toasts} />
    </div>
  )
}
