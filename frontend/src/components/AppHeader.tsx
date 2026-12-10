import {
  Cpu,
  FlaskConical,
  FolderTree,
  LogOut,
  Microscope,
  Settings2,
  ShieldAlert,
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
  subject: string
  projects: ProjectView[]
  projectId: string | null
  view: ViewKey
  health: HealthResponse | null
  gpuBusy: number
  onSelectProject: (projectId: string) => void
  onSelectView: (view: ViewKey) => void
  onLogout: () => void
}

export function AppHeader({
  subject,
  projects,
  projectId,
  view,
  health,
  gpuBusy,
  onSelectProject,
  onSelectView,
  onLogout,
}: AppHeaderProps) {
  const walOk = Boolean(health?.sqlite_wal_enabled)

  return (
    <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-white px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded bg-ink-900 text-[11px] font-bold text-white">
          S2
        </span>
        <span className="text-sm font-semibold tracking-tight text-ink-900">ScientistTwo</span>
        <span className="hidden text-[11px] text-ink-500 md:inline">科研自动实验控制台</span>
      </div>

      <div className="ml-2 flex items-center gap-1.5">
        <span className="text-[11px] text-ink-500">当前项目</span>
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

      <nav className="flex items-center gap-0.5 rounded-lg bg-canvas p-0.5">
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
        <span
          className={cx(
            'chip',
            walOk
              ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
              : 'border-amber-200 bg-amber-50 text-amber-700',
          )}
          title={`journal_mode=${health?.journal_mode ?? 'n/a'}`}
        >
          {walOk ? <Cpu className="h-3 w-3" /> : <ShieldAlert className="h-3 w-3" />}
          WAL {walOk ? '正常' : health ? '降级' : '未知'}
        </span>
        <span className="chip border-line bg-canvas text-ink-700" title="活跃 GPU 占卡数">
          <Cpu className="h-3 w-3" />
          GPU 占卡 {gpuBusy}
        </span>
        <span className="hidden text-ink-500 lg:inline">{subject}</span>
        <button type="button" className="btn !py-1" onClick={onLogout}>
          <LogOut className="h-3 w-3" />
          退出登录
        </button>
      </div>
    </header>
  )
}

export default AppHeader
