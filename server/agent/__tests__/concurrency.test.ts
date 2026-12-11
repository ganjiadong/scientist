/**
 * R8 · 并发闸门（规格 §3.5）：LLM / 分支 / CPU 三级信号量 + 默认值。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_MAX_CONCURRENT_BRANCHES,
  DEFAULT_MAX_CONCURRENT_CPU_TASKS,
  DEFAULT_MAX_CONCURRENT_LLM,
  MAX_CONCURRENT_BRANCHES_ENV,
  MAX_CONCURRENT_CPU_TASKS_ENV,
  MAX_CONCURRENT_LLM_ENV,
  resolveConcurrencyLimits,
  Semaphore,
} from '../concurrency'

test('concurrency: 默认值 = 8 / 2 / 4（§3.5 + §6 风险表）', () => {
  assert.equal(DEFAULT_MAX_CONCURRENT_LLM, 8)
  assert.equal(DEFAULT_MAX_CONCURRENT_BRANCHES, 2)
  assert.equal(DEFAULT_MAX_CONCURRENT_CPU_TASKS, 4)
  assert.deepEqual(resolveConcurrencyLimits({}), { llm: 8, branches: 2, cpu: 4 })
  assert.deepEqual(
    resolveConcurrencyLimits({
      [MAX_CONCURRENT_LLM_ENV]: '16',
      [MAX_CONCURRENT_BRANCHES_ENV]: '3',
      [MAX_CONCURRENT_CPU_TASKS_ENV]: '2',
    }),
    { llm: 16, branches: 3, cpu: 2 },
  )
  // 非法值回落默认
  assert.deepEqual(resolveConcurrencyLimits({ [MAX_CONCURRENT_LLM_ENV]: 'zero' }), {
    llm: 8,
    branches: 2,
    cpu: 4,
  })
})

test('concurrency: 信号量最多放行 limit 个，其余排队', async () => {
  const sem = new Semaphore(2)
  let peak = 0
  let running = 0
  const jobs = Array.from({ length: 6 }, (_, index) =>
    sem.run(async () => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 5))
      running -= 1
      return index
    }),
  )
  const results = await Promise.all(jobs)
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5])
  assert.equal(peak, 2, '峰值并发必须等于信号量上限')
  assert.equal(sem.activeCount, 0)
  assert.equal(sem.queuedCount, 0)
  assert.deepEqual(sem.snapshot(), { limit: 2, active: 0, queued: 0 })
})

test('concurrency: 抛错也会释放槽位（不泄漏）', async () => {
  const sem = new Semaphore(1)
  await assert.rejects(
    sem.run(async () => {
      throw new Error('boom')
    }),
    /boom/,
  )
  assert.equal(sem.activeCount, 0)
  assert.equal(await sem.run(async () => 'ok'), 'ok')
})
