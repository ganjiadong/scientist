/**
 * R4（`round-04` §3）· standalone（脱离编排的调试会话）
 *
 * 两条断言（规格要求「用测试锁死」）：
 * 1. **真实接线冒烟**：真 `runOneStep` 跑一个节点后 `agent_sessions` 有行落库 —— R3 的会话运行时
 *    现在默认生效（不再依赖 `PAPER_FACTORY_AGENT_SESSIONS_DB` 自举）；
 * 2. standalone 会话跑完 `run.status` / `current_stage` / `stage_status` **一个字节都没变**，
 *    且没有新增「推进类」run 事件（`stage_entered` / `agent_completed` / `user_input_queued`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentRoleBindingView } from '../../../../frontend/src/api/types'
import { makeFakeLlm, makeTempWorkspace, FAKE_CFG } from '../../__tests__/helpers'
import type { AgentExecCapability, AgentStepInput, AgentStepResult } from '../../types'
import { makeStubRunner } from '../../__tests__/stubRunner'
import { PipelineEngine, type PipelineEngineHooks, type PipelineRecord } from '../../../pipelineEngine'
import { ROLE_MAP } from '../../../roles'
import { makeSessionDb, makeSessionManager } from './harness'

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

/** 最小宿主：真引擎 + 假 LLM + 临时工作区 + **注入会话运行时**（R4 接线后的形态） */
/**
 * 最小宿主：真引擎 + 假 LLM + 临时工作区 + **注入会话运行时**（R4 接线后的形态）。
 *
 * `runStepWithRunner`：attached turn 的执行器。生产上是外部 CLI（`runStepWithRunner`），
 * 本文件验证的是「会话接线 / 台账 / 状态」而不是 CLI 本身，所以默认仍用
 * `runAgentStep` + 假 LLM；需要与 harness 假内核一致的用例显式传 `fake.runStep`。
 */
function makeHostedEngine(options: {
  getAgentSessions: () => ReturnType<typeof makeSessionManager>['runtime']
  runStepWithRunner?: (input: AgentStepInput) => Promise<AgentStepResult>
}) {
  const temp = makeTempWorkspace({})
  // 脚本用函数形态：旧路径（无会话）会多打一轮 continuation，数组形态会缺脚本
  const llm = makeFakeLlm(() => ({ text: '已完成：结果在 workspace/out.txt。', finish_reason: 'stop' }))
  const exec: AgentExecCapability = {
    run: async () => ({
      status: 'succeeded',
      exit_code: 0,
      stdout: '',
      stderr: '',
      tail: '',
      next_offset: 0,
      cwd: '/workspace',
      task_id: 'task_1',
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
    resolveRoleExecution: (roleId) => ({ binding: bindingFor(roleId), llmConfig: FAKE_CFG, fallbacks: [] }),
    ensureProjectContainerReady: async () => 'sess_test',
    getTaskSummary: () => '',
    getWorkspaceFiles: () => [],
    getAgentWorkspace: () => temp.workspace,
    getAgentExec: () => exec,
    killBackgroundTask: async () => ({ status: 'killed', exit_code: -15, terminated: true }),
    agentLlmCall: llm.call,
    // CLI-Only：生产路径是外部 CLI；本用例验证会话接线，用脚本化 Stub Runner + 假 LLM 代替
    runStepWithRunner: options.runStepWithRunner ?? makeStubRunner(llm),
    getAgentSessions: options.getAgentSessions,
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
  run.workflow_version = 1
  run.pendingQueue = ['subset_coder']
  const step = (engine as unknown as { runOneStep: (record: PipelineRecord) => Promise<boolean> })
    .runOneStep.bind(engine)
  return { engine, run, temp, llm, step: () => step(run) }
}

test('standalone：真实 runOneStep 冒烟 —— `agent_sessions` 有行落库（R4 接线生效）', async () => {
  const tempDb = makeSessionDb('pf-standalone-wiring-')
  const { manager, fake } = makeSessionManager(tempDb.db)
  // 会话接线的核心断言是「attached 会话 + transcript 落库」，执行器用 harness 假内核
  const host = makeHostedEngine({
    getAgentSessions: () => manager.runtime,
    runStepWithRunner: fake.runStep,
  })
  try {
    await host.step()
    // 一步就把流水线跑完（verdict=Completed + goal 达成），所以断言「跑过」而不是返回值
    assert.equal(host.run.steps.length, 1, `run.error=${String(host.run.error_message)}`)

    const rows = tempDb.db.listAgentSessions({ pipelineId: host.run.id })
    assert.equal(rows.length, 1, '会话运行时应当为该节点建一条 attached 会话')
    const row = rows[0]!
    assert.equal(row.mode, 'attached')
    assert.equal(row.pipeline_id, host.run.id)
    assert.equal(row.node_id, 'subset_coder')
    assert.equal(row.role_id, 'subset_coder')
    assert.equal(row.attempt_no, 1)
    // transcript 真的写进去了（system 不落库）
    const messages = tempDb.db.listAgentMessages(row.id, { limit: 50 })
    assert.ok(messages.length > 0, 'agent_messages 应当有本轮的增量')
    assert.ok(messages.every((message) => message.role !== 'system'))
    // 状态：turn 结束 → idle（R3 语义），turn_count = 1
    const reloaded = tempDb.db.loadAgentSession(row.id)
    assert.equal(reloaded?.status, 'idle')
    assert.equal(reloaded?.turn_count, 1)
  } finally {
    host.temp.cleanup()
    tempDb.cleanup()
  }
})

test('standalone：跑完 run.status / current_stage / stage_status 全未变，且无推进类事件', async () => {
  const tempDb = makeSessionDb('pf-standalone-')
  const { manager } = makeSessionManager(tempDb.db)
  const host = makeHostedEngine({ getAgentSessions: () => manager.runtime })
  try {
    const before = {
      status: host.run.status,
      current_stage: host.run.current_stage,
      current_role: host.run.current_role,
      stage_status: JSON.stringify(host.run.state.stage_status),
      events: host.run.events.length,
      steps: host.run.steps.length,
    }

    const session = await manager.createSession({
      projectId: 'proj_test',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    assert.equal(session.pipeline_id, null, 'standalone 不绑定 pipeline')
    assert.equal(session.node_id, null)

    manager.sendInput(session.id, { text: '把 workspace/train.py 的优化器换成 AdamW' })
    await manager.waitForIdle(session.id)

    const reloaded = manager.requireSession(session.id)
    assert.equal(reloaded.status, 'idle')
    assert.equal(reloaded.mode, 'standalone')
    assert.ok(reloaded.turn_count >= 1)

    assert.equal(host.run.status, before.status, 'run.status 不得被调试会话改动')
    assert.equal(host.run.current_stage, before.current_stage)
    assert.equal(host.run.current_role, before.current_role)
    assert.equal(JSON.stringify(host.run.state.stage_status), before.stage_status)
    assert.equal(host.run.steps.length, before.steps, 'standalone 不产出 pipeline_steps')

    const advanceEvents = host.run.events
      .slice(before.events)
      .filter((event) =>
        ['stage_entered', 'agent_completed', 'user_input_queued', 'agent_session_gated'].includes(
          event.event_type,
        ),
      )
    assert.deepEqual(advanceEvents, [], '调试会话不得往 run 事件流写推进类事件')
    // standalone 会话自己有一条独立事件流
    assert.ok(manager.recentEvents(session.id).length > 0)
  } finally {
    host.temp.cleanup()
    tempDb.cleanup()
  }
})

test('standalone：`POST /` 的容器守卫 —— 容器没起来返回 409', async () => {
  const tempDb = makeSessionDb('pf-standalone-container-')
  try {
    const { manager } = makeSessionManager(tempDb.db, {
      deps: {
        isContainerRunning: async () => false,
      },
    })
    await assert.rejects(
      () =>
        manager.createSession({
          projectId: 'proj_test',
          roleId: 'subset_coder',
          stage: 2,
          mode: 'standalone',
          containerId: 'sess_dead',
        }),
      (err: unknown) => {
        const typed = err as { status?: number; code?: string }
        assert.equal(typed.status, 409)
        assert.equal(typed.code, 'container_not_running')
        return true
      },
    )
  } finally {
    tempDb.cleanup()
  }
})

test('standalone：`PAPER_FACTORY_AGENT_SESSIONS=0` 可回滚到旧路径（不落 agent_sessions）', async () => {
  const tempDb = makeSessionDb('pf-standalone-rollback-')
  const previous = process.env.PAPER_FACTORY_AGENT_SESSIONS
  process.env.PAPER_FACTORY_AGENT_SESSIONS = '0'
  const { manager } = makeSessionManager(tempDb.db)
  const host = makeHostedEngine({ getAgentSessions: () => manager.runtime })
  try {
    await host.step()
    // 旧路径的判定标准：模型真的被调用了（仍然走 `runAgentStep`），但一条会话记录都没写
    // （结构化产出是否通过 gate 与本开关无关，所以不断言 steps/status）
    assert.ok(host.llm.requests.length > 0, '旧路径必须绕过会话运行时直接调 runAgentStep')
    assert.equal(
      tempDb.db.listAgentSessions({ pipelineId: host.run.id }).length,
      0,
      '开关关闭时不得写 agent_sessions',
    )
    assert.equal(tempDb.db.listAgentMessages('ags_missing', { limit: 1 }).length, 0)
  } finally {
    if (previous === undefined) delete process.env.PAPER_FACTORY_AGENT_SESSIONS
    else process.env.PAPER_FACTORY_AGENT_SESSIONS = previous
    host.temp.cleanup()
    tempDb.cleanup()
  }
})
