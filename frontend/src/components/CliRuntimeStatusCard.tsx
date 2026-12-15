/**
 * Phase 7 · CLI 运行时只读状态卡片（`GET /api/v1/system/cli-runtime`）
 *
 * 三块紧凑信息，一眼确认「现在能不能真跑起来、会不会卡在人工审批上」：
 * 1. **统一 LLM 网关**：在线 / 端口 / 活跃租约数 / 累计 token / 429 计数 / MCP 5 个工具调用次数；
 * 2. **宿主机 `.tooling`**：`codex` / `claude` / `dsh` / `node` 就绪徽标（容器内 `/opt/pf-tools` 的挂载源）；
 * 3. **审批档位**：明确标出「自动放行」还是「人工挂起审批」（含超时时长）。
 *
 * 纯只读：不改任何配置，右上角一个手动刷新。所有数字都来自网关 / 宿主的聚合计数，
 * 接口**不会**返回任何 `pf_gw_*` 令牌或上游 api_key（见 `gateway.getStats()` 注释）。
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  Activity,
  CircleCheck,
  CircleSlash,
  Loader2,
  RefreshCw,
  ShieldQuestion,
  TerminalSquare,
} from 'lucide-react'

import { fetchSystemCliRuntime } from '../api'
import { errorText } from '../api/client'
import type {
  SystemCliRuntimeView,
  SystemGatewayStatsView,
  SystemRuntimePolicyView,
  SystemToolingView,
} from '../api/types'
import { cx } from '../lib/format'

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
            title={binary.path ?? '未找到（先跑 setup-tooling.sh）'}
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

export function CliRuntimeStatusCard({ className }: CliRuntimeStatusCardProps) {
  const [view, setView] = useState<SystemCliRuntimeView | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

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

  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className={cx('card px-3 py-2', className)}>
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <Activity className="h-3.5 w-3.5 text-sky-400" />
        <span className="text-xs font-semibold text-ink-900">CLI 运行时状态</span>
        <span className="font-mono text-[10px] text-ink-300">只读 · 不含任何令牌或密钥</span>
        <button
          type="button"
          className="btn btn-ghost ml-auto !px-1.5 !py-0.5 !text-[10px]"
          onClick={() => void load()}
          disabled={loading}
          title="重新读取 /api/v1/system/cli-runtime"
        >
          {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
          刷新
        </button>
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
        <div className="grid gap-1.5 lg:grid-cols-3">
          <GatewayBlock gateway={view.gateway} />
          <ToolingBlock tooling={view.tooling} />
          <PolicyBlock policy={view.runtime_policy} />
        </div>
      )}
    </div>
  )
}

export default CliRuntimeStatusCard
