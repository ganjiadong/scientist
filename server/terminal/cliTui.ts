/**
 * Phase 3 · CLI 原生 TUI 接管通道（`GET /api/v1/agent-sessions/:id/tui/ws`）
 *
 * 目的：让用户在界面上**直接接管**该 Agent 会话的真实交互式 CLI
 * （`codex` / `claude` / `dsh` 的原生 TUI），而不是只能看结构化事件流。
 *
 * 三条硬约束：
 * 1. **容器内零密钥暴露**：容器只拿到本连接专属的 `pf_gw_<random>` 令牌
 *    （由 `ensureLlmGateway().issueSessionToken()` 签发，连接关闭时 `revoke()`）；
 * 2. **PATH 只追加不覆盖**：容器 argv 包一层 `sh -c 'export PATH="$PATH:/opt/pf-tools/..."; exec "$0" "$@"'`
 *    （复用 `withContainerToolingPath`），镜像自带的 conda / venv 优先级保持不变；
 * 3. **只关 exec 流，绝不停容器**：本文件只做「算命令 + 算环境 + 判定升级」，
 *    exec 生命周期仍由 `TerminalRegistry`（`server/terminal/session.ts`）负责。
 *
 * 与 `server/terminal/upgrade.ts` 的分工完全一致：纯函数 + 假 socket 可测，
 * 不 import express / ws。
 */
import { withContainerToolingPath } from '../agent/runners/containerExec'
import { LOCAL_PLACEHOLDER_API_KEY } from '../agent/runners/localModelEnv'
import { DEFAULT_AGENT_RUNNER_CONFIG, normalizeRunnerKind, type RunnerSandboxMode } from '../agent/runners/types'
import { rejectUpgrade, type UpgradeSocketLike } from './upgrade'

/** `GET /api/v1/agent-sessions/:agentSessionId/tui/ws?cols=&rows=` */
export const CLI_TUI_WS_PATH_PATTERN = /^\/api\/v1\/agent-sessions\/([^/]+)\/tui\/ws$/

/** 容器内固定挂载点（与 `/opt/pf-tools` 只读挂载一致） */
export const CLI_TUI_CONTAINER_WORKSPACE = '/workspace'

/** 支持原生 TUI 的引擎（其余引擎明确拒绝，避免跑出一个空终端） */
export const CLI_TUI_SUPPORTED_KINDS = ['codex', 'claude_code', 'dsh'] as const
export type CliTuiKind = (typeof CLI_TUI_SUPPORTED_KINDS)[number]

export function isCliTuiKind(kind: unknown): kind is CliTuiKind {
  return typeof kind === 'string' && (CLI_TUI_SUPPORTED_KINDS as readonly string[]).includes(kind)
}

/** 匹配则返回解码后的 agentSessionId，否则 null（交给后续 WS 路由） */
export function matchCliTuiPath(pathname: string): string | null {
  const matched = CLI_TUI_WS_PATH_PATTERN.exec(pathname)
  if (!matched) return null
  try {
    return decodeURIComponent(matched[1] ?? '')
  } catch {
    return null
  }
}

/**
 * 会话级持久 CLI Home 在**容器视角**的路径：
 * `<workspace>/.pf/sessions/<safe_session_id>/cli_home/<runner_kind>`
 * （与 `cliRun.sessionHome()` 的宿主机路径一一对应）。
 */
export function cliHomeContainerPath(agentSessionId: string, kind: string): string {
  const safeSession = String(agentSessionId ?? '').replace(/[^\w.-]+/g, '_').slice(0, 80) || 'session'
  const safeKind = String(kind ?? '').replace(/[^\w.-]+/g, '_') || 'cli'
  return `${CLI_TUI_CONTAINER_WORKSPACE}/.pf/sessions/${safeSession}/cli_home/${safeKind}`
}

// ---------------------------------------------------------------------------
// 命令 / 环境构造
// ---------------------------------------------------------------------------

export interface CliTuiSessionLike {
  agentSessionId: string
  /** `codex` / `claude_code` / `dsh`（其它引擎不支持 TUI 接管） */
  runnerKind: string | null | undefined
  /** CLI 原生会话 id（有则续接：`codex resume <id>` / `--resume <id>`） */
  cliSessionId?: string | null
  model?: string | null
  provider?: string | null
  sandbox?: RunnerSandboxMode | null
}

export interface CliTuiPlanArgs {
  session: CliTuiSessionLike
  /** 网关在容器内的地址（`http://host.docker.internal:<port>`）；null = 网关未启动 */
  gatewayBaseUrl: string | null
  /** 本连接专属的一次性令牌；null = 用占位 key（本地模型常见） */
  token: string | null
  /** 额外注入（用户 env_overrides 等；优先级最高） */
  extraEnv?: Record<string, string>
}

export interface CliTuiPlan {
  kind: CliTuiKind
  /** 头部展示用（`codex resume` / `claude` …） */
  label: string
  /** 已包含工具链 PATH 包装的容器 argv（交给 `docker exec`） */
  cmd: string[]
  /** 容器环境变量（`KEY=VALUE` 由调用方拼进 `docker exec -e`） */
  env: Record<string, string>
  /** TUI 是否在续接既有原生会话 */
  resume: boolean
}

function sandboxFlag(mode: RunnerSandboxMode | null | undefined): string {
  if (mode === 'read_only') return 'read-only'
  if (mode === 'danger_full_access') return 'danger-full-access'
  return 'workspace-write'
}

/** 纯 argv（不含 PATH 包装）——导出供测试逐个断言 */
export function cliTuiRawCommand(input: CliTuiSessionLike): { kind: CliTuiKind; argv: string[]; label: string } | null {
  const kind = normalizeRunnerKind(input.runnerKind) ?? DEFAULT_AGENT_RUNNER_CONFIG.kind
  if (!isCliTuiKind(kind)) return null
  const resumeId = String(input.cliSessionId ?? '').trim()
  const model = String(input.model ?? '').trim()
  if (kind === 'codex') {
    const argv = resumeId ? ['codex', 'resume', resumeId] : ['codex']
    argv.push('--sandbox', sandboxFlag(input.sandbox))
    if (model) argv.push('--model', model)
    return { kind, argv, label: resumeId ? 'codex resume' : 'codex' }
  }
  if (kind === 'claude_code') {
    const argv = resumeId ? ['claude', '--resume', resumeId] : ['claude']
    if (model) argv.push('--model', model)
    return { kind, argv, label: resumeId ? 'claude --resume' : 'claude' }
  }
  // dsh
  const argv = resumeId ? ['dsh', '--resume', resumeId] : ['dsh']
  if (model) argv.push('--model', model)
  return { kind, argv, label: resumeId ? 'dsh --resume' : 'dsh' }
}

/** 各引擎的隔离环境（CLI Home + 网关地址 + `pf_gw_` 令牌） */
export function cliTuiEnv(input: {
  kind: CliTuiKind
  agentSessionId: string
  model?: string | null
  provider?: string | null
  gatewayBaseUrl: string | null
  token: string | null
  extraEnv?: Record<string, string>
}): Record<string, string> {
  const apiKey = String(input.token ?? '').trim() || LOCAL_PLACEHOLDER_API_KEY
  const baseUrl = String(input.gatewayBaseUrl ?? '').trim()
  const model = String(input.model ?? '').trim()
  const provider = String(input.provider ?? '').trim()
  const cliHome = cliHomeContainerPath(input.agentSessionId, input.kind)
  const common: Record<string, string> = {
    PF_LLM_BASE_URL: baseUrl,
    PF_LLM_API_KEY: apiKey,
    PF_LLM_MODEL: model,
    PF_LLM_PROVIDER: provider,
    PF_AGENT_SESSION_ID: input.agentSessionId,
  }
  if (input.kind === 'codex') {
    return {
      ...common,
      CODEX_HOME: cliHome,
      OPENAI_BASE_URL: baseUrl,
      OPENAI_API_KEY: apiKey,
    }
  }
  if (input.kind === 'claude_code') {
    return {
      ...common,
      CLAUDE_CONFIG_DIR: cliHome,
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ...(model ? { ANTHROPIC_MODEL: model } : {}),
    }
  }
  // dsh：同时给厂商前缀与通用前缀（各版本读的不一样）
  return {
    ...common,
    DSH_HOME: cliHome,
    DEEPSEEK_API_KEY: apiKey,
    DEEPSEEK_BASE_URL: baseUrl,
    ...(model ? { DEEPSEEK_MODEL: model } : {}),
    OPENAI_BASE_URL: baseUrl,
    OPENAI_API_KEY: apiKey,
  }
}

/**
 * 组装一次 TUI 接管计划；引擎不支持时返回 `null`（调用方回 400 `runner_unsupported`）。
 */
export function buildCliTuiPlan(args: CliTuiPlanArgs): CliTuiPlan | null {
  const raw = cliTuiRawCommand(args.session)
  if (!raw) return null
  const env = cliTuiEnv({
    kind: raw.kind,
    agentSessionId: args.session.agentSessionId,
    model: args.session.model ?? null,
    provider: args.session.provider ?? null,
    gatewayBaseUrl: args.gatewayBaseUrl,
    token: args.token,
    ...(args.extraEnv ? { extraEnv: args.extraEnv } : {}),
  })
  return {
    kind: raw.kind,
    label: raw.label,
    // PATH 只追加（`/opt/pf-tools/bin:/opt/pf-tools/node/bin`），不覆盖 conda / venv
    cmd: withContainerToolingPath(raw.argv),
    env: { ...env, ...(args.extraEnv ?? {}) },
    resume: Boolean(String(args.session.cliSessionId ?? '').trim()),
  }
}

// ---------------------------------------------------------------------------
// upgrade 判定（与 `server/terminal/upgrade.ts` 同构）
// ---------------------------------------------------------------------------

export type CliTuiUpgradeDecision =
  | { kind: 'not_cli_tui' }
  | { kind: 'accepted'; agentSessionId: string; containerRef: string }
  | { kind: 'rejected'; status: number; reason: string }

/**
 * 纯判定：路径不匹配 → `not_cli_tui`；开关关闭 / 会话不存在 / 无容器 → `rejected`。
 * `resolveTarget` 返回容器引用（`null` = 会话没有正在运行的容器）。
 */
export function decideCliTuiUpgrade(input: {
  pathname: string
  enabled: boolean
  resolveTarget: (agentSessionId: string) => string | null
}): CliTuiUpgradeDecision {
  const agentSessionId = matchCliTuiPath(input.pathname)
  if (agentSessionId === null) return { kind: 'not_cli_tui' }
  if (!input.enabled) return { kind: 'rejected', status: 404, reason: 'terminal_disabled' }
  if (!agentSessionId) return { kind: 'rejected', status: 404, reason: 'agent_session_not_found' }
  const containerRef = input.resolveTarget(agentSessionId)
  if (!containerRef) return { kind: 'rejected', status: 404, reason: 'agent_session_container_missing' }
  return { kind: 'accepted', agentSessionId, containerRef }
}

/**
 * upgrade 分支入口：返回 `true` 表示「这条路径归 TUI 接管管」，
 * 调用方应立即 `return`，不再匹配其他 WS 路由。
 */
export function handleCliTuiUpgrade(params: {
  pathname: string
  enabled: boolean
  socket: UpgradeSocketLike
  resolveTarget: (agentSessionId: string) => string | null
  accept: (agentSessionId: string, containerRef: string) => void
  log?: (message: string) => void
}): boolean {
  const decision = decideCliTuiUpgrade({
    pathname: params.pathname,
    enabled: params.enabled,
    resolveTarget: params.resolveTarget,
  })
  if (decision.kind === 'not_cli_tui') return false
  if (decision.kind === 'rejected') {
    params.log?.(`[cli-tui] 拒绝 upgrade（${decision.status} ${decision.reason}）：${params.pathname}`)
    rejectUpgrade(params.socket, decision.status)
    return true
  }
  params.accept(decision.agentSessionId, decision.containerRef)
  return true
}
