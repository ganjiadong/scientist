/**
 * Runner 层配置中心：内存态 + SQLite 读写 + 路由解析（从 `server/store.ts` 抽出）。
 *
 * 为什么是「函数 + 状态对象」而不是新类：`Store` 必须保留原有方法与行为（含单测断言），
 * 这里只承载逻辑，`Store` 持有 `RunnerConfigState` 并直接委托，零行为变更。
 *
 * 依赖注入（`fail` / `isKnownGroup` / `isKnownRole` / `persist`）避免与 `store.ts`
 * 形成运行时循环依赖（`HttpError`、角色表、落库都仍归 Store 管）。
 */
import type {
  AgentRunnerConfigResponse,
  AgentRunnerConfigUpdate,
  AgentRunnerConfigView,
} from '../../frontend/src/api/types'
import { redactSecret } from '../agent/runners/localModelEnv'
import {
  envDefaultRunnerKind,
  normalizeRunnerScopeConfig,
  resolveRunnerRoute,
  RUNNER_DEFAULT_SCOPE_KEY,
  type RunnerRoute,
  type RunnerScopeConfig,
} from '../agent/runners/routing'
import {
  AGENT_RUNNER_KINDS,
  DEFAULT_AGENT_RUNNER_CONFIG,
  isLegacyRunnerKind,
  isPlannedRunnerKind,
  normalizeRunnerConfig,
  normalizeRunnerKind,
  PLANNED_RUNNER_KINDS,
  type AgentRunnerConfig,
} from '../agent/runners/types'

/** Runner 绑定的 scope_key 前缀（`agent_runner_config.scope_key`） */
export const RUNNER_GROUP_PREFIX = 'group:'
export const RUNNER_ROLE_PREFIX = 'role:'
/** 环境变量里看起来像密钥的键名（视图层脱敏判据） */
const SECRET_ENV_KEY_PATTERN = /(key|token|secret|password|passwd|credential)/i

/** 三份内存态：默认槽位 / 分组覆盖 / 单角色覆盖 */
export interface RunnerConfigState {
  runnerDefault: AgentRunnerConfig
  runnerGroups: Map<string, AgentRunnerConfig>
  runnerRoles: Map<string, AgentRunnerConfig>
}

export function createRunnerConfigState(): RunnerConfigState {
  return {
    runnerDefault: { ...DEFAULT_AGENT_RUNNER_CONFIG },
    runnerGroups: new Map<string, AgentRunnerConfig>(),
    runnerRoles: new Map<string, AgentRunnerConfig>(),
  }
}

/** `agent_runner_config` 的行（由 `PaperFactoryDb.loadRunnerConfigRows` 提供） */
export interface RunnerConfigRow {
  scope_key: string
  config_json: string
}

/** 旧引擎名迁移记录（启动日志用） */
export interface RunnerKindMigration {
  scope_key: string
  from: string
  to: string
}

/**
 * 从库加载 Runner 绑定（旧库无表/无行 → 默认引擎 `claude_code`，不报错）。
 * 读取失败只打日志并保持默认配置。
 *
 * 老库兼容：`builtin` / `deepseek_harness` 这类已迁移的旧引擎名会**自动转换**成
 * `claude_code` / `dsh`（`normalizeRunnerConfig` 负责），迁移事实以返回值交给调用方打启动日志。
 */
export function loadRunnerConfigRows(
  state: RunnerConfigState,
  rows: RunnerConfigRow[],
): RunnerKindMigration[] {
  const migrations: RunnerKindMigration[] = []
  state.runnerDefault = { ...DEFAULT_AGENT_RUNNER_CONFIG }
  state.runnerGroups.clear()
  state.runnerRoles.clear()
  for (const row of rows) {
    const key = String(row.scope_key ?? '')
    if (!key) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(row.config_json)
    } catch {
      continue
    }
    const rawKind = (parsed as { kind?: unknown } | null)?.kind
    if (isLegacyRunnerKind(rawKind)) {
      const to = normalizeRunnerKind(rawKind)
      if (to) migrations.push({ scope_key: key, from: rawKind, to })
    }
    const config = normalizeRunnerConfig(parsed as Record<string, unknown>)
    if (key === RUNNER_DEFAULT_SCOPE_KEY) {
      state.runnerDefault = config
    } else if (key.startsWith(RUNNER_GROUP_PREFIX)) {
      const group = key.slice(RUNNER_GROUP_PREFIX.length)
      if (group) state.runnerGroups.set(group, config)
    } else if (key.startsWith(RUNNER_ROLE_PREFIX)) {
      const role = key.slice(RUNNER_ROLE_PREFIX.length)
      if (role) state.runnerRoles.set(role, config)
    }
  }
  return migrations
}

/** 全局 Runner 作用域（路由入口；每次读当前内存状态） */
export function globalRunnerScopeOf(state: RunnerConfigState): RunnerScopeConfig {
  const groups: Record<string, AgentRunnerConfig> = {}
  for (const [key, value] of state.runnerGroups.entries()) groups[key] = { ...value }
  const roles: Record<string, AgentRunnerConfig> = {}
  for (const [key, value] of state.runnerRoles.entries()) roles[key] = { ...value }
  // 纯默认槽位（只有 kind，值与 DEFAULT 一致）等价于「没配置」：不进 scope，
  // 路由 source 才会诚实显示 default_fallback，而不是假装用户显式配了 claude_code
  const defaultConfig = state.runnerDefault
  const pureDefault =
    defaultConfig.kind === DEFAULT_AGENT_RUNNER_CONFIG.kind &&
    Object.keys(defaultConfig).length <= Object.keys(DEFAULT_AGENT_RUNNER_CONFIG).length &&
    Object.entries(DEFAULT_AGENT_RUNNER_CONFIG).every(
      ([key, value]) => (defaultConfig as unknown as Record<string, unknown>)[key] === value,
    )
  return {
    ...(pureDefault ? {} : { default: { ...defaultConfig } }),
    groups,
    roles,
  }
}

/** `pipelineEngine` 的 Runner 路由 hook */
export function resolveRunnerRouteWith(
  state: RunnerConfigState,
  args: { roleId: string; group: string; pipeline?: RunnerScopeConfig | null },
  env: Record<string, string | undefined> = process.env,
): RunnerRoute {
  return resolveRunnerRoute({
    roleId: args.roleId,
    group: args.group,
    global: globalRunnerScopeOf(state),
    pipeline: args.pipeline ? normalizeRunnerScopeConfig(args.pipeline) : null,
    env,
  })
}

/** 视图态（`env_overrides` 的敏感键脱敏，绝不回明文） */
export function runnerConfigViewOf(config: AgentRunnerConfig): AgentRunnerConfigView {
  const view: AgentRunnerConfigView = { kind: config.kind }
  if (config.execution_target) view.execution_target = config.execution_target
  if (config.binary) view.binary = config.binary
  if (config.extra_args && config.extra_args.length > 0) view.extra_args = [...config.extra_args]
  if (config.command_template) view.command_template = config.command_template
  if (config.sandbox) view.sandbox = config.sandbox
  if (config.env_overrides) {
    const masked: Record<string, string> = {}
    for (const [key, value] of Object.entries(config.env_overrides)) {
      masked[key] = SECRET_ENV_KEY_PATTERN.test(key) ? redactSecret(value) : value
    }
    view.env_overrides = masked
  }
  return view
}

/** 配置中心视图（默认 / 分组 / 角色 + 允许的 kind + 环境变量生效值） */
export function runnerConfigViewOfState(
  state: RunnerConfigState,
  env: Record<string, string | undefined> = process.env,
): AgentRunnerConfigResponse {
  const groups: Record<string, AgentRunnerConfigView> = {}
  for (const [key, value] of state.runnerGroups.entries()) groups[key] = runnerConfigViewOf(value)
  const roles: Record<string, AgentRunnerConfigView> = {}
  for (const [key, value] of state.runnerRoles.entries()) roles[key] = runnerConfigViewOf(value)
  return {
    default: runnerConfigViewOf(state.runnerDefault),
    groups,
    roles,
    kinds: [...AGENT_RUNNER_KINDS],
    planned_kinds: [...PLANNED_RUNNER_KINDS],
    env_default: envDefaultRunnerKind(env),
  }
}

/** `updateRunnerConfig` 的外部依赖（沿 Store 的错误构造 / 角色表 / 落库） */
export interface UpdateRunnerConfigDeps {
  /** 抛 `HttpError(422)` 并返回 never（保持原错误文案） */
  fail: (status: number, message: string) => never
  /** 分组合法性（`AGENT_GROUP_VIEWS`） */
  isKnownGroup: (key: string) => boolean
  /** 角色合法性（`ROLE_MAP`；`__default__` 另判） */
  isKnownRole: (key: string) => boolean
  /** 全量替换落库（`db.replaceRunnerConfig`） */
  persist: (entries: Map<string, unknown>) => void
}

/**
 * 更新 Runner 绑定（全局默认 / 分组 / 单角色）。
 * 语义与 LLM 端点绑定一致：`replace` 先清空，缺省值 `null` 表示「删除该覆盖」。
 */
export function updateRunnerConfigIn(
  state: RunnerConfigState,
  payload: AgentRunnerConfigUpdate,
  deps: UpdateRunnerConfigDeps,
  env: Record<string, string | undefined> = process.env,
): AgentRunnerConfigResponse {
  const body = payload ?? {}
  const validate = (
    raw: unknown,
    where: string,
    previous?: AgentRunnerConfig,
  ): AgentRunnerConfig => {
    if (!raw || typeof raw !== 'object') {
      deps.fail(422, `${where}: 需要一个 Runner 配置对象`)
    }
    const source = raw as Record<string, unknown>
    const kind = source.kind
    if (isPlannedRunnerKind(kind)) {
      return deps.fail(422, `${where}: Runner「${String(kind)}」是预留扩展位，本轮尚未实现`)
    }
    // 旧名（`builtin` / `deepseek_harness`）在这里被兼容迁移，不算非法配置
    if (!normalizeRunnerKind(kind)) {
      return deps.fail(
        422,
        `${where}: 未知 Runner「${String(kind)}」（允许：${AGENT_RUNNER_KINDS.join(', ')}）`,
      )
    }
    const config = normalizeRunnerConfig(source)
    // 读接口把敏感 env 脱敏成 `***`；客户端原样回传时保留旧值（不把密钥写成星号）
    if (config.env_overrides) {
      const merged: Record<string, string> = {}
      for (const [key, value] of Object.entries(config.env_overrides)) {
        if (value.startsWith('***')) {
          const kept = previous?.env_overrides?.[key]
          if (kept !== undefined) merged[key] = kept
          continue
        }
        merged[key] = value
      }
      config.env_overrides = Object.keys(merged).length > 0 ? merged : undefined
    }
    if (config.kind === 'custom_cli' && !config.command_template) {
      return deps.fail(422, `${where}: custom_cli 必须提供 command_template`)
    }
    return config
  }

  if (body.replace) {
    state.runnerGroups.clear()
    state.runnerRoles.clear()
    state.runnerDefault = { ...DEFAULT_AGENT_RUNNER_CONFIG }
  }
  if (body.default !== undefined) {
    state.runnerDefault =
      body.default === null
        ? { ...DEFAULT_AGENT_RUNNER_CONFIG }
        : validate(body.default, 'default', state.runnerDefault)
  }
  if (body.groups) {
    for (const [groupKey, value] of Object.entries(body.groups)) {
      if (!deps.isKnownGroup(groupKey)) deps.fail(422, `未知角色分组: ${groupKey}`)
      if (value === null || value === undefined) state.runnerGroups.delete(groupKey)
      else
        state.runnerGroups.set(
          groupKey,
          validate(value, `group:${groupKey}`, state.runnerGroups.get(groupKey)),
        )
    }
  }
  if (body.roles) {
    for (const [roleId, value] of Object.entries(body.roles)) {
      if (roleId !== RUNNER_DEFAULT_SCOPE_KEY && !deps.isKnownRole(roleId)) {
        deps.fail(422, `未注册的子 Agent 角色: ${roleId}`)
      }
      if (value === null || value === undefined) state.runnerRoles.delete(roleId)
      else
        state.runnerRoles.set(
          roleId,
          validate(value, `role:${roleId}`, state.runnerRoles.get(roleId)),
        )
    }
  }

  // 持久化（全量替换：配置中心是一次性提交，避免半新半旧）
  const entries = new Map<string, unknown>()
  entries.set(RUNNER_DEFAULT_SCOPE_KEY, state.runnerDefault)
  for (const [key, value] of state.runnerGroups.entries()) {
    entries.set(`${RUNNER_GROUP_PREFIX}${key}`, value)
  }
  for (const [key, value] of state.runnerRoles.entries()) {
    entries.set(`${RUNNER_ROLE_PREFIX}${key}`, value)
  }
  deps.persist(entries)
  return runnerConfigViewOfState(state, env)
}

/** 校验依赖（单条流水线覆盖用；与 updateRunnerConfig 的 deps 同形） */
export interface RunnerOverrideDeps {
  fail: (status: number, message: string) => never
  isKnownGroup: (key: string) => boolean
  isKnownRole: (key: string) => boolean
}

/**
 * Runner 层：规范化 + 严格校验「单条流水线的 Runner 覆盖」。
 * - `undefined` → 不动（返回 null，调用方跳过）
 * - `null` → 清空（返回 `{}`）
 * - 非法 kind / 未知分组 / 未知角色 → 422（不静默收敛成默认引擎，避免「以为换 Engine 了其实没换」）
 */
export function normalizePipelineRunnerOverridesWith(
  raw: unknown,
  deps: RunnerOverrideDeps,
): RunnerScopeConfig | null {
  if (raw === undefined) return null
  if (raw === null) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return deps.fail(422, 'runner_overrides 必须是对象（{default, groups, roles}）')
  }
  const source = raw as Record<string, unknown>
  const assertConfig = (value: unknown, where: string): void => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      deps.fail(422, `${where}: 需要 Runner 配置对象`)
    }
    const kind = (value as Record<string, unknown>).kind
    if (!normalizeRunnerKind(kind)) {
      deps.fail(422, `${where}: 未知 Runner「${String(kind)}」（允许：${AGENT_RUNNER_KINDS.join(', ')}）`)
    }
  }
  if (source.default) assertConfig(source.default, 'runner_overrides.default')
  if (source.groups !== undefined && source.groups !== null) {
    if (typeof source.groups !== 'object' || Array.isArray(source.groups)) {
      deps.fail(422, 'runner_overrides.groups 必须是对象')
    }
    for (const [groupKey, value] of Object.entries(source.groups as Record<string, unknown>)) {
      if (!deps.isKnownGroup(groupKey)) deps.fail(422, `未知角色分组: ${groupKey}`)
      if (value) assertConfig(value, `runner_overrides.groups.${groupKey}`)
    }
  }
  if (source.roles !== undefined && source.roles !== null) {
    if (typeof source.roles !== 'object' || Array.isArray(source.roles)) {
      deps.fail(422, 'runner_overrides.roles 必须是对象')
    }
    for (const [roleId, value] of Object.entries(source.roles as Record<string, unknown>)) {
      if (roleId !== RUNNER_DEFAULT_SCOPE_KEY && !deps.isKnownRole(roleId)) {
        deps.fail(422, `未注册的子 Agent 角色: ${roleId}`)
      }
      if (value) assertConfig(value, `runner_overrides.roles.${roleId}`)
    }
  }
  return normalizeRunnerScopeConfig(source)
}
