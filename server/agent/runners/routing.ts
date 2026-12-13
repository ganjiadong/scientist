/**
 * Runner 路由：把「这条流水线的这个角色该用哪个 Runner」算清楚。
 *
 * 解析优先级（高 → 低，命中即停）：
 * ```
 * pipeline_override[role] > pipeline_override[group]
 *   > global[role] > global[group] > global[__default__] > builtin
 * ```
 * 两个逃生口：
 * - `PAPER_FACTORY_DEFAULT_RUNNER`：覆盖**默认槽位**（`global[__default__]`），不影响角色/分组显式绑定；
 * - `PAPER_FACTORY_AGENT_RUNNERS=0`：全局回滚到 `builtin`（一个环境变量关掉整层）。
 */
import {
  DEFAULT_AGENT_RUNNER_CONFIG,
  isAgentRunnerKind,
  isPlannedRunnerKind,
  normalizeRunnerConfig,
  type AgentRunnerConfig,
  type AgentRunnerKind,
} from './types'

export const RUNNER_DEFAULT_SCOPE_KEY = '__default__'

export type RunnerConfigSource =
  | 'pipeline_role'
  | 'pipeline_group'
  | 'global_role'
  | 'global_group'
  | 'global_default'
  | 'env_default'
  | 'builtin_fallback'

/** 一层 Runner 配置（全局配置中心 / 单条流水线覆盖都用这个形状） */
export interface RunnerScopeConfig {
  /** 默认槽位（= `global.__default__`） */
  default?: AgentRunnerConfig | null
  groups?: Record<string, AgentRunnerConfig | null | undefined>
  roles?: Record<string, AgentRunnerConfig | null | undefined>
}

export interface RunnerRoute {
  role_id: string
  group: string
  config: AgentRunnerConfig
  source: RunnerConfigSource
  /** 供日志排障：完整优先级链 */
  chain: RunnerConfigSource[]
  /** 非致命提示（如「预留 Runner 未实现，已回落 builtin」） */
  warning?: string
}

/** 任意来源的 JSON → 规范化的 `RunnerScopeConfig`（非法项忽略，不抛） */
export function normalizeRunnerScopeConfig(raw: unknown): RunnerScopeConfig {
  if (!raw || typeof raw !== 'object') return {}
  const source = raw as Record<string, unknown>
  const out: RunnerScopeConfig = {}
  if (source.default && typeof source.default === 'object') {
    out.default = normalizeRunnerConfig(source.default as Record<string, unknown>)
  }
  if (source.groups && typeof source.groups === 'object' && !Array.isArray(source.groups)) {
    const groups: Record<string, AgentRunnerConfig> = {}
    for (const [key, value] of Object.entries(source.groups as Record<string, unknown>)) {
      if (!key || !value || typeof value !== 'object') continue
      groups[key] = normalizeRunnerConfig(value as Record<string, unknown>)
    }
    out.groups = groups
  }
  if (source.roles && typeof source.roles === 'object' && !Array.isArray(source.roles)) {
    const roles: Record<string, AgentRunnerConfig> = {}
    for (const [key, value] of Object.entries(source.roles as Record<string, unknown>)) {
      if (!key || !value || typeof value !== 'object') continue
      roles[key] = normalizeRunnerConfig(value as Record<string, unknown>)
    }
    out.roles = roles
  }
  return out
}

/** 环境变量的默认 Runner（非法值被忽略） */
export function envDefaultRunnerKind(env: Record<string, string | undefined> = process.env): AgentRunnerKind | null {
  const raw = String(env.PAPER_FACTORY_DEFAULT_RUNNER ?? '')
    .trim()
    .toLowerCase()
  if (!raw) return null
  return isAgentRunnerKind(raw) ? raw : null
}

/** `PAPER_FACTORY_AGENT_RUNNERS=0` → 整层关闭，回到 builtin */
export function runnersDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env.PAPER_FACTORY_AGENT_RUNNERS ?? '')
    .trim()
    .toLowerCase()
  return raw === '0' || raw === 'false' || raw === 'off'
}

export interface ResolveRunnerRouteArgs {
  roleId: string
  group: string
  /** 配置中心（全局） */
  global?: RunnerScopeConfig | null
  /** 单条流水线的覆盖配置 */
  pipeline?: RunnerScopeConfig | null
  /** 测试/部署注入；缺省读 `process.env` */
  env?: Record<string, string | undefined>
}

function pick(
  scope: RunnerScopeConfig | null | undefined,
  roleId: string,
  group: string,
  source: 'pipeline_role' | 'pipeline_group' | 'global_role' | 'global_group',
): AgentRunnerConfig | null {
  if (!scope) return null
  if (source === 'pipeline_role' || source === 'global_role') {
    return scope.roles?.[roleId] ?? null
  }
  return scope.groups?.[group] ?? null
}

/** 纯函数：算出一条路由（不读 DB、不做 IO，便于单测） */
export function resolveRunnerRoute(args: ResolveRunnerRouteArgs): RunnerRoute {
  const env = args.env ?? process.env
  const roleId = args.roleId
  const group = args.group
  const chain: RunnerConfigSource[] = [
    'pipeline_role',
    'pipeline_group',
    'global_role',
    'global_group',
    'global_default',
    'builtin_fallback',
  ]

  if (runnersDisabled(env)) {
    return {
      role_id: roleId,
      group,
      config: { ...DEFAULT_AGENT_RUNNER_CONFIG },
      source: 'builtin_fallback',
      chain,
      warning: 'Runner 层已被 PAPER_FACTORY_AGENT_RUNNERS=0 关闭',
    }
  }

  const pipeline = args.pipeline ?? null
  const global = args.global ?? null

  const candidates: Array<{ source: RunnerConfigSource; config: AgentRunnerConfig | null }> = [
    { source: 'pipeline_role', config: pick(pipeline, roleId, group, 'pipeline_role') },
    { source: 'pipeline_group', config: pick(pipeline, roleId, group, 'pipeline_group') },
    { source: 'global_role', config: pick(global, roleId, group, 'global_role') },
    { source: 'global_group', config: pick(global, roleId, group, 'global_group') },
  ]

  const envDefault = envDefaultRunnerKind(env)
  if (envDefault) {
    candidates.push({ source: 'env_default', config: { kind: envDefault } })
  } else if (global?.default) {
    candidates.push({ source: 'global_default', config: global.default })
  }

  for (const candidate of candidates) {
    if (!candidate.config) continue
    const rawKind = (candidate.config as { kind?: unknown }).kind
    if (isPlannedRunnerKind(rawKind)) {
      return {
        role_id: roleId,
        group,
        config: { ...DEFAULT_AGENT_RUNNER_CONFIG },
        source: 'builtin_fallback',
        chain,
        warning: `Runner「${String(rawKind)}」是预留扩展位，本轮尚未实现，已回落 builtin`,
      }
    }
    const config = normalizeRunnerConfig(candidate.config)
    return { role_id: roleId, group, config, source: candidate.source, chain }
  }

  return {
    role_id: roleId,
    group,
    config: { ...DEFAULT_AGENT_RUNNER_CONFIG },
    source: 'builtin_fallback',
    chain,
  }
}

/** 日志用一行说明 */
export function describeRunnerRoute(route: RunnerRoute, model?: string | null): string {
  const pieces = [`runner=${route.config.kind}`, `source=${route.source}`]
  if (model) pieces.push(`model=${model}`)
  if (route.config.binary) pieces.push(`binary=${route.config.binary}`)
  if (route.config.sandbox) pieces.push(`sandbox=${route.config.sandbox}`)
  if (route.warning) pieces.push(`warning=${route.warning}`)
  return pieces.join(' · ')
}
