/**
 * Runner 层 · OpenAI→Anthropic 协议桥接（本地 mock OpenAI server 端到端）
 *
 * 覆盖：非流式文本、SSE 流式文本、tools / tool_use / tool_result 双向转换、鉴权、关闭释放端口。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import {
  anthropicMessagesToOpenAi,
  anthropicRequestToOpenAi,
  formatSse,
  joinOpenAiChatPath,
  mapStopReason,
  openAiResponseToAnthropic,
  startAnthropicBridge,
  type AnthropicMessagesBody,
} from '../anthropicBridge'

interface MockOpenAi {
  baseUrl: string
  requests: Array<Record<string, unknown>>
  close: () => Promise<void>
}

/** 起一个只会回固定响应的假 OpenAI 端点 */
async function startMockOpenAi(
  handler: (body: Record<string, unknown>) => { json?: unknown; sse?: string[] },
): Promise<MockOpenAi> {
  const requests: Array<Record<string, unknown>> = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      } catch {
        body = {}
      }
      requests.push(body)
      const result = handler(body)
      if (result.sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        for (const line of result.sse) res.write(line)
        res.end()
        return
      }
      const payload = JSON.stringify(result.json ?? {})
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

async function callBridge(
  url: string,
  token: string,
  body: AnthropicMessagesBody,
): Promise<{ status: number; text: string }> {
  const response = await fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
  return { status: response.status, text: await response.text() }
}

test('anthropicBridge: 上游 URL 拼装与 stop_reason 映射', () => {
  assert.equal(joinOpenAiChatPath('http://127.0.0.1:8000/v1'), 'http://127.0.0.1:8000/v1/chat/completions')
  assert.equal(joinOpenAiChatPath('http://127.0.0.1:8000'), 'http://127.0.0.1:8000/v1/chat/completions')
  assert.equal(joinOpenAiChatPath('http://127.0.0.1:8000/v1/'), 'http://127.0.0.1:8000/v1/chat/completions')
  assert.equal(mapStopReason('stop'), 'end_turn')
  assert.equal(mapStopReason('length'), 'max_tokens')
  assert.equal(mapStopReason('tool_calls'), 'tool_use')
  assert.equal(mapStopReason(null), 'end_turn')
})

test('anthropicBridge: 非流式文本（Anthropic 请求 → OpenAI 上游 → Anthropic 响应）', async () => {
  const upstream = await startMockOpenAi(() => ({
    json: {
      id: 'chatcmpl-1',
      model: 'qwen-local',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '你好，我是本地模型' } }],
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    },
  }))
  const bridge = await startAnthropicBridge({
    baseUrl: upstream.baseUrl,
    apiKey: 'upstream-key',
    model: 'fallback-model',
  })
  try {
    const res = await callBridge(bridge.url, bridge.token, {
      model: 'claude-from-request',
      max_tokens: 256,
      temperature: 0.2,
      system: [{ type: 'text', text: '你是助手' }],
      messages: [{ role: 'user', content: '你好' }],
    })
    assert.equal(res.status, 200)
    const message = JSON.parse(res.text) as Record<string, unknown>
    assert.equal(message.type, 'message')
    assert.equal(message.role, 'assistant')
    assert.equal(message.model, 'qwen-local')
    assert.equal(message.stop_reason, 'end_turn')
    assert.deepEqual((message.content as Array<Record<string, unknown>>)[0], {
      type: 'text',
      text: '你好，我是本地模型',
    })
    assert.deepEqual(message.usage, { input_tokens: 12, output_tokens: 7 })

    // 上游收到的请求：system 合并进 messages、max_tokens/temperature 透传、model 用请求体里的
    const sent = upstream.requests[0]
    assert.equal(sent.model, 'claude-from-request')
    assert.equal(sent.max_tokens, 256)
    assert.equal(sent.temperature, 0.2)
    const messages = sent.messages as Array<Record<string, unknown>>
    assert.deepEqual(messages[0], { role: 'system', content: '你是助手' })
    assert.deepEqual(messages[1], { role: 'user', content: '你好' })
  } finally {
    await bridge.close()
    await upstream.close()
  }
})

test('anthropicBridge: SSE 流式文本（message_start → text_delta → message_stop）', async () => {
  const upstream = await startMockOpenAi(() => ({
    sse: [
      'data: {"choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"第一段"}}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"content":"第二段"}}]}\n\n',
      'data: {"choices":[{"index":0,"finish_reason":"stop","delta":{}}],"usage":{"completion_tokens":9}}\n\n',
      'data: [DONE]\n\n',
    ],
  }))
  const bridge = await startAnthropicBridge({
    baseUrl: upstream.baseUrl,
    apiKey: 'k',
    model: 'local-model',
  })
  try {
    const res = await callBridge(bridge.url, bridge.token, {
      max_tokens: 128,
      stream: true,
      messages: [{ role: 'user', content: '讲两句' }],
    })
    assert.equal(res.status, 200)
    assert.match(res.text, /event: message_start/)
    assert.match(res.text, /event: content_block_start/)
    assert.match(res.text, /event: content_block_delta/)
    assert.match(res.text, /event: message_delta/)
    assert.match(res.text, /event: message_stop/)
    assert.match(res.text, /第一段/)
    assert.match(res.text, /第二段/)
    assert.match(res.text, /"stop_reason":"end_turn"/)
    assert.equal(upstream.requests[0].stream, true)
  } finally {
    await bridge.close()
    await upstream.close()
  }
})

test('anthropicBridge: tools / tool_use / tool_result 双向转换', async () => {
  const upstream = await startMockOpenAi(() => ({
    json: {
      id: 'chatcmpl-tool',
      model: 'qwen-local',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"train.py"}' } },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 11 },
    },
  }))
  const bridge = await startAnthropicBridge({ baseUrl: upstream.baseUrl, apiKey: 'k', model: 'local-model' })
  try {
    const body: AnthropicMessagesBody = {
      max_tokens: 200,
      tools: [
        {
          name: 'read_file',
          description: '读取文件',
          input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      ],
      messages: [
        { role: 'user', content: '看看 train.py' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '我来读一下' },
            { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'train.py' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'print(1)' }],
        },
      ],
    }
    const res = await callBridge(bridge.url, bridge.token, body)
    assert.equal(res.status, 200)
    const message = JSON.parse(res.text) as Record<string, unknown>
    assert.equal(message.stop_reason, 'tool_use')
    const content = message.content as Array<Record<string, unknown>>
    const toolUse = content.find((block) => block.type === 'tool_use')
    assert.ok(toolUse)
    assert.equal(toolUse!.id, 'call_1')
    assert.equal(toolUse!.name, 'read_file')
    assert.deepEqual(toolUse!.input, { path: 'train.py' })

    // 上游请求：tools 映射成 function，assistant 的 tool_use → tool_calls，tool_result → role:tool
    const sent = upstream.requests[0]
    const tools = sent.tools as Array<Record<string, unknown>>
    assert.equal(tools.length, 1)
    const fn = tools[0].function as Record<string, unknown>
    assert.equal(fn.name, 'read_file')
    assert.equal(fn.description, '读取文件')
    assert.deepEqual(fn.parameters, body.tools![0].input_schema)
    const messages = sent.messages as Array<Record<string, unknown>>
    const assistant = messages.find((m) => m.role === 'assistant')
    assert.ok(assistant)
    const calls = assistant!.tool_calls as Array<Record<string, unknown>>
    assert.equal((calls[0].function as Record<string, unknown>).name, 'read_file')
    assert.equal((calls[0].function as Record<string, unknown>).arguments, '{"path":"train.py"}')
    const toolMessage = messages.find((m) => m.role === 'tool')
    assert.ok(toolMessage)
    assert.equal(toolMessage!.tool_call_id, 'toolu_1')
    assert.equal(toolMessage!.content, 'print(1)')
  } finally {
    await bridge.close()
    await upstream.close()
  }
})

test('anthropicBridge: 鉴权失败 → 401；关闭后端口释放', async () => {
  const upstream = await startMockOpenAi(() => ({ json: { choices: [{ message: { content: 'x' } }] } }))
  const bridge = await startAnthropicBridge({ baseUrl: upstream.baseUrl, apiKey: 'k', model: 'm' })
  const port = bridge.port
  try {
    const unauthorized = await callBridge(bridge.url, 'wrong-token', {
      max_tokens: 16,
      messages: [{ role: 'user', content: 'hi' }],
    })
    assert.equal(unauthorized.status, 401)
    assert.match(unauthorized.text, /authentication_error/)
    assert.equal(bridge.stats().rejected, 1)
    assert.equal(upstream.requests.length, 0, '鉴权失败不能打到上游')

    // x-api-key 方式也认
    const viaApiKey = await fetch(`${bridge.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': bridge.token },
      body: JSON.stringify({ max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(viaApiKey.status, 200)
    assert.equal(bridge.stats().requests, 1)
  } finally {
    await bridge.close()
    await upstream.close()
  }

  await assert.rejects(async () => {
    await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
  })
})

test('anthropicBridge: 纯函数转换（不影响流式状态机）', () => {
  const messages = anthropicMessagesToOpenAi({
    system: '系统提示',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '你好' }] },
      { role: 'assistant', content: '在' },
    ],
  })
  assert.deepEqual(messages, [
    { role: 'system', content: '系统提示' },
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '在' },
  ])

  const request = anthropicRequestToOpenAi(
    { max_tokens: 10, messages: [{ role: 'user', content: 'hi' }], stop_sequences: ['\n\n'] },
    'fallback',
    { top_k: 5 },
  )
  assert.equal(request.model, 'fallback')
  assert.equal(request.max_tokens, 10)
  assert.deepEqual(request.stop, ['\n\n'])
  assert.equal(request.top_k, 5)

  const response = openAiResponseToAnthropic(
    { id: 'x', choices: [{ finish_reason: 'length', message: { content: 'abc' } }], usage: { prompt_tokens: 3 } },
    'm',
  )
  assert.equal(response.stop_reason, 'max_tokens')
  assert.deepEqual(response.usage, { input_tokens: 3, output_tokens: 0 })

  assert.equal(
    formatSse([{ event: 'message_stop', data: { type: 'message_stop' } }]),
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  )
})
