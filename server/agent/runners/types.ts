/**
 * AgentRunner（可插拔执行引擎层）· 类型契约
 *
 * **CLI-Only**：所有 Agent（流水线 26 角色 + 独立 Agent Console 会话）都通过**外部 CLI**执行，
 * 平台不再内置进程内 Agent 循环。默认引擎 = `claude_code`。
 * - `claude_code`：`claude -p`（默认引擎）；
 * - `codex` / `dsh`（DeepSeek Harness CLI）/ `antigravity` / `custom_cli`：Prompt 驱动外部 CLI，
 *   本地模型经 `localModelEnv.ts` 注入隔离环境（不动宿主机 `~/.codex` / `~/.claude` / `~/.dsh`）。
 *
 * 向后兼容：数据库 / 旧请求里残留的 `builtin`（已移除的进程内循环）与 `deepseek_harness`（旧名）
 * 会在 `normalizeRunnerConfig` 里自动迁移到 `claude_code` / `dsh`，老库平滑升级不报错。
 *
 * 本文件只定义契约，不引入任何运行时依赖。
 */
import type { AgentStepInput, AgentStepResult } from '../types'
import { ROLE_PERMISSION_PROFILES } from '../../policy/profiles'

/** 已实现（可路由）的 Runner 种类；`claude_code` 是默认引擎（也是列表首项） */
export const AGENT_RUNNER_KINDS = [
  'claude_code',
  'codex',
  'dsh',
  'antigravity',
  'custom_cli',
] as const
export type AgentRunnerKind = (typeof AGENT_RUNNER_KINDS)[number]

/**
 * 旧 Runner 名 → 当前 Runner 名（只读迁移表，不参与新写入）。
 * - `builtin`：进程内 Agent 循环已在 Phase 1 移除，自动迁移到默认引擎 `claude_code`；
 * - `deepseek_harness`：DeepSeek Harness CLI 的旧名称，规范化为 `dsh`。
 */
export const LEGACY_RUNNER_KIND_ALIASES: Record<string, AgentRunnerKind> = {
  builtin: 'claude_code',
  deepseek_harness: 'dsh',
}
export type LegacyRunnerKind = keyof typeof LEGACY_RUNNER_KIND_ALIASES

/**
 * 预留扩展位（当前为空）：类型/逻辑上保留这条通道，
 * 后续加新 Runner 时先登记在这里，运行时按「未实现 → 回落默认引擎 claude_code」处理。
 */
export const PLANNED_RUNNER_KINDS: readonly string[] = []
export type PlannedRunnerKind = string

/** 任何可写进配置的 Runner 名 */
export type AgentRunnerKindInput = AgentRunnerKind

/**
 * 执行位置：
 * - `host_workspace`：在**工作区根目录**（宿主侧 `run.workspace_path` / 分支工作区）直接跑 CLI；
 * - `in_container`：在项目 1:1 容器里跑 CLI（见 `containerExec.ts`；CLI 工具链由宿主机
 *   `.tooling` 只读挂载到 `/opt/pf-tools:ro` 共享，容器镜像无需预装 Node/npm）。
 */
export const AGENT_RUNNER_EXECUTION_TARGETS = ['host_workspace', 'in_container'] as const
export type AgentRunnerExecutionTarget = (typeof AGENT_RUNNER_EXECUTION_TARGETS)[number]

/** Codex `--sandbox` 的三档（= `server/policy/profiles.ts` 的词表） */
export type RunnerSandboxMode = 'read_only' | 'workspace_write' | 'danger_full_access'

/** 单个节点上的 Runner 配置（持久化在配置中心；可被分组 / 角色 / 流水线覆盖） */
export interface AgentRunnerConfig {
  kind: AgentRunnerKind
  /** 缺省 `host_workspace`；`in_container` = 在项目 1:1 容器里跑（见 `containerExec.ts`） */
  execution_target?: AgentRunnerExecutionTarget
  /** 覆盖可执行文件路径（如 `/usr/local/bin/codex`）；缺省按 PATH 查找 */
  binary?: string
  /** 透传给 CLI 的附加参数（原样追加在宿主参数之后） */
  extra_args?: string[]
  /** `custom_cli` 专用：命令模板，占位符见 `customCliRunner.ts` */
  command_template?: string
  /** 附加环境变量（只作用于当前子进程；日志只打印键名） */
  env_overrides?: Record<string, string>
  /** 沙箱档位覆盖；缺省按角色权限档位（`ROLE_PERMISSION_PROFILES`）推导 */
  sandbox?: RunnerSandboxMode
}

/**
 * `in_container` 执行所需的容器引用（由 `pipelineEngine` 从 `linked_session` 透传）。
 * 缺省时 Runner **必须显式失败**，不允许静默降级到宿主机执行。
 */
export interface RunnerContainerRef {
  /** `docker exec <ref>` 用的容器名或 ID */
  ref: string
  container_name?: string | null
  container_id?: string | null
}

/** 探测结果（`GET /api/v1/runners` 直接用它，不抛异常） */
export interface RunnerProbeFeatures {
  host_workspace: boolean
  in_container: boolean
  structured_output: boolean
  streaming_events: boolean
  local_model_env: boolean
  sandbox_control: boolean
}

export interface RunnerProbeResult {
  kind: AgentRunnerKind
  display_name: string
  available: boolean
  /** 解析到的可执行文件（绝对路径或 PATH 上的名字） */
  binary: string | null
  version: string | null
  /** 面向用户的诊断信息（**绝不含 api_key**） */
  message?: string
  features: RunnerProbeFeatures
  checked_at: string
}

/** 能力矩阵里的「全支持」档位（除 `custom_cli` 无沙箱控制外，其余一致） */
const FULL_FEATURES: RunnerProbeFeatures = {
  host_workspace: true,
  in_container: true,
  structured_output: true,
  streaming_events: true,
  local_model_env: true,
  sandbox_control: true,
}

/**
 * 各 Runner 的**静态能力矩阵**（单一真相，供 `GET /api/v1/projects/:id/runners/probe`
 * 的容器内探测复用）。取值必须与各 Runner `probe()` 里声明的 `features` 一致。
 */
export const RUNNER_FEATURE_MATRIX: Record<AgentRunnerKind, RunnerProbeFeatures> = {
  codex: { ...FULL_FEATURES },
  claude_code: { ...FULL_FEATURES },
  dsh: { ...FULL_FEATURES },
  antigravity: { ...FULL_FEATURES },
  custom_cli: { ...FULL_FEATURES, sandbox_control: false },
}

/** 统一 Runner 接口 */
export interface AgentRunner {
  readonly kind: AgentRunnerKind
  /** 检测二进制是否存在 / 版本 / 可用性；永远 resolve，不 reject */
  probe(config?: Partial<AgentRunnerConfig>): Promise<RunnerProbeResult>
  /** 执行一步：入参即标准 `AgentStepInput`，出参是标准 `AgentStepResult` */
  run(input: AgentStepInput, runnerConfig: AgentRunnerConfig): Promise<AgentStepResult>
}

export const RUNNER_DISPLAY_NAMES: Record<AgentRunnerKind, string> = {
  codex: 'Codex CLI（codex exec）',
  claude_code: 'Claude Code CLI（claude -p）',
  dsh: 'DSH CLI（dsh）',
  antigravity: 'Antigravity CLI（antigravity）',
  custom_cli: '自定义 CLI（command_template）',
}

/** 默认引擎：Claude Code + 项目容器内执行（CLI 工具链由宿主机 `.tooling` 只读挂载共享） */
export const DEFAULT_AGENT_RUNNER_CONFIG: AgentRunnerConfig = {
  kind: 'claude_code',
  execution_target: 'in_container',
}

/** 是否是**当前**可路由的 Runner 名（旧名不算，需先走 `normalizeRunnerKind`） */
export function isAgentRunnerKind(value: unknown): value is AgentRunnerKind {
  return typeof value === 'string' && (AGENT_RUNNER_KINDS as readonly string[]).includes(value)
}

/** 是否是旧 Runner 名（`builtin` / `deepseek_harness`） */
export function isLegacyRunnerKind(value: unknown): value is LegacyRunnerKind {
  return typeof value === 'string' && Object.hasOwn(LEGACY_RUNNER_KIND_ALIASES, value)
}

/**
 * 宽松解析 Runner 名：当前名原样返回，旧名按 `LEGACY_RUNNER_KIND_ALIASES` 迁移，
 * 其它一律 `null`（调用方决定是回落默认还是 422）。
 */
export function normalizeRunnerKind(value: unknown): AgentRunnerKind | null {
  if (isAgentRunnerKind(value)) return value
  if (!isLegacyRunnerKind(value)) return null
  return LEGACY_RUNNER_KIND_ALIASES[value] ?? null
}

export function isPlannedRunnerKind(value: unknown): boolean {
  return typeof value === 'string' && (PLANNED_RUNNER_KINDS as readonly string[]).includes(value)
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return out.length > 0 ? out : undefined
}

function asStringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key) continue
    if (typeof raw === 'string') out[key] = raw
    else if (typeof raw === 'number' || typeof raw === 'boolean') out[key] = String(raw)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * 宽松归一：接受任意来源（DB JSON / HTTP body / 环境变量）。
 * `kind` 先按 `normalizeRunnerKind` 兼容迁移旧名；仍非法则回落 `fallback.kind`（默认 `claude_code`）
 * —— 宁可回落到默认引擎，也不在运行期炸掉流水线。
 */
export function normalizeRunnerConfig(
  raw: Partial<AgentRunnerConfig> | Record<string, unknown> | null | undefined,
  fallback: AgentRunnerConfig = DEFAULT_AGENT_RUNNER_CONFIG,
): AgentRunnerConfig {
  if (!raw || typeof raw !== 'object') return { ...fallback }
  const source = raw as Record<string, unknown>
  const fallbackKind = normalizeRunnerKind(fallback.kind) ?? DEFAULT_AGENT_RUNNER_CONFIG.kind
  const kind = normalizeRunnerKind(source.kind) ?? fallbackKind
  const target = source.execution_target
  const sandbox = source.sandbox
  /**
   * 缺省 `execution_target` 的口径（Phase 2 统一）：**跟随 fallback 的配置**
   * （缺省 fallback 就是 `DEFAULT_AGENT_RUNNER_CONFIG`），不再硬编码回落 `host_workspace`。
   */
  const fallbackTarget: AgentRunnerExecutionTarget =
    typeof fallback.execution_target === 'string' &&
    (AGENT_RUNNER_EXECUTION_TARGETS as readonly string[]).includes(fallback.execution_target)
      ? fallback.execution_target
      : (DEFAULT_AGENT_RUNNER_CONFIG.execution_target ?? 'host_workspace')
  const config: AgentRunnerConfig = { kind, execution_target: fallbackTarget }
  if (
    typeof target === 'string' &&
    (AGENT_RUNNER_EXECUTION_TARGETS as readonly string[]).includes(target)
  ) {
    config.execution_target = target as AgentRunnerExecutionTarget
  }
  if (typeof source.binary === 'string' && source.binary.trim()) {
    config.binary = source.binary.trim()
  }
  const extraArgs = asStringArray(source.extra_args)
  if (extraArgs) config.extra_args = extraArgs
  if (typeof source.command_template === 'string' && source.command_template.trim()) {
    config.command_template = source.command_template.trim()
  }
  const envOverrides = asStringRecord(source.env_overrides)
  if (envOverrides) config.env_overrides = envOverrides
  if (
    typeof sandbox === 'string' &&
    (['read_only', 'workspace_write', 'danger_full_access'] as readonly string[]).includes(sandbox)
  ) {
    config.sandbox = sandbox as RunnerSandboxMode
  }
  return config
}

export type { AgentStepInput, AgentStepResult }

/**
 * 解析沙箱档位：配置显式指定优先，否则按角色权限档位（`ROLE_PERMISSION_PROFILES`）。
 * `read_only` 角色只允许只读沙箱；写角色默认 `workspace_write`（要全权得显式配置）。
 */
export function resolveSandboxModeForRole(
  roleId: string,
  config?: { sandbox?: RunnerSandboxMode },
): RunnerSandboxMode {
  if (config?.sandbox) return config.sandbox
  const profile = ROLE_PERMISSION_PROFILES[roleId]
  return profile === 'read_only' ? 'read_only' : 'workspace_write'
}
