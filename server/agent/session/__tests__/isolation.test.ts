/**
 * R3（§test）· 会话隔离：两个 session 的收件箱与 transcript 互不串味；并发执行互不影响。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { makeBuild, makeFakeRunStep, makeRegistry, makeRuntime, makeSessionDb } from './harness'

test('isolation: 两个 session 的 inbox 与 transcript 互不串', async () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    const fake = makeFakeRunStep()
    const { runtime } = makeRuntime(registry, { runStep: fake.runStep })
    const a = registry.create({
      projectId: 'proj_test',
      pipelineId: 'run_a',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: 'idea_1',
      attemptNo: 1,
    })
    const b = registry.create({
      projectId: 'proj_test',
      pipelineId: 'run_b',
      roleId: 'subset_critic',
      stage: 2,
      nodeId: 'subset_critic',
      scopeKey: 'idea_2',
      attemptNo: 1,
    })
    assert.notEqual(a.id, b.id)

    // 只给 A 投喂输入
    registry.pushInput(a.id, { kind: 'user_message', text: 'A 的补充指令' })
    assert.equal(registry.openInputs(a.id).length, 1)
    assert.equal(registry.openInputs(b.id).length, 0, 'B 的收件箱不得看到 A 的输入')

    await runtime.executeTurn(a.id, { build: makeBuild({ instruction: 'A 的指令', roleId: 'subset_coder' }) })

    // transcript 隔离
    const historyA = registry.history(a.id)
    const historyB = registry.history(b.id)
    assert.ok(historyA.length > 0, 'A 要有 transcript')
    assert.equal(historyB.length, 0, 'B 的 transcript 不得被 A 污染')
    const textA = historyA.map((message) => message.content).join('\n')
    assert.match(textA, /A 的补充指令/, 'A 的输入要被 drain 进 A 的 transcript')

    // A 的输入被消费后，B 仍然一条都没有
    assert.equal(registry.openInputs(a.id).length, 0, 'A 的收件箱已消费')
    assert.equal(registry.openInputs(b.id).length, 0)
    assert.equal(registry.countMessages(b.id), 0)

    // 各自独立跑一个 turn，互相不可见
    await runtime.executeTurn(b.id, { build: makeBuild({ instruction: 'B 的指令', roleId: 'subset_critic' }) })
    const textB = registry.history(b.id).map((message) => message.content).join('\n')
    assert.match(textB, /B 的指令/)
    assert.doesNotMatch(textB, /A 的指令/, 'B 不得看到 A 的指令')
    assert.doesNotMatch(textB, /A 的补充指令/)

    // 每个 session 的 seed 只包含自己的历史
    assert.equal(fake.calls.length, 2)
    assert.deepEqual(fake.calls[1].historySeed, [], 'B 的第 1 个 turn 不应有 seed')
    assert.equal(registry.turnCount(a.id), 1)
    assert.equal(registry.turnCount(b.id), 1)
  } finally {
    temp.cleanup()
  }
})

test('isolation: 两个 session 并发 executeTurn 互不影响（各自落各自的 transcript）', async () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    const fake = makeFakeRunStep({ delayMs: 5 })
    const { runtime } = makeRuntime(registry, { runStep: fake.runStep })
    const a = registry.create({ projectId: 'proj_test', pipelineId: 'run_x', roleId: 'subset_coder', stage: 2, nodeId: 'subset_coder', scopeKey: 's1', attemptNo: 1 })
    const b = registry.create({ projectId: 'proj_test', pipelineId: 'run_x', roleId: 'subset_critic', stage: 2, nodeId: 'subset_critic', scopeKey: 's2', attemptNo: 1 })

    const [ra, rb] = await Promise.all([
      runtime.executeTurn(a.id, { build: makeBuild({ instruction: '并发 A' }) }),
      runtime.executeTurn(b.id, { build: makeBuild({ instruction: '并发 B' }) }),
    ])
    assert.equal(ra.session_id, a.id)
    assert.equal(rb.session_id, b.id)
    assert.equal(ra.appended_messages, 4)
    assert.equal(rb.appended_messages, 4)

    const textA = registry.history(a.id).map((message) => message.content).join('\n')
    const textB = registry.history(b.id).map((message) => message.content).join('\n')
    assert.match(textA, /并发 A/)
    assert.doesNotMatch(textA, /并发 B/)
    assert.match(textB, /并发 B/)
    assert.doesNotMatch(textB, /并发 A/)
    assert.equal(registry.countMessages(a.id), 4)
    assert.equal(registry.countMessages(b.id), 4)
  } finally {
    temp.cleanup()
  }
})
