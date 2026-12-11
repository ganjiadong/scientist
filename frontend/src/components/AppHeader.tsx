import { useState } from 'react'
import {
  Cpu,
  FlaskConical,
  FolderTree,
  Settings2,
  Shield,
  ShieldOff,
  Workflow,
} from 'lucide-react'

import type { HealthResponse, ProjectView } from '../api/types'
import logoUrl from '../assets/images/paper_factory_logo.jpg'
import { cx } from '../lib/format'

export type ViewKey = 'projects' | 'workbench' | 'pipelines' | 'config'

const VIEWS: Array<{ key: ViewKey; label: string; icon: typeof FolderTree }> = [
  { key: 'projects', label: '项目与容器', icon: FolderTree },
  { key: 'workbench', label: '实验工作台', icon: FlaskConical },
  { key: 'pipelines', label: 'Agent 流程', icon: Workflow },
  { key: 'config', label: '配置中心', icon: Settings2 },
]

export interface AppHeaderProps {
  clientIp: string
  projects: ProjectView[]
  projectId: string | null
  view: ViewKey
  health: HealthResponse | null
  gpuBusy: number
  gpuTotal: number
  onSelectProject: (projectId: string) => void
  onSelectView: (view: ViewKey) => void
}

export function AppHeader({
  clientIp,
  projects,
  projectId,
  view,
  health,
  gpuBusy,
  gpuTotal,
  onSelectProject,
  onSelectView,
}: AppHeaderProps) {
  const ipEnabled = Boolean(health?.ip_whitelist_enabled)
  const [logoError, setLogoError] = useState(false)

  return (
    <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-panel px-3 py-2">
      <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
        {!logoError ? (
          <img
            src={logoUrl}
            alt="Paper Factory Logo"
            referrerPolicy="no-referrer"
            onError={() => setLogoError(true)}
            className="h-7 w-7 shrink-0 rounded-md border border-line object-cover"
          />
        ) : (
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-sky-400/40 bg-sky-500/15 font-mono text-[11px] font-bold text-sky-300">
            PF
          </span>
        )}
        <span className="text-sm font-semibold tracking-tight text-ink-900">Paper Factory</span>
        <span className="hidden text-[11px] text-ink-500 xl:inline">科研实验工厂</span>
      </div>

      <div className="ml-1 flex items-center gap-1.5">
        <span className="text-[11px] text-ink-500">项目</span>
        <select
          className="input !w-48 !py-1"
          value={projectId ?? ''}
          onChange={(event) => onSelectProject(event.target.value)}
        >
          {projects.length === 0 && <option value="">（暂无项目）</option>}
          {projects.map((project) => (
            <option key={project.id} value={project.id}>
              {project.name}
            </option>
          ))}
        </select>
      </div>

      <nav className="flex items-center gap-0.5 rounded-lg border border-line bg-canvas p-0.5">
        {VIEWS.map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onSelectView(item.key)}
              className={cx('tab', view === item.key && 'tab-active')}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          )
        })}
      </nav>

      <div className="ml-auto flex items-center gap-2 text-[11px]">
        <button
          type="button"
          onClick={() => onSelectView('config')}
          className={cx(
            'flex items-center gap-1.5 rounded border px-2 py-1 font-mono transition hover:opacity-90',
            ipEnabled
              ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
              : 'border-line bg-surface text-ink-500',
          )}
          title="点击前往配置中心管理动态 IP 白名单"
        >
          {ipEnabled ? <Shield className="h-3 w-3" /> : <ShieldOff className="h-3 w-3" />}
          <span>IP 白名单 {ipEnabled ? `ON (${health?.allowed_cidrs_count ?? 0})` : 'OFF'}</span>
        </button>

        <span
          className={cx(
            'flex items-center gap-1.5 rounded border px-2 py-1 font-mono tabular-nums',
            health && (!health.docker_available || !health.nvidia_available)
              ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
              : 'border-line bg-surface text-ink-700',
          )}
          title={
            health
              ? `Docker: ${health.docker_available ? `v${health.docker_version}` : `不可用 (${health.docker_error ?? '未知'})`} | NVIDIA: ${health.nvidia_available ? `${gpuTotal} 卡就绪` : '未检测到驱动'} | 活跃/占用 GPU ${gpuBusy}/${gpuTotal}`
              : '活跃/占用 GPU 数 / 总 GPU 数'
          }
        >
          <Cpu
            className={cx(
              'h-3 w-3',
              health && (!health.docker_available || !health.nvidia_available)
                ? 'text-amber-400'
                : 'text-sky-400',
            )}
          />
          {health && !health.nvidia_available && gpuTotal === 0
            ? 'GPU 不可用'
            : `GPU ${gpuBusy}/${gpuTotal}`}
        </span>

        {health && !health.docker_available && (
          <span
            className="hidden rounded border border-rose-500/40 bg-rose-500/15 px-2 py-1 font-mono text-[10px] text-rose-300 md:inline"
            title={health.docker_error ?? 'Docker Engine 不可用'}
          >
            Docker 离线
          </span>
        )}

        {clientIp && (
          <span
            className="hidden font-mono text-[11px] text-ink-500 lg:inline"
            title="当前访问来源 IP"
          >
            {clientIp}
          </span>
        )}
      </div>
    </header>
  )
}

export default AppHeader
