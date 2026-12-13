/**
 * `codex` Runner：非交互调用 Codex CLI（`codex exec --json`），Prompt 走 stdin。
 *
 * 关键决策：
 * - Prompt 从 **stdin** 传入（`codex exec -`），避免 Windows 命令行长度上限；
 * - 沙箱按角色权限档位收紧：只读角色 `--sandbox read-only`，写角色 `workspace-write`；
 * - 本地模型：`localModelEnv` 生成临时 `CODEX_HOME`（不碰宿主 `~/.codex`）；
 * - `--json` 的 JSONL 事件流逐行翻译成 `AgentEvent` / `onToken` / `tool_calls` / `usage`；
 * - 终止：`AbortSignal` 或 `budget.maxWallClockMs` → SIGTERM → SIGKILL（见 `childProcess.ts`）。
 */
import fs from 'node:fs'
import type { LlmUsage } from '../../llm/types'
import type { AgentEvent, AgentStepInput, AgentStepResult, ToolCallRecord } from '../types'
import { probeBinaryVersion, runChildProcess, splitBinaryArgs } from './childProcess'
import { addUsage, buildCliStepResult, codexSandboxFlag, emptyUsage, pickUsageFrom } from './cliOutcome'
import { composeRunnerEnv, createRunnerLocalModelEnv, scrubSecrets } from './localModelEnv'
import {
  extractAndValidateCliResult,
  stepKeyFor,
  writeCliPrompt,
} from './promptContract'
import type { AgentRunner, AgentRunnerConfig, RunnerProbeResult, RunnerSandboxMode } from './types'
import { RUNNER_DISPLAY_NAMES, resolveSandboxModeForRole } from './types'

export const DEFAULT_CODEX_BINARY = 'codex'

export interface CodexExecArgsInput {
  cwd: string
  sandbox: RunnerSandboxMode
  model?: string
  extraArgs?: string[]
}

/**
 * `codex exec` 的参数表（导出供测试断言）：
 * `codex exec --json --cd <cwd> --ask-for-approval never --sandbox <mode> --skip-git-repo-check [-m model] [...] -`
 */
export function buildCodexExecArgs(args: CodexExecArgsInput): string[] {
  const argv = [
    'exec',
    '--json',
    '--cd',
    args.cwd,
    '--ask-for-approval',
    'never',
    '--sandbox',
    codexSandboxFlag(args.sandbox),
    '--skip-git-repo-check',
  ]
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
}

export function createCodexAccumulator(): CodexAccumulator {
  return { finalText: '', usage: emptyUsage(), turns: 0, toolCalls: [] }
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

/**
 * 逐行消费 Codex 的 JSONL 事件（导出供离线测试）：
 * 文本 → `onToken`；工具动作 → `AgentEvent.tool_call_started/finished`；usage → 累加。
 */
export function consumeCodexJsonLine(
  line: string,
  acc: CodexAccumulator,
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
  const outer = parsed as Record<string, unknown>
  const body =
    outer.msg && typeof outer.msg === 'object' ? (outer.msg as Record<string, unknown>) : outer
  const type = String(body.type ?? outer.type ?? '')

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
    if (itemType === 'agent_message' || itemType === 'assistant_message' || itemType === 'message') {
      const text = itemText(entry)
      if (text) {
        acc.finalText = text
        hooks.onToken?.(text)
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
      // 起始事件总是发（前端时间线靠它配平），完成事件只在 done 时发
      hooks.onEvent?.({
        type: 'tool_call_started',
        call_id: callId,
        name: 'shell',
        args_preview: command.slice(0, 200),
      })
      if (!done) return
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
      const path = String(entry.path ?? entry.file ?? 'workspace')
      hooks.onEvent?.({
        type: 'tool_call_started',
        call_id: callId,
        name: 'edit',
        args_preview: path.slice(0, 200),
      })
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
        arguments: { path },
        ok: true,
        duration_ms: 0,
        turn: Math.max(1, acc.turns),
        exit_code: 0,
      })
      return
    }
    const text = itemText(entry)
    if (text) hooks.onToken?.(text)
    return
  }

  const usage = pickUsageFrom(body)
  if (usage) acc.usage = addUsage(acc.usage, usage)
  if (typeof body.text === 'string' && body.text.trim()) {
    acc.finalText = body.text
    hooks.onToken?.(body.text)
  }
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
        ? '已安装：支持 --json 事件流、--sandbox、自定义 CODEX_HOME（本地模型）'
        : (probed.message ?? `未找到 ${binary}：请安装 Codex CLI 或配置 binary 路径`),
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
          message: 'codex Runner 的 in_container 执行位置本轮尚未实现（只支持 host_workspace）',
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
        runnerKind: 'codex',
        model: input.cfg.model,
        baseUrl: input.cfg.base_url,
      },
    })
    // 上一次尝试可能留下 result.json：必须先删，否则会把旧结果当成新结果
    try {
      fs.rmSync(paths.resultPath, { force: true })
    } catch {
      /* ignore */
    }

    const sandbox = resolveSandboxModeForRole(input.role.role_id, runnerConfig)
    const localEnv = await createRunnerLocalModelEnv({ kind: 'codex', cfg: input.cfg })
    const acc = createCodexAccumulator()
    let stderrTail = ''
    try {
      const env = composeRunnerEnv(process.env, localEnv.env, runnerConfig.env_overrides)
      const argv = buildCodexExecArgs({
        cwd,
        sandbox,
        ...(input.cfg.model ? { model: input.cfg.model } : {}),
        ...(runnerConfig.extra_args ? { extraArgs: runnerConfig.extra_args } : {}),
      })
      const child = await runChildProcess({
        argv: [...splitBinaryArgs(runnerConfig.binary, DEFAULT_CODEX_BINARY), ...argv],
        cwd,
        env,
        signal: input.signal,
        timeoutMs: input.budget?.maxWallClockMs,
        stdin: prompt,
        onStdoutLine: (line) =>
          consumeCodexJsonLine(line, acc, {
            ...(input.onEvent ? { onEvent: input.onEvent } : {}),
            ...(input.onToken ? { onToken: input.onToken } : {}),
          }),
        onStderrLine: (line) => {
          stderrTail = scrubSecrets(`${stderrTail}${line}\n`, [input.cfg.api_key]).slice(-4000)
          input.onToken?.(`[codex:stderr] ${line}\n`)
        },
      })
      const extraction = extractAndValidateCliResult({
        resultFilePath: paths.resultPath,
        rawFinalText: acc.finalText || child.stdout,
        role: input.role,
      })
      return buildCliStepResult({
        input,
        runnerKind: 'codex',
        paths,
        prompt,
        child,
        extraction,
        finalText: acc.finalText || child.stdout,
        toolCalls: acc.toolCalls,
        usage: acc.usage,
        turns: acc.turns,
        secrets: [input.cfg.api_key],
        notes: [`sandbox=${codexSandboxFlag(sandbox)}`],
      })
    } finally {
      await localEnv.cleanup()
    }
  },
}

export default codexRunner
