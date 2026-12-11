import assert from 'node:assert/strict'
import test from 'node:test'
import { callLlm } from '../index'
import { LlmClientError } from '../errors'
import { startFakeServer } from './helpers'

const CFG = (baseUrl: string) => ({
  provider: 'openai',
  base_url: baseUrl,
  api_key: 'k',
  model: 'test-model',
  timeout_sec: 30,
})

test('取消后立即抛 aborted，且不再重试', async () => {
  const server = await startFakeServer(() => ({ hang: true }))
  const controller = new AbortController()
  try {
    const pending = callLlm(CFG(server.baseUrl), [{ role: 'user', content: 'hi' }], {
      signal: controller.signal,
      stream: false,
      retryPolicy: { baseDelayMs: 20, jitterMs: 0 },
    })
    setTimeout(() => controller.abort(new Error('用户取消')), 30)
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof LlmClientError)
      assert.equal(err.kind, 'aborted')
      return true
    })
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(server.requests.length, 1, '取消后不得重试')
  } finally {
    await server.close()
  }
})

test('退避等待期间取消也会立刻中断', async () => {
  const server = await startFakeServer(() => ({
    status: 503,
    body: '{"error":"unavailable"}',
  }))
  const controller = new AbortController()
  try {
    const pending = callLlm(CFG(server.baseUrl), [{ role: 'user', content: 'hi' }], {
      signal: controller.signal,
      stream: false,
      retryPolicy: { baseDelayMs: 5000, jitterMs: 0 },
    })
    setTimeout(() => controller.abort(), 60)
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof LlmClientError)
      assert.equal(err.kind, 'aborted')
      return true
    })
    assert.equal(server.requests.length, 1)
  } finally {
    await server.close()
  }
})