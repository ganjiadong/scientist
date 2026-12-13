/**
 * 保存 LLM 端点时**自动探测** `context_window`（`store.saveProfile` + `llm/probe.ts`）
 *
 * 锁死三条口径：
 * 1. payload 没给窗口、旧记录也没有 → 探测 `{base_url}/models` 回填（vLLM `max_model_len`）；
 * 2. 用户显式给了值 → **绝不覆盖**，而且不探测（不该为了一个已知值去打端点）；
 * 3. 探测失败（端点没起来 / 没有该模型）→ 保存照常成功，`context_window` 保持未设置。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { resetProbeCache } from '../llm/probe'
import { ScientistStore } from '../store'

const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-endpoint-probe-'))
process.env.PAPER_FACTORY_ROOT_DIR = rootDir

after(() => {
  try {
    fs.rmSync(rootDir, { recursive: true, force: true })
  } catch {
    /* Windows 上 sqlite 句柄可能还占着，忽略 */
  }
})

interface ModelsServer {
  base_url: string
  hits: number
  close: () => Promise<void>
}

/** 起一个只服务 `GET /v1/models` 的假 vLLM */
async function startModelsServer(body: unknown): Promise<ModelsServer> {
  const state: ModelsServer = {
    base_url: '',
    hits: 0,
    close: async () => {},
  }
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      state.hits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'not found' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  state.base_url = `http://127.0.0.1:${port}/v1`
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return state
}

function makeDataDir(): string {
  return fs.mkdtempSync(path.join(rootDir, 'data-'))
}

function payload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: 'openai',
    model: 'Qwen4-35B-A3B',
    timeout_sec: 5,
    enabled: true,
    ...extra,
  }
}

function vllmBody(): unknown {
  return {
    data: [
      { id: 'Qwen4-35B-A3B', max_model_len: 262144, owned_by: 'vllm' },
      { id: 'DeepSeek-V4.1-Flash', max_model_len: 1048576, owned_by: 'vllm' },
    ],
  }
}

test('保存端点：没给 context_window → 自动探测回填（max_model_len）', async () => {
  resetProbeCache()
  const models = await startModelsServer(vllmBody())
  try {
    const store = new ScientistStore(makeDataDir())
    const saved = await store.saveProfile(
      'ep-probe',
      payload({ base_url: models.base_url, model: 'Qwen4-35B-A3B' }) as never,
    )
    assert.equal(models.hits, 1, '应该真的打了一次 /v1/models')
    assert.equal(saved.context_window, 262144)
    // 落库了（不是只在内存里）
    assert.equal(store.getRawProfile('ep-probe')?.context_window, 262144)
    const reopened = new ScientistStore(store.dataDir)
    assert.equal(reopened.listProfiles().find((p) => p.name === 'ep-probe')?.context_window, 262144)
  } finally {
    await models.close()
  }
})

test('保存端点：用该模型**自己的**窗口（不借用别的模型）', async () => {
  resetProbeCache()
  const models = await startModelsServer(vllmBody())
  try {
    const store = new ScientistStore(makeDataDir())
    const saved = await store.saveProfile(
      'ep-probe-ds',
      payload({ base_url: models.base_url, model: 'deepseek-v4.1-flash' }) as never,
    )
    // 模型 id 大小写不同 → 忽略大小写命中 1048576，而不是先出现的 262144
    assert.equal(saved.context_window, 1048576)
  } finally {
    await models.close()
  }
})

test('保存端点：用户显式给值 → 绝不覆盖，且不探测', async () => {
  resetProbeCache()
  const models = await startModelsServer(vllmBody())
  try {
    const store = new ScientistStore(makeDataDir())
    const saved = await store.saveProfile(
      'ep-explicit',
      payload({
        base_url: models.base_url,
        model: 'Qwen4-35B-A3B',
        context_window: 128000,
      }) as never,
    )
    assert.equal(saved.context_window, 128000, '用户值必须原样保留')
    assert.equal(models.hits, 0, '已有显式窗口时不该去打端点')
  } finally {
    await models.close()
  }
})

test('保存端点：旧记录已有窗口 → 编辑时不探测，沿用旧值', async () => {
  resetProbeCache()
  const models = await startModelsServer(vllmBody())
  try {
    const store = new ScientistStore(makeDataDir())
    await store.saveProfile(
      'ep-keep',
      payload({ base_url: models.base_url, context_window: 64000 }) as never,
    )
    const hitsAfterCreate = models.hits
    // 只改 model（不提交 context_window）
    const edited = await store.saveProfile('ep-keep', { model: 'Qwen4-35B-A3B' } as never)
    assert.equal(edited.context_window, 64000)
    assert.equal(models.hits, hitsAfterCreate, '已有窗口不该触发探测')
  } finally {
    await models.close()
  }
})

test('保存端点：端点不可达 → 保存仍成功，context_window 保持未设置', async () => {
  resetProbeCache()
  const store = new ScientistStore(makeDataDir())
  // 127.0.0.1:9 通常没人监听 → ECONNREFUSED（快速失败，不等 8s 超时）
  const saved = await store.saveProfile(
    'ep-down',
    payload({ base_url: 'http://127.0.0.1:9/v1', model: 'Qwen4-35B-A3B' }) as never,
  )
  assert.equal(saved.name, 'ep-down')
  assert.equal(saved.context_window, undefined)
  assert.equal(store.getRawProfile('ep-down')?.context_window, undefined)
  // 端点仍然可用（能正常绑定/解析）
  for (const p of store.listProfiles()) store.setProfileEnabled(p.name, false)
  store.setProfileEnabled('ep-down', true)
  store.updateGlobalBindings({ bindings: { idea_generator: 'ep-down' } })
  const resolved = store.resolveRoleExecution('idea_generator')
  assert.equal(resolved.llmConfig?.base_url, 'http://127.0.0.1:9/v1')
  assert.equal(resolved.context_window, null, '没探到 → 交给 128000 / 环境变量兜底')
})

test('保存端点：端点里没有这个模型 → 不回填（不猜）', async () => {
  resetProbeCache()
  const models = await startModelsServer(vllmBody())
  try {
    const store = new ScientistStore(makeDataDir())
    const saved = await store.saveProfile(
      'ep-unknown',
      payload({ base_url: models.base_url, model: 'not-a-served-model' }) as never,
    )
    assert.equal(models.hits, 1)
    assert.equal(saved.context_window, undefined, '没有该模型的窗口时不能借用别的模型的')
  } finally {
    await models.close()
  }
})

test('保存端点：探测失败不阻塞校验（非法 max_tokens 仍然 400）', async () => {
  resetProbeCache()
  const store = new ScientistStore(makeDataDir())
  await assert.rejects(
    () =>
      store.saveProfile(
        'ep-bad',
        payload({
          base_url: 'http://127.0.0.1:9/v1',
          model: 'Qwen4-35B-A3B',
          max_tokens: 0,
        }) as never,
      ),
    (err: unknown) => {
      assert.match(String((err as { detail?: string }).detail ?? ''), /max_tokens/)
      return true
    },
  )
  assert.equal(store.listProfiles().find((p) => p.name === 'ep-bad'), undefined)
})
