/**
 * R2 B 波 · PipelineEngine 适配层（§3.9 / §3.10 / §3.6 第 4 点）
 *
 * 假 store hook + 假 LLM，脚本化 3 次 exec_command 后 submit_result，断言：
 * 1. step 落库带 `tool_calls` / `usage` / `turns`
 * 2. `container_exec_results` 由 exec_command 的结果正确投影（旧前端仍可渲染）
 * 3. `applyLiveOutputToState` 仍按 finalPayload 生效（metric 落 state、verdict 由投影计算）
 * 4. Agent 事件映射到 run.events
 * 5. 步骤结束时的后台任务清理（coding 组，未声明 keep_running_tasks → killTask）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentRoleBindingView, PipelineStepArtifact } from '../frontend/src/api/types'
import type { AgentExecCapability, AgentExecSnapshot } from './agent/types'
import { FAKE_CFG, makeFakeLlm, makeTempWorkspace, toolCall } from './agent/__tests__/helpers'
import {
  PipelineEngine,
  type PipelineEngineHooks,
  type PipelineRecord,
} from './pipelineEngine'
import { runAgentStep } from './agent/agentLoop'

const BINDING: AgentRoleBindingView = {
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

function snapshot(overrides: Partial<AgentExecSnapshot> & { task_id: string }): AgentExecSnapshot {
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

test('pipelineEngine 适配层：工具循环 → step.tool_calls / container_exec_results / 状态回写 / 后台任务清理', async () => {
  const temp = makeTempWorkspace({ 'workspace/train.py': 'print("train")\n' })
  try {
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'exec_command', { cmd: 'python workspace/train.py', yield_ms: 1000 })] },
      {
        tool_calls: [
          toolCall('call_2', 'exec_command', { cmd: 'python workspace/train.py --epochs 1' }),
        ],
      },
      {
        tool_calls: [
          toolCall('call_3', 'exec_command', { cmd: 'bash workspace/long_train.sh' }),
        ],
      },
      {
        tool_calls: [
          toolCall('call_4', 'submit_result', {
            summary: '把优化器换成 AdamW 并跑通子集实验',
            primary_metric: 'val_score',
            primary_metric_name: 'val_score',
            primary_metric_value: 0.88,
            metric_source_task_id: 'task_ok',
            notes: 'one exec failed then fixed',
          }),
        ],
      },

    ])

    const execQueue: AgentExecSnapshot[] = [
      snapshot({
        task_id: 'task_ok',
        status: 'succeeded',
        exit_code: 0,
        stdout:
          'epoch 1: loss=0.9\n[PF_METRIC] {"name":"val_score","value":0.88,"split":"test","seed":42,"higher_is_better":true}\n',
      }),
      snapshot({
        task_id: 'task_fail',
        status: 'failed',
        exit_code: 1,
        stdout: 'loading...\n',
        stderr: 'FileNotFoundError: [Errno 2] No such file or directory: configs/base.yaml\n',
      }),
      snapshot({ task_id: 'task_bg', status: 'running', exit_code: null, tail: 'epoch 1/50 ...\n' }),
    ]
    const execRequests: Array<{ cmd: string; wait_ms?: number }> = []
    const exec: AgentExecCapability = {
      run: async (request) => {
        execRequests.push({ cmd: request.cmd, ...(request.wait_ms ? { wait_ms: request.wait_ms } : {}) })
        const next = execQueue.shift()
        if (!next) throw new Error('fake exec: 没有更多脚本快照')
        return next
      },
      readOutput: async (request) => ({
        task_id: request.task_id,
        status: 'running',
        exit_code: null,
        data: '',
        offset: request.offset ?? 0,
        next_offset: request.offset ?? 0,
        eof: false,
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

    const savedSteps: PipelineStepArtifact[] = []
    const killedTasks: string[] = []
    const hooks: PipelineEngineHooks = {
      resolveRoleExecution: () => ({ binding: BINDING, llmConfig: FAKE_CFG, fallbacks: [] }),
      ensureProjectContainerReady: async () => 'sess_test',
      getTaskSummary: () => '### /workspace/research/README.md\n任务摘要',
      getWorkspaceFiles: () => ['workspace/train.py'],
      getAgentWorkspace: () => temp.workspace,
      getAgentExec: () => exec,
      killBackgroundTask: async (taskId) => {
        killedTasks.push(taskId)
        return { status: 'killed', exit_code: -15, terminated: true }
      },
      onTaskStepSaved: (_run, step) => {
        savedSteps.push(step)
      },
      agentLlmCall: llm.call,
      // CLI-Only：生产路径是外部 CLI；本用例用 runAgentStep + 假 LLM 代替
      runStepWithRunner: (input) => runAgentStep(input),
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
    run.pendingQueue = ['subset_coder']

    const runOneStep = (
      engine as unknown as { runOneStep: (record: PipelineRecord) => Promise<boolean> }
    ).runOneStep.bind(engine)
    await runOneStep(run)

    // ---- ① 3 次工具调用后 submit_result → step 落库
    assert.equal(savedSteps.length, 1)
    const step = savedSteps[0]
    assert.equal(step.role_id, 'subset_coder')
    assert.equal(step.execution_kind, 'live')
    assert.deepEqual(
      (step.tool_calls ?? []).map((call) => call.name),
      ['exec_command', 'exec_command', 'exec_command', 'submit_result'],
    )
    assert.deepEqual(
      (step.tool_calls ?? []).map((call) => call.ok),
      [true, false, true, true],
    )
    assert.equal(step.turns, 4)
    assert.equal(step.usage?.input_tokens, 400)
    assert.equal(step.usage?.output_tokens, 200)
    // yield_ms 原样作为 wait_ms 传给容器能力
    assert.deepEqual(execRequests[0], { cmd: 'python workspace/train.py', wait_ms: 1000 })
    assert.deepEqual(execRequests[1], {
      cmd: 'python workspace/train.py --epochs 1',
      wait_ms: 10000,
    })

    // ---- ② container_exec_results 投影（旧前端兼容）
    const projection = step.output.container_exec_results as Array<Record<string, unknown>>
    assert.equal(Array.isArray(projection), true)
    assert.equal(projection.length, 3)
    assert.deepEqual(
      projection.map((item) => item.type),
      ['exec', 'exec', 'exec'],
    )
    assert.deepEqual(
      projection.map((item) => item.ok),
      [true, false, true],
    )
    assert.deepEqual(
      projection.map((item) => item.exit_code),
      [0, 1, null],
    )
    assert.deepEqual(
      projection.map((item) => item.cmd),
      ['python workspace/train.py', 'python workspace/train.py --epochs 1', 'bash workspace/long_train.sh'],
    )
    assert.equal(projection[1].status, 'failed')
    assert.match(String(projection[1].error ?? ''), /FileNotFoundError/)
    assert.equal(projection[2].task_id, 'task_bg')
    assert.equal(projection[2].status, 'running')
    // exec 之外的调用（submit_result）不进投影
    assert.equal(
      projection.some((item) => String(item.cmd ?? '').includes('submit_result')),
      false,
    )

    // ---- ③ applyLiveOutputToState 仍按 finalPayload 生效
    assert.equal(run.state.best_artifact?.primary_metric_value, 0.88)
    // 有一次 exec 失败 → 投影驱动 verdict=Failed（未显式给 verdict 时）
    assert.equal(step.verdict, 'Failed')
    assert.equal(step.output.summary, '把优化器换成 AdamW 并跑通子集实验')
    assert.equal(typeof step.output.llm_response, 'string')
    // 输出摘要只增字段
    assert.equal(step.output_summary.tool_calls, 4)
    assert.equal(step.output_summary.turns, 4)

    // ---- ④ Agent 事件映射
    const eventTypes = run.events.map((event) => event.event_type)
    assert.ok(eventTypes.includes('agent_turn_started'))
    assert.ok(eventTypes.includes('tool_call_started'))
    assert.ok(eventTypes.includes('tool_call_finished'))
    assert.ok(eventTypes.includes('agent_step_finished'))
    assert.ok(eventTypes.includes('agent_completed'))
    const turnStarted = run.events.filter((event) => event.event_type === 'agent_turn_started')
    assert.equal(turnStarted.length, 4)
    const toolStarted = run.events.filter((event) => event.event_type === 'tool_call_started')
    // 收尾工具（submit_result/finish）由 agentLoop 直接拦截，不发 started/finished 事件（A 波语义）
    assert.equal(toolStarted.length, 3)

    // ---- ⑤ 步骤结束清理：coding 组未声明 keep_running_tasks → 终止后台任务
    assert.deepEqual(killedTasks, ['task_bg'])
    assert.ok(
      run.logEntries.some((entry) => entry.message.includes('[后台任务已终止] task=task_bg')),
      '清理必须记日志',
    )

    // ---- ⑥ 没有触发 pauseOnFailure（工具失败不再中断步骤）
    assert.equal(run.failed_role_id, null)
    assert.equal(run.status, 'completed')
    assert.equal(llm.requests.length, 4)
  } finally {
    temp.cleanup()
  }
})

test('pipelineEngine 适配层：coding 组 submit_result 声明 keep_running_tasks 时保留训练任务', async () => {
  const temp = makeTempWorkspace({ 'workspace/long_train.sh': 'sleep 600\n' })
  try {
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'exec_command', { cmd: 'bash workspace/long_train.sh' })] },
      {
        tool_calls: [
          toolCall('call_2', 'submit_result', {
            summary: '长训练已在后台启动，先提交子集结论',
            primary_metric_value: 0.5,
            keep_running_tasks: ['task_keep'],
          }),
        ],
      },
    ])
    const execQueue: AgentExecSnapshot[] = [
      snapshot({ task_id: 'task_keep', status: 'running', exit_code: null, tail: 'step 0 ...\n' }),
    ]
    const exec: AgentExecCapability = {
      run: async () => {
        const next = execQueue.shift()
        if (!next) throw new Error('fake exec: 没有更多脚本快照')
        return next
      },
      readOutput: async (request) => ({
        task_id: request.task_id,
        status: 'running',
        exit_code: null,
        data: '',
        offset: 0,
        next_offset: 0,
        eof: false,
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

    const killedTasks: string[] = []
    const engine = new PipelineEngine({
      resolveRoleExecution: () => ({ binding: BINDING, llmConfig: FAKE_CFG, fallbacks: [] }),
      ensureProjectContainerReady: async () => 'sess_test',
      getAgentWorkspace: () => temp.workspace,
      getAgentExec: () => exec,
      killBackgroundTask: async (taskId) => {
        killedTasks.push(taskId)
        return { status: 'killed', exit_code: -15, terminated: true }
      },
      agentLlmCall: llm.call,
      runStepWithRunner: (input) => runAgentStep(input),
    })
    const run = engine.create({
      project_id: 'proj_test',
      title: '长训练保留任务',
      execution_mode: 'auto',
      workspace_path: temp.root,
      linked_session_id: 'sess_test',
    })
    run.pendingQueue = ['subset_coder']

    await (
      engine as unknown as { runOneStep: (record: PipelineRecord) => Promise<boolean> }
    ).runOneStep(run)

    assert.deepEqual(killedTasks, [])
    assert.ok(
      run.logEntries.some((entry) => entry.message.includes('[后台任务保留] keep_running_tasks: task_keep')),
    )
    assert.equal(run.steps.length, 1)
    assert.equal(run.steps[0].output.container_exec_results instanceof Array, true)
  } finally {
    temp.cleanup()
  }
})
