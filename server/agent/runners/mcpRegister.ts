/**
 * Runner 侧的 MCP 注册（按引擎把配置文件 / 环境变量 / 额外 argv 一次备齐）
 *
 * 为什么单独一个模块：`mcpConfig.ts` 只负责「配置文本长什么样」，
 * 这里负责「这一次步骤到底挂不挂、写到哪个目录、命令行要不要加参数」——
 * 三家 CLI 的差异都收在 `registerMcpForRunner()` 一个函数里，
 * `codexRunner` / `claudeCodeRunner` / `vendorRunner` 各自只做两行接线。
 */
import { getActiveGateway } from '../../llm/gateway'
import {
  MCP_TOKEN_ENV_VAR,
  MCP_URL_ENV_VAR,
  claudeMcpConfigPath,
  dshMcpEnv,
  isMcpEnabled,
  mcpEndpointUrl,
  writeClaudeMcpConfig,
  writeCodexMcpConfig,
  type McpClientConfig,
} from './mcpConfig'

export interface RegisterMcpArgs {
  /** `codex` / `claude_code` / `dsh` / 其它（其它只给通用环境变量） */
  kind: string
  /** 宿主侧 CLI Home 目录（持久化 `cli_home` 或本步骤临时目录）；null = 没有可写目录 */
  cliHomeHostDir: string | null
  /** CLI 视角的同一目录（容器内是 `/workspace/.pf/...`），用于拼 `--mcp-config` 参数 */
  cliHomeCliPath?: string | null
  /** 网关在 CLI 视角的 base url（容器内 `host.docker.internal`）；空 = 不挂 MCP */
  gatewayBaseUrl: string | null
  /** 本步骤一次性 `pf_gw_*` 令牌；空 = 不挂 MCP（没凭证就别让 CLI 去撞 401） */
  token: string | null
  /** 测试注入 MCP 开关 */
  env?: NodeJS.ProcessEnv
}

export interface RegisterMcpResult {
  /** 是否真的挂上了 */
  enabled: boolean
  /** 合并进子进程环境变量（`PF_MCP_URL` / `PF_MCP_TOKEN`） */
  env: Record<string, string>
  /** 追加到 CLI 命令行的参数（claude 的 `--mcp-config <path>`） */
  extraArgs: string[]
  /** 写出的配置文件绝对路径（诊断 / notes 用） */
  configPath: string | null
  /** 为什么没挂（日志用） */
  skippedReason?: string
}

/**
 * 一次调用决定「这个 Runner 这一步骤要不要 MCP、配置写到哪、环境加什么」。
 *
 * - `codex`：`CODEX_HOME/config.toml` 追加 `[mcp_servers.paper_factory]`，
 *   令牌靠 `PF_MCP_TOKEN` 环境变量（配置文件里没有明文）；
 * - `claude_code`：`cli_home/claude_code/mcp-config.json` + `--mcp-config <path>`；
 * - `dsh`：`PF_MCP_URL` / `PF_MCP_TOKEN` 环境变量（另写一份 mcp-config.json 供兼容版本读）；
 * - 其它引擎：只给通用环境变量。
 */
export function registerMcpForRunner(args: RegisterMcpArgs): RegisterMcpResult {
  const empty: RegisterMcpResult = { enabled: false, env: {}, extraArgs: [], configPath: null }
  if (!isMcpEnabled(args.env ?? process.env)) {
    return { ...empty, skippedReason: 'disabled_by_env' }
  }
  const url = mcpEndpointUrl(args.gatewayBaseUrl)
  if (!url) return { ...empty, skippedReason: 'gateway_unavailable' }
  const token = String(args.token ?? '').trim()
  if (!token) return { ...empty, skippedReason: 'no_gateway_token' }

  const config: McpClientConfig = { url, token }
  const hostDir = String(args.cliHomeHostDir ?? '').trim()
  const cliDir = String(args.cliHomeCliPath ?? '').trim() || hostDir
  const genericEnv = { [MCP_URL_ENV_VAR]: url, [MCP_TOKEN_ENV_VAR]: token }

  try {
    if (args.kind === 'codex') {
      const configPath = hostDir ? writeCodexMcpConfig(hostDir, config) : null
      return { enabled: true, env: genericEnv, extraArgs: [], configPath }
    }
    if (args.kind === 'claude_code') {
      const configPath = hostDir ? writeClaudeMcpConfig(hostDir, config) : null
      return {
        enabled: true,
        env: genericEnv,
        extraArgs: configPath ? ['--mcp-config', claudeMcpConfigPath(cliDir)] : [],
        configPath,
      }
    }
    if (args.kind === 'dsh') {
      const configPath = hostDir ? writeClaudeMcpConfig(hostDir, config) : null
      return { enabled: true, env: dshMcpEnv(config), extraArgs: [], configPath }
    }
    return { enabled: true, env: genericEnv, extraArgs: [], configPath: null }
  } catch (err) {
    return {
      ...empty,
      skippedReason: `config_write_failed: ${(err as Error)?.message ?? String(err)}`,
    }
  }
}

/** 「挂了 MCP」写进 `runner_meta.notes` 的一行诊断（不含令牌） */
export function describeMcpRegistration(result: RegisterMcpResult): string {
  if (!result.enabled) return `mcp=off(${result.skippedReason ?? 'unknown'})`
  return result.configPath ? 'mcp=on(config)' : 'mcp=on(env)'
}

/**
 * 平台 MCP 是否**可用**（= 开关没关 + 网关已在跑）。
 *
 * Prompt 在签租约之前就要渲染，所以这里只能看「网关在不在」，
 * 不能等 `registerMcpForRunner()` 的结果；两者都要求 `isMcpEnabled()`，口径一致。
 */
export function isMcpAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isMcpEnabled(env)) return false
  try {
    return getActiveGateway() !== null
  } catch {
    return false
  }
}
