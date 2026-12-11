/**
 * R4 · 阶段契约（§3.9）：`computeStageStatus` 是**声明驱动**的纯函数。
 *
 * 断言：
 * - 进入阶段第一个节点 → `running`；所有节点完成后 → `completed`
 * - 被淘汰的 idea 不计入「未完成」（跳过的 idea 不能让阶段永远 running）
 * - run 已终结且该阶段从未进入 → `skipped`
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { GATE_BUDGET_DEFAULTS } from '../gates'
import { computeStageStatus, emptyFlow, nodeKey, type InterpreterFlow } from '../interpreter'
import { RUN_SCOPE_KEY, WORKFLOW } from '../workflow'

function flow(): InterpreterFlow {
  return emptyFlow({ ...GATE_BUDGET_DEFAULTS })
}

test('stageStatus: 未进入 → pending（run 未终结）', () => {
  const f = flow()
  const status = computeStageStatus(f)
  for (const stage of [1, 2, 3, 4, 5, 6]) {
    assert.equal(status[String(stage)], 'pending')
  }
})

test('stageStatus: 有 pending/running 节点 → running', () => {
  const f = flow()
  f.nodeStatus[nodeKey('subset_coder', 'idea_1')] = 'running'
  assert.equal(computeStageStatus(f)['2'], 'running')
  assert.equal(computeStageStatus(f)['1'], 'pending')
})

test('stageStatus: 该阶段所有声明的节点都完成 → completed', () => {
  const f = flow()
  f.nodeStatus[nodeKey('limitation_extractor', RUN_SCOPE_KEY)] = 'completed'
  f.nodeStatus[nodeKey('limitation_verifier', RUN_SCOPE_KEY)] = 'completed'
  f.nodeStatus[nodeKey('idea_generator', RUN_SCOPE_KEY)] = 'completed'
  f.nodeStatus[nodeKey('novelty_checker', RUN_SCOPE_KEY)] = 'completed'
  const status = computeStageStatus(f)
  assert.equal(status['1'], 'completed')
  // 声明里的每个 Stage 1 节点确实都是完成的
  for (const node of ['limitation_extractor', 'limitation_verifier', 'idea_generator', 'novelty_checker']) {
    assert.equal(WORKFLOW.nodes[node]?.stage, 1)
  }
})

test('stageStatus: 被淘汰的 idea 不计入（跳过的 idea 不让阶段卡在 running）', () => {
  const f = flow()
  f.scopes.idea_1 = { idea_id: 'idea_1', title: 'a', status: 'eliminated', loops: {} }
  f.scopes.idea_2 = { idea_id: 'idea_2', title: 'b', status: 'good', loops: {} }
  // idea_1 被淘汰（节点标 eliminated），idea_2 走完 subset_coder → subset_critic
  f.nodeStatus[nodeKey('subset_coder', 'idea_1')] = 'eliminated'
  f.nodeStatus[nodeKey('subset_coder', 'idea_2')] = 'completed'
  f.nodeStatus[nodeKey('subset_critic', 'idea_2')] = 'completed'
  const status = computeStageStatus(f)
  assert.equal(status['2'], 'completed')
})

test('stageStatus: 同阶段还有 idea 在跑 → 仍是 running', () => {
  const f = flow()
  f.scopes.idea_1 = { idea_id: 'idea_1', title: 'a', status: 'eliminated', loops: {} }
  f.scopes.idea_2 = { idea_id: 'idea_2', title: 'b', status: 'coding', loops: {} }
  f.nodeStatus[nodeKey('subset_coder', 'idea_1')] = 'eliminated'
  f.nodeStatus[nodeKey('subset_coder', 'idea_2')] = 'completed'
  f.nodeStatus[nodeKey('subset_critic', 'idea_2')] = 'pending'
  assert.equal(computeStageStatus(f)['2'], 'running')
})

test('stageStatus: run 终结后从未进入的阶段 → skipped', () => {
  const f = flow()
  f.terminal = { status: 'no_improvement', reason: '全部淘汰' }
  f.nodeStatus[nodeKey('limitation_extractor', RUN_SCOPE_KEY)] = 'completed'
  const status = computeStageStatus(f)
  assert.equal(status['1'], 'completed')
  assert.equal(status['2'], 'skipped')
  assert.equal(status['6'], 'skipped')
})
