import { useCallback, useEffect, useState } from 'react'
import { ShieldAlert } from 'lucide-react'

import {
  fetchGpuLeases,
  fetchHealth,
  fetchMe,
  listLlmProfiles,
  listProjects,
  listTemplates,
  logout as logoutApi,
} from './api'
import { ApiError, errorText, onUnauthorized } from './api/client'
import type { ContainerTemplateView, HealthResponse, LLMProfileView, ProjectView } from './api/types'
import AppHeader, { type ViewKey } from './components/AppHeader'
import { ToastStack, useToasts } from './components/Toast'
import ConfigCenterPage from './pages/ConfigCenterPage'
import ExperimentWorkbenchPage from './pages/ExperimentWorkbenchPage'
import LoginPage from './pages/LoginPage'
import ProjectsPage from './pages/ProjectsPage'
import PipelinePage from './pages/PipelinePage'
import ResearchWorkspacePage from './pages/ResearchWorkspacePage'

type AuthState = 'checking' | 'anon' | 'ready'

const STATUS_POLL_MS = 15000

export default function App() {
  const toasts = useToasts()
  const [authState, setAuthState] = useState<AuthState>('checking')
  const [subject, setSubject] = useState('')
  const [ipBlocked, setIpBlocked] = useState(false)

  const [projects, setProjects] = useState<ProjectView[]>([])
  const [projectId, setProjectId] = useState<string | null>(null)
  const [templates, setTemplates] = useState<ContainerTemplateView[]>([])
  const [profiles, setProfiles] = useState<LLMProfileView[]>([])

  const [view, setView] = useState<ViewKey>('projects')
  const [sessionId, setSessionId] = useState<string | null>(null)

  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [gpuBusy, setGpuBusy] = useState(0)

  const [configVersion, setConfigVersion] = useState(0)
  const [projectsVersion, setProjectsVersion] = useState(0)

  // ------------------------------------------------------------- 会话引导
  const bootstrap = useCallback(async () => {
    try {
      const me = await fetchMe()
      setSubject(me.subject)
      setAuthState('ready')
      setIpBlocked(false)
    } catch (error) {
      if (error instanceof ApiError && error.isIpBlocked) setIpBlocked(true)
      setAuthState('anon')
    }
  }, [])

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  // 任何请求返回 401 → 立刻回到登录页（不弹窗、不保留旧数据）
  useEffect(
    () =>
      onUnauthorized(() => {
        setAuthState('anon')
        setProjects([])
        setTemplates([])
        setProfiles([])
        setSessionId(null)
      }),
    [],
  )

  // ------------------------------------------------------------- 数据加载
  useEffect(() => {
    if (authState !== 'ready') return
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
        if (error instanceof ApiError && error.isIpBlocked) setIpBlocked(true)
        toasts.push(errorText(error), 'error')
      }
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authState, projectsVersion, configVersion])

  // 顶部系统状态（WAL + GPU 占卡）
  useEffect(() => {
    if (authState !== 'ready') return
    let alive = true
    const tick = async () => {
      try {
        const [healthResponse, leases] = await Promise.all([fetchHealth(), fetchGpuLeases()])
        if (!alive) return
        setHealth(healthResponse)
        const owned = Object.values(leases.leases ?? {}).flat()
        setGpuBusy(owned.length)
      } catch {
        /* 状态栏失败不打扰用户 */
      }
    }
    void tick()
    const timer = window.setInterval(() => void tick(), STATUS_POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [authState])

  const handleLogout = async () => {
    try {
      await logoutApi()
    } catch {
      /* 即便登出接口失败也要清空本地态 */
    }
    setAuthState('anon')
    setProjects([])
    setTemplates([])
    setProfiles([])
    setSessionId(null)
    setView('projects')
  }

  const openSession = (id: string) => {
    setSessionId(id)
    setView('workbench')
  }

  if (authState === 'checking') {
    return (
      <div className="flex h-full items-center justify-center bg-canvas text-xs text-ink-500">
        正在校验会话…
      </div>
    )
  }

  if (authState === 'anon') {
    return <LoginPage ipBlocked={ipBlocked} onSuccess={() => void bootstrap()} />
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <AppHeader
        subject={subject}
        projects={projects}
        projectId={projectId}
        view={view}
        health={health}
        gpuBusy={gpuBusy}
        onSelectProject={(next) => {
          setProjectId(next)
          setSessionId(null)
        }}
        onSelectView={setView}
        onLogout={() => void handleLogout()}
      />

      {ipBlocked && (
        <div className="flex items-center gap-2 border-b border-rose-200 bg-rose-50 px-3 py-1.5 text-[11px] text-rose-800">
          <ShieldAlert className="h-3.5 w-3.5" />
          来源 IP 不在服务器白名单内，请求被 403 拒绝；请检查 configs/server.yaml 的
          security.allowed_cidrs。
        </div>
      )}

      <main className="min-h-0 flex-1 overflow-hidden">
        {view === 'projects' && (
          <ProjectsPage
            projectId={projectId}
            projects={projects}
            templates={templates}
            profiles={profiles}
            onProjectsChanged={() => setProjectsVersion((value) => value + 1)}
            onOpenSession={openSession}
            toast={toasts}
          />
        )}
        {view === 'research' && <ResearchWorkspacePage projectId={projectId} toast={toasts} />}
        {view === 'workbench' && (
          <ExperimentWorkbenchPage
            projectId={projectId}
            sessionId={sessionId}
            templates={templates}
            onSessionChange={setSessionId}
            toast={toasts}
          />
        )}
        {view === 'pipelines' && (
          <PipelinePage projectId={projectId} toast={toasts} profiles={profiles} />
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
