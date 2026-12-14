/**
 * R4 · v2 解释器端到端（§3.12 的 8 步 + §3.6 attempt）
 *
 * 与 `pipelineEngineAdapter.test.ts`（legacy `runOneStep`）等价的一组断言，验证 v2 路径：
 * 1. step 落库带 `scope_key` / `attempt_no`
 * 2. `applyLiveOutputToState` 的状态写入保留（`state.limitations`）
 * 3. attempt 记录：begin(running) → commit(succeeded) + `transition_json`
 * 4. 转移只由 gate 决定：`limitation_extractor → limitation_verifier`，缓存可重算
 * 5. 事件：node_ready / attempt_started / gate_evaluated
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentRoleBindingView } from '../../../frontend/src/api/types'
import { FAKE_CFG, makeFakeLlm, makeTempWorkspace, toolCall } from '../../agent/__tests__/helpers'
import { makeStubRunner } from '../../agent/__tests__/stubRunner'
import { PipelineEngine, type PipelineRecord } from '../../pipelineEngine'
import { computeReady, flowFromRun, nodeKey } from '../interpreter'
import { RUN_SCOPE_KEY } from '../workflow'

const BINDING: AgentRoleBindingView = {
  role_id: 'limitation_extractor',
  display_name: '局限提取器',
  stage: 1,
  group: 'ideation',
  llm_profile_name: 'fake-profile',
  model: 'fake-model',
  provider: 'openai',
  has_api_key: true,
  source: 'global_default',
  system_prompt: '你是 Paper Factory 的局限提取 Agent。',
  temperature: 0,
  max_tokens: 4096,
  prompt_overridden: false,
}

test('v2 解释器：单节点直通 → step/attempt/状态/事件 全部落位', async () => {
  const temp = makeTempWorkspace({ 'workspace/README.md': '# task\n' })
  try {
    const llm = makeFakeLlm([
      {
        tool_calls: [
          toolCall('call_1', 'submit_result', {
            summary: '领域局限已提取',
            limitations: [
              { limitation_id: 'lim_1', statement: '长序列注意力内存爆炸', severity: 'high' },
            ],
          }),
        ],
      },
    ])

    const engine = new PipelineEngine({
      resolveRoleExecution: () => ({ binding: BINDING, llmConfig: FAKE_CFG, fallbacks: [] }),
      ensureProjectContainerReady: async () => 'sess_test',
      getAgentWorkspace: () => temp.workspace,
      agentLlmCall: llm.call,
      // CLI-Only：生产路径是外部 CLI；本用例用脚本化 Stub Runner + 假 LLM 代替
      runStepWithRunner: makeStubRunner(llm),
    })
    const run = engine.create({
      project_id: 'proj_v2',
      title: 'v2 单节点直通',
      execution_mode: 'auto',
      workspace_path: temp.root,
      linked_session_id: 'sess_test',
    })
    assert.equal(run.workflow_version, 2, '新建 run 必须 v2')

    // 第 1 步之前：入口节点 ready
    assert.deepEqual(
      computeReady(flowFromRun(run)).map((item) => item.key),
      [nodeKey('limitation_extractor', RUN_SCOPE_KEY)],
    )

    const more = await (
      engine as unknown as { stepOnce: (record: PipelineRecord) => Promise<boolean> }
    ).stepOnce(run)
    assert.equal(more, true, '还有后继节点 → 应继续调度')

    // ---- ① step 落库（含 scope_key / attempt_no）
    assert.equal(run.steps.length, 1)
    const step = run.steps[0]!
    assert.equal(step.role_id, 'limitation_extractor')
    assert.equal(step.scope_key, RUN_SCOPE_KEY)
    assert.equal(step.attempt_no, 1)
    assert.equal(step.execution_kind, 'live')
    assert.equal(step.output.summary, '领域局限已提取')

    // ---- ② applyLiveOutputToState 的状态写入保留
    assert.equal(run.state.limitations?.limitations?.length, 1)

    // ---- ③ attempt：begin(running) → commit(succeeded) + transition_json
    assert.equal(run.attempts.length, 1)
    const attempt = run.attempts[0]!
    assert.equal(attempt.node_id, 'limitation_extractor')
    assert.equal(attempt.scope_key, RUN_SCOPE_KEY)
    assert.equal(attempt.attempt_no, 1)
    assert.equal(attempt.status, 'succeeded')
    assert.ok(attempt.finished_at, '提交时必须写 finished_at')
    const transition = JSON.parse(String(attempt.transition_json)) as {
      kind: string
      nodes: string[]
    }
    assert.equal(transition.kind, 'goto')
    assert.deepEqual(transition.nodes, ['limitation_verifier'])

    // ---- ④ 转移只由 gate 决定；缓存可重算
    assert.equal(run.state.node_status?.[nodeKey('limitation_extractor', RUN_SCOPE_KEY)], 'completed')
    assert.equal(run.state.node_status?.[nodeKey('limitation_verifier', RUN_SCOPE_KEY)], 'pending')
    assert.deepEqual(run.pendingQueue, [nodeKey('limitation_verifier', RUN_SCOPE_KEY)])
    assert.deepEqual(
      computeReady(flowFromRun(run)).map((item) => item.key),
      run.pendingQueue,
    )

    // ---- ⑤ 事件
    const eventTypes = run.events.map((event) => event.event_type)
    assert.ok(eventTypes.includes('node_ready'))
    assert.ok(eventTypes.includes('attempt_started'))
    assert.ok(eventTypes.includes('gate_evaluated'))
    assert.ok(eventTypes.includes('agent_completed'))
    const gate = run.events.find((event) => event.event_type === 'gate_evaluated')!
    assert.equal(gate.payload.node_id, 'limitation_extractor')
    assert.equal(gate.payload.transition_kind, 'goto')
  } finally {
    temp.cleanup()
  }
})
