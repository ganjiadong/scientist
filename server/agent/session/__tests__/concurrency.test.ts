/**
 * R4（`round-04` §2 第 3 条）· 会话级并发
 *
 * 覆盖：
 * - `PAPER_FACTORY_MAX_CONCURRENT_SESSIONS`（默认 3）解析；
 * - 信号量语义（重入不重复占位、超限 429 + `retry_after_ms`）；
 * - 第 4 个会话 `start` → 429；有槽释放后可以起；
 * - 同 session 并发 `start` 只跑一个 turn（第二个 409 `already_running`）；
 * - 与全局闸门的固定获取顺序（session → cpu，不泄漏槽）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionLifecycleError } from '../lifecycle'
import {
  DEFAULT_MAX_CONCURRENT_SESSIONS,
  MAX_CONCURRENT_SESSIONS_ENV,
  SessionConcurrencyLimiter,
  SessionOverloadError,
  resolveSessionConcurrencyLimit,
} from '../semaphore'
import { makeSessionDb, makeSessionManager } from './harness'

test('concurrency：PAPER_FACTORY_MAX_CONCURRENT_SESSIONS 解析（默认 3）', () => {
  assert.equal(DEFAULT_MAX_CONCURRENT_SESSIONS, 3)
  assert.equal(resolveSessionConcurrencyLimit({}), 3)
  assert.equal(resolveSessionConcurrencyLimit({ [MAX_CONCURRENT_SESSIONS_ENV]: '5' }), 5)
  // 非法值回落默认
  assert.equal(resolveSessionConcurrencyLimit({ [MAX_CONCURRENT_SESSIONS_ENV]: '0' }), 3)
  assert.equal(resolveSessionConcurrencyLimit({ [MAX_CONCURRENT_SESSIONS_ENV]: 'abc' }), 3)
})

test('concurrency：信号量语义（重入 / 释放 / 快照）', () => {
  const limiter = new SessionConcurrencyLimiter(2)
  assert.equal(limiter.tryAcquire('s1'), 'acquired')
  assert.equal(limiter.tryAcquire('s1'), 'already', '同会话重入不重复占位')
  assert.equal(limiter.tryAcquire('s2'), 'acquired')
  assert.equal(limiter.tryAcquire('s3'), null, '超限返回 null')
  assert.deepEqual(limiter.snapshot(), { limit: 2, active: 2, sessions: ['s1', 's2'] })
  assert.throws(
    () => limiter.acquire('s3'),
    (err: unknown) => {
      assert.ok(err instanceof SessionOverloadError)
      assert.equal(err.status, 429)
      assert.equal(err.code, 'too_many_sessions')
      assert.ok(err.retry_after_ms > 0)
      return true
    },
  )
  limiter.release('s1')
  assert.equal(limiter.tryAcquire('s3'), 'acquired')
})

test('concurrency：第 4 个会话 429；有槽释放后可起', async () => {
  const temp = makeSessionDb('pf-concurrency-limit-')
  try {
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { manager, fake } = makeSessionManager(temp.db, {
      limit: 3,
      script: {
        onBeforeReturn: async () => {
          await gate
        },
      },
    })
    const ids: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const session = await manager.createSession({
        projectId: 'proj_1',
        roleId: 'subset_coder',
        stage: 2,
        mode: 'standalone',
      })
      ids.push(session.id)
    }

    for (const id of ids.slice(0, 3)) manager.startSession(id)
    assert.equal(manager.limiterSnapshot().active, 3)

    assert.throws(
      () => manager.startSession(ids[3]!),
      (err: unknown) => {
        assert.ok(err instanceof SessionOverloadError)
        assert.equal(err.status, 429)
        assert.equal(err.retry_after_ms, 2000)
        return true
      },
      '第 4 个会话必须 429',
    )

    // 放行三个 turn → 槽位全部归还 → 第 4 个能起
    release!()
    await manager.waitForAllIdle()
    assert.equal(manager.limiterSnapshot().active, 0)
    const callsBefore = fake.calls.length
    manager.startSession(ids[3]!)
    await manager.waitForIdle(ids[3]!)
    assert.equal(fake.calls.length, callsBefore + 1, '第 4 个会话应当真的跑起来')
    assert.equal(manager.limiterSnapshot().active, 0)
  } finally {
    temp.cleanup()
  }
})

test('concurrency：同 session 并发 start 只跑一个 turn', async () => {
  const temp = makeSessionDb('pf-concurrency-session-')
  try {
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { manager, fake } = makeSessionManager(temp.db, {
      script: {
        onBeforeReturn: async () => {
          await gate
        },
      },
    })
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    manager.startSession(session.id)
    // 第二次并发 start：in-flight 已有 → 409（不是排队跑第二个 turn）
    assert.throws(
      () => manager.startSession(session.id),
      (err: unknown) => {
        assert.ok(err instanceof SessionLifecycleError)
        assert.equal(err.status, 409)
        assert.equal(err.code, 'already_running')
        return true
      },
    )
    release!()
    await manager.waitForIdle(session.id)

    assert.equal(fake.calls.length, 1, '只应当跑一个 turn')
    assert.equal(manager.requireSession(session.id).turn_count, 1)
    assert.equal(manager.limiterSnapshot().active, 0, '槽位必须还回来')
  } finally {
    temp.cleanup()
  }
})

test('concurrency：runLayered 固定顺序（session → cpu），异常路径不泄漏槽', async () => {
  const limiter = new SessionConcurrencyLimiter(1)
  const order: string[] = []
  const result = await limiter.runLayered('s1', 'cpu', async () => {
    order.push('work')
    return 'ok'
  })
  assert.equal(result, 'ok')
  assert.deepEqual(order, ['work'])
  assert.equal(limiter.activeCount, 0)

  await assert.rejects(
    () =>
      limiter.runLayered('s2', 'cpu', async () => {
        throw new Error('boom')
      }),
    /boom/,
  )
  assert.equal(limiter.activeCount, 0, '失败路径也必须释放')
})
