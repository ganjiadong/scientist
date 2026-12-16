/**
 * 「项目 1:1 容器」状态胶囊 + 轻量 Popover。
 *
 * 旧版是占满一整行的控制条；重构后只保留一个胶囊（状态点 + GPU 卡数），
 * 点击后弹出启动/停止/重建/探测 CLI/打开工作台等操作，把主屏空间让给
 * 「当前阶段 Agent」等核心页签。
 */
import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  Box,
  Check,
  ChevronDown,
  Copy,
  Loader2,
  Play,
  RotateCcw,
  ScanSearch,
  Square,
} from 'lucide-react'

import { copyToClipboard } from '../../lib/clipboard'
import {
  getProject,
  probeProjectContainerRunners,
  rebuildProjectContainer,
  startProjectContainer,
  stopProjectContainer,
} from '../../api'
import { errorText } from '../../api/client'
import type { ProjectDetailResponse, ProjectRunnerProbeResponse } from '../../api/types'
import type { ToastApi } from '../../components/Toast'
import { cx } from '../../lib/format'

export interface ContainerStatusBarProps {
  projectId: string | null
  toast: ToastApi
  /** 流水线关联会话 id（容器尚未创建时用于「打开独立工作台」兜底） */
  linkedSessionId?: string | null
  onOpenSession: (sessionId: string) => void
  /** 是否有角色配置为 `in_container` 执行（true 且容器未运行 → 黄色警告） */
  containerRequired?: boolean
  /** 父组件触发的刷新令牌（例如流水线切换 / 容器动作之后） */
  refreshToken?: string | number | null
  /** 容器启动/停止/重建成功后回调（父组件据此立即刷新流水线详情与终端状态） */
  onContainerChanged?: () => void
}

type ContainerTone = 'running' | 'stopped' | 'missing'

const TONE_STYLE: Record<ContainerTone, string> = {
  running: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
  stopped: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
  missing: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
}

const TONE_DOT: Record<ContainerTone, string> = {
  running: 'bg-emerald-400',
  stopped: 'bg-amber-400',
  missing: 'bg-rose-400',
}

const TONE_LABEL: Record<ContainerTone, string> = {
  running: '运行中',
  stopped: '已停止',
  missing: '未创建',
}

/** 后端 `container_status` 归一成三种用户可理解的语义 */
export function normalizeContainerTone(status: string | null | undefined): ContainerTone {
  const value = String(status ?? '').toLowerCase()
  if (value === 'running' || value === 'up' || value === 'started') return 'running'
  if (!value || value === 'missing' || value === 'none' || value === 'not_found') return 'missing'
  return 'stopped'
}

export default function ContainerStatusBar({
  projectId,
  toast,
  linkedSessionId,
  onOpenSession,
  containerRequired = false,
  refreshToken,
  onContainerChanged,
}: ContainerStatusBarProps) {
  const [project, setProject] = useState<ProjectDetailResponse | null>(null)
  const [busy, setBusy] = useState<'start' | 'stop' | 'rebuild' | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  /** 容器内 CLI 探测结果（用户点「探测容器 CLI」才有；切换项目/重启容器时清空） */
  const [cliProbe, setCliProbe] = useState<ProjectRunnerProbeResponse | null>(null)
  const [probing, setProbing] = useState(false)
  /** 「复制安装命令」的短暂成功态 */
  const [copiedHint, setCopiedHint] = useState(false)

  const load = useCallback(async () => {
    if (!projectId) {
      setProject(null)
      return
    }
    try {
      setProject(await getProject(projectId))
      setLoadError(null)
    } catch (error) {
      setProject(null)
      setLoadError(errorText(error))
    }
  }, [projectId])

  useEffect(() => {
    void load()
  }, [load, refreshToken])

  const runAction = async (action: 'start' | 'stop' | 'rebuild') => {
    if (!projectId) return
    setBusy(action)
    try {
      const result =
        action === 'start'
          ? await startProjectContainer(projectId)
          : action === 'stop'
            ? await stopProjectContainer(projectId)
            : await rebuildProjectContainer(projectId)
      if (result.error) toast.push(`${result.detail}：${result.error}`, 'error')
      else toast.push(result.detail, 'success')
      await load()
      if (!result.error) onContainerChanged?.()
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setBusy(null)
      // 容器启停/重建后旧的探测结果不再代表现状
      setCliProbe(null)
    }
  }

  const runCliProbe = async () => {
    if (!projectId) return
    setProbing(true)
    try {
      const result = await probeProjectContainerRunners(projectId)
      setCliProbe(result)
      if (!result.container_running) {
        toast.push(result.detail || '容器未运行，无法探测容器内 CLI', 'info')
        return
      }
      const ready = result.items.filter((item) => item.available).map((item) => item.kind)
      toast.push(
        ready.length > 0
          ? `容器内已就绪 ${ready.length} 个 CLI：${ready.join(' · ')}`
          : '容器内没有发现可用的外部 CLI：先在宿主机运行 ./scripts/setup-tooling.sh，再重建/重启项目容器',
        ready.length > 0 ? 'success' : 'info',
      )
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setProbing(false)
    }
  }

  // 切换项目时丢弃上一个项目的探测结果（避免显示别人的 CLI 清单）
  useEffect(() => {
    setCliProbe(null)
  }, [projectId])

  // Popover 打开时支持 Esc 关闭
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])

  if (!projectId) return null

  const tone = normalizeContainerTone(project?.container_status)
  const sessionId = project?.container_session_id ?? linkedSessionId ?? null
  const gpuIds = project?.container_spec?.gpu_ids ?? []
  const workspacePath = project?.task_dir_path ?? project?.root_path ?? ''
  const warnContainerRequired = containerRequired && tone !== 'running'

  /** 容器内缺失的外部 CLI（有缺失 → 给出宿主机一键准备命令） */
  const missingCli = (cliProbe?.items ?? [])
    .filter((item) => !item.available)
    .map((item) => item.kind)
  // 宿主机统一工具链：所有项目容器只读共享 /opt/pf-tools，不再逐容器 npm install
  const installHint = './scripts/setup-tooling.sh'

  const copyInstallHint = async () => {
    const ok = await copyToClipboard(installHint)
    toast.push(
      ok
        ? '宿主机工具链准备命令已复制（在仓库根目录执行，然后重建/重启项目容器）'
        : '复制失败：请手动选中复制',
      ok ? 'success' : 'error',
    )
    if (!ok) return
    setCopiedHint(true)
    window.setTimeout(() => setCopiedHint(false), 1500)
  }

  return (
    <div className="relative">
      {/* 胶囊：绿点运行中 / 黄点已停止 + GPU 卡数；点击展开操作面板 */}
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className={cx(
          'inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm font-medium transition',
          TONE_STYLE[tone],
          open && 'ring-2 ring-sky-500/25',
        )}
        title="项目 1:1 容器：点击查看状态并执行启动/停止/重建/探测 CLI"
      >
        <span className={cx('h-2 w-2 rounded-full', TONE_DOT[tone])} />
        <Box className="h-3.5 w-3.5" />
        容器 {TONE_LABEL[tone]}
        <span className="font-mono text-xs opacity-80">
          GPU {gpuIds.length > 0 ? gpuIds.length : 0}
        </span>
        {warnContainerRequired && <AlertTriangle className="h-3.5 w-3.5 text-amber-300" />}
        <ChevronDown className={cx('h-3.5 w-3.5 transition', open && 'rotate-180')} />
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-20" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-full z-30 mt-2 w-[24rem] rounded-lg border border-line bg-panel p-3 text-sm shadow-card">
            <div className="flex items-center gap-2">
              <span className={cx('chip', TONE_STYLE[tone])}>
                <span className={cx('h-1.5 w-1.5 rounded-full', TONE_DOT[tone])} />
                {TONE_LABEL[tone]}
              </span>
              <span
                className="min-w-0 flex-1 truncate font-mono text-xs text-ink-500"
                title={project?.container_name ?? ''}
              >
                {project?.container_name || '（尚未创建容器）'}
              </span>
            </div>

            <div className="mt-2 space-y-1 text-xs text-ink-500">
              <div className="flex items-center justify-between gap-2">
                <span>GPU</span>
                <span className="font-mono text-ink-700">
                  {gpuIds.length > 0 ? gpuIds.join(',') : 'CPU'}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span>镜像</span>
                <span className="truncate font-mono text-ink-700" title={project?.container_spec?.image ?? ''}>
                  {project?.container_spec?.image ?? '—'}
                </span>
              </div>
              {workspacePath && (
                <div className="flex items-center justify-between gap-2">
                  <span>/workspace</span>
                  <span className="truncate font-mono text-ink-700" title={workspacePath}>
                    {workspacePath}
                  </span>
                </div>
              )}
            </div>

            {warnContainerRequired && (
              <div className="mt-2 flex items-start gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                当前有角色配置为容器内执行，请先启动容器。
              </div>
            )}
            {loadError && (
              <div className="mt-2 truncate text-xs text-rose-300" title={loadError}>
                容器状态读取失败：{loadError}
              </div>
            )}

            {cliProbe && cliProbe.container_running && (
              <div className="mt-2 rounded border border-line bg-surface/40 p-2">
                <div className="mb-1 text-xs font-medium text-ink-700">容器内 CLI</div>
                <div className="flex flex-wrap gap-1">
                  {cliProbe.items.map((item) => (
                    <span
                      key={item.kind}
                      className={cx(
                        'chip font-mono',
                        item.available
                          ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                          : 'border-line bg-surface text-ink-500',
                      )}
                      title={item.message ?? item.kind}
                    >
                      {item.kind} {item.available ? '✓' : '✗'}
                      {item.available && item.version ? ` ${item.version.slice(0, 18)}` : ''}
                    </span>
                  ))}
                </div>
                {missingCli.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-amber-200">
                    <span>缺少 {missingCli.join(' / ')}</span>
                    <code className="font-mono text-amber-100">{installHint}</code>
                    <button
                      type="button"
                      className="btn btn-ghost !px-1.5 !py-0.5 !text-xs"
                      onClick={() => void copyInstallHint()}
                      title="复制宿主机一键准备命令（所有项目共享同一份 CLI 工具链）"
                    >
                      {copiedHint ? (
                        <Check className="h-3 w-3 text-emerald-400" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {copiedHint ? '已复制' : '复制'}
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="btn !py-1.5"
                disabled={busy !== null || tone === 'running'}
                onClick={() => void runAction('start')}
                title="启动本项目 1:1 容器（已停止/未创建时可用）"
              >
                {busy === 'start' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Play className="h-3.5 w-3.5" />
                )}
                启动
              </button>
              <button
                type="button"
                className="btn !py-1.5"
                disabled={busy !== null || tone !== 'running'}
                onClick={() => void runAction('stop')}
                title="停止容器（工作区保留）"
              >
                {busy === 'stop' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Square className="h-3.5 w-3.5" />
                )}
                停止
              </button>
              <button
                type="button"
                className="btn !py-1.5"
                disabled={busy !== null}
                onClick={() => void runAction('rebuild')}
                title="按项目容器配置重建（模板 / GPU / 环境变更后使用）"
              >
                {busy === 'rebuild' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
                重建
              </button>
              <button
                type="button"
                className="btn btn-ghost !py-1.5"
                disabled={probing || tone !== 'running'}
                onClick={() => void runCliProbe()}
                title="探测容器内可用的 CLI；工具链来自宿主机 .tooling 只读挂载 /opt/pf-tools"
              >
                {probing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ScanSearch className="h-3.5 w-3.5" />
                )}
                探测 CLI
              </button>
            </div>

            <button
              type="button"
              className="btn mt-2 w-full justify-center !py-1.5"
              disabled={!sessionId}
              onClick={() => {
                setOpen(false)
                if (sessionId) onOpenSession(sessionId)
              }}
              title="打开独立实验工作台（终端 / 文件 / 任务日志）"
            >
              <ArrowUpRight className="h-3.5 w-3.5" />
              打开独立工作台
            </button>
          </div>
        </>
      )}
    </div>
  )
}
