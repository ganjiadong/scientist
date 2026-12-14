/**
 * 外部 CLI 结果的统一投影：`生事件 / 解析流` 与 `拼装 AgentStepResult` 的公共部分。
 *
 * 三个 CLI Runner（codex / claude_code / custom_cli）只负责三件事：
 * 1. 拼 argv / command；
 * 2. 把各自的流格式翻译成 `AgentEvent` / token / tool_calls / usage；
 * 3. 调这里把「原始结果 + 结构化提取」折成标准 `AgentStepResult`
 *    （`pipelineEngine` 对所有外部 Runner 的后续处理因此完全一致）。
 */
import type { LlmUsage } from '../../llm/types'
import { resolveSandboxModeForRole, type AgentRunnerKind, type RunnerSandboxMode } from './types'
import type { ChildRunResult } from './childProcess'
import type { CliResultExtraction, StepArtifactPaths } from './promptContract'
import { isStandaloneRun } from './promptContract'
import { scrubSecrets } from './localModelEnv'
import type { AgentStepInput, AgentStepResult, ToolCallRecord } from '../types'
import { reviewCheckpointOf } from '../reviewCheckpoint'

export function emptyUsage(): LlmUsage {
  return { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 }
}

export function usageIsEmpty(usage: LlmUsage): boolean {
  return (
    (usage.input_tokens ?? 0) === 0 &&
    (usage.output_tokens ?? 0) === 0 &&
    (usage.cached_input_tokens ?? 0) === 0
  )
}

/** 从任意 JSON 结构里尽力找 usage（不同 CLI 版本的字段名不一致） */
export function pickUsageFrom(value: unknown, depth = 0): Partial<LlmUsage> | null {
  if (!value || typeof value !== 'object' || depth > 4) return null
  const record = value as Record<string, unknown>
  const num = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const raw = record[key]
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
    }
    return undefined
  }
  const input = num('input_tokens', 'inputTokens', 'prompt_tokens')
  const output = num('output_tokens', 'outputTokens', 'completion_tokens')
  if (input !== undefined || output !== undefined) {
    return {
      input_tokens: input ?? 0,
      output_tokens: output ?? 0,
      cached_input_tokens: num('cached_input_tokens', 'cache_read_input_tokens', 'cachedTokens') ?? 0,
    }
  }
  for (const child of Object.values(record)) {
    if (child && typeof child === 'object') {
      const found = pickUsageFrom(child, depth + 1)
      if (found) return found
    }
  }
  return null
}

export function addUsage(total: LlmUsage, delta: Partial<LlmUsage>): LlmUsage {
  return {
    input_tokens: total.input_tokens + (delta.input_tokens ?? 0),
    output_tokens: total.output_tokens + (delta.output_tokens ?? 0),
    cached_input_tokens: total.cached_input_tokens + (delta.cached_input_tokens ?? 0),
    ...(delta.reasoning_tokens || total.reasoning_tokens
      ? { reasoning_tokens: (total.reasoning_tokens ?? 0) + (delta.reasoning_tokens ?? 0) }
      : {}),
    ...(delta.cache_creation_input_tokens || total.cache_creation_input_tokens
      ? {
          cache_creation_input_tokens:
            (total.cache_creation_input_tokens ?? 0) + (delta.cache_creation_input_tokens ?? 0),
        }
      : {}),
  }
}

/** Codex 的 `--sandbox` 取值（带连字符） */
export function codexSandboxFlag(mode: RunnerSandboxMode): string {
  if (mode === 'read_only') return 'read-only'
  if (mode === 'danger_full_access') return 'danger-full-access'
  return 'workspace-write'
}

/** 角色是否只读（外部 CLI 的沙箱 / 工具白名单据此收紧） */
export function isReadOnlyRole(roleId: string, runnerConfig?: { sandbox?: RunnerSandboxMode }): boolean {
  return resolveSandboxModeForRole(roleId, runnerConfig) === 'read_only'
}

export interface BuildCliStepResultArgs {
  input: AgentStepInput
  runnerKind: AgentRunnerKind
  paths: StepArtifactPaths
  prompt: string
  child: ChildRunResult
  extraction: CliResultExtraction
  finalText: string
  toolCalls: ToolCallRecord[]
  usage: LlmUsage
  turns: number
  /** 需要从任何文本里抹掉的密钥（api_key） */
  secrets?: Array<string | null | undefined>
  /** 额外诊断（如 CLI 版本、sandbox 档位）；只进 message，不进 payload */
  notes?: string[]
  /** Phase 2：本步捕获 / 续接的 CLI 原生会话 id（落库到 agent_sessions / pipeline_steps） */
  cliSessionId?: string | null
  /** Phase 2：该会话 id 归属的 CLI（切 CLI 后不复用别的 CLI 的会话文件） */
  cliRunnerKind?: string | null
}

const MAX_TRANSCRIPT_CHARS = 8000
const MAX_LAST_TEXT_CHARS = 4000

function clip(text: string, limit: number): string {
  const value = String(text ?? '')
  return value.length > limit ? value.slice(0, limit) + '\n…(truncated)' : value
}

/**
 * 折成标准 `AgentStepResult`（字段与 `agentLoop` 的产出一致，`pipelineEngine` 不用分支）。
 *
 * 错误映射：
 * - `AbortSignal` → `aborted`
 * - 墙钟超时 → `budget` + `budget_stop{key:'wall_clock'}`（与旧内置循环的预算语义一致）
 * - 结构化结果缺失 / schema 不过 → `invalid_payload`（有 result.json 但校验失败）或 `llm`（根本没有）
 */
export function buildCliStepResult(args: BuildCliStepResultArgs): AgentStepResult {
  const secrets = args.secrets ?? []
  const clean = (text: string) => scrubSecrets(text, secrets)
  const child = args.child
  const finalText = clean(args.finalText ?? '')
  const wallMs = child.duration_ms

  const errors: string[] = []
  if (child.error) errors.push(`执行失败：${child.error}`)
  if (child.timed_out) errors.push(`墙钟超时（${Math.round(wallMs / 1000)}s）`)
  if (child.aborted) errors.push('被中止（AbortSignal）')
  if (!child.ok && !child.aborted && !child.timed_out && !child.error) {
    errors.push(`CLI 退出码 ${String(child.exit_code ?? 'null')}`)
  }
  if (!args.extraction.ok && args.extraction.error) errors.push(args.extraction.error)
  const stderrTail = clean(String(child.stderr ?? '').trim()).slice(-1200)
  if (stderrTail && !args.extraction.ok) errors.push(`stderr: ${stderrTail}`)
  for (const note of args.notes ?? []) errors.push(note)

  const transcript: AgentStepInput['historySeed'] = [
    {
      role: 'user',
      content: clip(
        `[external-runner:${args.runnerKind}] ${clip(args.input.instruction ?? '', 4000)}\n` +
          `（任务包：${args.paths.relativePromptPath} · 交付文件：${args.paths.relativeResultPath}）`,
        MAX_TRANSCRIPT_CHARS,
      ),
    },
    { role: 'assistant', content: clip(finalText, MAX_TRANSCRIPT_CHARS) },
  ]

  const usage: LlmUsage = { ...emptyUsage(), ...args.usage }
  const usageDelta = {
    input_tokens: usage.input_tokens ?? 0,
    output_tokens: usage.output_tokens ?? 0,
    tool_calls: args.toolCalls.length,
    wall_ms: wallMs,
  }

  const base = {
    toolCalls: args.toolCalls,
    usage,
    turns: Math.max(1, args.turns),
    transcript: transcript ?? [],
    usageDelta,
    last_text: clip(finalText, MAX_LAST_TEXT_CHARS),
    plan: [] as AgentStepResult['plan'],
    // Phase 2：CLI 原生会话 id（下一 turn 用它 resume）+ 归属 CLI
    cli_session_id: String(args.cliSessionId ?? '').trim() || null,
    cli_runner_kind: args.cliSessionId ? (args.cliRunnerKind ?? null) : null,
    // Runner 层：本步落盘的任务包路径（相对工作区）——供「查看 CLI 任务包」与脱敏复现命令使用
    cli_artifacts: {
      step_key: args.paths.relativeDir.split('/').pop() ?? '',
      prompt_path: args.paths.relativePromptPath,
      result_path: args.paths.relativeResultPath,
    },
  }

  if (child.aborted) {
    return {
      ...base,
      finished: false,
      finalPayload: null,
      nextState: 'failed',
      error: { kind: 'aborted', message: errors.join(' · ') || '被中止' },
    }
  }
  if (child.timed_out) {
    // 上限取本次步骤的墙钟预算（不是硬编码 0），便于前端/日志显示「超了多少」
    const limit = Math.round((args.input.budget?.maxWallClockMs ?? 0) / 1000)
    return {
      ...base,
      finished: false,
      finalPayload: null,
      nextState: 'failed',
      error: {
        kind: 'budget',
        message: errors.join(' · ') || '墙钟超时',
        budget_stop: {
          key: 'wall_clock',
          current: Math.round(wallMs / 1000),
          limit,
          message: `外部 CLI 超过墙钟上限（${Math.round(wallMs / 1000)}s）被终止`,
        },
      },
    }
  }
  // Phase 2：会话级优雅中断（SIGINT）—— 干净收口回 `idle`，保留 cli_session_id 以便用户接着说
  if (child.interrupted) {
    return {
      ...base,
      finished: true,
      finalPayload: null,
      finish_reason: 'self_stop',
      nextState: 'idle',
    }
  }
  if (args.extraction.ok && args.extraction.payload) {
    // Phase 4：内置循环删除后，跨 turn 的人工放行 checkpoint 由这里承接 ——
    // 宿主（pipelineEngine）在 manual 模式给 `agentInput` 打了 `reviewCheckpoint`，
    // 本步产出完整但**不结算**：会话进 `awaiting_input`，等人工「通过并继续 / 退回重做」。
    const awaitingReview = reviewCheckpointOf(args.input)
    return {
      ...base,
      finished: true,
      finalPayload: args.extraction.payload,
      finish_reason: awaitingReview ? 'awaiting_review' : 'submit_result',
      nextState: awaitingReview ? 'awaiting_input' : 'idle',
    }
  }

  // 独立调试会话（Agent 控制台）：没有结构化交付物**不算失败** ——
  // 用户要的是自由多轮对话，子进程正常退出即按 self_stop 收口（下一轮继续聊）。
  if (isStandaloneRun(args.input) && child.ok && !child.error) {
    return {
      ...base,
      finished: true,
      finalPayload: null,
      finish_reason: 'self_stop',
      nextState: 'idle',
    }
  }

  const kind: 'invalid_payload' | 'llm' =
    args.extraction.source === 'result_file' || args.extraction.file_present ? 'invalid_payload' : 'llm'
  return {
    ...base,
    finished: false,
    finalPayload: null,
    nextState: 'failed',
    error: { kind, message: errors.join(' · ') || '未拿到结构化结果' },
  }
}

// ---------------------------------------------------------------------------
// Phase 2：有状态 CLI 会话（resume）公共工具
// ---------------------------------------------------------------------------

// 本步要续接的原生会话 id：只有 cli_runner_kind 与当前 Runner 一致时才复用
// （codex 的 thread id 拿给 claude 用只会 404）
export function requestedCliSessionId(
  input: { cli_session_id?: string | null; cli_runner_kind?: string | null },
  kind: string,
): string | null {
  const id = String(input?.cli_session_id ?? '').trim()
  if (!id) return null
  const owner = String(input?.cli_runner_kind ?? '').trim()
  if (owner && owner !== kind) return null
  return id
}

// CLI「续接失败」的特征（会话文件丢失 / id 无效）：据此自动降级为新会话
const RESUME_FAILURE_PATTERNS: RegExp[] = [
  /no (?:such|saved) (?:thread|session|conversation)/i,
  /(?:thread|session|conversation)[^\n]{0,40}not found/i,
  /no conversation found/i,
  /(?:failed|cannot|unable) to resume/i,
  /resume[^\n]{0,40}(?:failed|error)/i,
  /invalid (?:session|thread)[ _]?id/i,
  /unknown (?:session|thread)/i,
  /session (?:file )?(?:does not exist|missing)/i,
]

export function looksLikeResumeFailure(text: string | null | undefined): boolean {
  const value = String(text ?? '')
  if (!value.trim()) return false
  return RESUME_FAILURE_PATTERNS.some((pattern) => pattern.test(value))
}
