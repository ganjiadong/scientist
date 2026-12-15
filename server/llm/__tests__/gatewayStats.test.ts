/**
 * Phase 7 · 网关只读运行指标（`getStats()`）
 *
 * 锁死三件事：
 * 1. 计数真的累加（LLM 请求 / 成功 / 429 / token；MCP 按工具名分桶）；
 * 2. `recent_events` 是长度上限 30 的环形缓冲；
 * 3. **安全**：`getStats()` 的 JSON 里不允许出现任何 `pf_gw_*` 令牌原文或上游 api_key
 *    （它会被 `GET /api/v1/system/cli-runtime` 原样透出到前端）。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'

import { GATEWAY_RECENT_EVENTS_MAX, startLlmGateway } from '../gateway'
import type { LlmCallConfig } from '../types'

const REAL_KEY = 'sk-real-upstream-key-never-leaks'

async function startOpenAiUpstream(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: 'chatcmpl-fake',
          object: 'chat.completion',
          model: 'fake-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 21, completion_tokens: 13, total_tokens: 34 },
        }),
      )
    })
  })
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function profileOf(baseUrl: string, overrides: Partial<LlmCallConfig> = {}): LlmCallConfig {
  return {
    provider: 'openai',
    base_url: baseUrl,
    api_key: REAL_KEY,
    model: 'fake-model',
    timeout_sec: 30,
    ...overrides,
  }
}

/** 一个 fixed 的 MCP 宿主钩子：5 个工具都可调用（不碰 store） */
function stubMcpHooks() {
  return {
    stageContext: () => ({ ok: true, text: 'ctx' }),
    sharePull: () => ({ ok: true, text: 'pulled' }),
    reportBlocked: () => ({ ok: true, text: 'blocked' }),
  }
}

async function postMcp(baseUrl: string, token: string, body: unknown): Promise<Response> {
  return await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
}

test('gatewayStats: LLM 请求 / token / 429 / MCP 按工具计数都会累加', async () => {
  const upstream = await startOpenAiUpstream()
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1', mcp: stubMcpHooks() })
  try {
    const base = gateway.baseUrl(false)
    const lease = gateway.issueSessionToken({
      sessionId: 'ags_stats',
      runId: 'run_stats',
      stepId: 'step_stats',
      profile: profileOf(upstream.baseUrl),
    })

    // 1) 一次成功的 LLM 请求
    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.token}` },
      body: JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: 'ping' }] }),
    })
    assert.equal(chat.status, 200)

    // 2) 5 个 MCP 工具各调一次（第 5 个故意缺参数 → 计入 error_calls）
    const mcpCalls: unknown[] = [
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pf_submit_result', arguments: { payload: {} } } },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'pf_get_stage_context', arguments: { section: 'all' } },
      },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pf_share_pull', arguments: { asset_path: 'm/x' } } },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'pf_report_blocked', arguments: { reason: '卡住' } },
      },
      // 缺 summary → isError
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'pf_request_approval', arguments: {} } },
    ]
    for (const call of mcpCalls) {
      const res = await postMcp(base, lease.token, call)
      assert.equal(res.status, 200)
    }

    // 3) 预算熔断 → 429
    const budgetLease = gateway.issueSessionToken({
      sessionId: 'ags_stats_budget',
      runId: 'run_stats',
      stepId: 'step_stats',
      profile: profileOf(upstream.baseUrl),
      maxTokensBudget: 1,
    })
    await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${budgetLease.token}` },
      body: JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: 'ping' }] }),
    })
    const capped = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${budgetLease.token}` },
      body: JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: 'again' }] }),
    })
    assert.equal(capped.status, 429)

    const stats = gateway.getStats()
    assert.equal(stats.running, true)
    assert.equal(stats.port, gateway.port)
    assert.equal(stats.host, gateway.host)
    assert.ok(Number.isFinite(Date.parse(stats.started_at)), 'started_at 必须是合法时间')
    assert.ok(stats.uptime_ms >= 0)
    assert.equal(stats.active_tokens, 2, '两枚未吊销令牌')

    // Phase 8：429 也计入统一口径（total = success + error），两个成功 + 一个预算熔断
    assert.equal(stats.llm.total_requests, 3, '2 次成功 + 1 次预算熔断')
    assert.equal(stats.llm.success_requests, 2)
    assert.equal(stats.llm.error_requests, 1, '429 必须计为 error（口径一致）')
    assert.equal(stats.llm.rate_limited_429, 1)
    assert.equal(
      stats.llm.total_requests,
      stats.llm.success_requests + stats.llm.error_requests,
      'total_requests 必须等于 success + error',
    )
    assert.equal(stats.llm.total_input_tokens, 42, '两次成功请求各 21 input')
    assert.equal(stats.llm.total_output_tokens, 26)

    assert.equal(stats.mcp.total_calls, 5)
    assert.equal(stats.mcp.error_calls, 1, '缺参数的 pf_request_approval 计入错误')
    assert.deepEqual(stats.mcp.by_tool, {
      pf_submit_result: 1,
      pf_get_stage_context: 1,
      pf_share_pull: 1,
      pf_report_blocked: 1,
      pf_request_approval: 1,
    })

    // recent_events：3 次 LLM（2 成功 + 1 次 429）+ 5 次 MCP（401 不进事件环）
    assert.equal(stats.recent_events.length, 8)
    assert.equal(stats.recent_events.filter((item) => item.kind === 'llm').length, 3)
    assert.equal(stats.recent_events.filter((item) => item.kind === 'mcp').length, 5)
    const llmEvent = stats.recent_events.find(
      (item) => item.kind === 'llm' && item.session_id === 'ags_stats',
    )
    assert.equal(llmEvent?.target, 'fake-model')
    assert.equal(llmEvent?.status, 200)

    // 429 必须在时间线里可见（否则前端定位不到预算触发点）
    const rateLimited = stats.recent_events.find(
      (item) => item.kind === 'llm' && item.status === 429,
    )
    assert.ok(rateLimited, '429 必须进 recent_events')
    assert.equal(rateLimited?.target, 'fake-model')
    assert.equal(rateLimited?.session_id, 'ags_stats_budget')
    assert.ok((rateLimited?.latency_ms ?? -1) >= 0, '429 事件必须带耗时')
    assert.ok(Number.isFinite(Date.parse(String(rateLimited?.at))), '429 事件必须带合法时间')

    // 4) 安全：令牌原文 / 上游密钥一律不得出现在 getStats() 里
    const serialized = JSON.stringify(stats)
    assert.equal(serialized.includes(lease.token), false, '不得包含 pf_gw_ 令牌原文')
    assert.equal(serialized.includes('pf_gw_'), false, '不得包含任何 pf_gw_ 片段')
    assert.equal(serialized.includes(REAL_KEY), false, '不得包含上游 api_key')

    // 5) 吊销后 active_tokens 归零（只回数量，不回令牌）
    lease.revoke()
    budgetLease.revoke()
    assert.equal(gateway.getStats().active_tokens, 0)
  } finally {
    await gateway.close()
    await upstream.close()
  }
})

test('gatewayStats: recent_events 是长度上限 30 的环形缓冲（先进先出）', async () => {
  const upstream = await startOpenAiUpstream()
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1', mcp: stubMcpHooks() })
  try {
    const base = gateway.baseUrl(false)
    const lease = gateway.issueSessionToken({
      sessionId: 'ags_ring',
      runId: 'run_ring',
      stepId: 'step_ring',
      profile: profileOf(upstream.baseUrl),
    })
    const rounds = GATEWAY_RECENT_EVENTS_MAX + 5
    for (let index = 0; index < rounds; index += 1) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.token}` },
        body: JSON.stringify({ model: 'fake-model', messages: [{ role: 'user', content: `ping-${index}` }] }),
      })
      assert.equal(res.status, 200)
    }

    const stats = gateway.getStats()
    assert.equal(stats.recent_events.length, GATEWAY_RECENT_EVENTS_MAX)
    assert.equal(stats.llm.total_requests, rounds)
    assert.equal(JSON.stringify(stats).includes(lease.token), false)
  } finally {
    await gateway.close()
    await upstream.close()
  }
})
