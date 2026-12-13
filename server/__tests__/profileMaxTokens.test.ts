/**
 * 端点级输出上限（`llm_profiles.max_tokens`）· 落库 / 往返 / 校验 / 解析链
 *
 * 覆盖四件事：
 * 1. profile 保存/读取往返（带 `max_tokens` 与不带两种）；重开 store（模拟重启）后仍在；
 * 2. 老库行（没有 `max_tokens` 列值）读出来是 `null`，行为等同今天；
 * 3. 保存校验：`0` / `-1` / `'abc'` / `5_000_000` → `HttpError(400)`；
 * 4. 解析链只剩两级：端点值 → `prompt_overrides`（`AgentStepInput.maxTokens`）；
 *    都没有 → `binding.max_tokens = 0`（0 = 不额外限制 = 窗口余量，不再 4096 兜底），
 *    且角色 front-matter / `role_params` 的 `max_tokens` **不再影响**结果。
 *
 * 注：`saveProfile` 现在是 async（保存时可能自动探测 `/models` 回填 `context_window`，
 * 见 `profileContextWindowProbe.test.ts`），所以这里统一 `await`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import { PaperFactoryDb } from '../db'
import { ROLE_MAP } from '../roles'
import { HttpError, ScientistStore } from '../store'

// 独立临时 storage 根：别让测试在仓库里造 ./storage
const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-endpoint-maxtokens-'))
process.env.PAPER_FACTORY_ROOT_DIR = rootDir

after(() => {
  try {
    fs.rmSync(rootDir, { recursive: true, force: true })
  } catch {
    /* Windows 上 sqlite 句柄可能还占着，忽略 */
  }
})

function makeDataDir(): string {
  return fs.mkdtempSync(path.join(rootDir, 'data-'))
}

function basePayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    provider: 'openai',
    base_url: 'http://127.0.0.1:9/v1',
    model: 'fake-model',
    timeout_sec: 5,
    context_window: 128000,
    enabled: true,
    ...extra,
  }
}

// ---------------------------------------------------------------------------
// 1. 保存 / 读取往返
// ---------------------------------------------------------------------------

test('端点 max_tokens：保存后读取往返（带值）', async () => {
  const dir = makeDataDir()
  const store = new ScientistStore(dir)
  const saved = await store.saveProfile(
    'ep-256k',
    basePayload({ model: 'qwen-256k', max_tokens: 262144 }) as never,
  )
  assert.equal(saved.max_tokens, 262144)
  assert.equal(store.listProfiles().find((p) => p.name === 'ep-256k')?.max_tokens, 262144)
  assert.equal(store.getRawProfile('ep-256k')?.max_tokens, 262144)

  // 重开 store（= 进程重启）：从 `llm_profiles.max_tokens` 列读回来
  const reopened = new ScientistStore(dir)
  assert.equal(reopened.listProfiles().find((p) => p.name === 'ep-256k')?.max_tokens, 262144)

  // 原始行（db 层）也是这个值
  const db = new PaperFactoryDb(path.join(dir, 'paper_factory.db'))
  const row = db.loadProfiles().find((r) => r.name === 'ep-256k')
  assert.equal(row?.max_tokens, 262144)
  assert.equal(row?.context_window, 128000)
})

test('端点 max_tokens：保存后读取往返（不带值 = 未设置 null）', async () => {
  const dir = makeDataDir()
  const store = new ScientistStore(dir)
  const saved = await store.saveProfile('ep-plain', basePayload() as never)
  assert.equal(saved.max_tokens, null)
  assert.equal(store.listProfiles().find((p) => p.name === 'ep-plain')?.max_tokens, null)

  const db = new PaperFactoryDb(path.join(dir, 'paper_factory.db'))
  assert.equal(db.loadProfiles().find((r) => r.name === 'ep-plain')?.max_tokens, null)
})

test('端点 max_tokens：编辑时不清空已有值，显式 null 才清除', async () => {
  const store = new ScientistStore(makeDataDir())
  await store.saveProfile('ep-edit', basePayload({ max_tokens: 8192 }) as never)
  // 不提交 max_tokens（老前端 / 局部更新）→ 沿用旧值
  await store.saveProfile('ep-edit', { model: 'fake-model-2' } as never)
  assert.equal(store.listProfiles().find((p) => p.name === 'ep-edit')?.max_tokens, 8192)
  // 显式 null → 清除（回到「未设置」）
  const cleared = await store.saveProfile('ep-edit', { max_tokens: null } as never)
  assert.equal(cleared.max_tokens, null)
  assert.equal(store.listProfiles().find((p) => p.name === 'ep-edit')?.max_tokens, null)
})

// ---------------------------------------------------------------------------
// 2. 向后兼容：老行没有 max_tokens 列值
// ---------------------------------------------------------------------------

test('端点 max_tokens：老 profile 行（无该列值）读出 null，不炸也不改默认行为', async () => {
  const dir = makeDataDir()
  const db = new PaperFactoryDb(path.join(dir, 'paper_factory.db'))
  // 模拟旧库直接写行（不含 max_tokens）——ensureColumn 补出来的列是 NULL
  db.db
    .prepare(
      `INSERT INTO llm_profiles
        (name, provider, base_url, raw_api_key, model, http_proxy, timeout_sec, extra_params_json, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run('legacy', 'openai', 'http://127.0.0.1:9/v1', '', 'legacy-model', '', 120, '{}', 1)

  const row = db.loadProfiles().find((r) => r.name === 'legacy')
  assert.ok(row, '老行必须能读出来')
  assert.equal(row.max_tokens, null)

  // store 读路径同样给 null，且端点未设时 binding 给 `0`（= 不额外限制 = 窗口余量）
  const store = new ScientistStore(dir)
  assert.equal(store.listProfiles().find((p) => p.name === 'legacy')?.max_tokens, null)
  for (const p of store.listProfiles()) store.setProfileEnabled(p.name, false)
  store.setProfileEnabled('legacy', true)
  store.updateGlobalBindings({ bindings: { idea_generator: 'legacy' } })
  const bound = store.resolveRoleExecution('idea_generator')
  assert.equal(bound.max_tokens, null)
  assert.equal(bound.binding.max_tokens, 0, '端点没设 → 0（不额外限制），不再回退角色值')
  assert.notEqual(
    ROLE_MAP.get('idea_generator')?.default_max_tokens,
    0,
    '前置条件：角色 front-matter 有自己的 max_tokens（但已不参与解析）',
  )
})

// ---------------------------------------------------------------------------
// 3. 保存校验：非法值 → 400
// ---------------------------------------------------------------------------

test('端点 max_tokens：0 / -1 / "abc" / 5_000_000 → HttpError(400)', async () => {
  const store = new ScientistStore(makeDataDir())
  for (const bad of [0, -1, 'abc', 5_000_000]) {
    await assert.rejects(
      () => store.saveProfile('bad-endpoint', basePayload({ max_tokens: bad }) as never),
      (err: unknown) => {
        assert.ok(err instanceof HttpError, `应为 HttpError（收到 ${String(err)}）`)
        assert.equal(err.status, 400)
        assert.match(String(err.detail), /max_tokens/)
        return true
      },
      `max_tokens=${String(bad)} 必须被拒绝`,
    )
  }
  // 拒绝时不能留下半成品
  assert.equal(store.listProfiles().find((p) => p.name === 'bad-endpoint'), undefined)

  // 合法边界：1 / 4_000_000 可以；非整数四舍五入
  assert.equal(
    (await store.saveProfile('edge-min', basePayload({ max_tokens: 1 }) as never)).max_tokens,
    1,
  )
  assert.equal(
    (await store.saveProfile('edge-max', basePayload({ max_tokens: 4_000_000 }) as never)).max_tokens,
    4_000_000,
  )
  assert.equal(
    (await store.saveProfile('edge-round', basePayload({ max_tokens: 2048.4 }) as never)).max_tokens,
    2048,
  )
})

// ---------------------------------------------------------------------------
// 4. 解析链（store 解析路径）
// ---------------------------------------------------------------------------

test('解析链：端点 max_tokens 生效（角色值不参与）', async () => {
  const store = new ScientistStore(makeDataDir())
  for (const p of store.listProfiles()) store.setProfileEnabled(p.name, false)
  await store.saveProfile('ep-256k', basePayload({ max_tokens: 262144 }) as never)
  store.updateGlobalBindings({ bindings: { idea_generator: 'ep-256k' } })

  const role = ROLE_MAP.get('idea_generator')
  assert.ok(role)
  assert.notEqual(role.default_max_tokens, 262144, '前置条件：角色值不是 262144')

  const resolved = store.resolveRoleExecution('idea_generator')
  assert.equal(resolved.binding.max_tokens, 262144)
  assert.equal(resolved.max_tokens, 262144, 'ResolvedRoleExecution 要透出端点原值')
  assert.equal(resolved.llmConfig?.max_tokens, 262144, '端点值随 cfg 走（agentLoop 的第二级）')
})

test('解析链：AgentStepInput.maxTokens（prompt_overrides）覆盖端点值', async () => {
  const store = new ScientistStore(makeDataDir())
  for (const p of store.listProfiles()) store.setProfileEnabled(p.name, false)
  await store.saveProfile('ep-256k', basePayload({ max_tokens: 262144 }) as never)
  store.updateGlobalBindings({ bindings: { idea_generator: 'ep-256k' } })

  const stepped = store.resolveRoleExecution(
    'idea_generator',
    {},
    { idea_generator: { max_tokens: 8192 } },
  )
  assert.equal(stepped.binding.max_tokens, 8192)
  assert.equal(stepped.step_max_tokens, 8192, '流水线级覆盖要单独透出给 AgentStepInput.maxTokens')
  assert.equal(stepped.binding.prompt_overridden, true)
})

test('解析链：端点未设 → 0（不额外限制），guard 住角色值；都没有也不再有 4096', async () => {
  const store = new ScientistStore(makeDataDir())
  for (const p of store.listProfiles()) store.setProfileEnabled(p.name, false)
  await store.saveProfile('ep-plain', basePayload() as never)
  store.updateGlobalBindings({ bindings: { idea_generator: 'ep-plain' } })

  const role = ROLE_MAP.get('idea_generator')
  assert.ok(role)
  const unresolved = store.resolveRoleExecution('idea_generator')
  assert.equal(unresolved.max_tokens, null)
  assert.equal(unresolved.binding.max_tokens, 0, '端点未设 → 0（窗口余量），角色值不参与')
  assert.notEqual(unresolved.binding.max_tokens, role.default_max_tokens)
  assert.notEqual(unresolved.binding.max_tokens, 4096, '不能被 4096 兜底')

  // 未注册角色 + 无可用端点 → 也是 0（不再 4096）
  for (const p of store.listProfiles()) store.setProfileEnabled(p.name, false)
  const fallback = store.resolveRoleExecution('no_such_role')
  assert.equal(fallback.binding.max_tokens, 0)
  assert.equal(fallback.max_tokens, null)
})

test('解析链：role_params 里的 max_tokens 即便配了也不影响 binding', async () => {
  const store = new ScientistStore(makeDataDir())
  for (const p of store.listProfiles()) store.setProfileEnabled(p.name, false)
  await store.saveProfile('ep-plain', basePayload() as never)
  store.updateGlobalBindings({
    bindings: { idea_generator: 'ep-plain' },
    role_params: { idea_generator: { max_tokens: 8192 } },
  })
  const resolved = store.resolveRoleExecution('idea_generator')
  assert.equal(resolved.binding.max_tokens, 0, 'role_params.max_tokens 已摘出解析链')
})
