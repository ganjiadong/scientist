/**
 * Runner 层集成（从 `server/pipelineEngine.ts` 抽出）。
 *
 * 收敛「引擎视角」的 Runner 逻辑：
 * - `runnerOverridesView`：`runner_overrides` 的视图态（敏感 env 脱敏，绝不回明文）；
 * - `resolveEngineRunnerRoute`：store 注入的路由 hook 优先，未接线/异常时按纯函数兜底；
 * - `containerRefFromSessionDetail`：关联会话 → 项目容器引用（拿不到就 null，由 Runner 显式报错）；
 * - `formatRunnerSelectedEvent` / `runnerSelectedLogLine`：`runner_selected` 事件负载与日志行。
 *
 * 纯函数、无引擎状态依赖：引擎只做「取 hooks → 调这里 → 写日志/事件」。
 */
import type { SessionDetailResponse } from '../../frontend/src/api/types'
import { redactSecret } from '../agent/runners/localModelEnv'
import {
  defaultRunnerRoute,
  describeRunnerRoute,
  resolveRunnerRoute,
  type RunnerRoute,
  type RunnerScopeConfig,
} from '../agent/runners/routing'
import type { AgentRunnerConfig } from '../agent/runners/types'

const RUNNER_SECRET_KEY_PATTERN = /(key|token|secret|password|passwd|credential)/i

/** `runner_overrides` 的视图态（去掉 undefined 槽位；敏感 env 脱敏） */
export interface RunnerOverridesView {
  default?: AgentRunnerConfig
  groups?: Record<string, AgentRunnerConfig>
  roles?: Record<string, AgentRunnerConfig>
}

/** 视图态：`runner_overrides` → 可安全回给前端的结构（敏感 env 脱敏） */
export function runnerOverridesView(
  overrides: RunnerScopeConfig | null | undefined,
): RunnerOverridesView {
  const mask = (config: AgentRunnerConfig): AgentRunnerConfig => {
    if (!config.env_overrides) return { ...config }
    const masked: Record<string, string> = {}
    for (const [key, value] of Object.entries(config.env_overrides)) {
      masked[key] = RUNNER_SECRET_KEY_PATTERN.test(key) ? redactSecret(value) : value
    }
    return { ...config, env_overrides: masked }
  }
  const out: RunnerOverridesView = {}
  if (overrides?.default) out.default = mask(overrides.default)
  if (overrides?.groups) {
    const groups: Record<string, AgentRunnerConfig> = {}
    for (const [key, value] of Object.entries(overrides.groups)) {
      if (value) groups[key] = mask(value)
    }
    if (Object.keys(groups).length > 0) out.groups = groups
  }
  if (overrides?.roles) {
    const roles: Record<string, AgentRunnerConfig> = {}
    for (const [key, value] of Object.entries(overrides.roles)) {
      if (value) roles[key] = mask(value)
    }
    if (Object.keys(roles).length > 0) out.roles = roles
  }
  return out
}

/** 引擎注入的路由 resolver（store 的 `resolveRunnerRouteFor`，带配置中心 + 环境变量） */
export type EngineRunnerRouteResolver = (args: {
  roleId: string
  group: string
  pipeline: RunnerScopeConfig | null
}) => RunnerRoute

export interface ResolveEngineRunnerRouteArgs {
  roleId: string
  group: string
  /** 该流水线的 Runner 覆盖（`run.runner_overrides`） */
  pipeline: RunnerScopeConfig | null
  /** store 注入的解析器；缺省时走纯函数（环境变量 + 默认引擎 claude_code） */
  resolver?: EngineRunnerRouteResolver | null
}

/**
 * 解析这一步的执行路由：注入的 resolver 优先；未接线时按纯函数兜底
 * （`PAPER_FACTORY_DEFAULT_RUNNER` / 默认引擎 `claude_code`），保证没有 store 的测试与旧部署行为一致。
 */
export function resolveEngineRunnerRoute(args: ResolveEngineRunnerRouteArgs): RunnerRoute {
  if (args.resolver) {
    return args.resolver({ roleId: args.roleId, group: args.group, pipeline: args.pipeline })
  }
  return resolveRunnerRoute({ roleId: args.roleId, group: args.group, pipeline: args.pipeline })
}

/**
 * 路由解析抛错时的兜底：回到最低水位（`DEFAULT_AGENT_RUNNER_CONFIG` = 默认引擎 `claude_code`）。
 * CLI-Only 下没有「关掉 Runner 层」这条路，兜底也必须落到一个真实 CLI。
 */
export function fallbackRunnerRoute(args: { roleId: string; group: string }): RunnerRoute {
  return defaultRunnerRoute({ roleId: args.roleId, group: args.group })
}

/** 项目 1:1 容器引用（Runner 的 `in_container` 执行上下文） */
export interface RunnerContainerRef {
  ref: string
  container_name: string | null
  container_id: string | null
}

/**
 * 关联会话详情 → 容器引用。
 * 拿不到名字/ID 就返回 null —— 由 Runner 显式报错（绝不静默降级到宿主机）。
 */
export function containerRefFromSessionDetail(
  detail: SessionDetailResponse | null | undefined,
): RunnerContainerRef | null {
  const containerId = String(detail?.container_id ?? '').trim()
  const containerName = String(detail?.effective_config?.container_name ?? '').trim()
  const ref = containerName || containerId
  if (!ref) return null
  return {
    ref,
    container_name: containerName || null,
    container_id: containerId || null,
  }
}

/** Paper Factory 挂载会话（`sess_...`）的最小形状：`agent_sessions.container_id` 存的是它的 id */
export interface MountSessionLike {
  id?: string | null
  status?: string | null
  /** **Docker** 容器 id（不是 `sess_...`） */
  container_id?: string | null
  effective_config?: { container_name?: string | null } | null
}

/**
 * 挂载会话（`sess_...`）→ **真实**容器引用。
 *
 * 关键坑：`agent_sessions.container_id` / `project.container_session_id` 里存的是 Paper Factory
 * 的 `sess_...`，直接当 `container_ref` 会让 `docker exec` 找不到容器。这里解析出真实容器名
 * （`effective_config.container_name`）与 Docker ID；容器既没在运行、也没有 Docker 引用时返回
 * `null` —— 由 Runner 显式报错，绝不静默降级到宿主机执行。
 */
export function containerRefFromMountSession(
  mount: MountSessionLike | null | undefined,
): RunnerContainerRef | null {
  if (!mount) return null
  const running = String(mount.status ?? '').trim() === 'running'
  const containerId = String(mount.container_id ?? '').trim()
  if (!running && !containerId) return null
  return containerRefFromSessionDetail({
    container_id: containerId || null,
    effective_config: { container_name: String(mount.effective_config?.container_name ?? '').trim() },
  } as unknown as SessionDetailResponse)
}

export interface RunnerSelectedEventArgs {
  stage: number
  roleId: string
  route: RunnerRoute
  model: string | null | undefined
}

/** `runner_selected` 事件负载（只增字段，前端据此显示节点级 Runner） */
export function formatRunnerSelectedEvent(args: RunnerSelectedEventArgs): Record<string, unknown> {
  const config: AgentRunnerConfig = args.route.config
  const modelText = (args.model ?? '').trim() || null
  return {
    stage: args.stage,
    role_id: args.roleId,
    runner_kind: config.kind,
    runner_source: args.route.source,
    runner_model: modelText,
    runner_binary: config.binary ?? null,
    runner_template: config.command_template ? config.command_template.slice(0, 200) : null,
    ...(args.route.warning ? { runner_warning: args.route.warning } : {}),
  }
}

/** 选中外部 Runner 时的日志行（`[Runner] kind=… source=…`） */
export function runnerSelectedLogLine(route: RunnerRoute, model?: string | null): string {
  const modelText = (model ?? '').trim() || null
  return `[Runner] ${describeRunnerRoute(route, modelText)}`
}
