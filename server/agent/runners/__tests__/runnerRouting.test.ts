/**
 * Runner 层 · 路由优先级 + 配置中心持久化 + 探测（CLI-Only）
 *
 * 解析优先级（高 → 低）：
 * `pipeline[role] > pipeline[group] > global[role] > global[group]
 *   > env_default / global[__default__] > default_fallback(claude_code)`
 *
 * 锁死的语义：
 * 1. 最低水位是**默认引擎 `claude_code`**（`DEFAULT_AGENT_RUNNER_CONFIG` = claude_code + in_container），
 *    不存在「关掉 Runner 层退回内置循环」的开关；
 * 2. 旧引擎名 `builtin` → `claude_code`、`deepseek_harness` → `dsh`，读取时自动迁移（老库平滑升级）；
 * 3. `GET /api/v1/runners` 与 `GET/PUT /api/v1/config/runners` 是薄封装，真正的实现在这里断言：
 *    `probeAllRunners` / `store.getRunnerConfigView` / `store.updateRunnerConfig` / `store.resolveRunnerRouteFor`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { PaperFactoryDb } from '../../../db'
import { ScientistStore } from '../../../store'
import { createRunnerConfigState, loadRunnerConfigRows } from '../../../stores/runnerConfigStore'
import { makeFakeLlm, makeStepInput, makeTempWorkspace } from '../../__tests__/helpers'
import {
  CONTAINER_PROBE_KINDS,
  DEFAULT_RUNNER,
  getRunner,
  listRunners,
  probeAllRunners,
  runStepWithRunner,
} from '../registry'
import {
  RUNNER_ROUTE_CHAIN,
  defaultRunnerRoute,
  envDefaultRunnerKind,
  resolveRunnerRoute,
} from '../routing'
import {
  AGENT_RUNNER_KINDS,
  DEFAULT_AGENT_RUNNER_CONFIG,
  LEGACY_RUNNER_KIND_ALIASES,
  normalizeRunnerConfig,
  normalizeRunnerKind,
} from '../types'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-runner-routing-'))
process.env.PAPER_FACTORY_ROOT_DIR = ROOT

after(() => {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* Windows 上 sqlite 句柄可能还占着，忽略 */
  }
})

function makeDataDir(label: string): string {
  const dir = path.join(ROOT, label)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function cleanEnv(): void {
  delete process.env.PAPER_FACTORY_DEFAULT_RUNNER
  delete process.env.PAPER_FACTORY_AGENT_RUNNERS
}

test('runnerRouting: 默认引擎是 claude_code（CLI-Only，没有内置循环）', () => {
  assert.deepEqual([...AGENT_RUNNER_KINDS], [
    'claude_code',
    'codex',
    'dsh',
    'antigravity',
    'custom_cli',
  ])
  assert.equal(DEFAULT_AGENT_RUNNER_CONFIG.kind, 'claude_code')
  assert.equal(DEFAULT_AGENT_RUNNER_CONFIG.execution_target, 'in_container')
  assert.deepEqual([...RUNNER_ROUTE_CHAIN], [
    'pipeline_role',
    'pipeline_group',
    'global_role',
    'global_group',
    'env_default',
    'global_default',
    'default_fallback',
  ])
  // 最低水位：source 诚实显示 default_fallback，配置就是默认引擎
  const fallback = defaultRunnerRoute({ roleId: 'peer_reviewer', group: 'review' })
  assert.equal(fallback.source, 'default_fallback')
  assert.equal(fallback.config.kind, 'claude_code')
  assert.equal(fallback.config.execution_target, 'in_container')
})

test('runnerRouting: 旧引擎名自动迁移（builtin → claude_code，deepseek_harness → dsh）', () => {
  assert.deepEqual(LEGACY_RUNNER_KIND_ALIASES, { builtin: 'claude_code', deepseek_harness: 'dsh' })
  assert.equal(normalizeRunnerKind('builtin'), 'claude_code')
  assert.equal(normalizeRunnerKind('deepseek_harness'), 'dsh')
  assert.equal(normalizeRunnerKind('dsh'), 'dsh')
  assert.equal(normalizeRunnerKind('nope'), null)
  assert.equal(normalizeRunnerConfig({ kind: 'builtin' } as never).kind, 'claude_code')
  assert.equal(normalizeRunnerConfig({ kind: 'deepseek_harness' } as never).kind, 'dsh')
  // 合法的新配置原样保留
  assert.equal(
    normalizeRunnerConfig({ kind: 'claude_code', execution_target: 'host_workspace' }).kind,
    'claude_code',
  )
})

test('runnerRouting: 优先级链 pipeline[role] > pipeline[group] > global[role] > global[group] > global[default] > default(claude_code)', () => {
  const global = {
    default: { kind: 'codex' as const },
    groups: { coding: { kind: 'claude_code' as const } },
    roles: { subset_coder: { kind: 'custom_cli' as const, command_template: 'run {{prompt_file}}' } },
  }
  const pipeline = {
    groups: { coding: { kind: 'antigravity' as const } },
    roles: { subset_coder: { kind: 'codex' as const, extra_args: ['--profile', 'pipeline'] } },
  }

  const both = resolveRunnerRoute({ roleId: 'subset_coder', group: 'coding', global, pipeline, env: {} })
  assert.equal(both.source, 'pipeline_role')
  assert.equal(both.config.kind, 'codex')
  assert.deepEqual(both.config.extra_args, ['--profile', 'pipeline'])

  const pipelineGroupOnly = resolveRunnerRoute({
    roleId: 'subset_coder',
    group: 'coding',
    global,
    pipeline: { groups: { coding: { kind: 'dsh' } } },
    env: {},
  })
  assert.equal(pipelineGroupOnly.source, 'pipeline_group')
  assert.equal(pipelineGroupOnly.config.kind, 'dsh')

  const globalRole = resolveRunnerRoute({ roleId: 'subset_coder', group: 'coding', global, pipeline: {}, env: {} })
  assert.equal(globalRole.source, 'global_role')
  assert.equal(globalRole.config.kind, 'custom_cli')

  const globalGroup = resolveRunnerRoute({
    roleId: 'baseline_coder',
    group: 'coding',
    global,
    pipeline: {},
    env: {},
  })
  assert.equal(globalGroup.source, 'global_group')
  assert.equal(globalGroup.config.kind, 'claude_code')

  const globalDefault = resolveRunnerRoute({
    roleId: 'peer_reviewer',
    group: 'review',
    global,
    pipeline: {},
    env: {},
  })
  assert.equal(globalDefault.source, 'global_default')
  assert.equal(globalDefault.config.kind, 'codex')

  const fallback = resolveRunnerRoute({ roleId: 'peer_reviewer', group: 'review', global: {}, pipeline: {}, env: {} })
  assert.equal(fallback.source, 'default_fallback')
  assert.equal(fallback.config.kind, 'claude_code')
  assert.equal(fallback.config.execution_target, 'in_container')
  assert.equal(fallback.chain[0], 'pipeline_role')
  assert.equal(fallback.chain[fallback.chain.length - 1], 'default_fallback')
})

test('runnerRouting: PAPER_FACTORY_DEFAULT_RUNNER 覆盖默认槽位（不影响角色/分组显式绑定）', () => {
  assert.equal(envDefaultRunnerKind({ PAPER_FACTORY_DEFAULT_RUNNER: 'codex' }), 'codex')
  assert.equal(envDefaultRunnerKind({ PAPER_FACTORY_DEFAULT_RUNNER: 'nope' }), null)
  // 旧名也能用（兼容旧部署的 .env）
  assert.equal(envDefaultRunnerKind({ PAPER_FACTORY_DEFAULT_RUNNER: 'builtin' }), 'claude_code')
  assert.equal(envDefaultRunnerKind({ PAPER_FACTORY_DEFAULT_RUNNER: 'deepseek_harness' }), 'dsh')

  const envDefault = resolveRunnerRoute({
    roleId: 'peer_reviewer',
    group: 'review',
    global: { default: { kind: 'dsh' } },
    pipeline: {},
    env: { PAPER_FACTORY_DEFAULT_RUNNER: 'claude_code' },
  })
  assert.equal(envDefault.source, 'env_default')
  assert.equal(envDefault.config.kind, 'claude_code')

  // 显式角色绑定仍然优先于环境变量
  const explicitRole = resolveRunnerRoute({
    roleId: 'subset_coder',
    group: 'coding',
    global: { roles: { subset_coder: { kind: 'codex' } } },
    pipeline: {},
    env: { PAPER_FACTORY_DEFAULT_RUNNER: 'claude_code' },
  })
  assert.equal(explicitRole.source, 'global_role')
  assert.equal(explicitRole.config.kind, 'codex')
})

test('runnerRouting: 预留位回落 claude_code；未知 / 旧 kind 一律收敛 claude_code（不抛、不炸流水线）', () => {
  const unknownKind = resolveRunnerRoute({
    roleId: 'subset_coder',
    group: 'coding',
    global: {},
    pipeline: { roles: { subset_coder: { kind: 'some_future_runner' } as never } },
    env: {},
  })
  assert.equal(unknownKind.source, 'pipeline_role')
  assert.equal(unknownKind.config.kind, 'claude_code', '非法 kind 归一成默认引擎')

  for (const kind of ['dsh', 'antigravity'] as const) {
    const route = resolveRunnerRoute({
      roleId: 'subset_coder',
      group: 'coding',
      global: {},
      pipeline: { roles: { subset_coder: { kind } } },
      env: {},
    })
    assert.equal(route.source, 'pipeline_role')
    assert.equal(route.config.kind, kind)
    assert.equal(route.warning, undefined)
  }

  const unknown = resolveRunnerRoute({
    roleId: 'subset_coder',
    group: 'coding',
    global: {},
    pipeline: { roles: { subset_coder: { kind: 'no-such-runner' } as never } },
    env: {},
  })
  assert.equal(unknown.config.kind, 'claude_code', '未知 kind 必须收敛成默认引擎而不是炸掉流水线')

  // 旧库里的 builtin 角色绑定：迁移成 claude_code 而不是「关掉 Runner」
  const legacy = resolveRunnerRoute({
    roleId: 'subset_coder',
    group: 'coding',
    global: {},
    pipeline: { roles: { subset_coder: { kind: 'builtin' } as never } },
    env: {},
  })
  assert.equal(legacy.source, 'pipeline_role')
  assert.equal(legacy.config.kind, 'claude_code')
})

test('runnerRouting: registry 只有外部 CLI，未注册 / 旧 kind 回落 claude_code', () => {
  cleanEnv()
  assert.deepEqual(
    listRunners().map((runner) => runner.kind),
    ['claude_code', 'codex', 'dsh', 'antigravity', 'custom_cli'],
  )
  assert.equal(DEFAULT_RUNNER.kind, 'claude_code')
  assert.equal(getRunner('codex').kind, 'codex')
  assert.equal(getRunner('dsh').kind, 'dsh')
  assert.equal(getRunner('not-a-runner').kind, 'claude_code')
  // 旧名也走迁移
  assert.equal(getRunner('builtin').kind, 'claude_code')
  assert.equal(getRunner('deepseek_harness').kind, 'dsh')

  // 容器内探测覆盖全部 5 种外部 CLI（不再有「没有二进制」的 builtin 特例）
  assert.deepEqual(
    [...CONTAINER_PROBE_KINDS],
    ['claude_code', 'codex', 'dsh', 'antigravity', 'custom_cli'],
  )
})

test('runnerRouting: runStepWithRunner 缺省 = claude_code + in_container，没有容器时显式失败（不静默降级）', async () => {
  cleanEnv()
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([])
    const input = makeStepInput(temp, llm, {
      role: {
        role_id: 'subset_coder',
        group: 'coding',
        system_prompt: '你是编码 Agent。',
        output_schema: { type: 'object', properties: { summary: { type: 'string' } } },
        temperature: 0,
      },
    })
    const result = await runStepWithRunner(input, null)
    assert.equal(result.finished, false)
    assert.equal(result.nextState, 'failed')
    // 失败原因是「容器内执行需要容器」这条显式错误，而不是偷偷跑了内置循环
    assert.match(String(result.error?.message ?? ''), /容器/)
    assert.equal(llm.requests.length, 0, 'CLI-Only：默认配置不会再去调内置 LLM 循环')
  } finally {
    temp.cleanup()
  }
})

test('runnerRouting: probeAllRunners 给出 /api/v1/runners 的条目形状（未安装 = available:false）', async () => {
  const missing = (name: string) => ({ binary: path.join(ROOT, `no-such-${name}-binary`) })
  const items = await probeAllRunners({
    codex: missing('codex'),
    claude_code: missing('claude'),
    dsh: missing('dsh'),
    antigravity: missing('antigravity'),
  })
  const byKind = new Map(items.map((item) => [item.kind as string, item]))

  assert.equal(byKind.has('builtin'), false, 'builtin 已彻底移除，不应出现在探测列表里')
  for (const kind of ['codex', 'claude_code', 'dsh', 'antigravity']) {
    const item = byKind.get(kind)
    assert.ok(item, `缺 ${kind} 探测结果`)
    assert.equal(item!.available, false, `${kind} 二进制不存在时必须 available:false`)
    assert.equal(typeof item!.message, 'string')
    for (const key of ['display_name', 'checked_at', 'features'] as const) {
      assert.ok(key in item!, `探测条目缺字段 ${key}`)
    }
    assert.equal(item!.features.host_workspace, true)
    assert.equal(item!.features.local_model_env, true)
  }
  assert.equal(byKind.get('dsh')?.display_name, 'DSH CLI（dsh）')

  // custom_cli 没配 command_template → 明确提示怎么配
  const custom = byKind.get('custom_cli')
  assert.ok(custom)
  assert.equal(custom!.available, false)
  assert.match(String(custom!.message), /command_template/)
})

test('runnerRouting: 配置中心读写 —— 分组/角色覆盖、优先级、脱敏、非法配置 422', () => {
  cleanEnv()
  const store = new ScientistStore(makeDataDir('store-config'))

  const view0 = store.getRunnerConfigView()
  assert.equal(view0.default.kind, 'claude_code', '缺省必须是默认引擎 claude_code')
  assert.equal(view0.default.execution_target, 'in_container')
  assert.deepEqual(view0.groups, {})
  assert.deepEqual(view0.roles, {})
  assert.deepEqual(view0.kinds, ['claude_code', 'codex', 'dsh', 'antigravity', 'custom_cli'])
  assert.deepEqual(view0.planned_kinds, [])
  assert.equal(view0.env_default, null)
  assert.equal('runners_disabled' in view0, false, 'Runner 层已不可关闭')

  const updated = store.updateRunnerConfig({
    groups: { coding: { kind: 'codex', binary: '/opt/codex', extra_args: ['--sandbox', 'workspace-write'] } },
    roles: { peer_reviewer: { kind: 'claude_code', env_overrides: { OPENAI_API_KEY: 'sk-real-secret' } } },
  })
  assert.equal(updated.groups.coding.kind, 'codex')
  assert.deepEqual(updated.groups.coding.extra_args, ['--sandbox', 'workspace-write'])
  assert.equal(updated.roles.peer_reviewer.kind, 'claude_code')
  // 脱敏：视图里看不到明文 key；把脱敏值写回也不会覆盖真值
  assert.equal(String(updated.roles.peer_reviewer.env_overrides?.OPENAI_API_KEY ?? '').includes('sk-real-secret'), false)
  store.updateRunnerConfig({
    roles: { peer_reviewer: updated.roles.peer_reviewer },
  })

  const codingRoute = store.resolveRunnerRouteFor({ roleId: 'subset_coder', group: 'coding' })
  assert.equal(codingRoute.source, 'global_group')
  assert.equal(codingRoute.config.kind, 'codex')
  assert.equal(codingRoute.config.binary, '/opt/codex')

  const reviewRoute = store.resolveRunnerRouteFor({ roleId: 'peer_reviewer', group: 'review' })
  assert.equal(reviewRoute.source, 'global_role')
  assert.equal(reviewRoute.config.kind, 'claude_code')
  assert.equal(
    reviewRoute.config.env_overrides?.OPENAI_API_KEY,
    'sk-real-secret',
    '脱敏值回写后必须保留真值（不能把密钥写成星号）',
  )

  const pipelineRoute = store.resolveRunnerRouteFor({
    roleId: 'subset_coder',
    group: 'coding',
    pipeline: { roles: { subset_coder: { kind: 'custom_cli', command_template: 'run {{prompt_file}}' } } },
  })
  assert.equal(pipelineRoute.source, 'pipeline_role')
  assert.equal(pipelineRoute.config.kind, 'custom_cli')

  const fallbackRoute = store.resolveRunnerRouteFor({ roleId: 'meta_reviewer', group: 'writing' })
  assert.equal(fallbackRoute.source, 'default_fallback')
  assert.equal(fallbackRoute.config.kind, 'claude_code')
  assert.equal(fallbackRoute.config.execution_target, 'in_container')

  // `dsh` 可以正常绑定为默认引擎
  const dshBound = store.updateRunnerConfig({ default: { kind: 'dsh' } })
  assert.equal(dshBound.default.kind, 'dsh')
  // 非法配置：未知 kind / custom_cli 缺模板 / 未知分组 / 未知角色
  assert.throws(() => store.updateRunnerConfig({ default: { kind: 'nope' } as never }), /未知 Runner/)
  assert.throws(() => store.updateRunnerConfig({ default: { kind: 'custom_cli' } }), /command_template/)
  assert.throws(() => store.updateRunnerConfig({ groups: { nope: { kind: 'codex' } } }), /未知角色分组/)
  assert.throws(() => store.updateRunnerConfig({ roles: { nope: { kind: 'codex' } } }), /未注册的子 Agent 角色/)

  // replace：清空后只剩**默认引擎**（不再有「恢复 builtin」的语义）
  const replaced = store.updateRunnerConfig({ replace: true })
  assert.equal(replaced.default.kind, 'claude_code', 'replace 复位到默认引擎 claude_code')
  assert.deepEqual(replaced.groups, {})
  assert.deepEqual(replaced.roles, {})
})

test('runnerRouting: 环境变量 PAPER_FACTORY_DEFAULT_RUNNER 在配置中心之上生效（默认槽位）', () => {
  cleanEnv()
  process.env.PAPER_FACTORY_DEFAULT_RUNNER = 'claude_code'
  try {
    const store = new ScientistStore(makeDataDir('store-env'))
    const view = store.getRunnerConfigView()
    assert.equal(view.env_default, 'claude_code')
    const route = store.resolveRunnerRouteFor({ roleId: 'meta_reviewer', group: 'writing' })
    assert.equal(route.source, 'env_default')
    assert.equal(route.config.kind, 'claude_code')
  } finally {
    cleanEnv()
  }
})

test('runnerRouting: 旧库行（builtin / deepseek_harness）加载时自动迁移并产出日志条目', () => {
  const state = createRunnerConfigState()
  const migrations = loadRunnerConfigRows(state, [
    { scope_key: '__default__', config_json: '{"kind":"builtin"}' },
    { scope_key: 'group:coding', config_json: '{"kind":"deepseek_harness"}' },
    { scope_key: 'role:peer_reviewer', config_json: '{"kind":"claude_code"}' },
  ])
  assert.deepEqual(migrations, [
    { scope_key: '__default__', from: 'builtin', to: 'claude_code' },
    { scope_key: 'group:coding', from: 'deepseek_harness', to: 'dsh' },
  ])
  assert.equal(state.runnerDefault.kind, 'claude_code')
  assert.equal(state.runnerGroups.get('coding')?.kind, 'dsh')
  assert.equal(state.runnerRoles.get('peer_reviewer')?.kind, 'claude_code')

  // 迁移后的旧库默认槽位仍然参与路由（source = global_default，kind = 默认引擎）
  const route = resolveRunnerRoute({
    roleId: 'meta_reviewer',
    group: 'writing',
    global: { default: state.runnerDefault },
    pipeline: {},
    env: {},
  })
  assert.equal(route.config.kind, 'claude_code')
  assert.equal(route.source, 'global_default')
})

test('runnerRouting: Runner 绑定持久化（旧库幂等迁移，重开库仍能读到）', () => {
  const dir = makeDataDir('db-persist')
  const dbPath = path.join(dir, 'test.db')

  const first = new PaperFactoryDb(dbPath)
  // 旧库模拟：先建库（含 pipelines 表），绑定为空
  assert.deepEqual(first.loadRunnerConfigRows(), [])
  first.replaceRunnerConfig(
    new Map<string, unknown>([
      ['__default__', { kind: 'codex' }],
      ['group:coding', { kind: 'claude_code', binary: '/opt/claude' }],
      ['role:peer_reviewer', { kind: 'custom_cli', command_template: 'run {{prompt_file}}' }],
    ]),
  )
  // 流水线 Runner 覆盖列必须存在（旧库靠 ensureColumn 补齐）
  const pipelineCols = (
    first.db.prepare('PRAGMA table_info(pipelines)').all() as Array<{ name?: string }>
  ).map((row) => String(row.name ?? ''))
  assert.ok(pipelineCols.includes('runner_overrides_json'))
  first.close()

  const second = new PaperFactoryDb(dbPath)
  const rows = second.loadRunnerConfigRows()
  second.close()
  const byKey = new Map(rows.map((row) => [row.scope_key, row.config_json]))
  assert.equal(rows.length, 3)
  assert.match(String(byKey.get('__default__')), /codex/)
  assert.match(String(byKey.get('group:coding')), /claude_code/)
  assert.match(String(byKey.get('role:peer_reviewer')), /command_template/)
})

// ---------------------------------------------------------------------------
// Phase 1 审查修复：`execution_target` 缺省口径统一（不再硬编码回落 host_workspace）
// ---------------------------------------------------------------------------

test('execution_target: 缺省跟随全局默认配置（in_container），显式值优先', async () => {
  const { resolveExecTarget } = await import('../containerExec')
  const { DEFAULT_AGENT_RUNNER_CONFIG } = await import('../types')

  // 没有显式值 → 跟随全局默认（DEFAULT_AGENT_RUNNER_CONFIG.execution_target）
  const noTarget: { execution_target?: 'host_workspace' | 'in_container' } = {}
  assert.equal(resolveExecTarget(noTarget), DEFAULT_AGENT_RUNNER_CONFIG.execution_target)
  assert.equal(resolveExecTarget(null), DEFAULT_AGENT_RUNNER_CONFIG.execution_target)
  assert.equal(resolveExecTarget(undefined), DEFAULT_AGENT_RUNNER_CONFIG.execution_target)

  // 显式值必须生效（两个方向都要能覆盖默认）
  assert.equal(resolveExecTarget({ execution_target: 'host_workspace' }), 'host_workspace')
  assert.equal(resolveExecTarget({ execution_target: 'in_container' }), 'in_container')

  // 归一化（路由）落库的配置一定带 execution_target（UI / 复现命令据此显示执行位置）
  const { normalizeRunnerConfig } = await import('../types')
  assert.equal(normalizeRunnerConfig({ kind: 'claude_code' }).execution_target, 'in_container')
  assert.equal(
    normalizeRunnerConfig({ kind: 'claude_code' }, { kind: 'codex', execution_target: 'host_workspace' })
      .execution_target,
    'host_workspace',
    '缺省继承 fallback（全局默认）的 execution_target',
  )
})
