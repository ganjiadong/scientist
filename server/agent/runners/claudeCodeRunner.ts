/**
 * `claude_code` Runner：非交互调用 Claude Code CLI
 * （`claude -p --output-format stream-json --verbose`，cwd = 工作区根目录，Prompt 走 stdin）。
 *
 * 权限策略：
 * - 只读角色 → `--allowedTools Read,Grep,Glob`（只给只读工具）；
 * - 写角色 → `--permission-mode bypassPermissions`（非交互不卡在确认提示上）。
 *
 * 本地模型：`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL` 只注入子进程，
 * 不动宿主 `~/.claude`；空 key 时给本地占位 token（见 `localModelEnv.ts`）。
 */
import fs from 'node:fs'
import type { LlmUsage } from '../../llm/types'
import type { AgentEvent, AgentStepInput, AgentStepResult, ToolCallRecord } from '../types'
import { probeBinaryVersion, runChildProcess, splitBinaryArgs } from './childProcess'
import { addUsage, buildCliStepResult, emptyUsage, pickUsageFrom } from './cliOutcome'
import { composeRunnerEnv, createRunnerLocalModelEnv, scrubSecrets } from './localModelEnv'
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
        ? '已安装：支持 stream-json 流式事件、--allowedTools / --permission-mode（本地 Anthropic 兼容端点）'
        : (probed.message ?? `未找到 ${binary}：请安装 Claude Code CLI 或配置 binary 路径`),
      features: {
        host_workspace: true,
        in_container: false,
        structured_output: true,
        streaming_events: true,
        local_model_env: true,
        sandbox_control: true,
      },
      checked_at: new Date().toISOString(),
    }
  },

  async run(input: AgentStepInput, runnerConfig: AgentRunnerConfig): Promise<AgentStepResult> {
    if (runnerConfig.execution_target === 'in_container') {
      return {
        finished: false,
        finalPayload: null,
        toolCalls: [],
        usage: emptyUsage(),
        turns: 1,
        transcript: [],
        usageDelta: { input_tokens: 0, output_tokens: 0, tool_calls: 0, wall_ms: 0 },
        nextState: 'failed',
        error: {
          kind: 'llm',
          message: 'claude_code Runner 的 in_container 执行位置本轮尚未实现（只支持 host_workspace）',
        },
      }
    }

    const cwd = input.workspace.rootDir
    const stepKey = stepKeyFor({
      roleId: input.role.role_id,
      stage: input.run.stage ?? null,
      scopeKey: input.run.session_id ?? input.run.run_id,
    })
    const { paths, prompt } = writeCliPrompt(input, {
      workspaceRoot: cwd,
      runId: input.run.run_id,
      stepKey,
      options: {
        runnerKind: 'claude_code',
        model: input.cfg.model,
        baseUrl: input.cfg.base_url,
      },
    })
    try {
      fs.rmSync(paths.resultPath, { force: true })
    } catch {
      /* ignore */
    }

    const readOnly = resolveSandboxModeForRole(input.role.role_id, runnerConfig) === 'read_only'
    const localEnv = await createRunnerLocalModelEnv({ kind: 'claude_code', cfg: input.cfg })
    const acc = createClaudeAccumulator()
    try {
      const env = composeRunnerEnv(process.env, localEnv.env, runnerConfig.env_overrides)
      const argv = buildClaudeArgs({
        ...(input.cfg.model ? { model: input.cfg.model } : {}),
        readOnly,
        ...(runnerConfig.extra_args ? { extraArgs: runnerConfig.extra_args } : {}),
      })
      const child = await runChildProcess({
        argv: [...splitBinaryArgs(runnerConfig.binary, DEFAULT_CLAUDE_BINARY), ...argv],
        cwd,
        env,
        signal: input.signal,
        timeoutMs: input.budget?.maxWallClockMs,
        stdin: prompt,
        onStdoutLine: (line) =>
          consumeClaudeJsonLine(line, acc, {
            ...(input.onEvent ? { onEvent: input.onEvent } : {}),
            ...(input.onToken ? { onToken: input.onToken } : {}),
          }),
        onStderrLine: (line) => {
          input.onToken?.(`[claude:stderr] ${scrubSecrets(line, [input.cfg.api_key])}\n`)
        },
      })
      const extraction = extractAndValidateCliResult({
        resultFilePath: paths.resultPath,
        rawFinalText: acc.finalText || child.stdout,
        role: input.role,
      })
      return buildCliStepResult({
        input,
        runnerKind: 'claude_code',
        paths,
        prompt,
        child,
        extraction,
        finalText: acc.finalText || child.stdout,
        toolCalls: acc.toolCalls,
        usage: acc.usage,
        turns: acc.turns,
        secrets: [input.cfg.api_key],
        notes: [readOnly ? 'permission=read-only(Read,Grep,Glob)' : 'permission=bypassPermissions'],
      })
    } finally {
      await localEnv.cleanup()
    }
  },
}

export default claudeCodeRunner
