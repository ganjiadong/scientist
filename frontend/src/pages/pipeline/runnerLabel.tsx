/**
 * 节点级 Runner 解析与紧凑徽标。
 *
 * 生效 Runner 的计算顺序（与后端路由一致）：
 * 1. 该角色实际执行过的 `runner_selected` 事件（最能代表「这一步真的用了谁」）；
 * 2. 否则按 `流水线覆盖[角色/分组/默认] > 全局[角色/分组/默认] > 默认引擎 claude_code` 解析。
 */
import type {
  AgentRunnerConfigStateView,
  AgentRunnerConfigView,
  AgentRunnerOverridesView,
  PipelineDetailResponse,
  PipelineEventView,
} from '../../api/types'
import { cx } from '../../lib/format'
import { RUNNER_SOURCE_LABELS, effectiveRunnerFor, executionTargetLabel } from '../../components/runnerMeta'

/** Runner 的短名（节点徽标里用，避免撑破步骤条） */
export const RUNNER_SHORT_LABELS: Record<string, string> = {
  claude_code: 'Claude Code',
  codex: 'Codex',
  dsh: 'DSH',
  antigravity: 'Antigravity',
  custom_cli: 'Custom CLI',
}

export function runnerShortLabel(kind: string | null | undefined): string {
  const key = String(kind ?? '').trim()
  if (!key) return RUNNER_SHORT_LABELS.claude_code
  return RUNNER_SHORT_LABELS[key] ?? key
}

function runnerTone(kind: string): string {
  switch (kind) {
    case 'codex':
      return 'border-sky-500/35 bg-sky-500/15 text-sky-300'
    case 'claude_code':
      return 'border-violet-500/35 bg-violet-500/15 text-violet-300'
    case 'dsh':
      return 'border-indigo-500/35 bg-indigo-500/15 text-indigo-300'
    case 'antigravity':
      return 'border-teal-500/35 bg-teal-500/15 text-teal-300'
    case 'custom_cli':
      return 'border-amber-500/35 bg-amber-500/15 text-amber-300'
    default:
      return 'border-line bg-surface text-ink-500'
  }
}

/**
 * 合并「全局配置中心」与「本流水线覆盖」：`null` 槽位表示显式清空该覆盖。
 */
export function mergeRunnerState(
  global: AgentRunnerConfigStateView | null | undefined,
  overrides: AgentRunnerOverridesView | null | undefined,
): AgentRunnerConfigStateView | null {
  if (!global && !overrides) return null
  const base: AgentRunnerConfigStateView = {
    default: global?.default ?? { kind: 'claude_code', execution_target: 'in_container' },
    groups: { ...(global?.groups ?? {}) },
    roles: { ...(global?.roles ?? {}) },
  }
  if (!overrides) return base
  if (overrides.default) base.default = overrides.default
  for (const [key, value] of Object.entries(overrides.groups ?? {})) {
    if (value) base.groups[key] = value
    else delete base.groups[key]
  }
  for (const [key, value] of Object.entries(overrides.roles ?? {})) {
    if (value) base.roles[key] = value
    else delete base.roles[key]
  }
  return base
}

export interface StepRunnerInfo {
  kind: string
  source: 'role' | 'group' | 'default'
  target: string
  model: string | null
  warning: string | null
  /** 是否来自该角色真实执行过的 `runner_selected` 事件 */
  fromEvent: boolean
}

/** 该角色最近一次 `runner_selected` 事件 */
export function lastRunnerEventFor(
  events: PipelineEventView[] | undefined,
  roleId: string,
): Record<string, unknown> | null {
  if (!events || events.length === 0) return null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.event_type !== 'runner_selected') continue
    if (String(event.payload?.role_id ?? '') !== roleId) continue
    return event.payload
  }
  return null
}

export function resolveRunnerForRole(args: {
  roleId: string
  group: string
  state: AgentRunnerConfigStateView | null
  events?: PipelineEventView[]
  /** 静态模型名（来自步骤台账 / 角色绑定），事件里没有模型时兜底 */
  fallbackModel?: string | null
}): StepRunnerInfo {
  const payload = lastRunnerEventFor(args.events, args.roleId)
  if (payload) {
    const kind = String(payload.runner_kind ?? 'claude_code')
    const sourceRaw = String(payload.runner_source ?? '')
    const source =
      sourceRaw.includes('role') ? 'role' : sourceRaw.includes('group') ? 'group' : 'default'
    const eventModel = String(payload.runner_model ?? '').trim()
    const sourceConfig = args.state ? effectiveRunnerFor(args.state, args.roleId, args.group) : null
    return {
      kind,
      source,
      target: sourceConfig?.config.execution_target ?? 'in_container',
      model: eventModel || args.fallbackModel || null,
      warning: payload.runner_warning ? String(payload.runner_warning) : null,
      fromEvent: true,
    }
  }
  const config: AgentRunnerConfigView = effectiveRunnerFor(args.state, args.roleId, args.group).config
  const source = effectiveRunnerFor(args.state, args.roleId, args.group).source
  return {
    kind: config.kind ?? 'claude_code',
    source,
    target: config.execution_target ?? 'in_container',
    model: args.fallbackModel ?? null,
    warning: null,
    fromEvent: false,
  }
}

/** 按 `PipelineDetailResponse` 一次解析全部角色的生效 Runner（Map: roleId → info） */
export function resolveRunRunners(
  detail: PipelineDetailResponse | null,
  state: AgentRunnerConfigStateView | null,
): Map<string, StepRunnerInfo> {
  const map = new Map<string, StepRunnerInfo>()
  if (!detail) return map
  const groupByRole = new Map<string, string>()
  ;(detail.agent_models ?? []).forEach((item) => groupByRole.set(item.role_id, item.group))
  const roles = new Set<string>(groupByRole.keys())
  ;(detail.steps ?? []).forEach((step) => roles.add(step.role_id))
  roles.forEach((roleId) => {
    const group = groupByRole.get(roleId) ?? 'ideation'
    const stepModel = (detail.steps ?? []).find((step) => step.role_id === roleId)?.model ?? null
    map.set(
      roleId,
      resolveRunnerForRole({
        roleId,
        group,
        state,
        events: detail.events,
        fallbackModel: stepModel,
      }),
    )
  })
  return map
}

export interface RunnerBadgeProps {
  info: StepRunnerInfo | null | undefined
  /** 只显示 Runner 名（步骤条里用，省空间） */
  compact?: boolean
  className?: string
  title?: string
}

/** 紧凑 Runner 徽标：Runner 名 +（可选）执行位置 + 模型 */
export default function RunnerBadge({ info, compact = false, className, title }: RunnerBadgeProps) {
  if (!info) return null
  const label = runnerShortLabel(info.kind)
  const tooltip =
    title ??
    `Runner：${label} · 来源：${RUNNER_SOURCE_LABELS[info.source]} · 执行位置：${executionTargetLabel(
      info.target,
    )}${info.model ? ` · 模型：${info.model}` : ''}${info.warning ? ` · ${info.warning}` : ''}`
  if (compact) {
    return (
      <span
        className={cx('rounded border px-1 py-0 text-[9px] font-medium', runnerTone(info.kind), className)}
        title={tooltip}
      >
        {label}
      </span>
    )
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <span className={cx('chip !py-0 text-[10px]', runnerTone(info.kind), className)} title={tooltip}>
        {label}
        {info.source !== 'default' && (
          <span className="ml-1 opacity-70">· {RUNNER_SOURCE_LABELS[info.source]}</span>
        )}
      </span>
      <span
        className={cx(
          'chip !py-0 text-[10px]',
          info.target === 'in_container'
            ? 'border-cyan-500/35 bg-cyan-500/15 text-cyan-300'
            : 'border-line bg-surface text-ink-500',
        )}
        title={`执行位置：${executionTargetLabel(info.target)}`}
      >
        {info.target === 'in_container' ? '容器内' : '宿主机'}
      </span>
      {info.model && (
        <span
          className="chip border-line bg-surface font-mono !py-0 text-[10px] text-ink-700"
          title={`模型：${info.model}`}
        >
          {info.model}
        </span>
      )}
      {info.warning && (
        <span
          className="chip border-amber-500/40 bg-amber-500/15 !py-0 text-[10px] text-amber-300"
          title={info.warning}
        >
          降级/告警
        </span>
      )}
    </span>
  )
}
