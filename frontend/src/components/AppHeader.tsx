import {
  Cpu,
  FlaskConical,
  FolderTree,
  Microscope,
  Settings2,
  Shield,
  ShieldOff,
  Workflow,
} from 'lucide-react'

import type { HealthResponse, ProjectView } from '../api/types'
import { cx } from '../lib/format'

export type ViewKey = 'projects' | 'research' | 'workbench' | 'pipelines' | 'config'

const VIEWS: Array<{ key: ViewKey; label: string; icon: typeof FolderTree }> = [
  { key: 'projects', label: '项目与研究树', icon: FolderTree },
  { key: 'research', label: '调研工作区', icon: Microscope },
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

  return (
    <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-panel px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded bg-sky-500 font-mono text-[11px] font-bold text-slate-950">
          S2
        </span>
        <span className="text-sm font-semibold tracking-tight text-ink-900">ScientistTwo</span>
        <span className="hidden text-[11px] text-ink-500 xl:inline">自动化科研控制台</span>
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
          className="flex items-center gap-1.5 rounded border border-line bg-surface px-2 py-1 font-mono text-ink-700 tabular-nums"
          title="活跃 GPU 占卡数 / 总 GPU 数"
        >
          <Cpu className="h-3 w-3 text-sky-400" />
          GPU {gpuBusy}/{gpuTotal}
        </span>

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
