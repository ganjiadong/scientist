import assert from 'node:assert/strict'
import test from 'node:test'
import { StructuredOutputError } from '../errors'
import {
  callLlmStructured,
  resetStructuredCapabilities,
  validateJsonSchema,
  type StructuredCallOptions,
} from '../structured'
import type { JsonSchema } from '../types'
import { openAiChatBody, startFakeServer } from './helpers'

const SCHEMA: JsonSchema = {
  type: 'object',
  required: ['summary', 'ideas'],
  properties: {
    summary: { type: 'string' },
    ideas: {
      type: 'array',
      items: {
        type: 'object',
        required: ['idea_id'],
        properties: {
          idea_id: { type: 'string' },
          novelty_score: { type: 'number' },
        },
      },
    },
  },
  additionalProperties: true,
}

function cfgFor(baseUrl: string) {
  return {
    provider: 'openai',
    base_url: baseUrl,
    api_key: 'k',
    model: 'test-model',
    timeout_sec: 5,
  }
}

const BASE_OPTS: StructuredCallOptions = {
  schema: SCHEMA,
  schemaName: 'test_output',
  allowToolCall: false,
  retryPolicy: { baseDelayMs: 5, jitterMs: 0 },
}

test('合法 JSON 通过 schema 校验', () => {
  const check = validateJsonSchema(
    { summary: 's', ideas: [{ idea_id: 'idea_1', novelty_score: 8.5 }] },
    SCHEMA,
  )
  assert.equal(check.valid, true)
  assert.deepEqual(check.issues, [])
})

test('缺字段/类型错报出具体校验路径', () => {
  const check = validateJsonSchema(
    { summary: 's', ideas: [{ idea_id: 'idea_1', novelty_score: 'high' }] },
    SCHEMA,
  )
  assert.equal(check.valid, false)
  assert.equal(check.issues[0].path, 'root.ideas[0].novelty_score')
  assert.match(check.issues[0].message, /expected number, received string/)

  const missing = validateJsonSchema({ summary: 's' }, SCHEMA)
  assert.equal(missing.valid, false)
  assert.equal(missing.issues[0].path, 'root.ideas')
  assert.match(missing.issues[0].message, /missing required field/)
})

test('文本模式：合法 JSON 直接通过', async () => {
  resetStructuredCapabilities()
  const payload = { summary: 'ok', ideas: [{ idea_id: 'idea_1', novelty_score: 9 }] }
  const server = await startFakeServer(() => ({
    body: openAiChatBody('分析完成\n```json\n' + JSON.stringify(payload) + '\n```'),
  }))
  try {
    const res = await callLlmStructured(
      cfgFor(server.baseUrl),
      [{ role: 'user', content: 'give me json' }],
      { ...BASE_OPTS, allowJsonSchema: false },
    )
    assert.equal(res.mode, 'text')
    assert.equal(res.repairs, 0)
    assert.deepEqual(res.data, payload)
    assert.equal(server.requests.length, 1)
  } finally {
    await server.close()
  }
})

test('finish_reason=length 直接报截断，不做修复轮', async () => {
  resetStructuredCapabilities()
  const server = await startFakeServer(() => ({
    body: JSON.stringify({
      model: 'test-model',
      choices: [
        { index: 0, message: { role: 'assistant', content: '{"summary":"half' }, finish_reason: 'length' },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }),
  }))
  try {
    await assert.rejects(
      () =>
        callLlmStructured(
          cfgFor(server.baseUrl),
          [{ role: 'user', content: 'give me json' }],
          { ...BASE_OPTS, allowJsonSchema: false },
        ),
      (err: unknown) => {
        assert.ok(err instanceof StructuredOutputError)
        assert.equal(err.reason, 'truncated')
        assert.match(err.message, /max_tokens/)
        return true
      },
    )
    assert.equal(server.requests.length, 1, '截断不得触发修复轮')
  } finally {
    await server.close()
  }
})

test('修复轮最多 1 次：仍失败则抛 StructuredOutputError（fail-closed）', async () => {
  resetStructuredCapabilities()
  const server = await startFakeServer(() => ({
    body: openAiChatBody('抱歉，我只能给出散文，没有 JSON。'),
  }))
  try {
    await assert.rejects(
      () =>
        callLlmStructured(
          cfgFor(server.baseUrl),
          [{ role: 'user', content: 'give me json' }],
          { ...BASE_OPTS, allowJsonSchema: false },
        ),
      (err: unknown) => {
        assert.ok(err instanceof StructuredOutputError)
        assert.equal(err.reason, 'no_json')
        assert.ok(err.attempts.length >= 2, `attempts=${JSON.stringify(err.attempts)}`)
        return true
      },
    )
    assert.equal(server.requests.length, 2, '首轮 + 1 次修复轮')
  } finally {
    await server.close()
  }
})

test('端点不支持 response_format 时缓存降级，后续不再试错', async () => {
  resetStructuredCapabilities()
  const payload = { summary: 'ok', ideas: [{ idea_id: 'idea_1', novelty_score: 1 }] }
  const server = await startFakeServer((req) => {
    if (req.body.response_format) {
      return { status: 400, body: '{"error":{"message":"response_format is not supported"}}' }
    }
    return { body: openAiChatBody(JSON.stringify(payload)) }
  })
  try {
    const first = await callLlmStructured(
      cfgFor(server.baseUrl),
      [{ role: 'user', content: 'give me json' }],
      BASE_OPTS,
    )
    assert.equal(first.mode, 'text')
    assert.equal(server.requests.length, 2, '第一次：json_schema 400 + 文本模式')

    const second = await callLlmStructured(
      cfgFor(server.baseUrl),
      [{ role: 'user', content: 'give me json' }],
      BASE_OPTS,
    )
    assert.equal(second.mode, 'text')
    assert.equal(server.requests.length, 3, '第二次：直接走文本模式，不再试 response_format')
    assert.equal(server.requests[2].body.response_format, undefined)
  } finally {
    await server.close()
  }
})
test('tool_call 模式：submit_result 参数通过校验时直接采纳', async () => {
  resetStructuredCapabilities()
  const args = { summary: 'ok', ideas: [{ idea_id: 'idea_1', novelty_score: 8.5 }] }
  const server = await startFakeServer(() => ({
    body: JSON.stringify({
      model: 'test-model',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'submit_result', arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 6 },
    }),
  }))
  try {
    const res = await callLlmStructured(
      cfgFor(server.baseUrl),
      [{ role: 'user', content: 'give me json' }],
      { ...BASE_OPTS, allowToolCall: true, allowJsonSchema: false },
    )
    assert.equal(res.mode, 'tool_call')
    assert.deepEqual(res.data, args)
    assert.equal(server.requests.length, 1)
    const tools = server.requests[0].body.tools as
      | Array<{ function?: { name?: string } }>
      | undefined
    assert.equal(tools?.[0]?.function?.name, 'submit_result')
  } finally {
    await server.close()
  }
})