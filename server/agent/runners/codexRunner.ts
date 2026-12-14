/**
 * `codex` Runner：非交互调用 Codex CLI（`codex exec --json`），Prompt 走 stdin。
 *
 * 关键决策：
 * - Prompt 从 **stdin** 传入（`codex exec -`），避免 Windows 命令行长度上限；
 * - 沙箱按角色权限档位收紧：只读角色 `--sandbox read-only`，写角色 `workspace-write`；
 * - 本地模型：`localModelEnv` 生成临时 / 会话级持久 `CODEX_HOME`（不碰宿主 `~/.codex`）；
 *   `in_container` 时 `CODEX_HOME` 落在工作区内（容器可见）；
 * - **Phase 2 有状态会话**：从 `thread.started` / `session.created` 捕获 `thread_id`，
 *   下一 turn 用 `codex exec resume <thread_id> --json …` 续接（续接失败自动降级新会话）；
 * - **Phase 2 统一网关**：网关已启动时 `CODEX_HOME/config.toml` 指向本地网关 + `pf_gw_` 令牌，
 *   真实上游 `api_key` 不出宿主进程；
 * - `--json` 的 JSONL 事件流逐行翻译成 `AgentEvent` / `onToken` / `tool_calls` / `usage` / UCIP，
 *   并按 `call_id` 去重（`item.started`/`updated`/`completed` 会重复出现同一个 item）；
 * - 终止：`AbortSignal`（含会话级 SIGINT 中断）或 `budget.maxWallClockMs`。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { LlmUsage } from '../../llm/types'
import type { AgentEvent, AgentStepInput, AgentStepResult, ToolCallRecord } from '../types'
import { probeBinaryVersion, splitBinaryArgs } from './childProcess'
import {
  addUsage,
  buildCliStepResult,
  codexSandboxFlag,
  emptyUsage,
  looksLikeResumeFailure,
  pickUsageFrom,
  requestedCliSessionId,
} from './cliOutcome'
import { finalizeCliStep } from './cliFinalize'
import { createRunnerLocalModelEnv, leaseRunnerGateway, scrubSecrets, type RunnerGatewayLease } from './localModelEnv'
import { describeMcpRegistration, isMcpAvailable, registerMcpForRunner } from './mcpRegister'
import { prepareCliRun } from './cliRun'
import { extractAndValidateCliResult, stepKeyFor, writeCliPrompt } from './promptContract'
import { fileDiffFromCodexItem, planFromCodexItem, thinkingFromCodexItem, UcipChannel } from './ucip'
import type { AgentRunner, AgentRunnerConfig, RunnerProbeResult, RunnerSandboxMode } from './types'
import { RUNNER_DISPLAY_NAMES, resolveSandboxModeForRole } from './types'

export const DEFAULT_CODEX_BINARY = 'codex'

export interface CodexExecArgsInput {
  cwd: string
  sandbox: RunnerSandboxMode
  model?: string
  extraArgs?: string[]
  /** Phase 2：续接既有 thread（`codex exec resume <id> --json …`） */
  resumeThreadId?: string | null
}

/**
 * `codex exec` 的参数表（导出供测试断言）：
 * `codex exec --json --cd <cwd> --ask-for-approval never --sandbox <mode> --skip-git-repo-check [-m model] [...] -`
 * 续接会话时插入子命令：`codex exec resume <thread_id> --json …`。
 */
export function buildCodexExecArgs(args: CodexExecArgsInput): string[] {
  const argv = ['exec']
  const resume = String(args.resumeThreadId ?? '').trim()
  if (resume) argv.push('resume', resume)
  argv.push(
    '--json',
    '--cd',
    args.cwd,
    '--ask-for-approval',
    'never',
    '--sandbox',
    codexSandboxFlag(args.sandbox),
    '--skip-git-repo-check',
  )
  if (args.model) argv.push('--model', args.model)
  argv.push(...(args.extraArgs ?? []))
  // `-` = 从 stdin 读 Prompt
  argv.push('-')
  return argv
}

export interface CodexAccumulator {
  finalText: string
  usage: LlmUsage
  turns: number
  toolCalls: ToolCallRecord[]
  /** 已发射过 `tool_call_started` 的 call_id（`item.started`/`updated`/`completed` 会重复出现同一 id） */
  startedCallIds: Set<string>
  /** 已落库（`toolCalls` + `tool_call_finished`）的 call_id，避免重复计数 */
  finishedCallIds: Set<string>
  /** Phase 2：Codex 原生 thread id（`codex exec resume <id>` 用）；没拿到 = null */
  cliSessionId: string | null
  /** 每个 shell call 已转发过的 `aggregated_output` 长度（UCIP 流式输出只发增量） */
  execOutputLens: Map<string, number>
}

export function createCodexAccumulator(): CodexAccumulator {
  return {
    finalText: '',
    usage: emptyUsage(),
    turns: 0,
    toolCalls: [],
    startedCallIds: new Set<string>(),
    finishedCallIds: new Set<string>(),
    cliSessionId: null,
    execOutputLens: new Map<string, number>(),
  }
}

/** 逐行消费的接线（全部可选：老调用点只传 `onEvent`/`onToken`） */
export interface CodexConsumeHooks {
  onEvent?: (event: AgentEvent) => void
  onToken?: (text: string) => void
  /** Phase 2：UCIP 细粒度事件通道（`input.onUcipEvent` 有接线时才存在） */
  ucip?: UcipChannel
}

let codexCallSeq = 0
function nextCallId(): string {
  codexCallSeq += 1
  return `codex_${Date.now().toString(36)}_${codexCallSeq}`
}

function itemText(item: Record<string, unknown>): string {
  for (const key of ['text', 'aggregated_output', 'content', 'message', 'output']) {
    const value = item[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** Codex 会把 thread/session id 放在不同字段里，尽量都认 */
function sessionIdOf(body: Record<string, unknown>): string {
  const thread = body.thread && typeof body.thread === 'object' ? (body.thread as Record<string, unknown>) : null
  const session = body.session && typeof body.session === 'object' ? (body.session as Record<string, unknown>) : null
  return firstString(body.thread_id, body.session_id, thread?.id, session?.id)
}

/** 生命周期事件：同一 call_id 的 started 只发一次（Codex 会对同一 item 反复发 updated） */
function emitStartedOnce(
  acc: CodexAccumulator,
  hooks: CodexConsumeHooks,
  callId: string,
  name: string,
  preview: string,
): boolean {
  if (acc.startedCallIds.has(callId)) return false
  acc.startedCallIds.add(callId)
  hooks.onEvent?.({ type: 'tool_call_started', call_id: callId, name, args_preview: preview })
  return true
}

/**
 * 逐行消费 Codex 的 JSONL 事件（导出供离线测试）：
 * 文本 → `onToken` / UCIP `cli.assistant.delta`；工具动作 → `AgentEvent.tool_call_started/finished`
 * + UCIP `cli.tool.exec.*` / `cli.file.diff`；`reasoning` → UCIP thinking；plan → UCIP plan；usage 累加。
 */
export function consumeCodexJsonLine(
  line: string,
  acc: CodexAccumulator,
  hooks: CodexConsumeHooks,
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
  const outer = parsed as Record<string, unknown>
  const body =
    outer.msg && typeof outer.msg === 'object' ? (outer.msg as Record<string, unknown>) : outer
  const type = String(body.type ?? outer.type ?? '')

  // Phase 2：会话 id（`thread.started` / `session.created` / `thread.created` …）
  if (type.startsWith('thread.') || type.startsWith('session.')) {
    const sessionId = sessionIdOf(body)
    if (sessionId) acc.cliSessionId = sessionId
  }

  if (type === 'turn.started' || type === 'thread.started' || type === 'agent.turn_started') {
    acc.turns += 1
    hooks.onEvent?.({ type: 'agent_turn_started', turn: acc.turns, history_bytes: 0 })
    return
  }

  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = body.item
    if (!item || typeof item !== 'object') {
      const usage = pickUsageFrom(body)
      if (usage) acc.usage = addUsage(acc.usage, usage)
      return
    }
    const entry = item as Record<string, unknown>
    const itemType = String(entry.type ?? '')

    if (itemType === 'reasoning' || itemType === 'reasoning_summary' || itemType === 'thinking') {
      const thinking = thinkingFromCodexItem(entry)
      if (thinking) hooks.ucip?.thinking(thinking)
      return
    }

    if (itemType === 'plan' || itemType === 'plan_update' || itemType === 'update_plan') {
      const items = planFromCodexItem(entry)
      if (items) hooks.ucip?.plan(items)
      return
    }

    if (itemType === 'agent_message' || itemType === 'assistant_message' || itemType === 'message') {
      const text = itemText(entry)
      if (text) {
        acc.finalText = text
        hooks.onToken?.(text)
        hooks.ucip?.assistantDelta(text)
      }
      return
    }
    if (
      itemType === 'command_execution' ||
      itemType === 'exec_command' ||
      itemType === 'command' ||
      itemType === 'tool_call'
    ) {
      const callId = String(entry.id ?? nextCallId())
      const command = Array.isArray(entry.command)
        ? entry.command.map((part) => String(part)).join(' ')
        : String(entry.command ?? entry.name ?? 'command')
      const done = type === 'item.completed' || entry.status === 'completed'
      const exitCode = typeof entry.exit_code === 'number' ? entry.exit_code : null
      const started = emitStartedOnce(acc, hooks, callId, 'shell', command.slice(0, 200))
      if (started) hooks.ucip?.execStarted({ callId, command })
      // `aggregated_output` 是累计全文：只转发增量，避免前端重复刷同一条命令输出
      const aggregated =
        typeof entry.aggregated_output === 'string'
          ? entry.aggregated_output
          : typeof entry.output === 'string'
            ? entry.output
            : ''
      if (aggregated) {
        const forwarded = acc.execOutputLens.get(callId) ?? 0
        if (aggregated.length > forwarded) {
          acc.execOutputLens.set(callId, aggregated.length)
          hooks.ucip?.execOutput({ callId, stream: 'stdout', chunk: aggregated.slice(forwarded) })
        }
      }
      if (!done || acc.finishedCallIds.has(callId)) return
      acc.finishedCallIds.add(callId)
      hooks.ucip?.execFinished({ callId, exitCode, ok: exitCode === 0 || exitCode === null })
      hooks.onEvent?.({
        type: 'tool_call_finished',
        call_id: callId,
        name: 'shell',
        ok: exitCode === 0 || exitCode === null,
        exit_code: exitCode,
        duration_ms: 0,
        truncated: false,
      })
      acc.toolCalls.push({
        call_id: callId,
        name: 'shell',
        arguments: { command },
        ok: exitCode === 0 || exitCode === null,
        duration_ms: 0,
        turn: Math.max(1, acc.turns),
        exit_code: exitCode,
      })
      return
    }
    if (itemType === 'file_change' || itemType === 'patch_apply') {
      const callId = String(entry.id ?? nextCallId())
      const filePath = String(entry.path ?? entry.file ?? 'workspace')
      const done = type === 'item.completed' || entry.status === 'completed'
      const started = emitStartedOnce(acc, hooks, callId, 'edit', filePath.slice(0, 200))
      if (started) {
        const diff = fileDiffFromCodexItem(entry)
        if (diff) hooks.ucip?.fileDiff({ callId, path: diff.path, action: diff.action, diff: diff.diff ?? null })
      }
      if (!done || acc.finishedCallIds.has(callId)) return
      acc.finishedCallIds.add(callId)
      hooks.onEvent?.({
        type: 'tool_call_finished',
        call_id: callId,
        name: 'edit',
        ok: true,
        exit_code: 0,
        duration_ms: 0,
        truncated: false,
      })
      acc.toolCalls.push({
        call_id: callId,
        name: 'edit',
        arguments: { path: filePath },
        ok: true,
        duration_ms: 0,
        turn: Math.max(1, acc.turns),
        exit_code: 0,
      })
      return
    }
    const text = itemText(entry)
    if (text) {
      hooks.onToken?.(text)
      hooks.ucip?.assistantDelta(text)
    }
    return
  }

  const usage = pickUsageFrom(body)
  if (usage) acc.usage = addUsage(acc.usage, usage)
  if (typeof body.text === 'string' && body.text.trim()) {
    acc.finalText = body.text
    hooks.onToken?.(body.text)
    hooks.ucip?.assistantDelta(body.text)
  }
}

/** 容器内用的命令名（`binary` 可能是宿主绝对路径或 `node x.js` 包装命令） */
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

export const codexRunner: AgentRunner = {
  kind: 'codex',

  async probe(config: Partial<AgentRunnerConfig> = {}): Promise<RunnerProbeResult> {
    const binary = config.binary?.trim() || DEFAULT_CODEX_BINARY
    const probed = probeBinaryVersion(binary, { args: ['--version'] })
    return {
      kind: 'codex',
      display_name: RUNNER_DISPLAY_NAMES.codex,
      available: probed.available,
      binary: probed.binary,
      version: probed.version,
      message: probed.available
        ? '已安装：支持 --json 事件流、--sandbox、exec resume、自定义 CODEX_HOME（本地模型 / 统一网关）'
        : (probed.message ?? `未找到 ${binary}：请安装 Codex CLI 或配置 binary 路径`),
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
    const sandbox = resolveSandboxModeForRole(input.role.role_id, runnerConfig)
    const readOnly = sandbox === 'read_only'
    const ucip = new UcipChannel(input.onUcipEvent)
    // 只有「同一个 CLI 产生的会话 id」才复用（跨 CLI 切换后旧 id 无意义）
    const resumeThreadId = requestedCliSessionId(input, 'codex')
    ucip.turnStarted({
      turn: 1,
      runnerKind: 'codex',
      model: input.cfg.model,
      cliSessionId: resumeThreadId,
    })

    const { paths, prompt } = writeCliPrompt(input, {
      workspaceRoot: ctx.workspaceRoot,
      runId: input.run.run_id,
      stepKey,
      view: ctx.inContainer ? 'container' : 'host',
      options: {
        runnerKind: 'codex',
        model: input.cfg.model,
        baseUrl: ctx.effectiveBaseUrl,
        readOnly,
        // Phase 4：MCP 可用时 Prompt 首选 `pf_submit_result`（写 result.json 仍作兜底）
        mcpEnabled: isMcpAvailable(),
      },
    })
    // 上一次尝试可能留下 result.json：必须先删，否则会把旧结果当成新结果
    try {
      fs.rmSync(paths.resultPath, { force: true })
    } catch {
      /* ignore */
    }

    const notes: string[] = [`sandbox=${codexSandboxFlag(sandbox)}`, `target=${ctx.target}`]
    // Phase 2：会话级持久 CODEX_HOME（保留 CLI 原生会话文件，供 `exec resume` 用）
    const sessionHome = ctx.sessionHome('codex')
    const containerHome = !sessionHome && ctx.inContainer ? ctx.tempDir('codex-home') : null
    const lease = leaseRunnerGateway({
      cfg: input.cfg,
      inContainer: ctx.inContainer,
      sessionId: input.sessionId,
      runId: input.run.run_id,
      stepId: stepKey,
      maxTokensBudget: input.goal?.token_budget
        ? Math.max(0, input.goal.token_budget - (input.goal.tokens_used ?? 0))
        : null,
      // Phase 4：MCP 身份上下文（`pf_submit_result` 该写哪个 result.json / 用哪份 schema）
      roleId: input.role.role_id,
      roleDisplayName: input.role.display_name ?? null,
      stage: input.run.stage ?? null,
      workspacePath: ctx.workspaceRoot,
      resultPath: readOnly ? null : ctx.paths.resultPath,
      outputSchema: input.role.output_schema ?? null,
      readOnly,
    })
    if (lease) notes.push(`gateway=${lease.base_url}`)
    const codexHomeHost = sessionHome?.hostDir ?? containerHome?.hostDir
    const codexHomeCli = sessionHome?.cliDir ?? containerHome?.cliDir

    const localEnv = await createRunnerLocalModelEnv({
      kind: 'codex',
      cfg: input.cfg,
      baseUrlOverride: lease?.base_url ?? ctx.effectiveBaseUrl,
      ...(lease ? { apiKeyOverride: lease.api_key } : {}),
      ...(codexHomeHost ? { tempRoot: codexHomeHost } : {}),
      ...(codexHomeCli ? { codexHomeForCli: codexHomeCli } : {}),
      ...(sessionHome ? { keepTempDir: true } : {}),
    })

    // Phase 4：把平台 MCP 工具挂进本次的 `CODEX_HOME/config.toml`
    // （只写 `bearer_token_env_var` 变量名，令牌本体走 PF_MCP_TOKEN 环境变量）
    const mcp = registerMcpForRunner({
      kind: 'codex',
      cliHomeHostDir: codexHomeHost ?? null,
      cliHomeCliPath: codexHomeCli ?? null,
      gatewayBaseUrl: lease?.base_url ?? null,
      token: lease?.api_key ?? null,
    })
    notes.push(describeMcpRegistration(mcp))

    const hooks: CodexConsumeHooks = {
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
      ...(input.onToken ? { onToken: input.onToken } : {}),
      ...(ucip.enabled ? { ucip } : {}),
    }

    const runOnce = async (threadId: string | null) => {
      const acc = createCodexAccumulator()
      const execArgs = buildCodexExecArgs({
        cwd: ctx.cliCwd,
        sandbox,
        ...(input.cfg.model ? { model: input.cfg.model } : {}),
        ...(runnerConfig.extra_args ? { extraArgs: runnerConfig.extra_args } : {}),
        ...(threadId ? { resumeThreadId: threadId } : {}),
      })
      const hostArgv = [...splitBinaryArgs(runnerConfig.binary, DEFAULT_CODEX_BINARY), ...execArgs]
      const containerArgv = [containerBinaryName(runnerConfig.binary, DEFAULT_CODEX_BINARY), ...execArgs]
      const child = await ctx.run({
        hostArgv,
        containerArgv,
        injectedEnv: { ...localEnv.env, ...mcp.env, ...(runnerConfig.env_overrides ?? {}) },
        stdin: prompt,
        onStdoutLine: (line) => consumeCodexJsonLine(line, acc, hooks),
        onStderrLine: (line) => {
          const clean = scrubSecrets(line, [input.cfg.api_key])
          input.onToken?.(`[codex:stderr] ${clean}\n`)
          ucip.execOutput({ callId: 'cli:stderr', stream: 'stderr', chunk: clean + '\n' })
        },
      })
      return { acc, child }
    }

    try {
      let attempt = await runOnce(resumeThreadId)
      let resumedWith = resumeThreadId
      if (resumeThreadId && !attempt.child.ok) {
        const evidence = `${attempt.child.stderr}\n${attempt.child.stdout}\n${attempt.acc.finalText}`
        if (looksLikeResumeFailure(evidence)) {
          // 会话文件可能已被清理：降级为新会话，别让用户卡在「永远续不上」
          input.onToken?.(`[codex] resume ${resumeThreadId} 失败，已降级为新会话\n`)
          notes.push('resume=failed(reset)')
          attempt = await runOnce(null)
          resumedWith = null
        }
      } else if (resumeThreadId) {
        notes.push(`resume=${resumeThreadId}`)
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
        notes: [
          ...notes,
          ...(readOnly ? ['delivery=stdout-json(只读角色不写文件)'] : []),
          ...(sessionHome ? ['cli_home=persistent'] : []),
        ],
        usage: merged.usage,
        ...(input.onToken ? { onToken: input.onToken } : {}),
      })
      return buildCliStepResult({
        input,
        runnerKind: 'codex',
        paths,
        prompt,
        child,
        ...finalized,
        toolCalls: acc.toolCalls,
        turns: acc.turns,
        secrets: [input.cfg.api_key],
        cliSessionId,
        cliRunnerKind: 'codex',
      })
    } finally {
      lease?.revoke()
      await localEnv.cleanup()
      ctx.cleanup()
    }
  },
}

export default codexRunner
