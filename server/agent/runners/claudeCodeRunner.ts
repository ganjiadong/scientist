/**
 * `claude_code` Runner：非交互调用 Claude Code CLI
 * （`claude -p --output-format stream-json --verbose`，cwd = 工作区根目录，Prompt 走 stdin）。
 *
 * 权限策略：
 * - 只读角色 → `--allowedTools Read,Grep,Glob`，且 Prompt 层明确禁止写文件（含 `result.json`）；
 * - 写角色 → `--permission-mode bypassPermissions`（非交互不卡在确认提示上）。
 *
 * 本地模型：Claude 只认 Anthropic Messages 协议。若角色的端点本身就是 Anthropic 兼容
 * （`provider` 含 `anthropic`），直接透传 `ANTHROPIC_BASE_URL`；否则**自动起一个本步骤独占的
 * OpenAI→Anthropic 桥接**（`anthropicBridge.ts`，随机端口 + 一次性 token，`finally` 关闭）。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { LlmUsage } from '../../llm/types'
import type { AgentEvent, AgentStepInput, AgentStepResult, ToolCallRecord } from '../types'
import { startAnthropicBridge, type AnthropicBridgeHandle } from './anthropicBridge'
import { probeBinaryVersion, splitBinaryArgs } from './childProcess'
import { addUsage, buildCliStepResult, emptyUsage, pickUsageFrom } from './cliOutcome'
import { finalizeCliStep } from './cliFinalize'
import { buildClaudeLocalModelEnv, scrubSecrets } from './localModelEnv'
import { prepareCliRun } from './cliRun'
import { extractAndValidateCliResult, stepKeyFor, writeCliPrompt } from './promptContract'
import type { AgentRunner, AgentRunnerConfig, RunnerProbeResult } from './types'
import { RUNNER_DISPLAY_NAMES, resolveSandboxModeForRole } from './types'

export const DEFAULT_CLAUDE_BINARY = 'claude'
/** 只读角色允许的 Claude Code 工具集 */
export const CLAUDE_READ_ONLY_TOOLS = 'Read,Grep,Glob'

export interface ClaudeArgsInput {
  model?: string
  readOnly: boolean
  extraArgs?: string[]
}

/** `claude -p --output-format stream-json --verbose ...`（导出供测试断言） */
export function buildClaudeArgs(args: ClaudeArgsInput): string[] {
  const argv = ['-p', '--output-format', 'stream-json', '--verbose']
  if (args.model) argv.push('--model', args.model)
  if (args.readOnly) {
    argv.push('--allowedTools', CLAUDE_READ_ONLY_TOOLS)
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
}

export function createClaudeAccumulator(): ClaudeAccumulator {
  return { finalText: '', usage: emptyUsage(), turns: 0, toolCalls: [], pendingTools: new Map() }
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

/**
 * 逐行消费 Claude Code 的 `stream-json`（导出供离线测试）：
 * - `assistant` 的 text 块 → `onToken` / finalText；`tool_use` 块 → `tool_call_started`；
 * - `user` 的 `tool_result` → `tool_call_finished`；
 * - `result` → 最终文本 + usage（`total_cost_usd` 等字段忽略，成本由宿主按 token 计）。
 */
export function consumeClaudeJsonLine(
  line: string,
  acc: ClaudeAccumulator,
  hooks: { onEvent?: (event: AgentEvent) => void; onToken?: (text: string) => void },
): void {
  const trimmed = String(line ?? '').trim()
  if (!trimmed) return
  if (!trimmed.startsWith('{')) {
    hooks.onToken?.(trimmed + '\n')
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    hooks.onToken?.(trimmed + '\n')
    return
  }
  if (!parsed || typeof parsed !== 'object') return
  const event = parsed as Record<string, unknown>
  const type = String(event.type ?? '')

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
  }
}

/** 容器内用的命令名（`binary` 可能是宿主绝对路径或包装命令） */
function containerBinaryName(binary: string | undefined, fallback: string): string {
  const first = splitBinaryArgs(binary, fallback)[0] ?? fallback
  const base = path.basename(first.replace(/\\/g, '/'))
  return base || fallback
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
        ? '已安装：支持 stream-json、--allowedTools / --permission-mode；OpenAI 兼容端点会自动起本地协议桥接'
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

    const { paths, prompt } = writeCliPrompt(input, {
      workspaceRoot: ctx.workspaceRoot,
      runId: input.run.run_id,
      stepKey,
      view: ctx.inContainer ? 'container' : 'host',
      options: {
        runnerKind: 'claude_code',
        model: input.cfg.model,
        // 注意：这里给的是「上游端点」，桥接地址在下面按需覆盖
        baseUrl: ctx.effectiveBaseUrl,
        readOnly,
      },
    })
    try {
      fs.rmSync(paths.resultPath, { force: true })
    } catch {
      /* ignore */
    }

    const bridgeNeeded = shouldUseAnthropicBridge(input.cfg.provider)
    let bridge: AnthropicBridgeHandle | null = null
    const notes: string[] = []
    try {
      let anthropicBaseUrl: string
      let authToken: string
      if (bridgeNeeded) {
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

      const localEnv = buildClaudeLocalModelEnv({
        provider: input.cfg.provider,
        base_url: anthropicBaseUrl,
        api_key: authToken,
        model: input.cfg.model,
      })
      const args = buildClaudeArgs({
        ...(input.cfg.model ? { model: input.cfg.model } : {}),
        readOnly,
        ...(runnerConfig.extra_args ? { extraArgs: runnerConfig.extra_args } : {}),
      })
      const hostArgv = [...splitBinaryArgs(runnerConfig.binary, DEFAULT_CLAUDE_BINARY), ...args]
      const containerArgv = [containerBinaryName(runnerConfig.binary, DEFAULT_CLAUDE_BINARY), ...args]
      const acc = createClaudeAccumulator()
      const secrets = [input.cfg.api_key, authToken]

      const child = await ctx.run({
        hostArgv,
        containerArgv,
        injectedEnv: { ...localEnv.env, ...(runnerConfig.env_overrides ?? {}) },
        stdin: prompt,
        onStdoutLine: (line) =>
          consumeClaudeJsonLine(line, acc, {
            ...(input.onEvent ? { onEvent: input.onEvent } : {}),
            ...(input.onToken ? { onToken: input.onToken } : {}),
          }),
        onStderrLine: (line) => {
          input.onToken?.(`[claude:stderr] ${scrubSecrets(line, secrets)}\n`)
        },
      })
      const extraction = extractAndValidateCliResult({
        resultFilePath: paths.resultPath,
        rawFinalText: acc.finalText || child.stdout,
        role: input.role,
      })
      const finalized = await finalizeCliStep({
        input,
        child,
        extraction,
        finalText: acc.finalText || child.stdout,
        resultFilePath: paths.resultPath,
        readOnly,
        violations: ctx.readOnlyViolations,
        notes: [
          readOnly ? 'permission=read-only(Read,Grep,Glob)' : 'permission=bypassPermissions',
          `target=${ctx.target}`,
          ...notes,
          ...(readOnly ? ['delivery=stdout-json(只读角色不写文件)'] : []),
        ],
        usage: acc.usage,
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
      })
    } finally {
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
