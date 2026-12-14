/**
 * Phase 3 · 流水线引擎的 CLI 会话桥接单测
 *
 * 覆盖 `pipelineEngine` 里 Phase 3 的三件事：
 * 1. 把上一步捕获的 `cli_session_id` **透传**给下一步的 Runner（同 run + role + stage）；
 * 2. 把 `result.cli_session_id` 写进 `pipeline_steps.cli_session_id`（step artifact）；
 * 3. 把 UCIP 结构化事件桥进流水线事件流（`cli.tool.exec.*` / `cli.file.diff` / `cli.turn.usage`），
 *    而高频 delta（`cli.assistant.delta` / `cli.thinking.delta` / `cli.tool.exec.output`）**不落库**。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import type { AgentRoleBindingView, PipelineStepArtifact } from '../../../frontend/src/api/types'
import type { AgentExecCapability } from '../../agent/types'
import { FAKE_CFG, makeTempWorkspace } from '../../agent/__tests__/helpers'
import { PipelineEngine, type PipelineEngineHooks, type PipelineRecord } from '../../pipelineEngine'
import { ROLE_MAP } from '../../roles'
import type { AgentStepInput, AgentStepResult } from '../../agent/types'
import type { UcipEvent } from '../../agent/runners/ucip'

function bindingFor(roleId: string): AgentRoleBindingView {
  const meta = ROLE_MAP.get(roleId)
  return {
    role_id: roleId,
    display_name: meta?.display_name ?? roleId,
    stage: meta?.stage ?? 2,
    group: meta?.group ?? 'coding',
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
}

function resultOf(input: AgentStepInput, cliSessionId: string): AgentStepResult {
  return {
    finished: true,
    finalPayload: { summary: 'ok' },
    toolCalls: [],
    usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 },
    turns: 1,
    finish_reason: 'self_stop',
    transcript: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: input.instruction },
      { role: 'assistant', content: '完成' },
    ],
    usageDelta: { input_tokens: 10, output_tokens: 5, tool_calls: 0, wall_ms: 1 },
    nextState: 'idle',
    cli_session_id: cliSessionId,
    cli_runner_kind: 'codex',
  }
}

function makeEngine(options: {
  onStep: (input: AgentStepInput, index: number) => Promise<AgentStepResult>
}): { engine: PipelineEngine; run: PipelineRecord; savedSteps: PipelineStepArtifact[]; cleanup: () => void } {
  const temp = makeTempWorkspace()
  const savedSteps: PipelineStepArtifact[] = []
  const exec: AgentExecCapability = {
    run: async () => ({
      task_id: 'task_1',
      status: 'succeeded',
      exit_code: 0,
      stdout: '',
      stderr: '',
      tail: '',
      next_offset: 0,
      cwd: '/workspace',
    }),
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
    // 关键：这里就是生产路径上的「跑一次外部 CLI」，我们用脚本化替身
    runStepWithRunner: async (input) => {
      const index = savedSteps.length
      return options.onStep(input, index)
    },
  }
  const engine = new PipelineEngine(hooks)
  const run = engine.create({
    project_id: 'proj_test',
    title: 'Phase3 CLI 会话桥接',
    problem_statement: '验证 cli_session_id 透传与 UCIP 桥接',
    execution_mode: 'auto',
    workspace_path: temp.root,
    linked_session_id: 'sess_test',
  })
  run.pendingQueue = ['subset_coder', 'subset_coder']
  return {
    engine,
    run,
    savedSteps,
    cleanup: () => temp.cleanup(),
  }
}

function stepOnce(engine: PipelineEngine, run: PipelineRecord): Promise<boolean> {
  const step = (engine as unknown as { runOneStep: (record: PipelineRecord) => Promise<boolean> }).runOneStep
  return step.call(engine, run)
}

test('pipelineEngine: cli_session_id 落库并在下一步透传', async () => {
  const seen: Array<string | null | undefined> = []
  const context = makeEngine({
    onStep: async (input, index) => {
      seen.push(input.cli_session_id)
      return resultOf(input, index === 0 ? 'th_first' : 'th_second')
    },
  })
  try {
    assert.equal(await stepOnce(context.engine, context.run), true)
    assert.equal(context.savedSteps.length, 1)
    assert.equal(
      context.savedSteps[0]?.cli_session_id,
      'th_first',
      'result.cli_session_id 必须写进 pipeline_steps.cli_session_id',
    )

    // 第二步入队后 pendingQueue 清空 → 引擎把 run 结算成 completed 并返回 false，但步骤本身已落库
    assert.equal(await stepOnce(context.engine, context.run), false)
    assert.equal(context.savedSteps.length, 2)
    assert.equal(seen[0], undefined, '第一步没有历史会话')
    assert.equal(seen[1], 'th_first', '第二步必须续接上一步的原生会话 id')
    assert.equal(context.savedSteps[1]?.cli_session_id, 'th_second')
  } finally {
    context.cleanup()
  }
})

test('pipelineEngine: UCIP 结构化事件进事件流，高频 delta 被过滤', async () => {
  const context = makeEngine({
    onStep: async (input) => {
      const emit = input.onUcipEvent
      const events: UcipEvent[] = [
        { type: 'cli.turn.started', turn: 1, runner_kind: 'codex', model: 'gpt-5', cli_session_id: null },
        { type: 'cli.thinking.delta', delta: '想一想' },
        {
          type: 'cli.plan.updated',
          items: [{ id: 'p1', text: '跑实验', status: 'in_progress' }],
        },
        { type: 'cli.tool.exec.started', call_id: 'c1', command: 'pytest -q' },
        { type: 'cli.tool.exec.output', call_id: 'c1', stream: 'stdout', chunk: 'running…' },
        { type: 'cli.tool.exec.finished', call_id: 'c1', exit_code: 0, ok: true, duration_ms: 12 },
        { type: 'cli.file.diff', call_id: 'f1', path: 'train.py', action: 'modify', diff: '-a\n+b' },
        { type: 'cli.assistant.delta', text: '完成' },
        { type: 'cli.turn.usage', input_tokens: 10, output_tokens: 5, source: 'gateway' },
        { type: 'cli.turn.completed', ok: true, cli_session_id: 'th_ucip', duration_ms: 500 },
      ]
      for (const event of events) emit?.(event)
      return resultOf(input, 'th_ucip')
    },
  })
  try {
    assert.equal(await stepOnce(context.engine, context.run), true)
    const types = context.run.events.map((event) => event.event_type)
    assert.ok(types.includes('cli.tool.exec.started'), '结构化事件必须进流水线事件流')
    assert.ok(types.includes('cli.tool.exec.finished'))
    assert.ok(types.includes('cli.file.diff'))
    assert.ok(types.includes('cli.plan.updated'))
    assert.ok(types.includes('cli.turn.usage'))
    assert.equal(types.includes('cli.assistant.delta'), false, '高频 delta 不得落库')
    assert.equal(types.includes('cli.thinking.delta'), false)
    assert.equal(types.includes('cli.tool.exec.output'), false)

    const exec = context.run.events.find((event) => event.event_type === 'cli.tool.exec.started')
    assert.equal(exec?.payload.role_id, 'subset_coder', '事件里要带 role 归属')
    assert.equal(exec?.payload.stage, 2)
    assert.equal(exec?.payload.command, 'pytest -q')
  } finally {
    context.cleanup()
  }
})
