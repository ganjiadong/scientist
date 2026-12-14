/**
 * Runner 注册表与统一入口。
 *
 * ```ts
 * getRunner('codex').run(input, config)
 * runStepWithRunner(input, config)   // 缺省/未知名 → builtin（零破坏）
 * ```
 */
import type { AgentStepInput, AgentStepResult } from '../types'
import { builtinRunner } from './builtinRunner'
import { claudeCodeRunner } from './claudeCodeRunner'
import { codexRunner } from './codexRunner'
import { customCliRunner } from './customCliRunner'
import { deepseekHarnessRunner } from './deepseekHarnessRunner'
import { antigravityRunner } from './antigravityRunner'
import { DEFAULT_ANTIGRAVITY_BINARY } from './antigravityRunner'
import { DEFAULT_CLAUDE_BINARY } from './claudeCodeRunner'
import { DEFAULT_CODEX_BINARY } from './codexRunner'
import { probeContainerBinary } from './containerExec'
import { DEFAULT_DEEPSEEK_BINARY } from './deepseekHarnessRunner'
import { emptyUsage } from './cliOutcome'
import {
  AGENT_RUNNER_KINDS,
  DEFAULT_AGENT_RUNNER_CONFIG,
  isAgentRunnerKind,
  normalizeRunnerConfig,
  PLANNED_RUNNER_KINDS,
  RUNNER_DISPLAY_NAMES,
  RUNNER_FEATURE_MATRIX,
  type AgentRunner,
  type AgentRunnerConfig,
  type AgentRunnerKind,
  type RunnerProbeResult,
} from './types'

/** 注册顺序 = `GET /api/v1/runners` 的展示顺序 */
const RUNNERS: AgentRunner[] = [
  builtinRunner,
  codexRunner,
  claudeCodeRunner,
  deepseekHarnessRunner,
  antigravityRunner,
  customCliRunner,
]

const RUNNER_MAP = new Map<AgentRunnerKind, AgentRunner>(
  RUNNERS.map((runner) => [runner.kind, runner] as const),
)

/** 取 Runner（未注册的 kind 回落 builtin，绝不抛） */
export function getRunner(kind: AgentRunnerKind | string | null | undefined): AgentRunner {
  if (isAgentRunnerKind(kind)) {
    const found = RUNNER_MAP.get(kind)
    if (found) return found
  }
  return builtinRunner
}

export function listRunners(): AgentRunner[] {
  return [...RUNNERS]
}

export function listRunnerKinds(): AgentRunnerKind[] {
  return [...AGENT_RUNNER_KINDS]
}

export function listPlannedRunnerKinds(): string[] {
  return [...PLANNED_RUNNER_KINDS]
}

/**
 * 探测全部 Runner（含预留位）。
 * 单个 Runner 探测失败不影响其它 Runner（`probe()` 自身也承诺不抛）。
 */
export async function probeAllRunners(
  configs: Partial<Record<AgentRunnerKind, Partial<AgentRunnerConfig>>> = {},
): Promise<RunnerProbeResult[]> {
  const results: RunnerProbeResult[] = []
  for (const runner of RUNNERS) {
    try {
      results.push(await runner.probe(configs[runner.kind] ?? {}))
    } catch (err) {
      results.push({
        kind: runner.kind,
        display_name: RUNNER_DISPLAY_NAMES[runner.kind],
        available: false,
        binary: null,
        version: null,
        message: `探测失败：${(err as Error)?.message ?? String(err)}`,
        features: {
          host_workspace: false,
          in_container: false,
          structured_output: false,
          streaming_events: false,
          local_model_env: false,
          sandbox_control: false,
        },
        checked_at: new Date().toISOString(),
      })
    }
  }
  for (const planned of PLANNED_RUNNER_KINDS) {
    results.push({
      kind: planned as unknown as AgentRunnerKind,
      display_name: `${planned}（预留，尚未实现）`,
      available: false,
      binary: null,
      version: null,
      message: '预留扩展位：本轮不路由到该 Runner',
      features: {
        host_workspace: false,
        in_container: false,
        structured_output: false,
        streaming_events: false,
        local_model_env: false,
        sandbox_control: false,
      },
      checked_at: new Date().toISOString(),
    })
  }
  return results
}

function failedStepResult(message: string): AgentStepResult {
  return {
    finished: false,
    finalPayload: null,
    toolCalls: [],
    usage: emptyUsage(),
    turns: 1,
    transcript: [],
    usageDelta: { input_tokens: 0, output_tokens: 0, tool_calls: 0, wall_ms: 0 },
    last_text: message,
    nextState: 'failed',
    error: { kind: 'llm', message },
  }
}

/**
 * 统一执行入口：**默认 builtin**。
 * 外部 Runner 抛出的意外异常在这里折成标准失败结果（保持 run 级错误语义可控）。
 */
export async function runStepWithRunner(
  input: AgentStepInput,
  runnerConfig?: AgentRunnerConfig | null,
): Promise<AgentStepResult> {
  const config = normalizeRunnerConfig(
    (runnerConfig ?? DEFAULT_AGENT_RUNNER_CONFIG) as unknown as Record<string, unknown>,
  )
  const runner = getRunner(config.kind)
  if (config.kind === 'builtin') return runner.run(input, config)
  try {
    return await runner.run(input, config)
  } catch (err) {
    return failedStepResult(
      `Runner「${config.kind}」执行异常：${(err as Error)?.message ?? String(err)}`,
    )
  }
}

export { builtinRunner, codexRunner, claudeCodeRunner, customCliRunner }
export type { AgentRunner, AgentRunnerConfig, AgentRunnerKind, RunnerProbeResult }

// ---------------------------------------------------------------------------
// 容器内 CLI 探测（`GET /api/v1/projects/:projectId/runners/probe`）
// ---------------------------------------------------------------------------

/** 参与容器内探测的外部 Runner（`builtin` 是进程内循环，没有二进制） */
export const CONTAINER_PROBE_KINDS: AgentRunnerKind[] = [
  'codex',
  'claude_code',
  'deepseek_harness',
  'antigravity',
  'custom_cli',
]

/** 某个 Runner 在容器里该探测哪个命令（`custom_cli` 取命令模板的首个命令） */
export function containerBinaryFor(
  kind: AgentRunnerKind,
  config: Partial<AgentRunnerConfig> = {},
): string | null {
  const explicit = String(config.binary ?? '').trim()
  if (kind === 'custom_cli') {
    if (explicit) return explicit
    const template = String(config.command_template ?? '').trim()
    const first = template.split(/\s+/)[0] ?? ''
    return first.replace(/^["']+|["']+$/g, '') || null
  }
  if (explicit) return explicit
  const defaults: Partial<Record<AgentRunnerKind, string>> = {
    codex: DEFAULT_CODEX_BINARY,
    claude_code: DEFAULT_CLAUDE_BINARY,
    deepseek_harness: DEFAULT_DEEPSEEK_BINARY,
    antigravity: DEFAULT_ANTIGRAVITY_BINARY,
  }
  return defaults[kind] ?? null
}

/**
 * 并行探测项目容器内的 5 种外部 Runner（永不抛：单个失败只影响自己）。
 *
 * 与 `probeAllRunners()` 的区别：那个探的是**宿主机 PATH**，这个探的是**容器内**实际装了什么
 * —— 选了 `in_container` 执行前的一次确认。
 */
export async function probeRunnersInContainer(
  ref: string,
  configs: Partial<Record<AgentRunnerKind, Partial<AgentRunnerConfig>>> = {},
): Promise<RunnerProbeResult[]> {
  return Promise.all(
    CONTAINER_PROBE_KINDS.map(async (kind): Promise<RunnerProbeResult> => {
      const checkedAt = new Date().toISOString()
      const binary = containerBinaryFor(kind, configs[kind] ?? {})
      if (!binary) {
        return {
          kind,
          display_name: RUNNER_DISPLAY_NAMES[kind],
          available: false,
          binary: null,
          version: null,
          message: '未配置二进制名/命令模板：请在配置中心填写 command_template 后再探测',
          features: RUNNER_FEATURE_MATRIX[kind],
          checked_at: checkedAt,
        }
      }
      const probe = await probeContainerBinary(ref, binary)
      return {
        kind,
        display_name: RUNNER_DISPLAY_NAMES[kind],
        available: probe.available,
        binary: probe.path ?? binary,
        version: probe.version,
        message: probe.message,
        features: RUNNER_FEATURE_MATRIX[kind],
        checked_at: checkedAt,
      }
    }),
  )
}
