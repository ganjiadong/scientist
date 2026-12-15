/**
 * Phase 7–8 · CLI 运行时只读状态卡片（`GET /api/v1/system/cli-runtime`）
 *
 * 四块紧凑信息（前三块并排，第四块是默认收起的抽屉）：
 * 1. **统一 LLM 网关**：在线 / 端口 / 活跃租约数 / 累计 token / 429 计数 / MCP 5 个工具调用次数；
 * 2. **宿主机 `.tooling`**：`claude`（默认必需）/ `codex` / `dsh` / `node` 就绪徽标（容器内 `/opt/pf-tools` 的挂载源）；
 * 3. **审批档位**：明确标出「自动放行」还是「人工挂起审批」（含超时时长）；
 * 4. **最近网关 / MCP 调用**（Phase 8，默认收起）：按最新在前列出状态码 / 耗时 / 会话。
 *
 * 头部三个动作：**自动刷新 5s**（默认关闭，卸载即清理定时器）、**复制诊断 JSON**
 * （`GET /api/v1/system/cli-diagnostics`，严格脱敏）、手动刷新。
 *
 * 纯只读：所有数字都来自网关 / 宿主的聚合计数，接口**不会**返回任何 `pf_gw_*`
 * 令牌、上游 api_key 或会话消息正文（见 `gateway.getStats()` / `buildCliDiagnostics()` 注释）。
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleSlash,
  ClipboardCopy,
  Loader2,
  RefreshCw,
  ShieldQuestion,
  TerminalSquare,
  Timer,
} from 'lucide-react'

import { fetchCliDiagnostics, fetchSystemCliRuntime } from '../api'
import { errorText } from '../api/client'
import type {
  SystemCliRuntimeView,
  SystemGatewayRecentEvent,
  SystemGatewayStatsView,
  SystemRuntimePolicyView,
  SystemToolingView,
} from '../api/types'
import { copyToClipboard } from '../lib/clipboard'
import { cx, formatTime } from '../lib/format'

export interface CliRuntimeStatusCardProps {
  className?: string
}

function humanTokens(value: number | undefined): string {
  const safe = Math.max(0, Math.round(Number(value) || 0))
  if (safe < 1000) return String(safe)
  if (safe < 1_000_000) return `${(safe / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return `${(safe / 1_000_000).toFixed(2).replace(/\.00$/, '')}M`
}

function humanUptime(ms: number | undefined): string {
  const seconds = Math.max(0, Math.round((Number(ms) || 0) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
}

function humanDuration(ms: number | undefined): string {
  const seconds = Math.max(0, Math.round((Number(ms) || 0) / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.round(seconds / 60)
  return minutes < 60 ? `${minutes} 分钟` : `${(minutes / 60).toFixed(1)} 小时`
}

function Badge({ ok, text }: { ok: boolean; text: string }) {
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1 rounded border px-1 font-mono text-[10px]',
        ok
          ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
          : 'border-ink-300/40 bg-surface text-ink-500',
      )}
    >
      {ok ? <CircleCheck className="h-3 w-3" /> : <CircleSlash className="h-3 w-3" />}
      {text}
    </span>
  )
}

function SectionTitle({ icon, text, extra }: { icon: ReactNode; text: string; extra?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {icon}
      <span className="text-xs font-semibold text-ink-900">{text}</span>
      {extra}
    </div>
  )
}

function GatewayBlock({ gateway }: { gateway: SystemGatewayStatsView }) {
  const llm = gateway.llm
  const mcp = gateway.mcp
  const byTool = mcp?.by_tool ?? {}
  return (
    <div className="space-y-1 rounded-md border border-line bg-surface/40 px-2 py-1.5">
      <SectionTitle
        icon={<Activity className="h-3.5 w-3.5 text-sky-400" />}
        text="统一 LLM 网关"
        extra={
          <span className="ml-auto">
            <Badge ok={gateway.running} text={gateway.running ? '在线' : '未启动'} />
          </span>
        }
      />
      {gateway.running ? (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-ink-500">
            <span>
              {gateway.host}:{gateway.port}
            </span>
            <span>· 活跃租约 {gateway.active_tokens ?? 0}</span>
            <span>· uptime {humanUptime(gateway.uptime_ms)}</span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-ink-700">
            <span>
              LLM 请求 {llm?.total_requests ?? 0}（成功 {llm?.success_requests ?? 0} / 失败{' '}
              {llm?.error_requests ?? 0}）
            </span>
            <span className={cx((llm?.rate_limited_429 ?? 0) > 0 ? 'text-amber-300' : 'text-ink-500')}>
              429 × {llm?.rate_limited_429 ?? 0}
            </span>
            <span className="text-ink-500">
              token ↑{humanTokens(llm?.total_input_tokens)} ↓{humanTokens(llm?.total_output_tokens)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <span className="font-mono text-[10px] text-ink-500">MCP {mcp?.total_calls ?? 0} 次</span>
            {mcp?.error_calls ? (
              <span className="font-mono text-[10px] text-rose-300">错误 {mcp.error_calls}</span>
            ) : null}
            {['pf_submit_result', 'pf_get_stage_context', 'pf_share_pull', 'pf_report_blocked', 'pf_request_approval'].map(
              (tool) => (
                <span
                  key={tool}
                  className="chip !px-1 !py-0 border-line bg-canvas font-mono text-[10px] text-ink-500"
                  title={tool}
                >
                  {tool.replace(/^pf_/, '')} {byTool[tool] ?? 0}
                </span>
              ),
            )}
          </div>
        </>
      ) : (
        <div className="font-mono text-[10px] text-ink-500">
          网关未启动：CLI 会回落到直连端点（容器里拿不到 `pf_gw_` 临时令牌）
        </div>
      )}
    </div>
  )
}

function ToolingBlock({ tooling }: { tooling: SystemToolingView }) {
  return (
    <div className="space-y-1 rounded-md border border-line bg-surface/40 px-2 py-1.5">
      <SectionTitle
        icon={<TerminalSquare className="h-3.5 w-3.5 text-emerald-400" />}
        text="宿主机 .tooling 工具链"
        extra={
          <span className="ml-auto">
            <Badge ok={tooling.ready} text={tooling.ready ? '就绪' : tooling.exists ? '部分缺失' : '未安装'} />
          </span>
        }
      />
      <div className="truncate font-mono text-[10px] text-ink-500" title={tooling.root_dir}>
        {tooling.root_dir}
        <span className="ml-1 text-ink-300">→ 容器 {tooling.container_mount_path}:ro</span>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {(tooling.binaries ?? []).map((binary) => (
          <span
            key={binary.name}
            className={cx(
              'chip !px-1 !py-0 font-mono text-[10px]',
              binary.available
                ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
                : 'border-ink-300/40 bg-canvas text-ink-500',
            )}
            title={
              binary.path ??
              (binary.required
                ? `未找到（先跑 ${tooling.setup_command}）`
                : `可选，未安装（按需运行 ${tooling.setup_command} ${binary.name}）`)
            }
          >
            {binary.name}
            {binary.version ? ` ${binary.version.slice(0, 18)}` : ''}
          </span>
        ))}
      </div>
      {!tooling.ready ? (
        <div className="font-mono text-[10px] text-amber-300">修复：{tooling.setup_command}</div>
      ) : null}
    </div>
  )
}

function PolicyBlock({ policy }: { policy: SystemRuntimePolicyView }) {
  const suspends = policy.mcp_approval_suspends
  return (
    <div className="space-y-1 rounded-md border border-line bg-surface/40 px-2 py-1.5">
      <SectionTitle
        icon={<ShieldQuestion className="h-3.5 w-3.5 text-amber-400" />}
        text="审批档位"
        extra={
          <span className="ml-auto">
            <span
              className={cx(
                'inline-flex items-center gap-1 rounded border px-1 font-mono text-[10px]',
                suspends
                  ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
                  : 'border-sky-500/35 bg-sky-500/15 text-sky-300',
              )}
            >
              {suspends ? '人工挂起审批' : '自动放行'}
            </span>
          </span>
        }
      />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[10px] text-ink-700">
        <span>profile {policy.profile_env}</span>
        <span className="text-ink-500">approval {policy.approval_policy}</span>
        <span className="text-ink-500">sandbox {policy.sandbox_mode}</span>
      </div>
      <div className="font-mono text-[10px] text-ink-500">
        {suspends
          ? `pf_request_approval 会挂起等待点击（超时 ${humanDuration(policy.mcp_approval_timeout_ms)} 自动拒绝）`
          : 'pf_request_approval 秒回放行；要人工挂起请设 PAPER_FACTORY_RUNTIME_PROFILE=on_request'}
      </div>
    </div>
  )
}

const AUTO_REFRESH_MS = 5_000

/** 状态码着色：2xx 绿 / 429 琥珀 / 其它 4xx-5xx 红 */
function statusTone(status: number): string {
  if (status >= 200 && status < 300) return 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
  if (status === 429) return 'border-amber-500/45 bg-amber-500/15 text-amber-300'
  return 'border-rose-500/40 bg-rose-500/15 text-rose-300'
}

/**
 * Phase 8 · 「最近网关 / MCP 调用」折叠抽屉（默认收起，展开后最新在前）。
 *
 * 数据来自 `gateway.getStats().recent_events`（长度上限 30 的环形缓冲）：
 * 只有时间 / 类别 / 模型名或工具名 / HTTP 状态 / 耗时 / 会话 id —— 不含任何请求体或令牌。
 */
function RecentEventsDrawer({ events }: { events: readonly SystemGatewayRecentEvent[] }) {
  const [open, setOpen] = useState(false)
  const rows = useMemo(() => [...events].reverse(), [events])
  return (
    <div className="mt-1.5 rounded-md border border-line bg-surface/40">
      <button
        type="button"
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11px] text-ink-700 transition hover:text-ink-900"
        onClick={() => setOpen((value) => !value)}
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <span className="font-medium">最近网关 / MCP 调用（{events.length} 条）</span>
        <span className="ml-auto font-mono text-[10px] text-ink-300">{open ? '收起' : '展开'}</span>
      </button>
      {open ? (
        rows.length === 0 ? (
          <div className="border-t border-line/60 px-2 py-1 font-mono text-[10px] text-ink-500">
            （还没有网关调用；跑一步 CLI 就会出现在这里）
          </div>
        ) : (
          <div className="max-h-56 overflow-auto border-t border-line/60">
            {rows.map((item, index) => (
              <div
                key={`${item.at}-${index}`}
                className="flex flex-wrap items-center gap-1.5 border-b border-line/40 px-2 py-0.5 font-mono text-[10px] last:border-b-0"
              >
                <span className="shrink-0 text-ink-300">{formatTime(item.at)}</span>
                <span
                  className={cx(
                    'shrink-0 rounded border px-1',
                    item.kind === 'mcp'
                      ? 'border-sky-500/35 bg-sky-500/10 text-sky-300'
                      : 'border-ink-300/40 bg-canvas text-ink-700',
                  )}
                >
                  {item.kind === 'mcp' ? 'MCP' : 'LLM'}
                </span>
                <span className="min-w-0 flex-1 truncate text-ink-700" title={item.target}>
                  {item.target}
                </span>
                <span className={cx('shrink-0 rounded border px-1', statusTone(item.status))}>{item.status}</span>
                <span className="shrink-0 text-ink-500">{Math.max(0, Math.round(item.latency_ms))}ms</span>
                {item.session_id ? (
                  <span className="shrink-0 text-ink-300" title={item.session_id}>
                    {item.session_id.slice(0, 12)}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        )
      ) : null}
    </div>
  )
}

export function CliRuntimeStatusCard({ className }: CliRuntimeStatusCardProps) {
  const [view, setView] = useState<SystemCliRuntimeView | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 自动刷新开关（默认关闭） */
  const [auto, setAuto] = useState(false)
  /** 复制诊断 JSON 的瞬时状态 */
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const next = await fetchSystemCliRuntime()
      setView(next)
      setError(null)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  /** 一键复制脱敏诊断 JSON（真机排障直接贴给维护者） */
  const copyDiagnostics = useCallback(async () => {
    setCopyState('copying')
    try {
      const diagnostics = await fetchCliDiagnostics()
      const ok = await copyToClipboard(JSON.stringify(diagnostics, null, 2))
      setCopyState(ok ? 'copied' : 'failed')
    } catch (caught) {
      setError(errorText(caught))
      setCopyState('failed')
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // Phase 8 · 自动刷新（默认关闭）：关掉开关或组件卸载时立刻 clearInterval
  useEffect(() => {
    if (!auto) return
    const timer = window.setInterval(() => void load(), AUTO_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [auto, load])

  // 「已复制 / 复制失败」提示 2 秒后自动复位
  useEffect(() => {
    if (copyState !== 'copied' && copyState !== 'failed') return
    const timer = window.setTimeout(() => setCopyState('idle'), 2_000)
    return () => window.clearTimeout(timer)
  }, [copyState])

  return (
    <div className={cx('card px-3 py-2', className)}>
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <Activity className="h-3.5 w-3.5 text-sky-400" />
        <span className="text-xs font-semibold text-ink-900">CLI 运行时状态</span>
        <span className="font-mono text-[10px] text-ink-300">只读 · 不含任何令牌或密钥</span>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className={cx(
              'btn btn-ghost !px-1.5 !py-0.5 !text-[10px]',
              auto ? 'text-sky-300' : 'text-ink-500',
            )}
            onClick={() => setAuto((value) => !value)}
            title="每 5 秒自动刷新（默认关闭；关闭或卸载时立刻停掉定时器）"
          >
            <Timer className="h-3 w-3" />
            自动刷新 5s {auto ? '· 开' : '· 关'}
          </button>
          <button
            type="button"
            className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
            onClick={() => void copyDiagnostics()}
            disabled={copyState === 'copying'}
            title="复制 GET /api/v1/system/cli-diagnostics 的脱敏 JSON（真机排障用）"
          >
            {copyState === 'copying' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : copyState === 'copied' ? (
              <Check className="h-3 w-3 text-emerald-300" />
            ) : (
              <ClipboardCopy className="h-3 w-3" />
            )}
            {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制诊断 JSON'}
          </button>
          <button
            type="button"
            className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
            onClick={() => void load()}
            disabled={loading}
            title="重新读取 /api/v1/system/cli-runtime"
          >
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            刷新
          </button>
        </div>
      </div>

      {error ? (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[11px] text-rose-300">
          {error}
        </div>
      ) : !view ? (
        <div className="flex items-center gap-1.5 px-1 py-1 font-mono text-[10px] text-ink-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          读取运行时状态…
        </div>
      ) : (
        <>
          <div className="grid gap-1.5 lg:grid-cols-3">
            <GatewayBlock gateway={view.gateway} />
            <ToolingBlock tooling={view.tooling} />
            <PolicyBlock policy={view.runtime_policy} />
          </div>
          {view.gateway.running ? (
            <RecentEventsDrawer events={view.gateway.recent_events ?? []} />
          ) : null}
        </>
      )}
    </div>
  )
}

export default CliRuntimeStatusCard
