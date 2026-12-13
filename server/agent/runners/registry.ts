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
import { emptyUsage } from './cliOutcome'
import {
  AGENT_RUNNER_KINDS,
  DEFAULT_AGENT_RUNNER_CONFIG,
  isAgentRunnerKind,
  normalizeRunnerConfig,
  PLANNED_RUNNER_KINDS,
  RUNNER_DISPLAY_NAMES,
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
