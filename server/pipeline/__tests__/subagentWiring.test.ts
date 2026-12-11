/**
 * R8b · 子 Agent 运行时真正装上（`buildSubagentRuntime` / `runSubagentStep`）
 *
 * 断言：
 * 1. `ablation_planner` 调 `spawn_subagent` 真的跑起来：子 Agent 在独立 scope 里跑到 `submit_result`；
 * 2. 父拿到的是结构化摘要（含 scope / status / cost / steps），**不是** transcript；
 * 3. 子 Agent 的 LLM 用量并入父 run 的本步（usage 求和）；
 * 4. 事件带子 `scope_key`；`acceptance` 由宿主判定（证据不足 → false，fail-closed）；
 * 5. 非白名单角色调用 spawn → 工具不可见 → `ok=false`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { toolCall } from '../../agent/__tests__/helpers'
import { makeHarness, requestText } from './engineHarness'

const SPAWN_ARGS = {
  role_id: 'ablation_coder',
  scope_id: 'idea_3',
  task: '实现消融变体：去掉路由头的 Top-K 稀疏，其余保持一致',
  acceptance: [{ kind: 'metric_at_least', spec: { metric: 'val_score', min: 0.9 } }],
}

const PARENT_SUBMIT = {
  summary: '消融计划已派生并完成',
  components: ['sparse_router'],
  experiments: [],
}

const CHILD_SUBMIT = {
  primary_metric: 'val_score',
  primary_metric_value: 0.834,
  notes: '子任务完成：Top-K 稀疏已移除',
  summary: '子任务完成：Top-K 稀疏已移除',
}

function script(index: number) {
  if (index === 0) return { tool_calls: [toolCall('call_spawn', 'spawn_subagent', SPAWN_ARGS)] }
  if (index === 1) {
    // 子 Agent（ablation_coder）自停
    return { tool_calls: [toolCall('call_child_submit', 'submit_result', CHILD_SUBMIT)] }
  }
  if (index === 2) return { tool_calls: [toolCall('call_parent_submit', 'submit_result', PARENT_SUBMIT)] }
  throw new Error(`只应有 3 次 LLM 调用（父 2 + 子 1），实际第 ${index + 1} 次`)
}

test('subagentWiring: 父派生子 Agent → 子跑到自停 → 父拿摘要 / usage 合并 / 事件带子 scope_key', async () => {
  const h = makeHarness({ role: 'ablation_planner', script })
  try {
    await h.step()
    assert.equal(h.savedSteps.length, 1)
    const step = h.savedSteps[0]

    // ① 派生工具真的执行了（父角色在白名单里）
    const names = (step.tool_calls ?? []).map((call) => call.name)
    assert.deepEqual(names, ['spawn_subagent', 'submit_result'])
    const spawn = (step.tool_calls ?? [])[0]
    assert.equal(spawn.ok, true, `spawn 应成功：${spawn.error ?? ''}`)
    const summary = JSON.parse(spawn.data?.summary ? JSON.stringify(spawn.data.summary) : '{}') as Record<
      string,
      unknown
    >
    assert.equal(summary.scope_id, 'idea_3')
    assert.equal(summary.role_id, 'ablation_coder')
    assert.equal(summary.status, 'succeeded')
    assert.equal(summary.steps, 1)
    assert.equal(typeof summary.cost_usd, 'number')
    assert.ok((summary.cost_usd as number) > 0, '子 Agent 成本必须 > 0')
    assert.match(String(summary.summary), /子任务完成/)
    // ② 回传的是摘要，不是 transcript
    assert.equal(JSON.stringify(summary).includes('call_child_submit'), false)
    // ③ 宿主判定 acceptance（无台账证据 → fail-closed 为 false）
    assert.equal(summary.acceptance_met, false)

    // ④ 子 Agent 的上下文独立：看不到父的 instruction / 对话
    assert.equal(h.llm.requests.length, 3)
    const childText = requestText(h.llm.requests[1])
    assert.ok(childText.includes('子任务'), '子 Agent 应收到自己的 task')
    assert.equal(childText.includes('研究课题：DR-BSA'), false, '子 Agent 不应看到父 instruction')
    assert.ok(childText.includes('完成条件'), '子 Agent 应看到 acceptance')

    // ⑤ 子 Agent 的 usage 并入父 run 本步（父 2 次 + 子 1 次 = 3 × 100/50）
    assert.equal(step.usage?.input_tokens, 300)
    assert.equal(step.usage?.output_tokens, 150)
    const merged = h.run.events.filter((event) => event.event_type === 'subagent_usage_merged')
    assert.equal(merged.length, 1)
    assert.equal(merged[0].payload.children, 1)

    // ⑥ 事件带子 scope_key
    const spawned = h.run.events.filter((event) => event.event_type === 'subagent_spawned')
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].payload.scope_key, 'idea_3')
    assert.equal(spawned[0].payload.role_id, 'ablation_planner')
    const finished = h.run.events.filter((event) => event.event_type === 'subagent_finished')
    assert.equal(finished.length, 1)
    assert.equal(finished[0].payload.scope_key, 'idea_3')
    assert.equal(finished[0].payload.status, 'succeeded')
    // 子 Agent 的工具事件也带 scope_key
    const childTools = h.run.events.filter((event) => event.event_type === 'subagent_agent_event')
    assert.ok(childTools.length > 0)
    assert.ok(childTools.every((event) => event.payload.scope_key === 'idea_3'))
  } finally {
    h.cleanup()
  }
})

test('subagentWiring: 非白名单角色调用 spawn → 工具不可见，返回 tool_error', async () => {
  const h = makeHarness({
    role: 'fullset_coder',
    script: (index) => {
      if (index === 0) return { tool_calls: [toolCall('call_spawn', 'spawn_subagent', SPAWN_ARGS)] }
      return {
        tool_calls: [
          toolCall('call_submit', 'submit_result', {
            primary_metric: 'val_score',
            primary_metric_value: 0.8,
            notes: 'done',
            summary: '没有派生子 Agent，直接自己做完',
          }),
        ],
      }
    },
  })
  try {
    await h.step()
    const step = h.savedSteps[0]
    const spawn = (step.tool_calls ?? [])[0]
    assert.equal(spawn.name, 'spawn_subagent')
    assert.equal(spawn.ok, false)
    assert.match(String(spawn.error ?? ''), /未知工具|spawn_subagent/)
    // 没有派生事件（真的没跑起来）
    assert.equal(
      h.run.events.some((event) => event.event_type === 'subagent_spawned'),
      false,
    )
  } finally {
    h.cleanup()
  }
})
