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
import fs from 'node:fs'
import path from 'node:path'

import { withContainerToolingPath } from '../agent/runners/containerExec'
import { ensureClaudeOnboardingConfig } from '../agent/runners/claudeHome'
import { LOCAL_PLACEHOLDER_API_KEY, codexConfigToml } from '../agent/runners/localModelEnv'
import {
  MCP_TOKEN_ENV_VAR,
  MCP_URL_ENV_VAR,
  isMcpEnabled,
  mcpEndpointUrl,
  writeClaudeMcpConfig,
  writeCodexMcpConfig,
} from '../agent/runners/mcpConfig'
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
  /** claude_code：容器内 `mcp-config.json` 路径（`prepareCliTuiHome().wroteMcp` 后由调用方传入） */
  mcpConfigPath?: string | null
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

/** 纯 argv（不含 PATH 包装）——导出供测试逐个断言；`mcpConfigPath` 仅 claude_code 使用 */
export function cliTuiRawCommand(
  input: CliTuiSessionLike,
  mcpConfigPath?: string | null,
): { kind: CliTuiKind; argv: string[]; label: string } | null {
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
    const mcpPath = String(mcpConfigPath ?? '').trim()
    if (mcpPath) argv.push('--mcp-config', mcpPath)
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
  // MCP：网关在跑且没显式关闭时，把平台工具端点与本次连接的令牌交给 CLI
  // （`token` 已经是 `pf_gw_*`，不是真实上游 key；网关未启动就不挂 MCP）
  const mcpUrl = isMcpEnabled() ? mcpEndpointUrl(baseUrl) : null
  const mcpEnv: Record<string, string> =
    mcpUrl && String(input.token ?? '').trim()
      ? { [MCP_URL_ENV_VAR]: mcpUrl, [MCP_TOKEN_ENV_VAR]: String(input.token).trim() }
      : {}
  const common: Record<string, string> = {
    PF_LLM_BASE_URL: baseUrl,
    PF_LLM_API_KEY: apiKey,
    PF_LLM_MODEL: model,
    PF_LLM_PROVIDER: provider,
    PF_AGENT_SESSION_ID: input.agentSessionId,
    ...mcpEnv,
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
      // Docker / GPU 容器通常以 root 运行：显式声明沙箱，允许 bypassPermissions；
      // 关闭遥测 / 错误上报 / 自动更新检查，避免内网 GPU 宿主机首启卡顿。
      // `extraEnv` 在 buildCliTuiPlan 最后合并，用户显式覆盖仍然优先。
      IS_SANDBOX: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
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
  const raw = cliTuiRawCommand(args.session, args.mcpConfigPath)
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
// Phase 4 · TUI 启动前的 `cli_home` 准备（补 Phase 3 审查缺口）
// ---------------------------------------------------------------------------

export interface PrepareCliTuiHomeArgs {
  /** 工作区**宿主**绝对路径（容器内等于 `/workspace`，是同一个 bind mount） */
  workspacePath: string
  agentSessionId: string
  /** `codex` / `claude_code` / `dsh`（其它引擎不准备目录） */
  kind: string | null | undefined
  /** 网关在容器内的地址；`null` = 网关未启动（不写 config.toml，免得把空 base_url 写死） */
  gatewayBaseUrl: string | null
  model?: string | null
  provider?: string | null
  /** 本次 TUI 连接的一次性 `pf_gw_*` 令牌（写进 claude 的 mcp-config.json） */
  token?: string | null
  /** 测试注入（控制 MCP 开关），缺省 `process.env` */
  env?: NodeJS.ProcessEnv
}

export interface PrepareCliTuiHomeResult {
  kind: CliTuiKind | null
  /** 宿主侧 `<workspace>/.pf/sessions/<safe>/cli_home/<kind>`；不支持 / 建不出来时 null */
  hostDir: string | null
  /** 容器视角同一目录（`/workspace/.pf/...`，与 env 里的 CLI Home 一致） */
  containerDir: string | null
  /** CLI 引导/配置文件是否被写入（codex `config.toml` / claude `.claude.json`） */
  wroteConfig: boolean
  /** MCP 配置是否被写入（codex 的 toml 段 / claude 与 dsh 的 mcp-config.json） */
  wroteMcp: boolean
  /** 失败原因（**不抛出**：TUI 必须还能开，最差只是没有预置配置） */
  error?: string
}

/**
 * 进 TUI 之前把 CLI Home 准备好（Phase 3 审查发现的两个隐患）：
 *
 * 1. **目录可能不存在**：全新会话第一次点「原生终端 TUI」时，
 *    `<workspace>/.pf/sessions/<id>/cli_home/<kind>` 还没被任何 step 创建过，
 *    `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `DSH_HOME` 指向空目录 → CLI 冷启动行为不定；
 * 2. **config.toml 可能指向旧网关**：`codex` 的 `base_url` 是**上次**网关端口写死的，
 *    服务重启后端口变了 → 一进 TUI 就是连不上的错误。
 *
 * 所以每次接管前都重写一遍：`config.toml` 指向**当前**网关（`wire_api = "chat"`，
 * 只引用 `env_key = "OPENAI_API_KEY"`，**不含任何真实密钥**），并按需挂上 MCP 段。
 */
export function prepareCliTuiHome(args: PrepareCliTuiHomeArgs): PrepareCliTuiHomeResult {
  const kind = normalizeRunnerKind(args.kind) ?? null
  if (!kind || !isCliTuiKind(kind)) {
    return { kind: null, hostDir: null, containerDir: null, wroteConfig: false, wroteMcp: false }
  }
  const workspacePath = String(args.workspacePath ?? '').trim()
  if (!workspacePath) {
    return {
      kind,
      hostDir: null,
      containerDir: cliHomeContainerPath(args.agentSessionId, kind),
      wroteConfig: false,
      wroteMcp: false,
      error: 'workspacePath 为空：无法准备 cli_home',
    }
  }
  const env = args.env ?? process.env
  const hostDir = path.join(
    workspacePath,
    ...cliHomeContainerPath(args.agentSessionId, kind)
      .replace(CLI_TUI_CONTAINER_WORKSPACE, '')
      .split('/')
      .filter(Boolean),
  )
  const containerDir = cliHomeContainerPath(args.agentSessionId, kind)
  const gatewayBaseUrl = String(args.gatewayBaseUrl ?? '').trim()
  const mcpUrl = isMcpEnabled(env) ? mcpEndpointUrl(gatewayBaseUrl) : null
  const mcpConfig = mcpUrl ? { url: mcpUrl, token: String(args.token ?? '').trim() || null } : null

  let wroteConfig = false
  let wroteMcp = false
  try {
    fs.mkdirSync(hostDir, { recursive: true })
  } catch (err) {
    return {
      kind,
      hostDir: null,
      containerDir,
      wroteConfig: false,
      wroteMcp: false,
      error: `创建 cli_home 失败：${(err as Error)?.message ?? String(err)}`,
    }
  }

  try {
    if (kind === 'codex' && gatewayBaseUrl) {
      const toml = codexConfigToml({
        cfg: {
          provider: String(args.provider ?? '').trim() || 'openai',
          base_url: gatewayBaseUrl,
          model: String(args.model ?? '').trim(),
        },
      })
      // 每次都重写：刷新网关地址（服务重启后端口会变）
      fs.writeFileSync(path.join(hostDir, 'config.toml'), toml, 'utf8')
      wroteConfig = true
      if (mcpConfig) {
        // 在刚写好的 base 上追加 `[mcp_servers.paper_factory]`（只写变量名，不写令牌本体）
        writeCodexMcpConfig(hostDir, mcpConfig)
        wroteMcp = true
      }
    } else if (kind === 'claude_code') {
      // 幂等预置 `.claude.json`：跳过首启 onboarding 与“信任此目录”确认
      // （非交互 `-p` 与交互 TUI 共用同一份会话级 CLAUDE_CONFIG_DIR）
      ensureClaudeOnboardingConfig(hostDir, { projectPaths: [CLI_TUI_CONTAINER_WORKSPACE] })
      wroteConfig = true
      if (mcpConfig) {
        writeClaudeMcpConfig(hostDir, mcpConfig)
        wroteMcp = true
      }
    } else if (kind === 'dsh' && mcpConfig) {
      // dsh 读环境变量；同时写一份标准 mcp-config.json 供兼容版本读取
      writeClaudeMcpConfig(hostDir, mcpConfig)
      wroteMcp = true
    }
  } catch (err) {
    return {
      kind,
      hostDir,
      containerDir,
      wroteConfig,
      wroteMcp,
      error: `写入 CLI 配置失败：${(err as Error)?.message ?? String(err)}`,
    }
  }

  return { kind, hostDir, containerDir, wroteConfig, wroteMcp }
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
