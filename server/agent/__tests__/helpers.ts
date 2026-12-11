/**
 * R2 · Agent 工具循环测试基础设施（不引第三方 mock 库）
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DiskFileWorkspace } from '../../fileStore'
import { getRoleOutputHint, getRoleOutputSchema } from '../../llm/schemas/roleOutputs'
import type { ChatMessageInput, LlmCallConfig, LlmCallOptions, LlmUsage, ToolCallRequest } from '../../llm/types'
import { allowAllPolicy } from '../policy'
import { budgetForGroup } from '../types'
import type {
  AgentBudget,
  AgentEvent,
  AgentLlmCall,
  AgentStepInput,
  AgentToolState,
  RoleManifest,
  ToolContext,
  ToolPolicy,
  ToolSpec,
} from '../types'

export interface TempWorkspace {
  root: string
  workspace: DiskFileWorkspace
  read: (rel: string) => string
  write: (rel: string, content: string) => void
  exists: (rel: string) => boolean
  cleanup: () => void
}

/** 建一个真实临时工作区（DiskFileWorkspace，带 git 快照能力） */
export function makeTempWorkspace(files: Record<string, string> = {}): TempWorkspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-agent-test-'))
  const workspace = new DiskFileWorkspace(root)
  const write = (rel: string, content: string): void => {
    const abs = path.join(root, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf-8')
  }
  for (const [rel, content] of Object.entries(files)) write(rel, content)
  return {
    root,
    workspace,
    read: (rel: string) => fs.readFileSync(path.join(root, rel), 'utf-8'),
    write,
    exists: (rel: string) => fs.existsSync(path.join(root, rel)),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

export interface ScriptedTurn {
  text?: string
  tool_calls?: ToolCallRequest[]
  finish_reason?: string
  truncated?: boolean
  usage?: Partial<LlmUsage>
  delayMs?: number
}

export interface FakeLlm {
  call: AgentLlmCall
  requests: ChatMessageInput[][]
  options: LlmCallOptions[]
}

/** 脚本化假 LLM：按调用次序返回预设响应，并记录每次入参 */
export function makeFakeLlm(
  script: ScriptedTurn[] | ((index: number, messages: ChatMessageInput[]) => ScriptedTurn),
): FakeLlm {
  const requests: ChatMessageInput[][] = []
  const options: LlmCallOptions[] = []
  const call: AgentLlmCall = async (_cfg, messages, opts) => {
    const index = requests.length
    requests.push(messages.map((message) => ({ role: message.role, content: message.content })))
    options.push(opts ?? {})
    const turn = typeof script === 'function' ? script(index, messages) : script[index]
    if (!turn) throw new Error(`fake llm: 第 ${index + 1} 次调用没有脚本`)
    if (turn.delayMs && turn.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, turn.delayMs))
    }
    const toolCalls = turn.tool_calls ?? []
    return {
      text: turn.text ?? '',
      tool_calls: toolCalls,
      usage: { input_tokens: 100, output_tokens: 50, cached_input_tokens: 0, ...(turn.usage ?? {}) },
      finish_reason: turn.finish_reason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
      model: 'fake-model',
      truncated: turn.truncated ?? false,
      usage_known: true,
    }
  }
  return { call, requests, options }
}

/** 某一次请求的完整入参文本 */
export function requestText(request: ChatMessageInput[]): string {
  return request.map((message) => `${message.role}: ${message.content}`).join('\n\n')
}

export function makeRole(overrides: Partial<RoleManifest> = {}): RoleManifest {
  return {
    role_id: 'subset_coder',
    group: 'coding',
    system_prompt: '你是 Paper Factory 的编码 Agent。',
    output_schema: getRoleOutputSchema('subset_coder'),
    output_schema_hint: getRoleOutputHint('subset_coder'),
    temperature: 0,
    max_tokens: 4096,
    ...overrides,
  }
}

export const FAKE_CFG: LlmCallConfig = {
  provider: 'openai',
  base_url: 'http://127.0.0.1:9/v1',
  api_key: 'test-key',
  model: 'fake-model',
  timeout_sec: 5,
}

export function makeBudget(overrides: Partial<AgentBudget> = {}): AgentBudget {
  return budgetForGroup('coding', overrides)
}

export function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
): ToolCallRequest {
  return { id, name, arguments: args }
}

export function makeStepInput(
  temp: TempWorkspace,
  llm: FakeLlm,
  overrides: Partial<AgentStepInput> = {},
): AgentStepInput {
  return {
    run: { run_id: 'run_test', project_id: 'proj_test', session_id: 'sess_test', stage: 2 },
    role: makeRole(),
    instruction: '修复 workspace/train.py 里的优化器实现，并验证能跑通。',
    context: { digest: '工作区里有一个 PyTorch 训练脚本 workspace/train.py。' },
    budget: makeBudget(),
    signal: new AbortController().signal,
    policy: allowAllPolicy,
    cfg: FAKE_CFG,
    workspace: temp.workspace,
    llmCall: llm.call,
    ...overrides,
  }
}

export function makeToolContext(
  temp: TempWorkspace,
  call: ToolCallRequest,
  overrides: Partial<ToolContext> = {},
): ToolContext {
  const state: AgentToolState = { plan: [], background_task_ids: [] }
  return {
    workspace: temp.workspace,
    role: makeRole(),
    run: { run_id: 'run_test' },
    cwd: '.',
    call,
    signal: new AbortController().signal,
    state,
    ...overrides,
  }
}

/** 收集事件的简单 sink */
export function makeEventSink(): { events: AgentEvent[]; onEvent: (event: AgentEvent) => void } {
  const events: AgentEvent[] = []
  return { events, onEvent: (event: AgentEvent) => events.push(event) }
}

export type { RoleManifest, ToolPolicy, ToolSpec }
