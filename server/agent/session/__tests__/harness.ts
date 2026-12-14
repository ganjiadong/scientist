/**
 * R3 · 会话运行时测试基础设施（真实 sqlite 临时库 + 假 runStep；不引第三方 mock）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PaperFactoryDb } from '../../../db'
import { drainInputsFromQueue } from '../../inputQueue'
import type { AgentStepInput, AgentStepResult, ChatMessageInput, TurnInput } from '../../types'
import { AgentSessionRegistry } from '../registry'
import { AgentSessionRuntime } from '../runtime'
import type { SessionStepFactory } from '../types'
import { AgentSessionEventBus } from '../events'
import { AgentSessionManager, type AgentSessionManagerOptions } from '../manager'
import { SessionConcurrencyLimiter } from '../semaphore'
import type { SessionStepBuilder } from '../manager'

export interface TempSessionDb {
  db: PaperFactoryDb
  dir: string
  cleanup: () => void
}

/** 临时 sqlite 库（每个用例一个；用完删目录） */
export function makeSessionDb(prefix = 'pf-session-'): TempSessionDb {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  return {
    db,
    dir,
    cleanup: () => {
      try {
        db.close()
      } catch {
        /* ignore */
      }
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

export function makeRegistry(db: PaperFactoryDb): AgentSessionRegistry {
  return new AgentSessionRegistry({ db })
}

/** 假 runStep 的一步产出（模拟「一轮工具 + 一次自停」） */
export interface FakeStepScript {
  /** 本 turn 的 assistant / tool 尾巴（默认：tool_calls + tool_results + 收尾文本） */
  tail?: ChatMessageInput[]
  finished?: boolean
  nextState?: AgentStepResult['nextState']
  turns?: number
  usage?: { input_tokens: number; output_tokens: number; tool_calls: number; wall_ms: number }
  delayMs?: number
  /** 执行 runStep 时的钩子（用来在 turn 中间做并发/顺序断言） */
  onBeforeReturn?: (index: number, input: AgentStepInput) => Promise<void> | void
}

export const DEFAULT_TAIL: ChatMessageInput[] = [
  { role: 'assistant', content: '[tool_calls]\n1. list_files({"pattern":"*.py"})' },
  { role: 'user', content: '[tool_results] 1 个调用，1 成功 / 0 失败\n- list_files: ok' },
  { role: 'assistant', content: '本步完成：结果已提交。' },
]

export interface FakeRunStep {
  runStep: (input: AgentStepInput) => Promise<AgentStepResult>
  /** 每次调用的入参（按序） */
  calls: AgentStepInput[]
}

/**
 * 假 runStep：把 `historySeed` 原样放进 transcript（同 `runAgentStep` 的形状），
 * 再补「本轮 user 消息 + 脚本尾巴」，这样 `executeTurn` 的增量落库逻辑能被真实检验。
 */
export function makeFakeRunStep(script: FakeStepScript = {}): FakeRunStep {
  const calls: AgentStepInput[] = []
  const runStep = async (input: AgentStepInput): Promise<AgentStepResult> => {
    const index = calls.length
    calls.push(input)
    if (script.delayMs && script.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, script.delayMs))
    }
    await script.onBeforeReturn?.(index, input)
    const seed = (input.historySeed ?? []).map((message) => ({ ...message }))
    // 模拟 agentLoop 的 drain 点（同一个纯函数）：注入的 steer 被取进 history 并从队列里就地删除
    const drained: ChatMessageInput[] = []
    if (input.pendingInput) drainInputsFromQueue(input.pendingInput, drained, () => undefined)
    const transcript: ChatMessageInput[] = [
      { role: 'system', content: `system-${input.role.role_id}` },
      ...seed,
      { role: 'user', content: input.instruction },
      ...drained,
      ...(script.tail ?? DEFAULT_TAIL).map((message) => ({ ...message })),
    ]
    const usage = script.usage ?? { input_tokens: 100, output_tokens: 40, tool_calls: 1, wall_ms: 5 }
    return {
      finished: script.finished ?? true,
      finalPayload: { ok: true },
      toolCalls: [],
      usage: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cached_input_tokens: 0,
      },
      turns: script.turns ?? 2,
      finish_reason: 'self_stop',
      transcript,
      usageDelta: usage,
      nextState: script.nextState ?? 'idle',
    }
  }
  return { runStep, calls }
}

/** 最小的 `SessionStepFactory`（prompt / 工具表由调用方给，这里只做「透传」） */
export function makeBuild(input: {
  instruction: string
  roleId?: string
  signal?: AbortSignal
  extra?: Partial<AgentStepInput>
}): SessionStepFactory {
  return ({ historySeed, pendingInput, session }) => ({
    run: {
      run_id: 'run_test',
      project_id: 'proj_test',
      session_id: 'sess_test',
      stage: 2,
    },
    role: {
      role_id: input.roleId ?? 'subset_coder',
      group: 'coding',
      system_prompt: '你是 Paper Factory 的编码 Agent。',
      output_schema: { type: 'object' },
    },
    instruction: input.instruction,
    context: { digest: '' },
    budget: {
      maxTurns: 8,
      maxToolCalls: 20,
      maxWallClockMs: 60_000,
      maxToolOutputBytes: 4096,
      maxConsecutiveFailures: 5,
      continuationMax: 1,
      goalContinuationMax: 1,
    },
    signal: input.signal ?? new AbortController().signal,
    policy: { check: () => ({ decision: 'allow' }) },
    cfg: {
      provider: 'openai',
      base_url: 'http://127.0.0.1:9/v1',
      api_key: 'test-key',
      model: 'fake-model',
      timeout_sec: 5,
    },
    // 测试不需要真实工作区：假 runStep 不会碰它
    workspace: {
      rootDir: '/tmp',
      viewFile: () => ({ ok: true, content: '', total_lines: 0 }),
      findFiles: () => ({ ok: true, files: [] }),
      grepFiles: () => ({ ok: true, matches: [] }),
      applyPatch: () => ({ ok: true, path: '', created: false }),
    } as unknown as AgentStepInput['workspace'],
    historySeed,
    pendingInput,
    sessionId: session.id,
    ...(input.extra ?? {}),
  })
}

/** 建 runtime（默认注入假 runStep） */
export function makeRuntime(
  registry: AgentSessionRegistry,
  options: { script?: FakeStepScript; runStep?: FakeRunStep['runStep'] } = {},
): { runtime: AgentSessionRuntime; fake: FakeRunStep } {
  const fake = options.runStep
    ? { runStep: options.runStep, calls: [] as AgentStepInput[] }
    : makeFakeRunStep(options.script)
  const runtime = new AgentSessionRuntime({ registry, runStep: fake.runStep })
  return { runtime, fake }
}

// ---------------------------------------------------------------------------
// R4：会话控制面（`AgentSessionManager`）的测试夹具
// ---------------------------------------------------------------------------

export interface TestSessionManager {
  manager: AgentSessionManager
  registry: AgentSessionRegistry
  runtime: AgentSessionRuntime
  fake: FakeRunStep
}

/**
 * 建一个「真 registry + 假 runStep」的控制面。
 *
 * 缺省 `buildStep` 用 `makeBuild`（不碰真实工作区），所以 standalone 会话可以真跑；
 * `deps` 用来覆写宿主能力（429 / 容器守卫 / kill_container_procs 等）。
 *
 * **CLI-Only 注意**：会话的每个 turn 现在都经 `AgentSessionManager` 注入的
 * `runStepWithRunner` 跑外部 CLI。这里默认用 `fake.runStep` 代替真实 CLI（不需要装
 * codex / claude，也不依赖网络），需要真子进程的用例传 `runnerExec: 'real'`。
 */
export function makeSessionManager(
  db: PaperFactoryDb,
  options: {
    script?: FakeStepScript
    runStep?: FakeRunStep['runStep']
    limit?: number
    instruction?: string
    buildStep?: SessionStepBuilder
    deps?: Partial<AgentSessionManagerOptions>
    /** `fake`（默认）= 用假内核代替外部 CLI；`real` = 真跑 `runStepWithRunner` */
    runnerExec?: 'fake' | 'real'
  } = {},
): TestSessionManager {
  const registry = new AgentSessionRegistry({ db })
  const fake = options.runStep
    ? { runStep: options.runStep, calls: [] as AgentStepInput[] }
    : makeFakeRunStep(options.script)
  const runtime = new AgentSessionRuntime({ registry, runStep: fake.runStep })
  const deps: Partial<AgentSessionManagerOptions> = { ...(options.deps ?? {}) }
  if (!deps.runStepWithRunner && options.runnerExec !== 'real') {
    deps.runStepWithRunner = (input) => fake.runStep(input)
  }
  const manager = new AgentSessionManager({
    registry,
    runtime,
    events: new AgentSessionEventBus(),
    ...(options.limit !== undefined ? { limiter: new SessionConcurrencyLimiter(options.limit) } : {}),
    buildStep:
      options.buildStep ??
      makeBuildStep(options.instruction !== undefined ? { instruction: options.instruction } : {}),
    ...deps,
  })
  return { manager, registry, runtime, fake }
}

/** R4：把 `makeBuild` 包成管理器的 `SessionStepBuilder`（透传 `ctx.signal`，`stop` 才能真正 abort） */
export function makeBuildStep(input: {
  /** 缺省 = 从 `ctx.pendingInput` 派生（调试会话的真实语义：用户输入就是指令） */
  instruction?: string
  roleId?: string
  extra?: Partial<AgentStepInput>
}): SessionStepBuilder {
  return (ctx) => {
    const derived = ctx.pendingInput
      .map((item) => String(item.text ?? '').trim())
      .filter((text) => text.length > 0)
      .join('\n\n')
    return makeBuild({
      ...input,
      instruction: input.instruction ?? (derived || '调试会话：先看一遍工作区。'),
      signal: ctx.signal,
    })({
      session: ctx.session,
      historySeed: ctx.historySeed,
      pendingInput: ctx.pendingInput,
    })
  }
}

export function turnInput(id: string, text: string): TurnInput {
  return { input_id: id, kind: 'user_message', text, consumed: false }
}
