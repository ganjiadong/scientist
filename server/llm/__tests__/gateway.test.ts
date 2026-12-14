/**
 * Phase 2 · 统一 LLM 网关（`server/llm/gateway.ts`）离线单测。
 *
 * 全程不连外网：本地起一个「假上游」http 服务，验证
 * 1. `pf_gw_` 鉴权（缺 / 错 / 吊销 → 401）；
 * 2. OpenAI 直通 + Anthropic 桥接（双协议入口）；
 * 3. 单一真相计量（从上游 usage 精确统计）+ 预算熔断 429；
 * 4. **容器/CLI 永远只拿到 `pf_gw_` 令牌**（真实上游 key 不出网关）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { isGatewayToken, startLlmGateway } from '../gateway'
import type { LlmCallConfig } from '../types'

const REAL_KEY = 'sk-real-upstream-key-do-not-leak'

interface FakeUpstream {
  baseUrl: string
  requests: Array<{ path: string; authorization: string; body: Record<string, unknown> }>
  close: () => Promise<void>
}

/** 假上游：OpenAI 兼容（`/v1/chat/completions` + `/v1/models`） */
async function startOpenAiUpstream(
  usage: { prompt: number; completion: number } = { prompt: 11, completion: 7 },
): Promise<FakeUpstream> {
  const requests: FakeUpstream['requests'] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try {
        body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {}
      } catch {
        body = { __raw: raw }
      }
      requests.push({
        path: String(req.url ?? ''),
        authorization: String(req.headers['authorization'] ?? ''),
        body,
      })
      if (String(req.url ?? '').startsWith('/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fake',
          object: 'chat.completion',
          model: 'fake-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: usage.prompt,
            completion_tokens: usage.completion,
            total_tokens: usage.prompt + usage.completion,
          },
        }),
      )
    })
  })
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function openAiProfile(baseUrl: string): LlmCallConfig {
  return {
    provider: 'openai',
    base_url: baseUrl,
    api_key: REAL_KEY,
    model: 'fake-model',
    timeout_sec: 30,
  }
}

test('gateway: 无令牌 / 错误令牌 → 401（不回显任何密钥）', async () => {
  const upstream = await startOpenAiUpstream()
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  try {
    const missing = await fetch(`${gateway.baseUrl(false)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fake-model', messages: [] }),
    })
    assert.equal(missing.status, 401)

    const bogus = await fetch(`${gateway.baseUrl(false)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer pf_gw_deadbeef' },
      body: JSON.stringify({ model: 'fake-model', messages: [] }),
    })
    assert.equal(bogus.status, 401)
    const text = await bogus.text()
    assert.ok(!text.includes(REAL_KEY), '错误体不得包含真实上游 key')
    assert.equal(upstream.requests.length, 0, '未授权请求不得打到上游')
  } finally {
    await gateway.close()
    await upstream.close()
  }
})

test('gateway: OpenAI 直通 + 精确计量（真实 key 只在上游侧可见）', async () => {
  const upstream = await startOpenAiUpstream({ prompt: 21, completion: 13 })
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  try {
    const lease = gateway.issueSessionToken({
      sessionId: 'ags_test',
      runId: 'run_1',
      stepId: 'step_1',
      profile: openAiProfile(upstream.baseUrl),
    })
    assert.ok(isGatewayToken(lease.token))
    assert.ok(!lease.token.includes(REAL_KEY))

    const response = await fetch(`${gateway.baseUrl(false)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.token}` },
      body: JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: 'ping' }] }),
    })
    assert.equal(response.status, 200)
    const body = (await response.json()) as { choices: Array<{ message: { content: string } }> }
    assert.equal(body.choices[0]?.message.content, 'pong')

    // 上游收到的是**真实** key（网关自己持有），下游只持有 pf_gw_
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0]?.authorization, `Bearer ${REAL_KEY}`)

    const usage = lease.usage()
    assert.equal(usage.input_tokens, 21)
    assert.equal(usage.output_tokens, 13)
    assert.equal(usage.requests_count, 1)
    assert.equal(gateway.getUsage(lease.token)?.output_tokens, 13)

    // 吊销后一律 401
    lease.revoke()
    assert.equal(lease.revoked(), true)
    const afterRevoke = await fetch(`${gateway.baseUrl(false)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.token}` },
      body: JSON.stringify({ model: 'fake-model', messages: [] }),
    })
    assert.equal(afterRevoke.status, 401)
  } finally {
    await gateway.close()
    await upstream.close()
  }
})

test('gateway: Anthropic 入口（/v1/messages）在 OpenAI 上游上自动桥接', async () => {
  const upstream = await startOpenAiUpstream({ prompt: 5, completion: 3 })
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  try {
    const lease = gateway.issueSessionToken({ profile: openAiProfile(upstream.baseUrl) })
    const response = await fetch(`${gateway.baseUrl(false)}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': lease.token },
      body: JSON.stringify({
        model: 'claude-test',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    })
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      type: string
      content: Array<{ type: string; text?: string }>
    }
    assert.equal(body.type, 'message')
    assert.equal(body.content[0]?.text, 'pong')
    // 上游收到的是 OpenAI chat/completions 形状（说明桥接生效）
    assert.equal(upstream.requests.length, 1)
    assert.equal(upstream.requests[0]?.path.startsWith('/v1/chat/completions'), true)
    assert.equal(lease.usage().requests_count, 1)
  } finally {
    await gateway.close()
    await upstream.close()
  }
})

test('gateway: OpenAI 入口遇到 Anthropic 上游 → 502 protocol_mismatch', async () => {
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  try {
    const lease = gateway.issueSessionToken({
      profile: {
        ...openAiProfile('http://127.0.0.1:1'),
        provider: 'anthropic',
      } as LlmCallConfig,
    })
    const response = await fetch(`${gateway.baseUrl(false)}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.token}` },
      body: JSON.stringify({ model: 'claude-test', messages: [] }),
    })
    assert.equal(response.status, 502)
    const body = (await response.json()) as { error: { code?: string } }
    assert.equal(body.error.code, 'protocol_mismatch')
  } finally {
    await gateway.close()
  }
})

test('gateway: 预算熔断 → 429 budget_exceeded', async () => {
  const upstream = await startOpenAiUpstream({ prompt: 40, completion: 20 })
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  try {
    const lease = gateway.issueSessionToken({
      profile: openAiProfile(upstream.baseUrl),
      maxTokensBudget: 50,
    })
    const call = () =>
      fetch(`${gateway.baseUrl(false)}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.token}` },
        body: JSON.stringify({ model: 'fake-model', messages: [] }),
      })
    const first = await call()
    assert.equal(first.status, 200)
    // 第一次已经用掉 60 tokens > 50 → 第二次直接熔断
    const second = await call()
    assert.equal(second.status, 429)
    const body = (await second.json()) as { error: { type: string } }
    assert.equal(body.error.type, 'budget_exceeded')
    assert.equal(upstream.requests.length, 1, '熔断后不再打上游')
  } finally {
    await gateway.close()
    await upstream.close()
  }
})

test('gateway: /v1/models 上游不支持时给兜底列表（CLI 只关心模型存在）', async () => {
  const server = http.createServer((req, res) => {
    if (String(req.url ?? '') === '/v1/models') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'not found' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  try {
    const lease = gateway.issueSessionToken({ profile: openAiProfile(`http://127.0.0.1:${port}`) })
    const response = await fetch(`${gateway.baseUrl(false)}/v1/models`, {
      headers: { authorization: `Bearer ${lease.token}` },
    })
    assert.equal(response.status, 200)
    const body = (await response.json()) as { data: Array<{ id: string }> }
    assert.equal(body.data[0]?.id, 'fake-model')
  } finally {
    await gateway.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
