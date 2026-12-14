/**
 * R8b · 接线测试共用夹具（**不是** `.test.ts`，不会被测试运行器当用例收走）
 *
 * 复用 R2 的假 LLM / 临时工作区，把 `PipelineEngine` 装成一个可脚本化的宿主：
 * 一个引擎 + 一个 run + 一份假 LLM + `runOneStep` 手动推进。
 */
import type { AgentRoleBindingView, PipelineStepArtifact } from '../../../frontend/src/api/types'
import type { ChatMessageInput } from '../../llm/types'
import type { AgentExecCapability, AgentExecSnapshot } from '../../agent/types'
import {
  FAKE_CFG,
  makeFakeLlm,
  makeTempWorkspace,
  type FakeLlm,
  type ScriptedTurn,
  type TempWorkspace,
} from '../../agent/__tests__/helpers'
import { makeStubRunner } from '../../agent/__tests__/stubRunner'
import { PipelineEngine, type PipelineEngineHooks, type PipelineRecord } from '../../pipelineEngine'
import { ROLE_MAP } from '../../roles'

const DEFAULT_BINDING: AgentRoleBindingView = {
  role_id: 'subset_coder',
  display_name: '子集编码器',
  stage: 2,
  group: 'coding',
  llm_profile_name: 'fake-profile',
  model: 'fake-model',
  provider: 'openai',
  has_api_key: true,
  source: 'global_default',
  system_prompt: '你是 Paper Factory 的编码 Agent。',
  temperature: 0,
  max_tokens: 4096,
  prompt_overridden: false,
}

export function bindingFor(roleId: string): AgentRoleBindingView {
  const meta = ROLE_MAP.get(roleId)
  return {
    ...DEFAULT_BINDING,
    role_id: roleId,
    ...(meta ? { display_name: meta.display_name, stage: meta.stage, group: meta.group } : {}),
  }
}

export function snapshotExec(
  overrides: Partial<AgentExecSnapshot> & { task_id: string },
): AgentExecSnapshot {
  return {
    status: 'succeeded',
    exit_code: 0,
    stdout: '',
    stderr: '',
    tail: '',
    next_offset: 0,
    cwd: '/workspace',
    ...overrides,
  }
}

export interface Harness {
  engine: PipelineEngine
  run: PipelineRecord
  llm: FakeLlm
  temp: TempWorkspace
  savedSteps: PipelineStepArtifact[]
  exec: AgentExecCapability
  /** 手动推进一个节点（等同调度器的一步） */
  step: () => Promise<boolean>
  cleanup: () => void
}

export interface HarnessOptions {
  /** 第一步要跑的角色（`run.pendingQueue = [role]`） */
  role: string
  script: ScriptedTurn[] | ((index: number, messages: ChatMessageInput[]) => ScriptedTurn)
  files?: Record<string, string>
  /** `workflow_version`（1 = legacy 路径） */
  workflowVersion?: 1 | 2
  /** 建 run 之后、推进之前的钩子（设 current_scope_key / seed steps 等） */
  prepare?: (run: PipelineRecord) => void
}

export function makeHarness(options: HarnessOptions): Harness {
  const temp = makeTempWorkspace(options.files ?? {})
  const llm = makeFakeLlm(options.script)
  const savedSteps: PipelineStepArtifact[] = []
  const execRequests: string[] = []
  const exec: AgentExecCapability = {
    run: async (request) => {
      execRequests.push(request.cmd)
      return snapshotExec({ task_id: `task_${execRequests.length}` })
    },
    readOutput: async (request) => ({
      task_id: request.task_id,
      status: 'succeeded',
      exit_code: 0,
      data: '',
      offset: request.offset ?? 0,
      next_offset: request.offset ?? 0,
      eof: true,
      size: 0,
    }),
    stop: async (request) => ({
      task_id: request.task_id,
      status: 'killed',
      exit_code: -15,
      terminated: true,
      signal: 'SIGTERM',
    }),
  }
  const hooks: PipelineEngineHooks = {
    resolveRoleExecution: (roleId) => ({
      binding: bindingFor(roleId),
      llmConfig: FAKE_CFG,
      fallbacks: [],
    }),
    ensureProjectContainerReady: async () => 'sess_test',
    getTaskSummary: () => '',
    getWorkspaceFiles: () => [],
    getAgentWorkspace: () => temp.workspace,
    getAgentExec: () => exec,
    killBackgroundTask: async () => ({ status: 'killed', exit_code: -15, terminated: true }),
    onTaskStepSaved: (_run, step) => {
      savedSteps.push(step)
    },
    agentLlmCall: llm.call,
    /**
     * **CLI-Only**：生产路径上这一步是 `runStepWithRunner`（真子进程跑 codex / claude / dsh）。
     * 这些接线用例只验证编排 / 闸门 / 台账逻辑，所以用**脚本化 Stub Runner** + 假 LLM 代替外部 CLI
     * （不需要装任何 CLI，也不依赖网络）；CLI 本身的行为由 `server/agent/runners/**` 单独覆盖。
     */
    runStepWithRunner: makeStubRunner(llm),
  }
  const engine = new PipelineEngine(hooks)
  const run = engine.create({
    project_id: 'proj_test',
    title: 'DR-BSA 长序列注意力',
    problem_statement: '验证动态路由块稀疏注意力',
    execution_mode: 'auto',
    workspace_path: temp.root,
    linked_session_id: 'sess_test',
  })
  if (options.workflowVersion === 1) run.workflow_version = 1
  run.pendingQueue = [options.role]
  options.prepare?.(run)
  const step = (engine as unknown as { runOneStep: (record: PipelineRecord) => Promise<boolean> })
    .runOneStep.bind(engine)
  return {
    engine,
    run,
    llm,
    temp,
    savedSteps,
    exec,
    step: () => step(run) as Promise<boolean>,
    cleanup: () => temp.cleanup(),
  }
}

/** 某次 LLM 请求的全文（判“变体看到不同 rubric / 看不到作者 summary”用） */
export function requestText(request: ChatMessageInput[]): string {
  return request.map((message) => `${message.role}: ${message.content}`).join('\n\n')
}
