/**
 * 本地模型动态环境变量 / 临时配置注入
 *
 * 外部 CLI 默认只认自己的配置目录（`~/.codex` / `~/.claude`）。为了让它们跑**本项目配置的
 * LLM 端点**（vLLM / Ollama / LM Studio / 任意 OpenAI 兼容网关），这里为**当前子进程**生成
 * 隔离环境：
 * - Codex CLI：临时 `CODEX_HOME`（内含按端生成的 `config.toml`）+ `OPENAI_API_KEY`；
 * - Claude Code：`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL`；
 * - Custom CLI：`PF_LLM_*` + `OPENAI_*` + `ANTHROPIC_*` 全量注入。
 *
 * 硬约束：
 * 1. **绝不修改宿主机 `~/.codex` / `~/.claude`**（临时目录在 `finally` 里删）；
 * 2. **绝不**在日志 / 错误消息里出现明文 `api_key`（`redactSecret` / `scrubSecrets`）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { LlmCallConfig } from '../../llm/types'
import {
  getActiveGateway,
  type GatewayTokenHandle,
  type GatewayUsage,
  type LlmGateway,
} from '../../llm/gateway'
import type { AgentRunnerKind } from './types'

/** 本地端点几乎都不校验 key；但 Codex / Claude CLI 缺 key 会拒绝启动，所以给占位值 */
export const LOCAL_PLACEHOLDER_API_KEY = 'local-no-key'

export interface LocalModelEnvResult {
  /** 只作用于当前子进程的增量环境（调用方与 `process.env` 合并） */
  env: Record<string, string>
  /** 清理临时目录（幂等；在 `finally` 里 await） */
  cleanup: () => Promise<void>
  /** 日志用摘要（**只有键名与脱敏值**） */
  summary: {
    kind: AgentRunnerKind
    injected: string[]
    temp_dir: string | null
    files: string[]
    /** 端点是否看起来像本地模型（127.0.0.1 / localhost / ::1 / 常见本地端口） */
    local_endpoint: boolean
    key_source: 'endpoint' | 'placeholder' | 'none'
  }
  /** 临时目录（Codex 的 CODEX_HOME；其它 Runner 为 null） */
  tempDir: string | null
}

const SECRET_ENV_PATTERN = /(key|token|secret|password|passwd|credential)/i

/** 脱敏：永远不返回明文（只透露是否为空与长度量级） */
export function redactSecret(value: string | null | undefined): string {
  const text = String(value ?? '')
  if (!text) return '(empty)'
  if (text.length <= 4) return '***'
  return `***(${text.length})`
}

/** 把可能泄漏的密钥从任意文本里抹掉（stderr / 错误消息出口统一过一遍） */
export function scrubSecrets(text: string, secrets: Array<string | null | undefined>): string {
  let out = String(text ?? '')
  for (const secret of secrets) {
    const value = String(secret ?? '')
    if (value.length < 4) continue
    out = out.split(value).join('[redacted]')
  }
  return out
}

/** 端点是否像本地模型（用于文档提示与日志，不改变行为） */
export function isLocalEndpoint(baseUrl: string | null | undefined): boolean {
  const url = String(baseUrl ?? '').toLowerCase()
  if (!url) return false
  return (
    url.includes('127.0.0.1') ||
    url.includes('localhost') ||
    url.includes('0.0.0.0') ||
    url.includes('[::1]') ||
    url.includes('host.docker.internal') ||
    /:(11434|1234|8000|8080|3000|5000|9000|4000)\b/.test(url)
  )
}

/** TOML basic string（JSON 的转义是 TOML 基本字符串的子集） */
function tomlString(value: string): string {
  return JSON.stringify(String(value ?? ''))
}

export interface CodexConfigTomlArgs {
  cfg: Pick<LlmCallConfig, 'provider' | 'base_url' | 'model'>
}

/**
 * 生成 Codex 的 `config.toml`：
 * 自定义 `model_provider` + `wire_api = "chat"`（本地 OpenAI 兼容端点走 chat completions）。
 * 只有官方 OpenAI 端点才用 `responses`。
 */
export function codexConfigToml(args: CodexConfigTomlArgs): string {
  const provider = String(args.cfg.provider ?? '').toLowerCase()
  const baseUrl = String(args.cfg.base_url ?? '').trim()
  const officialOpenAI = provider === 'openai' && /(^|[/.])api\.openai\.com/i.test(baseUrl)
  const wireApi = officialOpenAI ? 'responses' : 'chat'
  return [
    '# 由 Paper Factory 为本次步骤生成（跑完即删；不会写入宿主 ~/.codex）',
    `model = ${tomlString(args.cfg.model)}`,
    'model_provider = "pf_endpoint"',
    '',
    '[model_providers.pf_endpoint]',
    'name = "Paper Factory LLM endpoint"',
    `base_url = ${tomlString(baseUrl)}`,
    `wire_api = ${tomlString(wireApi)}`,
    'env_key = "OPENAI_API_KEY"',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    'stream_idle_timeout_ms = 300000',
    '',
  ].join('\n')
}

/** Codex CLI 的隔离环境（写临时 CODEX_HOME/config.toml） */
export function buildCodexLocalModelEnv(args: {
  cfg: Pick<LlmCallConfig, 'provider' | 'base_url' | 'api_key' | 'model'>
  /** 临时 CODEX_HOME 的父目录（缺省 os.tmpdir()） */
  tempRoot?: string
}): { env: Record<string, string>; tempDir: string; configPath: string; keySource: 'endpoint' | 'placeholder' } {
  const baseRoot = args.tempRoot ?? os.tmpdir()
  fs.mkdirSync(baseRoot, { recursive: true })
  const tempDir = fs.mkdtempSync(path.join(baseRoot, 'pf-codex-home-'))
  const configPath = path.join(tempDir, 'config.toml')
  fs.writeFileSync(configPath, codexConfigToml({ cfg: args.cfg }), 'utf8')

  const apiKey = String(args.cfg.api_key ?? '').trim()
  const keySource: 'endpoint' | 'placeholder' = apiKey ? 'endpoint' : 'placeholder'
  const env: Record<string, string> = {
    CODEX_HOME: tempDir,
    OPENAI_API_KEY: apiKey || LOCAL_PLACEHOLDER_API_KEY,
    PF_LLM_PROVIDER: String(args.cfg.provider ?? ''),
    PF_LLM_BASE_URL: String(args.cfg.base_url ?? ''),
    PF_LLM_MODEL: String(args.cfg.model ?? ''),
  }
  return { env, tempDir, configPath, keySource }
}

/** Claude Code 的本地模型环境（Anthropic 兼容端点） */
export function buildClaudeLocalModelEnv(
  cfg: Pick<LlmCallConfig, 'provider' | 'base_url' | 'api_key' | 'model'>,
  options: { cliHome?: string | null } = {},
): { env: Record<string, string>; keySource: 'endpoint' | 'placeholder' } {
  const apiKey = String(cfg.api_key ?? '').trim()
  const keySource: 'endpoint' | 'placeholder' = apiKey ? 'endpoint' : 'placeholder'
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: String(cfg.base_url ?? ''),
    ANTHROPIC_AUTH_TOKEN: apiKey || LOCAL_PLACEHOLDER_API_KEY,
    ANTHROPIC_MODEL: String(cfg.model ?? ''),
    PF_LLM_PROVIDER: String(cfg.provider ?? ''),
    PF_LLM_BASE_URL: String(cfg.base_url ?? ''),
    PF_LLM_MODEL: String(cfg.model ?? ''),
    // Docker / GPU 容器默认以 root 运行：显式声明沙箱，避免 Claude Code 拒绝 bypassPermissions。
    // 用户仍可用 runnerConfig.env_overrides 覆盖（调用方最后合并）。
    IS_SANDBOX: '1',
    // 离线 / 内网 GPU 宿主机：关闭遥测、错误上报与自动更新检查，避免首启卡顿。
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
  // Phase 2：持久化 CLI Home（`<workspace>/.pf/sessions/<id>/cli_home/claude_code`）
  const home = String(options.cliHome ?? '').trim()
  if (home) env.CLAUDE_CONFIG_DIR = home
  return { env, keySource }
}

/** 任意外部 CLI 的标准注入（DeepSeek Harness / Antigravity / 自研脚本都读这套） */
export function buildCustomCliLocalModelEnv(
  cfg: Pick<LlmCallConfig, 'provider' | 'base_url' | 'api_key' | 'model'>,
): { env: Record<string, string>; keySource: 'endpoint' | 'placeholder' } {
  const apiKey = String(cfg.api_key ?? '').trim()
  const keySource: 'endpoint' | 'placeholder' = apiKey ? 'endpoint' : 'placeholder'
  const resolved = apiKey || LOCAL_PLACEHOLDER_API_KEY
  const baseUrl = String(cfg.base_url ?? '')
  const env: Record<string, string> = {
    PF_LLM_BASE_URL: baseUrl,
    PF_LLM_API_KEY: resolved,
    PF_LLM_MODEL: String(cfg.model ?? ''),
    PF_LLM_PROVIDER: String(cfg.provider ?? ''),
    OPENAI_BASE_URL: baseUrl,
    OPENAI_API_KEY: resolved,
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_AUTH_TOKEN: resolved,
  }
  return { env, keySource }
}

export interface CreateRunnerEnvArgs {
  kind: AgentRunnerKind
  cfg: Pick<LlmCallConfig, 'provider' | 'base_url' | 'api_key' | 'model'>
  /** 临时目录父目录（测试注入；缺省 os.tmpdir()） */
  tempRoot?: string
  /**
   * 覆盖注入的 base_url（`in_container` 模式会传改写后的 `host.docker.internal` 地址；
   * 网关就绪时会传网关地址）。
   * 缺省 = `cfg.base_url`。
   */
  baseUrlOverride?: string
  /**
   * 覆盖注入的 api_key（**Phase 2 网关**：这里传 `pf_gw_...` 一次令牌，
   * 真实上游 key 只留在宿主进程）。缺省 = `cfg.api_key`。
   */
  apiKeyOverride?: string
  /**
   * Codex 的 `CODEX_HOME` 在 CLI 视角下的路径（容器内是 `/workspace/.pf/...`）。
   * 缺省 = 临时目录的宿主路径。
   */
  codexHomeForCli?: string
  /** Phase 2：持久化 CLI Home（claude `CLAUDE_CONFIG_DIR` / dsh `DSH_HOME`） */
  cliHomeForCli?: string
  /** Phase 2：会话级持久化 Home —— 跑完**不删**（保留 CLI 原生会话文件） */
  keepTempDir?: boolean
}
/** DeepSeek Harness / Antigravity 的厂商前缀注入（键名 `<VENDOR>_API_KEY / _BASE_URL / _MODEL`） */
export function buildVendorLocalModelEnv(
  vendor: 'deepseek' | 'antigravity',
  cfg: Pick<LlmCallConfig, 'provider' | 'base_url' | 'api_key' | 'model'>,
  options: { cliHome?: string | null } = {},
): { env: Record<string, string>; keySource: 'endpoint' | 'placeholder' } {
  const prefix = vendor.toUpperCase()
  const apiKey = String(cfg.api_key ?? '').trim()
  const keySource: 'endpoint' | 'placeholder' = apiKey ? 'endpoint' : 'placeholder'
  const resolved = apiKey || LOCAL_PLACEHOLDER_API_KEY
  const baseUrl = String(cfg.base_url ?? '')
  const env: Record<string, string> = {
    [`${prefix}_API_KEY`]: resolved,
    [`${prefix}_BASE_URL`]: baseUrl,
    [`${prefix}_MODEL`]: String(cfg.model ?? ''),
    PF_LLM_BASE_URL: baseUrl,
    PF_LLM_API_KEY: resolved,
    PF_LLM_MODEL: String(cfg.model ?? ''),
    PF_LLM_PROVIDER: String(cfg.provider ?? ''),
    OPENAI_BASE_URL: baseUrl,
    OPENAI_API_KEY: resolved,
  }
  // Phase 2：持久化 CLI Home（dsh 的原生会话文件放在这里）
  const home = String(options.cliHome ?? '').trim()
  if (home) env.DSH_HOME = home
  return { env, keySource }
}

/**
 * 统一入口：按 Runner 种类生成隔离环境 + 清理句柄。
 * 所有 Runner 都是外部 CLI（CLI-Only），因此每种 kind 都会注入环境；
 * `dsh` / `antigravity` 走厂商前缀（`DEEPSEEK_*` / `ANTIGRAVITY_*`）+ `OPENAI_*` + `PF_LLM_*`。
 */
export async function createRunnerLocalModelEnv(args: CreateRunnerEnvArgs): Promise<LocalModelEnvResult> {
  const kind = args.kind
  const effectiveBaseUrl = String(args.baseUrlOverride ?? args.cfg.base_url ?? '')
  const effectiveApiKey = String(args.apiKeyOverride ?? args.cfg.api_key ?? '')
  const effectiveCfg = { ...args.cfg, base_url: effectiveBaseUrl, api_key: effectiveApiKey }
  const localEndpoint = isLocalEndpoint(effectiveBaseUrl)
  const keepTempDir = args.keepTempDir === true
  if (kind === 'codex') {
    const built = buildCodexLocalModelEnv({
      cfg: effectiveCfg,
      ...(args.tempRoot ? { tempRoot: args.tempRoot } : {}),
    })
    // CLI 视角的 CODEX_HOME：容器内必须是 `/workspace/.pf/tmp/...`，宿主机是临时目录绝对路径
    const codexHome = args.codexHomeForCli?.trim() || built.tempDir
    const env: Record<string, string> = { ...built.env, CODEX_HOME: codexHome }
    return {
      env,
      tempDir: built.tempDir,
      cleanup: async () => {
        if (keepTempDir) return
        try {
          fs.rmSync(built.tempDir, { recursive: true, force: true })
        } catch {
          /* 清理失败不影响主流程 */
        }
      },
      summary: {
        kind,
        injected: Object.keys(env).sort(),
        temp_dir: built.tempDir,
        files: [built.configPath],
        local_endpoint: localEndpoint,
        key_source: built.keySource,
      },
    }
  }

  const built =
    kind === 'claude_code'
      ? buildClaudeLocalModelEnv(effectiveCfg, { cliHome: args.cliHomeForCli })
      : kind === 'dsh'
        ? buildVendorLocalModelEnv('deepseek', effectiveCfg, { cliHome: args.cliHomeForCli })
        : kind === 'antigravity'
          ? buildVendorLocalModelEnv('antigravity', effectiveCfg)
          : buildCustomCliLocalModelEnv(effectiveCfg)
  return {
    env: built.env,
    tempDir: null,
    cleanup: async () => undefined,
    summary: {
      kind,
      injected: Object.keys(built.env).sort(),
      temp_dir: null,
      files: [],
      local_endpoint: localEndpoint,
      key_source: built.keySource,
    },
  }
}

/**
 * 把当前 Runner 的增量环境展开成子进程环境：
 * - 基线 `process.env`（CLI 需要 PATH / HOME 等）；
 * - 本地模型注入（优先级高于宿主环境）；
 * - 配置里的 `env_overrides`（最高优先级，用户显式覆盖）。
 */
export function composeRunnerEnv(
  base: NodeJS.ProcessEnv,
  injected: Record<string, string>,
  overrides?: Record<string, string>,
): NodeJS.ProcessEnv {
  return { ...base, ...injected, ...(overrides ?? {}) }
}

/** 日志用的环境摘要：**只列键名**，敏感键给脱敏标记 */
export function describeRunnerEnv(env: Record<string, string>): Array<{ key: string; value: string }> {
  return Object.keys(env)
    .sort()
    .map((key) => ({ key, value: SECRET_ENV_PATTERN.test(key) ? redactSecret(env[key]) : String(env[key]) }))
}

// ---------------------------------------------------------------------------
// Phase 2：统一 LLM 网关租约（容器零密钥暴露）
// ---------------------------------------------------------------------------

/** CLI 视角的网关接入信息（**只有 `pf_gw_` 令牌，没有真实上游 key**） */
export interface RunnerGatewayLease {
  /** CLI 要写的 `base_url`（`in_container` 时是 `host.docker.internal`） */
  base_url: string
  /** CLI 要写的 `api_key` / `ANTHROPIC_AUTH_TOKEN`（= `pf_gw_...`） */
  api_key: string
  token: string
  /** 网关累计计量（turn 结束后合并进 `AgentStepResult.usage`） */
  usage: () => GatewayUsage
  /** 吊销令牌（幂等，`finally` 调用） */
  revoke: () => void
  /**
   * Phase 5：CLI 通过 MCP `pf_submit_result` 提交并已过 schema 校验的 payload。
   * 只读角色不落盘，Runner 收尾时用它作为最高优先级的交付物。
   */
  submittedResult: () => Record<string, unknown> | null
}

/**
 * 为一次 step / turn 申请网关租约。
 * 网关未启动（离线单测 / 未接线）时返回 `null`，Runner 继续走「直连端点」老路径。
 */
export function leaseRunnerGateway(args: {
  cfg: LlmCallConfig
  inContainer: boolean
  sessionId?: string | null
  runId?: string | null
  stepId?: string | null
  maxTokensBudget?: number | null
  gateway?: LlmGateway | null
  /** Phase 4：MCP 身份上下文（`pf_submit_result` 用；缺省则 MCP 只能做协议层的事） */
  roleId?: string | null
  roleDisplayName?: string | null
  stage?: number | null
  workspacePath?: string | null
  resultPath?: string | null
  outputSchema?: Record<string, unknown> | null
  readOnly?: boolean
}): RunnerGatewayLease | null {
  const gateway = args.gateway ?? getActiveGateway()
  if (!gateway) return null
  const baseUrl = String(args.cfg.base_url ?? '').trim()
  if (!baseUrl) return null
  let handle: GatewayTokenHandle
  try {
    handle = gateway.issueSessionToken({
      sessionId: args.sessionId ?? null,
      runId: args.runId ?? null,
      stepId: args.stepId ?? null,
      profile: { ...args.cfg, base_url: baseUrl },
      maxTokensBudget: args.maxTokensBudget ?? null,
      roleId: args.roleId ?? null,
      roleDisplayName: args.roleDisplayName ?? null,
      stage: args.stage ?? null,
      workspacePath: args.workspacePath ?? null,
      resultPath: args.resultPath ?? null,
      outputSchema: args.outputSchema ?? null,
      readOnly: args.readOnly === true,
      model: args.cfg.model ?? null,
    })
  } catch {
    return null
  }
  return {
    base_url: gateway.baseUrl(args.inContainer),
    api_key: handle.token,
    token: handle.token,
    usage: handle.usage,
    revoke: handle.revoke,
    submittedResult: () => handle.submittedResult(),
  }
}
