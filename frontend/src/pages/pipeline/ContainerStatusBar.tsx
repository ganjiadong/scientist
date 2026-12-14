/**
 * Agent 流程页顶部的「项目 1:1 容器常驻状态条」。
 *
 * 目的：在流水线页面就能启停/重建容器、看到 GPU 与工作区路径，不必频繁跳回独立实验工作台。
 * 当有角色配置为 `in_container` 执行、但容器未运行时给出高亮警告（严格失败语义的前置提醒）。
 */
import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, Box, Check, Copy, Loader2, Play, RotateCcw, ScanSearch, Square, ArrowUpRight } from 'lucide-react'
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
}

type ContainerTone = 'running' | 'stopped' | 'missing'

const TONE_STYLE: Record<ContainerTone, string> = {
  running: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
  stopped: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
  missing: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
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
}: ContainerStatusBarProps) {
  const [project, setProject] = useState<ProjectDetailResponse | null>(null)
  const [busy, setBusy] = useState<'start' | 'stop' | 'rebuild' | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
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
    <div
      className={cx(
        'card flex flex-wrap items-center gap-2 px-2.5 py-1.5',
        warnContainerRequired && 'border-amber-500/45 bg-amber-500/10',
      )}
    >
      <Box className={cx('h-3.5 w-3.5 shrink-0', tone === 'running' ? 'text-emerald-400' : 'text-ink-500')} />
      <span className="text-[11px] font-semibold text-ink-900">项目容器</span>
      <span className="truncate font-mono text-[10px] text-ink-500" title={project?.container_name ?? ''}>
        {project?.container_name || '（尚未创建）'}
      </span>
      <span className={cx('chip !py-0 text-[10px]', TONE_STYLE[tone])}>{TONE_LABEL[tone]}</span>
      <span
        className={cx(
          'chip !py-0 font-mono text-[10px]',
          gpuIds.length > 0
            ? 'border-sky-500/35 bg-sky-500/15 text-sky-300'
            : 'border-line bg-surface text-ink-500',
        )}
        title="容器分配的 GPU"
      >
        {gpuIds.length > 0 ? `GPU ${gpuIds.join(',')}` : 'CPU'}
      </span>
      {cliProbe && cliProbe.container_running && (
        <>
          <span className="flex flex-wrap items-center gap-1 font-mono text-[10px] text-ink-500">
          <span className="text-ink-700">容器内 CLI:</span>
          {cliProbe.items.map((item) => (
            <span
              key={item.kind}
              className={cx(
                'chip !py-0 text-[10px]',
                item.available
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-line bg-surface text-ink-500',
              )}
              title={item.message ?? `${item.kind}`}
            >
              {item.kind} {item.available ? '✓' : '✗'}
              {item.available && item.version ? ` ${item.version.slice(0, 24)}` : ''}
            </span>
          ))}
          </span>
          {missingCli.length > 0 && (
            <span className="flex flex-wrap items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-200">
              <span>容器内缺 {missingCli.join(' / ')}</span>
              <code className="font-mono text-amber-100">{installHint}</code>
              <button
                type="button"
                className="btn btn-ghost !px-1 !py-0 !text-[10px]"
                onClick={() => void copyInstallHint()}
                title="复制宿主机一键准备命令（在所有项目间共享同一份 CLI 工具链）"
              >
                {copiedHint ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                {copiedHint ? '已复制' : '复制'}
              </button>
              <span className="text-amber-300/80">（跑完重建/重启容器即可全项目共享）</span>
            </span>
          )}
        </>
      )}
      {workspacePath && (
        <span
          className="hidden max-w-[22rem] truncate font-mono text-[10px] text-ink-500 lg:inline"
          title={`/workspace ← ${workspacePath}`}
        >
          /workspace ← {workspacePath}
        </span>
      )}
      {warnContainerRequired && (
        <span className="inline-flex items-center gap-1 rounded border border-amber-500/45 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-200">
          <AlertTriangle className="h-2.5 w-2.5" />
          当前有角色配置为容器内执行，请先启动容器
        </span>
      )}
      {loadError && (
        <span className="truncate text-[10px] text-rose-300" title={loadError}>
          容器状态读取失败
        </span>
      )}

      <div className="ml-auto flex items-center gap-1.5">
        <button
          type="button"
          className="btn btn-ghost !py-0.5 text-[10px]"
          disabled={probing || tone !== 'running'}
          onClick={() => void runCliProbe()}
          title="探测容器内可用的 CLI（codex / claude / dsh / antigravity / 自定义）；工具链来自宿主机 .tooling 只读挂载 /opt/pf-tools"
        >
          {probing ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <ScanSearch className="h-3 w-3" />
          )}
          探测容器 CLI
        </button>
        <button
          type="button"
          className="btn !py-0.5 text-[10px]"
          disabled={busy !== null || tone === 'running'}
          onClick={() => void runAction('start')}
          title="启动本项目 1:1 容器（已停止/未创建时可用）"
        >
          {busy === 'start' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />}
          启动
        </button>
        <button
          type="button"
          className="btn !py-0.5 text-[10px]"
          disabled={busy !== null || tone !== 'running'}
          onClick={() => void runAction('stop')}
          title="停止容器（工作区保留）"
        >
          {busy === 'stop' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
          停止
        </button>
        <button
          type="button"
          className="btn !py-0.5 text-[10px]"
          disabled={busy !== null}
          onClick={() => void runAction('rebuild')}
          title="按项目容器配置重建（模板 / GPU / 环境变更后使用）"
        >
          {busy === 'rebuild' ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <RotateCcw className="h-3 w-3" />
          )}
          重建
        </button>
        <button
          type="button"
          className="chip border-sky-500/35 bg-sky-500/15 font-mono text-[10px] text-sky-300 hover:bg-sky-500/25"
          disabled={!sessionId}
          onClick={() => sessionId && onOpenSession(sessionId)}
          title="打开独立实验工作台（终端 / 文件 / 任务日志）"
        >
          <ArrowUpRight className="h-3 w-3" />
          打开独立工作台
        </button>
      </div>
    </div>
  )
}
