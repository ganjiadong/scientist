/**
 * R4 · `computeReady` 纯函数（§3.6 第 5 点）
 *
 * 「从零重算 === 增量维护」：100 个随机状态样本 + 一条真实的转移回放路径，
 * 每一步都断言 `pendingQueue`（增量维护的缓存）等于 `computeReady(state, spec)`（从零重算）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { PipelineBudgetConfig } from '../../../frontend/src/api/types'
import { GATE_BUDGET_DEFAULTS } from '../gates'
import {
  applyTransition,
  computeReady,
  emptyFlow,
  nodeKey,
  pickReady,
  syncPendingQueue,
  type InterpreterFlow,
  type NodeRuntimeStatus,
} from '../interpreter'
import {
  NODE_ORDER,
  RUN_SCOPE_KEY,
  WORKFLOW,
  type IdeaScopeState,
} from '../workflow'
import type { Transition } from '../workflow'

const BUDGET: PipelineBudgetConfig = { ...GATE_BUDGET_DEFAULTS }

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const STATUSES: NodeRuntimeStatus[] = ['pending', 'running', 'completed', 'eliminated']

function randomFlow(rand: () => number): InterpreterFlow {
  const flow = emptyFlow(BUDGET)
  const scopeIds = ['idea_1', 'idea_2', 'idea_3'].filter(() => rand() > 0.25)
  for (const id of scopeIds) {
    const statuses: IdeaScopeState['status'][] = ['seed', 'coding', 'good', 'selected', 'eliminated']
    flow.scopes[id] = {
      idea_id: id,
      title: id,
      status: statuses[Math.floor(rand() * statuses.length)]!,
      loops: {},
    }
  }
  const keyCount = 2 + Math.floor(rand() * 10)
  for (let i = 0; i < keyCount; i += 1) {
    const node = NODE_ORDER[Math.floor(rand() * NODE_ORDER.length)]!
    const scopeKey =
      rand() > 0.5 && scopeIds.length > 0
        ? scopeIds[Math.floor(rand() * scopeIds.length)]!
        : RUN_SCOPE_KEY
    flow.nodeStatus[nodeKey(node, scopeKey)] = STATUSES[Math.floor(rand() * STATUSES.length)]!
  }
  // 故意放脏：重复项 + 过期项 + 乱序
  const ready = computeReady(flow).map((item) => item.key)
  const dirty = [...ready].reverse()
  for (const key of ready.slice(0, 2)) dirty.push(key)
  dirty.push('ghost_node::__run__')
  dirty.push(nodeKey('subset_coder', 'idea_9'))
  flow.pendingQueue = dirty
  return flow
}

test('computeReady 100 个随机样本：增量维护 === 从零重算', () => {
  const rand = mulberry32(20240401)
  for (let i = 0; i < 100; i += 1) {
    const flow = randomFlow(rand)
    syncPendingQueue(flow)
    const fromScratch = computeReady(flow).map((item) => item.key)
    assert.deepEqual(flow.pendingQueue, fromScratch, `样本 #${i} 不一致`)
    // 缓存里不能有重复、不能有已不 ready 的节点
    assert.equal(new Set(flow.pendingQueue).size, flow.pendingQueue.length, `样本 #${i} 有重复`)
    for (const key of flow.pendingQueue) {
      assert.equal(flow.nodeStatus[key], 'pending', `样本 #${i} 缓存含非 pending 节点 ${key}`)
    }
    const picked = pickReady(flow)
    assert.equal(picked?.key ?? null, fromScratch[0] ?? null, `样本 #${i} pickReady 不等于队首`)
  }
})

test('computeReady：转移回放路径上每一步都等于从零重算', () => {
  const flow = emptyFlow(BUDGET)
  flow.nodeStatus[nodeKey(WORKFLOW.entry, RUN_SCOPE_KEY)] = 'pending'
  syncPendingQueue(flow)

  const expectQueue = (expected: string[]) => {
    syncPendingQueue(flow)
    assert.deepEqual(flow.pendingQueue, computeReady(flow).map((item) => item.key), '缓存 != 重算')
    assert.deepEqual(flow.pendingQueue, expected)
  }

  expectQueue([nodeKey('limitation_extractor', RUN_SCOPE_KEY)])

  const step = (node: string, transition: Transition, scopeKey = RUN_SCOPE_KEY) => {
    flow.nodeStatus[nodeKey(node, scopeKey)] = 'running'
    applyTransition(flow, transition, { node_id: node, scope_key: scopeKey })
  }

  step('limitation_extractor', {
    kind: 'goto',
    nodes: ['limitation_verifier'],
    reason: 'ok',
  })
  expectQueue([nodeKey('limitation_verifier', RUN_SCOPE_KEY)])

  step('limitation_verifier', { kind: 'goto', nodes: ['idea_generator'], reason: 'ok' })
  step('idea_generator', { kind: 'goto', nodes: ['novelty_checker'], reason: 'ok' })
  step('novelty_checker', { kind: 'goto', nodes: ['baseline_coder'], reason: 'ok' })
  expectQueue([nodeKey('baseline_coder', RUN_SCOPE_KEY)])

  // baseline 产出两个想法作用域 → subset_coder 在两个作用域各 ready 一次（串行、按 id 排序）
  flow.scopes.idea_1 = { idea_id: 'idea_1', title: 'a', status: 'seed', loops: {} }
  flow.scopes.idea_2 = { idea_id: 'idea_2', title: 'b', status: 'seed', loops: {} }
  step('baseline_coder', { kind: 'goto', nodes: ['subset_coder'], reason: 'ok' })
  expectQueue([nodeKey('subset_coder', 'idea_1'), nodeKey('subset_coder', 'idea_2')])

  // 淘汰 idea_2：只剩 idea_1（§3.5：eliminate_scope 只改该 idea）
  step(
    'subset_coder',
    { kind: 'eliminate_scope', scope_id: 'idea_2', reason: 'Bad' },
    'idea_2',
  )
  expectQueue([nodeKey('subset_coder', 'idea_1')])

  // loop_back：当前节点完成，回跳目标进入 ready（且 resume_chain 记到目标节点上）
  flow.scopes.idea_1.status = 'coding'
  step(
    'subset_coder',
    { kind: 'goto', nodes: ['subset_critic'], reason: 'ok' },
    'idea_1',
  )
  step(
    'subset_critic',
    {
      kind: 'loop_back',
      to: 'subset_engineer',
      loop_id: 'eng_subset',
      reason: 'Engineer',
      resume_chain: ['subset_critic'],
    },
    'idea_1',
  )
  expectQueue([nodeKey('subset_engineer', 'idea_1')])
  assert.deepEqual(flow.nodeResume[nodeKey('subset_engineer', 'idea_1')], ['subset_critic'])
  assert.equal(flow.loops['eng_subset::idea_1'], 1)
})

test('computeReady：requires 生效（ablation_planner 只对 selected 作用域 ready）', () => {
  const flow = emptyFlow(BUDGET)
  flow.scopes.idea_1 = { idea_id: 'idea_1', title: 'a', status: 'good', loops: {} }
  flow.scopes.idea_2 = { idea_id: 'idea_2', title: 'b', status: 'selected', loops: {} }
  flow.nodeStatus[nodeKey('ablation_planner', 'idea_1')] = 'pending'
  flow.nodeStatus[nodeKey('ablation_planner', 'idea_2')] = 'pending'
  const ready = computeReady(flow)
  assert.deepEqual(
    ready.map((item) => item.key),
    [nodeKey('ablation_planner', 'idea_2')],
  )
  // idea_1 不是 selected → requires 不满足，不 ready（但状态仍是 pending）
  assert.equal(flow.nodeStatus[nodeKey('ablation_planner', 'idea_1')], 'pending')
})
