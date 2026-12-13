/**
 * 端点能力探测（`llm/probe.ts`）· 字段优先级 / 缓存 / 失败语义
 *
 * 锁死五件事：
 * 1. 三种窗口字段名按优先级命中：`max_model_len` > `max_context_length` > `context_length`；
 * 2. 没有窗口字段 → `ok: true` 但 `detected` 为空（模型列表照常返回）；
 * 3. HTTP 500 / 超时 / 网络错误 → `ok: false` + 可读 `error`，**永不抛**；
 * 4. 成功结果按 base_url 缓存 10 分钟（注入时钟验证不重复请求）；失败不缓存；
 * 5. `detectContextWindowForModel` 只认该模型自己的窗口（精确 → 忽略大小写），不跨模型借用。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  detectContextWindowForModel,
  normalizeProbeBaseUrl,
  probeEndpointModels,
  probeCacheSize,
  PROBE_CACHE_TTL_MS,
  resetProbeCache,
  type ProbeEndpointResult,
} from '../probe'

const BASE = 'http://127.0.0.1:18000/v1'

interface CapturedRequest {
  url: string
  headers: Record<string, string>
}

/** 造一个只回固定 body / status 的 fetch 替身，并记录请求 */
function makeFetchStub(handler: () => { status?: number; body: unknown }): {
  fetchImpl: typeof fetch
  requests: CapturedRequest[]
} {
  const requests: CapturedRequest[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      headers: { ...((init?.headers as Record<string, string>) ?? {}) },
    })
    const settled = handler()
    return new Response(JSON.stringify(settled.body), {
      status: settled.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { fetchImpl, requests }
}

function vllmBody(): unknown {
  return {
    data: [
      { id: 'Qwen4-35B-A3B', max_model_len: 262144, owned_by: 'vllm' },
      { id: 'DeepSeek-V4.1-Flash', max_model_len: 1048576, owned_by: 'vllm' },
    ],
  }
}

// ---------------------------------------------------------------------------
// 1. 字段优先级
// ---------------------------------------------------------------------------

test('探测：vLLM 的 max_model_len', async () => {
  resetProbeCache()
  const { fetchImpl, requests } = makeFetchStub(() => ({ body: vllmBody() }))
  const probe = await probeEndpointModels({ base_url: BASE, fetchImpl, model: 'Qwen4-35B-A3B' })
  assert.equal(probe.ok, true)
  assert.deepEqual(probe.models, ['Qwen4-35B-A3B', 'DeepSeek-V4.1-Flash'])
  assert.equal(probe.detected?.context_window, 262144)
  assert.equal(probe.detected?.source_field, 'max_model_len')
  assert.equal(probe.detected?.model_id, 'Qwen4-35B-A3B')
  // 每个模型自己的窗口
  assert.equal(probe.windows?.['DeepSeek-V4.1-Flash']?.context_window, 1048576)
  assert.equal(requests[0]?.url, `${BASE}/models`)
})
test('探测：LM Studio 的 max_context_length', async () => {
  resetProbeCache()
  const { fetchImpl } = makeFetchStub(() => ({
    body: { data: [{ id: 'lm-a', max_context_length: 131072 }] },
  }))
  const probe = await probeEndpointModels({ base_url: BASE, fetchImpl, model: 'lm-a' })
  assert.equal(probe.detected?.context_window, 131072)
  assert.equal(probe.detected?.source_field, 'max_context_length')
})

test('探测：网关的 context_length + 优先级（同一条目多字段取 max_model_len）', async () => {
  resetProbeCache()
  const { fetchImpl } = makeFetchStub(() => ({
    body: {
      data: [
        { id: 'gw-a', context_length: 32768 },
        { id: 'gw-b', context_length: 0, max_context_length: 65536, max_model_len: 32768 },
      ],
    },
  }))
  const probe = await probeEndpointModels({ base_url: BASE, fetchImpl })
  assert.equal(probe.windows?.['gw-a']?.context_window, 32768)
  assert.equal(probe.windows?.['gw-a']?.source_field, 'context_length')
  // 优先级：max_model_len 胜出
  assert.equal(probe.windows?.['gw-b']?.context_window, 32768)
  assert.equal(probe.windows?.['gw-b']?.source_field, 'max_model_len')
})

test('探测：没有窗口字段 → ok 且 expected 模型没有 detected（不猜）', async () => {
  resetProbeCache()
  const { fetchImpl } = makeFetchStub(() => ({
    body: { data: [{ id: 'plain-1' }, { id: 'plain-2', owned_by: 'x' }] },
  }))
  const probe = await probeEndpointModels({ base_url: BASE, fetchImpl, model: 'plain-1' })
  assert.equal(probe.ok, true)
  assert.deepEqual(probe.models, ['plain-1', 'plain-2'])
  assert.equal(probe.detected, undefined)
  assert.deepEqual(probe.windows, {})
})

test('探测：base_url 结尾斜杠被去掉；有 key 才带 Authorization', async () => {
  resetProbeCache()
  const { fetchImpl, requests } = makeFetchStub(() => ({ body: vllmBody() }))
  await probeEndpointModels({ base_url: `${BASE}///`, fetchImpl })
  await probeEndpointModels({ base_url: 'http://other-host:1/v1', api_key: 'sk-abc', fetchImpl })
  assert.equal(requests[0]?.url, `${BASE}/models`)
  assert.equal(requests[0]?.headers.authorization, undefined)
  assert.equal(requests[1]?.headers.authorization, 'Bearer sk-abc')
  assert.equal(normalizeProbeBaseUrl('http://h/v1/'), 'http://h/v1')
  assert.equal(normalizeProbeBaseUrl(''), '')
})

// ---------------------------------------------------------------------------
// 2. 失败语义：HTTP 500 / 超时 / 空 base_url
// ---------------------------------------------------------------------------

test('探测：HTTP 500 → ok=false + 可读 error（不抛）', async () => {
  resetProbeCache()
  const { fetchImpl, requests } = makeFetchStub(() => ({ status: 500, body: { error: 'boom' } }))
  const first = await probeEndpointModels({ base_url: BASE, fetchImpl })
  assert.equal(first.ok, false)
  assert.deepEqual(first.models, [])
  assert.match(String(first.error), /HTTP 500/)
  // 失败不缓存：第二次仍然真的去请求
  const second = await probeEndpointModels({ base_url: BASE, fetchImpl })
  assert.equal(second.ok, false)
  assert.equal(requests.length, 2)
})

test('探测：超时 → ok=false + 「探测超时」', async () => {
  resetProbeCache()
  const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted')
        err.name = 'AbortError'
        reject(err)
      })
    })) as unknown as typeof fetch
  const probe = await probeEndpointModels({ base_url: BASE, fetchImpl, timeout_ms: 30 })
  assert.equal(probe.ok, false)
  assert.match(String(probe.error), /探测超时/)
})

test('探测：网络错误 / 响应不是 {data:[]} → ok=false', async () => {
  resetProbeCache()
  const broken = (async () => {
    throw new Error('ECONNREFUSED')
  }) as unknown as typeof fetch
  const network = await probeEndpointModels({ base_url: BASE, fetchImpl: broken })
  assert.equal(network.ok, false)
  assert.match(String(network.error), /ECONNREFUSED/)

  resetProbeCache()
  const { fetchImpl } = makeFetchStub(() => ({ body: { models: [] } }))
  const shape = await probeEndpointModels({ base_url: 'http://shape-host:1/v1', fetchImpl })
  assert.equal(shape.ok, false)
  assert.match(String(shape.error), /data/)

  const empty = await probeEndpointModels({ base_url: '   ', fetchImpl })
  assert.equal(empty.ok, false)
  assert.match(String(empty.error), /base_url/)
})

// ---------------------------------------------------------------------------
// 3. 缓存：10 分钟内第二次不重复请求
// ---------------------------------------------------------------------------

test('缓存：10 分钟内第二次不重复请求；过期后重新探测', async () => {
  resetProbeCache()
  let clock = 1_000_000
  const { fetchImpl, requests } = makeFetchStub(() => ({ body: vllmBody() }))
  const now = () => clock

  const first = await probeEndpointModels({ base_url: BASE, fetchImpl, now, model: 'Qwen4-35B-A3B' })
  assert.equal(first.detected?.context_window, 262144)
  assert.equal(requests.length, 1)
  assert.equal(probeCacheSize(), 1)

  // 5 分钟后：命中缓存，不再发请求（换一个 model 也不发，只是取缓存里的另一条）
  clock += 5 * 60 * 1000
  const second = await probeEndpointModels({
    base_url: BASE,
    fetchImpl,
    now,
    model: 'DeepSeek-V4.1-Flash',
  })
  assert.equal(requests.length, 1)
  assert.equal(second.detected?.context_window, 1048576)

  // 11 分钟后：缓存过期 → 重新探测
  clock += PROBE_CACHE_TTL_MS
  await probeEndpointModels({ base_url: BASE, fetchImpl, now })
  assert.equal(requests.length, 2)
})

// ---------------------------------------------------------------------------
// 4. detectContextWindowForModel：只认该模型自己的窗口
// ---------------------------------------------------------------------------

test('detectContextWindowForModel：精确匹配 → 忽略大小写 → 无匹配给 null', () => {
  const probe: ProbeEndpointResult = {
    ok: true,
    models: ['Qwen4-35B-A3B', 'deepseek-v4.1-flash'],
    windows: {
      'Qwen4-35B-A3B': { context_window: 262144, source_field: 'max_model_len' },
      'deepseek-v4.1-flash': { context_window: 1048576, source_field: 'max_model_len' },
    },
  }
  assert.deepEqual(detectContextWindowForModel(probe, 'Qwen4-35B-A3B'), {
    context_window: 262144,
    source_field: 'max_model_len',
    model_id: 'Qwen4-35B-A3B',
  })
  assert.equal(
    detectContextWindowForModel(probe, 'DEEPSEEK-V4.1-Flash')?.context_window,
    1048576,
  )
  // 没有的模型 → null（绝不借用别的模型的窗口）
  assert.equal(detectContextWindowForModel(probe, 'no-such-model'), null)
  assert.equal(detectContextWindowForModel(probe, ''), null)
  assert.equal(detectContextWindowForModel({ ok: false, models: [] }, 'Qwen4-35B-A3B'), null)
  assert.equal(detectContextWindowForModel(null, 'Qwen4-35B-A3B'), null)
})
