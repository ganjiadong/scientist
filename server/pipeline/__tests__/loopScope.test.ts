/**
 * R4 · 循环作用域（§3.4 / §3.5）
 *
 * 断言：
 * - `eng_subset` 之类的计数按 idea 独立（两个 idea 互不影响）
 * - `loop_back` 只自增当前作用域的 key
 * - 旧 run 的扁平 `state.loops` 迁移为 `loop_id::__run__`
 * - `eliminate_scope` 只改该 idea（其他 idea 的计数/状态不变）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { GATE_BUDGET_DEFAULTS, evaluateGate, makeGateContext, scopedLoops } from '../gates'
import { applyTransition, emptyFlow, nodeKey, type InterpreterFlow } from '../interpreter'
import {
  RUN_SCOPE_KEY,
  bumpLoop,
  loopKey,
  migrateLegacyLoops,
  readLoop,
} from '../workflow'

function flowWithTwoIdeas(): InterpreterFlow {
  const flow = emptyFlow({ ...GATE_BUDGET_DEFAULTS })
  flow.scopes.idea_1 = { idea_id: 'idea_1', title: 'A', status: 'coding', loops: {} }
  flow.scopes.idea_2 = { idea_id: 'idea_2', title: 'B', status: 'coding', loops: {} }
  return flow
}

test('loopScope: 两个 idea 的 eng_subset 独立计数，互不影响', () => {
  const flow = flowWithTwoIdeas()

  // idea_1 的子集评审判 Engineer → loop_back 自增 idea_1 的 eng_subset
  const t1 = evaluateGate(
    makeGateContext({
      node_id: 'subset_critic',
      scope_key: 'idea_1',
      verdict: 'Engineer',
      loops: flow.loops,
      scopes: flow.scopes,
      budget: { n_eng: 2 },
    }),
  )
  assert.equal(t1.kind, 'loop_back')
  applyTransition(flow, t1, { node_id: 'subset_critic', scope_key: 'idea_1' })

  assert.equal(readLoop(flow.loops, 'eng_subset', 'idea_1'), 1)
  assert.equal(readLoop(flow.loops, 'eng_subset', 'idea_2'), 0, 'idea_2 不得被连带计数')

  // idea_2 也走一次 Engineer
  const t2 = evaluateGate(
    makeGateContext({
      node_id: 'subset_critic',
      scope_key: 'idea_2',
      verdict: 'Engineer',
      loops: flow.loops,
      scopes: flow.scopes,
      budget: { n_eng: 2 },
    }),
  )
  applyTransition(flow, t2, { node_id: 'subset_critic', scope_key: 'idea_2' })
  assert.equal(readLoop(flow.loops, 'eng_subset', 'idea_1'), 1)
  assert.equal(readLoop(flow.loops, 'eng_subset', 'idea_2'), 1)
  assert.equal(flow.loops[loopKey('eng_subset', 'idea_1')], 1)
  assert.equal(flow.loops[loopKey('eng_subset', 'idea_2')], 1)
})

test('loopScope: idea_1 轮次用尽不影响 idea_2 的可用轮次', () => {
  const flow = flowWithTwoIdeas()
  flow.loops[loopKey('eng_subset', 'idea_1')] = 2 // 已用尽

  const exhausted = evaluateGate(
    makeGateContext({
      node_id: 'subset_critic',
      scope_key: 'idea_1',
      verdict: 'Engineer',
      loops: flow.loops,
      scopes: flow.scopes,
      budget: { n_eng: 2 },
    }),
  )
  assert.equal(exhausted.kind, 'eliminate_scope')

  const stillOk = evaluateGate(
    makeGateContext({
      node_id: 'subset_critic',
      scope_key: 'idea_2',
      verdict: 'Engineer',
      loops: flow.loops,
      scopes: flow.scopes,
      budget: { n_eng: 2 },
    }),
  )
  assert.equal(stillOk.kind, 'loop_back')
})

test('loopScope: eliminate_scope 只改该 idea（其他 idea 的状态与计数不动）', () => {
  const flow = flowWithTwoIdeas()
  flow.loops[loopKey('eng_subset', 'idea_2')] = 1
  applyTransition(
    flow,
    { kind: 'eliminate_scope', scope_id: 'idea_1', reason: 'Bad' },
    { node_id: 'subset_critic', scope_key: 'idea_1' },
  )
  assert.equal(flow.scopes.idea_1?.status, 'eliminated')
  assert.equal(flow.scopes.idea_1?.eliminate_reason, 'Bad')
  assert.equal(flow.scopes.idea_2?.status, 'coding')
  assert.equal(readLoop(flow.loops, 'eng_subset', 'idea_2'), 1)
})

test('loopScope: 旧 run 的扁平 loops 迁移为 loop_id::__run__（幂等）', () => {
  const migrated = migrateLegacyLoops({
    limitation: 2,
    subset_eng: 1,
    'peer_review::__run__': 3,
  })
  assert.equal(migrated[loopKey('limitation', RUN_SCOPE_KEY)], 2)
  assert.equal(migrated[loopKey('subset_eng', RUN_SCOPE_KEY)], 1)
  assert.equal(migrated['peer_review::__run__'], 3)
  // 幂等
  assert.deepEqual(migrateLegacyLoops(migrated), migrated)
  // 旧前端仍能读到扁平 key
  assert.equal(migrated.limitation, 2)
})

test('loopScope: 作用域化计数的新增只写 scoped key（run 级双写保留旧 key）', () => {
  const loops: Record<string, number> = { limitation: 1 }
  bumpLoop(loops, 'limitation', RUN_SCOPE_KEY)
  assert.equal(loops['limitation::__run__'], 2)
  assert.equal(loops.limitation, 2, 'run 级旧 key 双写（兼容旧前端）')

  const ideaLoops: Record<string, number> = {}
  bumpLoop(ideaLoops, 'eng_subset', 'idea_1')
  assert.equal(ideaLoops['eng_subset::idea_1'], 1)
  assert.equal(ideaLoops.eng_subset, undefined, 'idea 级不得写扁平 key')

  const flow = emptyFlow({ ...GATE_BUDGET_DEFAULTS })
  flow.nodeStatus[nodeKey('subset_critic', 'idea_1')] = 'pending'
  assert.equal(readLoop(scopedLoops('idea_1', { eng_subset: 1 }), 'eng_subset', 'idea_1'), 1)
})
