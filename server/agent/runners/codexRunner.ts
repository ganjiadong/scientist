/**
 * `codex` Runner：非交互调用 Codex CLI（`codex exec --json`），Prompt 走 stdin。
 *
 * 关键决策：
 * - Prompt 从 **stdin** 传入（`codex exec -`），避免 Windows 命令行长度上限；
 * - 沙箱按角色权限档位收紧：只读角色 `--sandbox read-only`，写角色 `workspace-write`；
 * - 本地模型：`localModelEnv` 生成临时 `CODEX_HOME`（不碰宿主 `~/.codex`）；
 *   `in_container` 时 `CODEX_HOME` 落在 `<workspace>/.pf/tmp/<step>/codex-home`（容器内可见）；
 * - `--json` 的 JSONL 事件流逐行翻译成 `AgentEvent` / `onToken` / `tool_calls` / `usage`，
 *   并按 `call_id` 去重（`item.started`/`updated`/`completed` 会重复出现同一个 item）；
 * - 终止：`AbortSignal` 或 `budget.maxWallClockMs` → SIGTERM → SIGKILL（见 `childProcess.ts`）。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { LlmUsage } from '../../llm/types'
import type { AgentEvent, AgentStepInput, AgentStepResult, ToolCallRecord } from '../types'
import { probeBinaryVersion, splitBinaryArgs } from './childProcess'
import { addUsage, buildCliStepResult, codexSandboxFlag, emptyUsage, pickUsageFrom } from './cliOutcome'
import { finalizeCliStep } from './cliFinalize'
import { createRunnerLocalModelEnv, scrubSecrets } from './localModelEnv'
import { prepareCliRun } from './cliRun'
import { extractAndValidateCliResult, stepKeyFor, writeCliPrompt } from './promptContract'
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
  /** 已发射过 `tool_call_started` 的 call_id（`item.started`/`updated`/`completed` 会重复出现同一 id） */
  startedCallIds: Set<string>
  /** 已落库（`toolCalls` + `tool_call_finished`）的 call_id，避免重复计数 */
  finishedCallIds: Set<string>
}

export function createCodexAccumulator(): CodexAccumulator {
  return {
    finalText: '',
    usage: emptyUsage(),
    turns: 0,
    toolCalls: [],
    startedCallIds: new Set<string>(),
    finishedCallIds: new Set<string>(),
  }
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

/** 生命周期事件：同一 call_id 的 started 只发一次（Codex 会对同一 item 反复发 updated） */
function emitStartedOnce(
  acc: CodexAccumulator,
  hooks: { onEvent?: (event: AgentEvent) => void },
  callId: string,
  name: string,
  preview: string,
): void {
  if (acc.startedCallIds.has(callId)) return
  acc.startedCallIds.add(callId)
  hooks.onEvent?.({ type: 'tool_call_started', call_id: callId, name, args_preview: preview })
}

/**
 * 逐行消费 Codex 的 JSONL 事件（导出供离线测试）：
 * 文本 → `onToken`；工具动作 → `AgentEvent.tool_call_started/finished`（按 call_id 去重）；usage → 累加。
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
      emitStartedOnce(acc, hooks, callId, 'shell', command.slice(0, 200))
      if (!done || acc.finishedCallIds.has(callId)) return
      acc.finishedCallIds.add(callId)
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
      emitStartedOnce(acc, hooks, callId, 'edit', filePath.slice(0, 200))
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

/** 容器内用的命令名（`binary` 可能是宿主绝对路径或 `node x.js` 包装命令） */
function containerBinaryName(binary: string | undefined, fallback: string): string {
  const first = splitBinaryArgs(binary, fallback)[0] ?? fallback
  const base = path.basename(first.replace(/\\/g, '/'))
  return base || fallback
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
      },
    })
    // 上一次尝试可能留下 result.json：必须先删，否则会把旧结果当成新结果
    try {
      fs.rmSync(paths.resultPath, { force: true })
    } catch {
      /* ignore */
    }

    const acc = createCodexAccumulator()
    // `in_container` 时 CODEX_HOME 必须落在工作区内（容器可见），宿主模式下仍用系统临时目录
    const codexHome = ctx.inContainer ? ctx.tempDir('codex-home') : null
    const localEnv = await createRunnerLocalModelEnv({
      kind: 'codex',
      cfg: input.cfg,
      baseUrlOverride: ctx.effectiveBaseUrl,
      ...(codexHome ? { tempRoot: codexHome.hostDir, codexHomeForCli: codexHome.cliDir } : {}),
    })
    try {
      const execArgs = buildCodexExecArgs({
        cwd: ctx.cliCwd,
        sandbox,
        ...(input.cfg.model ? { model: input.cfg.model } : {}),
        ...(runnerConfig.extra_args ? { extraArgs: runnerConfig.extra_args } : {}),
      })
      const hostArgv = [...splitBinaryArgs(runnerConfig.binary, DEFAULT_CODEX_BINARY), ...execArgs]
      const containerArgv = [containerBinaryName(runnerConfig.binary, DEFAULT_CODEX_BINARY), ...execArgs]
      const child = await ctx.run({
        hostArgv,
        containerArgv,
        injectedEnv: { ...localEnv.env, ...(runnerConfig.env_overrides ?? {}) },
        stdin: prompt,
        onStdoutLine: (line) =>
          consumeCodexJsonLine(line, acc, {
            ...(input.onEvent ? { onEvent: input.onEvent } : {}),
            ...(input.onToken ? { onToken: input.onToken } : {}),
          }),
        onStderrLine: (line) => {
          input.onToken?.(`[codex:stderr] ${scrubSecrets(line, [input.cfg.api_key])}\n`)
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
          `sandbox=${codexSandboxFlag(sandbox)}`,
          `target=${ctx.target}`,
          ...(readOnly ? ['delivery=stdout-json(只读角色不写文件)'] : []),
        ],
        usage: acc.usage,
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
      })
    } finally {
      await localEnv.cleanup()
      ctx.cleanup()
    }
  },
}

export default codexRunner
