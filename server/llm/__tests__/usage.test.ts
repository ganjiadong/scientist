import assert from 'node:assert/strict'
import test from 'node:test'
import { callLlm } from '../index'
import { mapAnthropicUsage, mapOpenAiUsage } from '../usage'
import { SSE_DONE, sseChunk, startFakeServer } from './helpers'

test('OpenAI usage 映射（含 cached / reasoning）', () => {
  const mapped = mapOpenAiUsage({
    prompt_tokens: 1234,
    completion_tokens: 567,
    total_tokens: 1801,
    prompt_tokens_details: { cached_tokens: 1024 },
    completion_tokens_details: { reasoning_tokens: 128 },
  })
  assert.equal(mapped.known, true)
  assert.deepEqual(mapped.usage, {
    input_tokens: 1234,
    output_tokens: 567,
    cached_input_tokens: 1024,
    reasoning_tokens: 128,
  })
})

test('Anthropic usage 映射（含 cache read/create）', () => {
  const mapped = mapAnthropicUsage({
    input_tokens: 100,
    output_tokens: 25,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 7,
  })
  assert.equal(mapped.known, true)
  assert.equal(mapped.usage.input_tokens, 100)
  assert.equal(mapped.usage.output_tokens, 25)
  assert.equal(mapped.usage.cached_input_tokens, 40)
  assert.equal(mapped.usage.cache_creation_input_tokens, 7)
})

test('usage 缺失时记 0 并标 unknown', () => {
  const openai = mapOpenAiUsage(undefined)
  assert.equal(openai.known, false)
  assert.deepEqual(openai.usage, { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 })

  const anthropic = mapAnthropicUsage({})
  assert.equal(anthropic.known, false)
  assert.equal(anthropic.usage.input_tokens, 0)
})

test('OpenAI 流式：请求带 stream_options.include_usage，usage 从末块解析', async () => {
  const server = await startFakeServer(() => ({
    chunks: [
      sseChunk({ model: 'test-model', choices: [{ index: 0, delta: { content: 'he' } }] }),
      sseChunk({ model: 'test-model', choices: [{ index: 0, delta: { content: 'llo' } }] }),
      sseChunk({ model: 'test-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      sseChunk({
        model: 'test-model',
        choices: [],
        usage: {
          prompt_tokens: 111,
          completion_tokens: 22,
          prompt_tokens_details: { cached_tokens: 64 },
        },
      }),
      SSE_DONE,
    ],
    chunkDelayMs: 1,
  }))
  try {
    const tokens: string[] = []
    const result = await callLlm(
      { provider: 'openai', base_url: server.baseUrl, api_key: 'k', model: 'test-model', timeout_sec: 5 },
      [{ role: 'user', content: 'hi' }],
      { onToken: (t) => tokens.push(t) },
    )
    assert.equal(result.text, 'hello')
    assert.deepEqual(tokens, ['he', 'llo'])
    assert.equal(result.usage.input_tokens, 111)
    assert.equal(result.usage.output_tokens, 22)
    assert.equal(result.usage.cached_input_tokens, 64)
    assert.equal(result.usage_known, true)
    assert.deepEqual(server.requests[0].body.stream_options, { include_usage: true })
  } finally {
    await server.close()
  }
})

test('Anthropic 流式：usage 来自 message_start / message_delta', async () => {
  const server = await startFakeServer(() => ({
    chunks: [
      sseChunk({
        type: 'message_start',
        message: {
          model: 'claude-test',
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 7,
          },
        },
      }),
      sseChunk({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } }),
      sseChunk({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } }),
      sseChunk({ type: 'message_stop' }),
    ],
    chunkDelayMs: 1,
  }))
  try {
    const result = await callLlm(
      { provider: 'anthropic', base_url: server.baseUrl, api_key: 'k', model: 'claude-test', timeout_sec: 5 },
      [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      {},
    )
    assert.equal(result.text, 'hello')
    assert.equal(result.model, 'claude-test')
    assert.equal(result.finish_reason, 'stop')
    assert.equal(result.usage.input_tokens, 100)
    assert.equal(result.usage.output_tokens, 25)
    assert.equal(result.usage.cached_input_tokens, 40)
    assert.equal(result.usage.cache_creation_input_tokens, 7)
    assert.equal(result.usage_known, true)
    assert.match(String(server.requests[0].url), /\/v1\/messages$/)
    assert.equal(server.requests[0].body.system, 'be brief')
    assert.equal(server.requests[0].body.stream, true)
  } finally {
    await server.close()
  }
})