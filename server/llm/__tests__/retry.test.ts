import assert from 'node:assert/strict'
import test from 'node:test'
import { callLlm } from '../index'
import { LlmClientError } from '../errors'
import { computeBackoffMs, DEFAULT_RETRY_POLICY, withRetry } from '../retry'
import { openAiChatBody, startFakeServer } from './helpers'

const FAST = { baseDelayMs: 5, jitterMs: 0, totalBudgetMs: 60_000 }

function cfgFor(baseUrl: string) {
  return {
    provider: 'openai',
    base_url: baseUrl,
    api_key: 'k',
    model: 'test-model',
    timeout_sec: 5,
  }
}

test('429→429→200：共 3 次请求且最终成功', async () => {
  const server = await startFakeServer((_req, index) => {
    if (index < 2) {
      return { status: 429, headers: { 'retry-after': '0' }, body: '{"error":"rate limited"}' }
    }
    return { body: openAiChatBody('ok') }
  })
  try {
    const result = await callLlm(
      cfgFor(server.baseUrl),
      [{ role: 'user', content: 'hi' }],
      { stream: false, retryPolicy: FAST },
    )
    assert.equal(result.text, 'ok')
    assert.equal(server.requests.length, 3)
    assert.match(String(server.requests[0].url), /chat\/completions$/)
  } finally {
    await server.close()
  }
})

test('Retry-After: 2 生效（等待时间取两者较大值）', async () => {
  const sleeps: number[] = []
  let attempts = 0
  const value = await withRetry(
    async () => {
      attempts += 1
      if (attempts === 1) {
        throw new LlmClientError('retryable', '429', { status: 429, retry_after_ms: 2000 })
      }
      return 'ok'
    },
    { ...DEFAULT_RETRY_POLICY, respectRetryAfter: true },
    {
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      random: () => 0,
    },
  )
  assert.equal(value, 'ok')
  assert.equal(attempts, 2)
  assert.deepEqual(sleeps, [2000])
})

test('400 不重试（terminal 立即抛出）', async () => {
  const server = await startFakeServer(() => ({
    status: 400,
    body: '{"error":{"message":"bad request"}}',
  }))
  try {
    await assert.rejects(
      () =>
        callLlm(cfgFor(server.baseUrl), [{ role: 'user', content: 'hi' }], {
          stream: false,
          retryPolicy: FAST,
        }),
      (err: unknown) => {
        assert.ok(err instanceof LlmClientError)
        assert.equal(err.kind, 'terminal')
        assert.equal(err.status, 400)
        return true
      },
    )
    assert.equal(server.requests.length, 1)
  } finally {
    await server.close()
  }
})

test('总预算耗尽抛错（不会静默等待一小时）', async () => {
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          throw new LlmClientError('retryable', '429', { status: 429, retry_after_ms: 3_600_000 })
        },
        { ...DEFAULT_RETRY_POLICY, totalBudgetMs: 1000, respectRetryAfter: true },
        {
          sleep: async () => undefined,
          random: () => 0,
        },
      ),
    (err: unknown) => {
      assert.ok(err instanceof LlmClientError)
      assert.equal(err.kind, 'budget')
      return true
    },
  )
})

test('指数退避上限 1s→30s', () => {
  const policy = { ...DEFAULT_RETRY_POLICY, jitterMs: 0 }
  const delays = [1, 2, 3, 4, 5, 6, 7].map((n) => computeBackoffMs(n, policy, () => 0))
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000])
})