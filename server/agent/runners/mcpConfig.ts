/**
 * Phase 4 · 把 Paper Factory MCP Server 注册进各家 CLI 的会话配置
 *
 * 三家 CLI 的挂载方式完全不同，所以统一在这里生成（**零新增依赖**，纯字符串 / JSON）：
 *
 * | CLI | 挂载方式 | 密钥传递 |
 * | --- | --- | --- |
 * | `codex` | `CODEX_HOME/config.toml` 的 `[mcp_servers.paper_factory]` | `bearer_token_env_var = "PF_MCP_TOKEN"`（配置文件里**没有**明文令牌） |
 * | `claude_code` | `cli_home/claude_code/mcp-config.json` + `--mcp-config <path>` | `headers.Authorization`（该目录只在本连接/本步骤内可见） |
 * | `dsh` | `PF_MCP_URL` / `PF_MCP_TOKEN` 环境变量 + 兼容用的 `mcp-config.json` | 环境变量 |
 *
 * 令牌一律是网关的一次性 `pf_gw_<random>`，**永远不是**真实上游 `api_key`。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 显式关闭 MCP（`0` / `false` / `off` / `no`）；**未设置 = 开启**（随统一网关自动生效） */
export const MCP_ENABLED_ENV = 'PAPER_FACTORY_MCP_ENABLED'

/** 网关上的 MCP 端点路径（与 `server/mcp/server.ts::MCP_ENDPOINT_PATH` 一致） */
export const MCP_ENDPOINT_PATH = '/mcp'

/** codex 从环境变量读 Bearer 令牌的变量名 */
export const MCP_TOKEN_ENV_VAR = 'PF_MCP_TOKEN'
/** dsh / 通用客户端读的 URL 变量名 */
export const MCP_URL_ENV_VAR = 'PF_MCP_URL'

/** MCP 服务在 CLI 配置里的名字（`mcp_servers.<name>`） */
export const MCP_SERVER_KEY = 'paper_factory'

export function isMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env[MCP_ENABLED_ENV] ?? '').trim().toLowerCase()
  if (!raw) return true
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
}

/** `<baseUrl>/mcp`；baseUrl 为空 → `null`（网关没起来就别挂 MCP） */
export function mcpEndpointUrl(baseUrl: string | null | undefined): string | null {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!base) return null
  return `${base}${MCP_ENDPOINT_PATH}`
}

export interface McpClientConfig {
  /** `<gatewayBaseUrl>/mcp` */
  url: string
  /** 本次会话 / 步骤专属的 `pf_gw_*` 令牌（只进环境变量或 cli_home 内的配置文件） */
  token: string | null
}

/** TOML 字符串字面量（转义 `\` 与 `"`） */
function tomlString(value: string): string {
  return JSON.stringify(String(value ?? ''))
}

/**
 * codex 的 `[mcp_servers.paper_factory]` 段。
 *
 * 刻意**不写** `bearer_token_env_var` 之外的密钥信息：配置里只有变量名，
 * 令牌本体在 `PF_MCP_TOKEN` 环境变量里（进程结束即消失，不落盘）。
 */
export function codexMcpTomlSection(config: McpClientConfig): string {
  return [
    `[mcp_servers.${MCP_SERVER_KEY}]`,
    'name = "Paper Factory"',
    `url = ${tomlString(config.url)}`,
    `bearer_token_env_var = ${tomlString(MCP_TOKEN_ENV_VAR)}`,
    'startup_timeout_sec = 20',
    'tool_timeout_sec = 300',
    '',
  ].join('\n')
}

/** 把 MCP 段追加到 codex 的 `config.toml` 文本（已存在同名段则先剥掉，避免重复） */
export function appendCodexMcpSection(configToml: string, config: McpClientConfig): string {
  const base = stripCodexMcpSection(configToml)
  const trimmed = base.endsWith('\n') ? base : `${base}\n`
  return `${trimmed}\n${codexMcpTomlSection(config)}`
}

/** 去掉已有的 `[mcp_servers.paper_factory]` 段（到下一个 `[` 表头为止） */
export function stripCodexMcpSection(configToml: string): string {
  const lines = String(configToml ?? '').split(/\r?\n/)
  const out: string[] = []
  let skipping = false
  for (const line of lines) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (header) {
      skipping = header[1] === `mcp_servers.${MCP_SERVER_KEY}`
      if (skipping) continue
    }
    if (!skipping) out.push(line)
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
}

/**
 * claude code 的 MCP 配置（`--mcp-config <file>` 读的标准形状）。
 * 用 `type: "http"` + `headers.Authorization`；令牌来自网关租约，随步骤结束失效。
 */
export function claudeMcpConfigJson(config: McpClientConfig): string {
  const headers: Record<string, string> = config.token
    ? { Authorization: `Bearer ${config.token}` }
    : {}
  return `${JSON.stringify(
    {
      mcpServers: {
        [MCP_SERVER_KEY]: {
          type: 'http',
          url: config.url,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        },
      },
    },
    null,
    2,
  )}\n`
}

/** dsh（以及任何读环境变量的客户端）用的两个变量 */
export function dshMcpEnv(config: McpClientConfig): Record<string, string> {
  return {
    [MCP_URL_ENV_VAR]: config.url,
    ...(config.token ? { [MCP_TOKEN_ENV_VAR]: config.token } : {}),
  }
}

/**
 * CLI 视角的 `mcp-config.json` 路径（**固定用正斜杠**）：
 * `--mcp-config` 的值是给容器内 CLI 看的，Windows 宿主上 `path.join` 会产出反斜杠，
 * 容器里就成了非法路径。
 */
export function claudeMcpConfigPath(cliHomeDir: string): string {
  const dir = String(cliHomeDir ?? '').replace(/[\\/]+$/, '')
  return `${dir}/mcp-config.json`
}

/** 写 claude 的 `mcp-config.json`（目录不存在则创建）；返回绝对路径 */
export function writeClaudeMcpConfig(cliHomeDir: string, config: McpClientConfig): string {
  fs.mkdirSync(cliHomeDir, { recursive: true })
  const target = path.join(cliHomeDir, 'mcp-config.json')
  fs.writeFileSync(target, claudeMcpConfigJson(config), 'utf8')
  return target
}

/** 把 MCP 段并入 codex 的 `config.toml` 文件（文件不存在则先创建；保留原有其它配置） */
export function writeCodexMcpConfig(codexHomeDir: string, config: McpClientConfig): string {
  fs.mkdirSync(codexHomeDir, { recursive: true })
  const target = path.join(codexHomeDir, 'config.toml')
  let existing = ''
  try {
    existing = fs.readFileSync(target, 'utf8')
  } catch {
    existing = ''
  }
  const merged = existing.trim()
    ? appendCodexMcpSection(existing, config)
    : appendCodexMcpSection(
        [
          '# 由 Paper Factory 生成（会话级持久 CODEX_HOME；只含网关地址与变量名，不含任何真实密钥）',
          '',
        ].join('\n'),
        config,
      )
  fs.writeFileSync(target, merged, 'utf8')
  return target
}

/**
 * 脱敏自检：配置文本里不得出现真实上游 key 的常见形状。
 * 单测用它守住「CLI 配置文件永不泄漏密钥」这条硬约束。
 */
export function configLeaksSecret(text: string, secrets: Array<string | null | undefined> = []): boolean {
  const body = String(text ?? '')
  for (const secret of secrets) {
    const value = String(secret ?? '').trim()
    if (value.length >= 8 && body.includes(value)) return true
  }
  // 常见云厂商 key 前缀（`sk-...` / `sk-ant-...` / `AKIA...`）
  return /\bsk-[A-Za-z0-9_-]{16,}/.test(body) || /\bAKIA[0-9A-Z]{16}\b/.test(body)
}
