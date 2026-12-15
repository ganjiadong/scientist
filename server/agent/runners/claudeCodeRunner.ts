/**
 * `claude_code` Runner：非交互调用 Claude Code CLI
 * （`claude -p --output-format stream-json --verbose`，cwd = 工作区根目录，Prompt 走 stdin）。
 *
 * 权限策略：
 * - 只读角色 → `--allowedTools Read,Grep,Glob`，且 Prompt 层明确禁止写文件（含 `result.json`）；
 * - 写角色 → `--permission-mode bypassPermissions`（非交互不卡在确认提示上）。
 *
 * 协议适配（三级回落）：
 * 1. **统一网关**已启动 → `ANTHROPIC_BASE_URL` 指向本地网关 + `pf_gw_` 令牌（真实 key 不出宿主）；
 * 2. 网关未启动且端点是 OpenAI 兼容 → 本步骤独占的 OpenAI→Anthropic 桥接（`anthropicBridge.ts`）；
 * 3. 端点本身就是 Anthropic 兼容 → 直接透传。
 *
 * Phase 2 有状态会话：从 `system` / `result` 帧捕获 `session_id`，下一 turn 追加 `--resume <id>`
 * （续接失败自动降级为新会话）。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { LlmUsage } from '../../llm/types'
import type { AgentEvent, AgentStepInput, AgentStepResult, ToolCallRecord } from '../types'
import { startAnthropicBridge, type AnthropicBridgeHandle } from './anthropicBridge'
import { probeBinaryVersion, splitBinaryArgs } from './childProcess'
import {
  addUsage,
  buildCliStepResult,
  emptyUsage,
  looksLikeResumeFailure,
  pickUsageFrom,
  requestedCliSessionId,
} from './cliOutcome'
import { finalizeCliStep } from './cliFinalize'
import { ensureClaudeOnboardingConfig } from './claudeHome'
import {
  buildClaudeLocalModelEnv,
  leaseRunnerGateway,
  scrubSecrets,
  type RunnerGatewayLease,
} from './localModelEnv'
import { MCP_SERVER_KEY } from './mcpConfig'
import { describeMcpRegistration, isMcpAvailable, registerMcpForRunner } from './mcpRegister'
import { prepareCliRun } from './cliRun'
import { extractAndValidateCliResult, stepKeyFor, writeCliPrompt } from './promptContract'
import {
  UcipChannel,
  fileDiffFromClaudeTool,
  planFromClaudeTodoWrite,
  thinkingFromClaudeBlock,
} from './ucip'
import type { AgentRunner, AgentRunnerConfig, RunnerProbeResult } from './types'
import { RUNNER_DISPLAY_NAMES, resolveSandboxModeForRole } from './types'

export const DEFAULT_CLAUDE_BINARY = 'claude'
/** 只读角色允许的 Claude Code 内置工具集 */
export const CLAUDE_READ_ONLY_TOOLS = 'Read,Grep,Glob'
/**
 * 只读角色额外允许的 Paper Factory MCP 工具：
 * - 提交结果 / 读取阶段上下文 / 上报阻塞都是只读语义；
 * - **刻意不含 `pf_share_pull`**（它会往工作区搬运文件，只读角色不应拥有写路径）。
 */
export const CLAUDE_READ_ONLY_MCP_TOOLS = [
  `mcp__${MCP_SERVER_KEY}__pf_submit_result`,
  `mcp__${MCP_SERVER_KEY}__pf_get_stage_context`,
  `mcp__${MCP_SERVER_KEY}__pf_report_blocked`,
] as const

export interface ClaudeArgsInput {
  model?: string
  readOnly: boolean
  extraArgs?: string[]
  /** Phase 2：续接既有会话（`--resume <session_id>`） */
  resumeSessionId?: string | null
  /** Phase 4：MCP 配置路径（`--mcp-config <path>`；claude code 用它加载平台工具） */
  mcpConfigPath?: string | null
}

/** `claude -p --output-format stream-json --verbose ...`（导出供测试断言） */
export function buildClaudeArgs(args: ClaudeArgsInput): string[] {
  const argv = ['-p', '--output-format', 'stream-json', '--verbose']
  const resume = String(args.resumeSessionId ?? '').trim()
  // Phase 4：MCP（平台工具）配置；只有注册成功时才带这个参数
  const mcpConfigPath = String(args.mcpConfigPath ?? '').trim()
  if (mcpConfigPath) argv.push('--mcp-config', mcpConfigPath)
  if (resume) argv.push('--resume', resume)
  if (args.model) argv.push('--model', args.model)
  if (args.readOnly) {
    // 挂了 MCP 时必须显式放行平台只读工具，否则 --allowedTools 会把 MCP 调用一并挡掉
    const allowedTools = mcpConfigPath
      ? [CLAUDE_READ_ONLY_TOOLS, ...CLAUDE_READ_ONLY_MCP_TOOLS].join(',')
      : CLAUDE_READ_ONLY_TOOLS
    argv.push('--allowedTools', allowedTools)
  } else {
    argv.push('--permission-mode', 'bypassPermissions')
  }
  argv.push(...(args.extraArgs ?? []))
  return argv
}

/**
 * 是否需要协议桥接：`provider` 已是 Anthropic（原生 Messages 端点）时不需要，
 * 其它（openai / openai_compatible / local / vllm / ollama / 空）一律需要。
 */
export function shouldUseAnthropicBridge(provider: string | null | undefined): boolean {
  return !String(provider ?? '').trim().toLowerCase().includes('anthropic')
}

/** 容器内访问宿主桥接的地址（`host.docker.internal` 由 `dockerRuntime` 的 `--add-host` 提供） */
export function bridgeUrlForTarget(handle: Pick<AnthropicBridgeHandle, 'port'>, inContainer: boolean): string {
  return inContainer
    ? `http://host.docker.internal:${handle.port}`
    : `http://127.0.0.1:${handle.port}`
}

export interface ClaudeAccumulator {
  finalText: string
  usage: LlmUsage
  turns: number
  toolCalls: ToolCallRecord[]
  /** tool_use id → 名字（`user` 消息里的 tool_result 靠它回填） */
  pendingTools: Map<string, string>
  /** 已按 shell 处理过的 tool_use id（tool_result 时补 `cli.tool.exec.finished`） */
  execCallIds: Set<string>
  /** Phase 2：Claude Code 原生 session id（`--resume <id>` 用） */
  cliSessionId: string | null
}

export function createClaudeAccumulator(): ClaudeAccumulator {
  return {
    finalText: '',
    usage: emptyUsage(),
    turns: 0,
    toolCalls: [],
    pendingTools: new Map(),
    execCallIds: new Set(),
    cliSessionId: null,
  }
}

/** 逐行消费的接线（全部可选：老调用点只传 `onEvent`/`onToken`） */
export interface ClaudeConsumeHooks {
  onEvent?: (event: AgentEvent) => void
  onToken?: (text: string) => void
  ucip?: UcipChannel
}

let claudeCallSeq = 0
function nextCallId(): string {
  claudeCallSeq += 1
  return `claude_${Date.now().toString(36)}_${claudeCallSeq}`
}

function contentBlocks(message: unknown): Array<Record<string, unknown>> {
  if (!message || typeof message !== 'object') return []
  const content = (message as Record<string, unknown>).content
  if (!Array.isArray(content)) return []
  return content.filter((block): block is Record<string, unknown> => Boolean(block) && typeof block === 'object')
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          const text = (part as { text?: unknown }).text
          if (typeof text === 'string') return text
        }
        return ''
      })
      .filter((part) => part.length > 0)
      .join('\n')
  }
  return ''
}

/** `Bash` 工具的 shell 命令（`{ command }`） */
function shellCommandOf(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const args = input as Record<string, unknown>
  return asText(args.command) || asText(args.cmd) || ''
}

/**
 * 逐行消费 Claude Code 的 `stream-json`（导出供离线测试）：
 * - `system` / `result` → 捕获 `session_id`；
 * - `assistant` 的 text/thinking 块 → `onToken` / UCIP delta / thinking；
 *   `tool_use` → `tool_call_started` + UCIP（Bash → exec，TodoWrite → plan，Edit/Write → diff）；
 * - `user` 的 `tool_result` → `tool_call_finished` + UCIP exec finished；
 * - `result` → 最终文本 + usage（`total_cost_usd` 等字段忽略，成本由宿主按 token 计）。
 */
export function consumeClaudeJsonLine(
  line: string,
  acc: ClaudeAccumulator,
  hooks: ClaudeConsumeHooks,
): void {
  const trimmed = String(line ?? '').trim()
  if (!trimmed) return
  if (!trimmed.startsWith('{')) {
    hooks.onToken?.(trimmed + '\n')
    hooks.ucip?.assistantDelta(trimmed + '\n')
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    hooks.onToken?.(trimmed + '\n')
    hooks.ucip?.assistantDelta(trimmed + '\n')
    return
  }
  if (!parsed || typeof parsed !== 'object') return
  const event = parsed as Record<string, unknown>
  const type = String(event.type ?? '')

  // Phase 2：会话 id（`system` / `result` / 任意帧上的 session_id 都认）
  const frameSessionId = String(event.session_id ?? '').trim()
  if (frameSessionId) acc.cliSessionId = frameSessionId

  if (type === 'system') return

  if (type === 'assistant') {
    acc.turns += 1
    hooks.onEvent?.({ type: 'agent_turn_started', turn: acc.turns, history_bytes: 0 })
    const message = event.message
    const usage = pickUsageFrom(message)
    if (usage) acc.usage = addUsage(acc.usage, usage)
    for (const block of contentBlocks(message)) {
      const blockType = String(block.type ?? '')
      if (blockType === 'text' && typeof block.text === 'string' && block.text.trim()) {
        acc.finalText = block.text
        hooks.onToken?.(block.text)
        hooks.ucip?.assistantDelta(block.text)
        continue
      }
      if (blockType === 'thinking' || blockType === 'redacted_thinking') {
        const thinking = thinkingFromClaudeBlock(block)
        if (thinking) hooks.ucip?.thinking(thinking)
        continue
      }
      if (blockType === 'tool_use') {
        const callId = String(block.id ?? nextCallId())
        const name = String(block.name ?? 'tool')
        acc.pendingTools.set(callId, name)
        hooks.onEvent?.({
          type: 'tool_call_started',
          call_id: callId,
          name,
          args_preview: JSON.stringify(block.input ?? {}).slice(0, 200),
        })
        if (name === 'TodoWrite') {
          const plan = planFromClaudeTodoWrite(block.input)
          if (plan) hooks.ucip?.plan(plan)
        }
        const diff = fileDiffFromClaudeTool(name, block.input)
        if (diff) {
          hooks.ucip?.fileDiff({ callId, path: diff.path, action: diff.action, diff: diff.diff ?? null })
        }
        if (name === 'Bash' || name === 'BashOutput') {
          acc.execCallIds.add(callId)
          const command = shellCommandOf(block.input)
          if (command) hooks.ucip?.execStarted({ callId, command })
        }
      }
    }
    return
  }

  if (type === 'user') {
    for (const block of contentBlocks(event.message)) {
      if (String(block.type ?? '') !== 'tool_result') continue
      const callId = String(block.tool_use_id ?? nextCallId())
      const name = acc.pendingTools.get(callId) ?? 'tool'
      const isError = Boolean(block.is_error)
      const output = asText(block.content)
      if (acc.execCallIds.has(callId)) {
        if (output) hooks.ucip?.execOutput({ callId, stream: 'stdout', chunk: output })
        hooks.ucip?.execFinished({ callId, exitCode: isError ? 1 : 0, ok: !isError })
        acc.execCallIds.delete(callId)
      }
      hooks.onEvent?.({
        type: 'tool_call_finished',
        call_id: callId,
        name,
        ok: !isError,
        exit_code: isError ? 1 : 0,
        duration_ms: 0,
        truncated: false,
      })
      acc.toolCalls.push({
        call_id: callId,
        name,
        arguments: {},
        ok: !isError,
        duration_ms: 0,
        turn: Math.max(1, acc.turns),
        exit_code: isError ? 1 : 0,
      })
      acc.pendingTools.delete(callId)
    }
    return
  }

  if (type === 'result') {
    if (typeof event.result === 'string' && event.result.trim()) {
      acc.finalText = event.result
      hooks.onToken?.(event.result)
    }
    const usage = pickUsageFrom(event)
    if (usage) acc.usage = addUsage(acc.usage, usage)
    return
  }

  const usage = pickUsageFrom(event)
  if (usage) acc.usage = addUsage(acc.usage, usage)
  if (typeof event.text === 'string' && event.text.trim()) {
    acc.finalText = event.text
    hooks.onToken?.(event.text)
    hooks.ucip?.assistantDelta(event.text)
  }
}

/** 容器内用的命令名（`binary` 可能是宿主绝对路径或包装命令） */
function containerBinaryName(binary: string | undefined, fallback: string): string {
  const first = splitBinaryArgs(binary, fallback)[0] ?? fallback
  const base = path.basename(first.replace(/\\/g, '/'))
  return base || fallback
}

/** 网关精确计量优先于 CLI stdout 估算 */
function mergeUsage(cliUsage: LlmUsage, lease: RunnerGatewayLease | null): {
  usage: LlmUsage
  source: 'gateway' | 'cli'
  cached: number
} {
  const gatewayUsage = lease?.usage()
  if (gatewayUsage && gatewayUsage.requests_count > 0) {
    return {
      usage: {
        input_tokens: gatewayUsage.input_tokens,
        output_tokens: gatewayUsage.output_tokens,
        cached_input_tokens: gatewayUsage.cached_input_tokens,
      },
      source: 'gateway',
      cached: gatewayUsage.cached_input_tokens,
    }
  }
  return { usage: cliUsage, source: 'cli', cached: cliUsage.cached_input_tokens ?? 0 }
}

export const claudeCodeRunner: AgentRunner = {
  kind: 'claude_code',

  async probe(config: Partial<AgentRunnerConfig> = {}): Promise<RunnerProbeResult> {
    const binary = config.binary?.trim() || DEFAULT_CLAUDE_BINARY
    const probed = probeBinaryVersion(binary, { args: ['--version'] })
    return {
      kind: 'claude_code',
      display_name: RUNNER_DISPLAY_NAMES.claude_code,
      available: probed.available,
      binary: probed.binary,
      version: probed.version,
      message: probed.available
        ? '已安装：支持 stream-json、--resume、--allowedTools / --permission-mode；OpenAI 兼容端点自动经统一网关桥接'
        : (probed.message ?? `未找到 ${binary}：请安装 Claude Code CLI 或配置 binary 路径`),
      features: {
        host_workspace: true,
        in_container: true,
        structured_output: true,
        streaming_events: true,
        local_model_env: true,
        sandbox_control: true,
      },
      checked_at: new Date().toISOString(),
    }
  },

  async run(input: AgentStepInput, runnerConfig: AgentRunnerConfig): Promise<AgentStepResult> {
    const stepKey = stepKeyFor({
      roleId: input.role.role_id,
      stage: input.run.stage ?? null,
      scopeKey: input.run.session_id ?? input.run.run_id,
    })
    const ctx = prepareCliRun(input, runnerConfig, stepKey)
    const readOnly = resolveSandboxModeForRole(input.role.role_id, runnerConfig) === 'read_only'
    const ucip = new UcipChannel(input.onUcipEvent)
    const resumeSessionId = requestedCliSessionId(input, 'claude_code')
    ucip.turnStarted({
      turn: 1,
      runnerKind: 'claude_code',
      model: input.cfg.model,
      cliSessionId: resumeSessionId,
    })

    const { paths, prompt } = writeCliPrompt(input, {
      workspaceRoot: ctx.workspaceRoot,
      runId: input.run.run_id,
      stepKey,
      view: ctx.inContainer ? 'container' : 'host',
      options: {
        runnerKind: 'claude_code',
        model: input.cfg.model,
        // 注意：这里给的是「上游端点」，网关 / 桥接地址在下面按需覆盖
        baseUrl: ctx.effectiveBaseUrl,
        readOnly,
        // Phase 4：MCP 可用时 Prompt 首选 `pf_submit_result`（末尾 JSON 代码块仍作兜底）
        mcpEnabled: isMcpAvailable(),
      },
    })
    try {
      fs.rmSync(paths.resultPath, { force: true })
    } catch {
      /* ignore */
    }

    const notes: string[] = [readOnly ? 'permission=read-only(Read,Grep,Glob)' : 'permission=bypassPermissions']
    notes.push(`target=${ctx.target}`)
    const sessionHome = ctx.sessionHome('claude_code')
    if (sessionHome) {
      notes.push('cli_home=persistent')
      // 首次非交互调用前预置最小 onboarding / 信任配置，避免卡在首启确认
      try {
        ensureClaudeOnboardingConfig(sessionHome.hostDir, { projectPaths: [ctx.cliCwd] })
        notes.push('claude_home=onboarding')
      } catch (err) {
        notes.push(`claude_home=onboarding_failed(${(err as Error)?.message ?? String(err)})`)
      }
    }
    const lease = leaseRunnerGateway({
      cfg: input.cfg,
      inContainer: ctx.inContainer,
      sessionId: input.sessionId,
      runId: input.run.run_id,
      stepId: stepKey,
      maxTokensBudget: input.goal?.token_budget
        ? Math.max(0, input.goal.token_budget - (input.goal.tokens_used ?? 0))
        : null,
      // Phase 4：MCP 身份上下文（`pf_submit_result` 的落盘位置 / schema / 只读标记）
      roleId: input.role.role_id,
      roleDisplayName: input.role.display_name ?? null,
      stage: input.run.stage ?? null,
      workspacePath: ctx.workspaceRoot,
      resultPath: readOnly ? null : ctx.paths.resultPath,
      outputSchema: input.role.output_schema ?? null,
      readOnly,
    })

    let bridge: AnthropicBridgeHandle | null = null
    const hooks: ClaudeConsumeHooks = {
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
      ...(input.onToken ? { onToken: input.onToken } : {}),
      ...(ucip.enabled ? { ucip } : {}),
    }
    try {
      // 1) 统一网关（零密钥暴露）→ 2) 本步骤独占桥接 → 3) 原生 Anthropic 端点
      let anthropicBaseUrl: string
      let authToken: string
      if (lease) {
        anthropicBaseUrl = lease.base_url
        authToken = lease.api_key
        notes.push(`gateway=${lease.base_url}`)
      } else if (shouldUseAnthropicBridge(input.cfg.provider)) {
        bridge = await startAnthropicBridge({
          // 桥接进程运行在宿主机：上游必须是宿主机可达的原始地址（容器视图的 host.docker.internal 在 Linux 宿主无法解析）
          baseUrl: input.cfg.base_url,
          apiKey: input.cfg.api_key,
          model: input.cfg.model,
          host: ctx.inContainer ? '0.0.0.0' : '127.0.0.1',
          ...(input.cfg.extra_params ? { extraParams: input.cfg.extra_params } : {}),
        })
        anthropicBaseUrl = bridgeUrlForTarget(bridge, ctx.inContainer)
        authToken = bridge.token
        notes.push('bridge=openai-to-anthropic', `bridge_port=${bridge.port}`)
      } else {
        anthropicBaseUrl = ctx.effectiveBaseUrl
        authToken = input.cfg.api_key
        notes.push('bridge=none(native anthropic endpoint)')
      }

      const localEnv = buildClaudeLocalModelEnv(
        {
          provider: input.cfg.provider,
          base_url: anthropicBaseUrl,
          api_key: authToken,
          model: input.cfg.model,
        },
        { cliHome: sessionHome?.cliDir ?? null },
      )
      // Phase 4：把平台 MCP 工具挂进本次的 `cli_home/claude_code/mcp-config.json`
      // （claude 通过 `--mcp-config <path>` 加载；配置里是本次的 pf_gw_ 令牌，非真实密钥）
      const mcp = registerMcpForRunner({
        kind: 'claude_code',
        cliHomeHostDir: sessionHome?.hostDir ?? null,
        cliHomeCliPath: sessionHome?.cliDir ?? null,
        gatewayBaseUrl: lease?.base_url ?? null,
        token: lease?.api_key ?? null,
      })
      notes.push(describeMcpRegistration(mcp))
      const secrets = [input.cfg.api_key, authToken]

      const runOnce = async (sessionId: string | null) => {
        const acc = createClaudeAccumulator()
        const args = buildClaudeArgs({
          ...(input.cfg.model ? { model: input.cfg.model } : {}),
          readOnly,
          ...(runnerConfig.extra_args ? { extraArgs: runnerConfig.extra_args } : {}),
          ...(sessionId ? { resumeSessionId: sessionId } : {}),
          ...(mcp.extraArgs[1] ? { mcpConfigPath: mcp.extraArgs[1] } : {}),
        })
        const hostArgv = [...splitBinaryArgs(runnerConfig.binary, DEFAULT_CLAUDE_BINARY), ...args]
        const containerArgv = [containerBinaryName(runnerConfig.binary, DEFAULT_CLAUDE_BINARY), ...args]
        const child = await ctx.run({
          hostArgv,
          containerArgv,
          injectedEnv: { ...localEnv.env, ...mcp.env, ...(runnerConfig.env_overrides ?? {}) },
          stdin: prompt,
          onStdoutLine: (line) => consumeClaudeJsonLine(line, acc, hooks),
          onStderrLine: (line) => {
            const clean = scrubSecrets(line, secrets)
            input.onToken?.(`[claude:stderr] ${clean}\n`)
            ucip.execOutput({ callId: 'cli:stderr', stream: 'stderr', chunk: clean + '\n' })
          },
        })
        return { acc, child }
      }

      let attempt = await runOnce(resumeSessionId)
      let resumedWith = resumeSessionId
      if (resumeSessionId && !attempt.child.ok) {
        const evidence = `${attempt.child.stderr}\n${attempt.child.stdout}\n${attempt.acc.finalText}`
        if (looksLikeResumeFailure(evidence)) {
          input.onToken?.(`[claude] resume ${resumeSessionId} 失败，已降级为新会话\n`)
          notes.push('resume=failed(reset)')
          attempt = await runOnce(null)
          resumedWith = null
        }
      } else if (resumeSessionId) {
        notes.push(`resume=${resumeSessionId}`)
      }
      const { acc, child } = attempt
      const cliSessionId = acc.cliSessionId ?? resumedWith
      const extraction = extractAndValidateCliResult({
        resultFilePath: paths.resultPath,
        rawFinalText: acc.finalText || child.stdout,
        role: input.role,
      })
      const merged = mergeUsage(acc.usage, lease)
      ucip.usage({
        inputTokens: merged.usage.input_tokens,
        outputTokens: merged.usage.output_tokens,
        cachedInputTokens: merged.cached,
        source: merged.source,
      })
      if (acc.finalText) ucip.assistantCompleted(acc.finalText)
      ucip.completed({
        ok: child.ok && !child.interrupted,
        cliSessionId,
        durationMs: child.duration_ms,
        ...(child.interrupted ? { error: 'interrupted' } : child.error ? { error: child.error } : {}),
      })
      const finalized = await finalizeCliStep({
        input,
        child,
        extraction,
        finalText: acc.finalText || child.stdout,
        resultFilePath: paths.resultPath,
        // Phase 5：MCP `pf_submit_result` 的内存提交优先（只读角色唯一交付通道）
        mcpSubmittedPayload: lease?.submittedResult() ?? null,
        readOnly,
        violations: ctx.readOnlyViolations,
        notes: [...notes, ...(readOnly ? ['delivery=stdout-json(只读角色不写文件)'] : [])],
        usage: merged.usage,
        ...(input.onToken ? { onToken: input.onToken } : {}),
      })
      return buildCliStepResult({
        input,
        runnerKind: 'claude_code',
        paths,
        prompt,
        child,
        ...finalized,
        toolCalls: acc.toolCalls,
        turns: acc.turns,
        secrets,
        cliSessionId,
        cliRunnerKind: 'claude_code',
      })
    } finally {
      lease?.revoke()
      if (bridge) {
        try {
          await bridge.close()
        } catch {
          /* 关闭失败不影响结果 */
        }
      }
      ctx.cleanup()
    }
  },
}

export default claudeCodeRunner
