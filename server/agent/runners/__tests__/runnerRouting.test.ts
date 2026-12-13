/**
 * Runner 层 · 路由优先级 + 配置中心持久化 + 探测
 *
 * 解析优先级（高 → 低）：
 * `pipeline[role] > pipeline[group] > global[role] > global[group] > global[__default__] > builtin`
 *
 * `GET /api/v1/runners` 与 `GET/PUT /api/v1/config/runners` 是薄封装，
 * 真正的实现在这里被逐个断言：`probeAllRunners` / `store.getRunnerConfigView` /
 * `store.updateRunnerConfig` / `store.resolveRunnerRouteFor`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { PaperFactoryDb } from '../../../db'
import { ScientistStore } from '../../../store'
import { makeFakeLlm, makeStepInput, makeTempWorkspace, toolCall } from '../../__tests__/helpers'
import { getRunner, listRunners, probeAllRunners, runStepWithRunner } from '../registry'
import { envDefaultRunnerKind, resolveRunnerRoute, runnersDisabled } from '../routing'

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

test('runnerRouting: 优先级链 pipeline[role] > pipeline[group] > global[role] > global[group] > global[default] > builtin', () => {
  const global = {
    default: { kind: 'codex' as const },
    groups: { coding: { kind: 'claude_code' as const } },
    roles: { subset_coder: { kind: 'custom_cli' as const, command_template: 'run {{prompt_file}}' } },
  }
  const pipeline = {
    groups: { coding: { kind: 'builtin' as const } },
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
    pipeline: { groups: { coding: { kind: 'builtin' as const } } },
    env: {},
  })
  assert.equal(pipelineGroupOnly.source, 'pipeline_group')
  assert.equal(pipelineGroupOnly.config.kind, 'builtin')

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
  assert.equal(fallback.source, 'builtin_fallback')
  assert.equal(fallback.config.kind, 'builtin')
  assert.deepEqual(fallback.chain[0], 'pipeline_role')
  assert.deepEqual(fallback.chain[fallback.chain.length - 1], 'builtin_fallback')
})

test('runnerRouting: PAPER_FACTORY_DEFAULT_RUNNER 覆盖默认槽位（不影响角色/分组显式绑定）', () => {
  assert.equal(envDefaultRunnerKind({ PAPER_FACTORY_DEFAULT_RUNNER: 'codex' }), 'codex')
  assert.equal(envDefaultRunnerKind({ PAPER_FACTORY_DEFAULT_RUNNER: 'nope' }), null)
  assert.equal(runnersDisabled({ PAPER_FACTORY_AGENT_RUNNERS: '0' }), true)
  assert.equal(runnersDisabled({ PAPER_FACTORY_AGENT_RUNNERS: '1' }), false)

  const envDefault = resolveRunnerRoute({
    roleId: 'peer_reviewer',
    group: 'review',
    global: { default: { kind: 'builtin' } },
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

test('runnerRouting: PAPER_FACTORY_AGENT_RUNNERS=0 一键回滚到 builtin（带 warning）', () => {
  const route = resolveRunnerRoute({
    roleId: 'subset_coder',
    group: 'coding',
    global: { default: { kind: 'codex' } },
    pipeline: { roles: { subset_coder: { kind: 'claude_code' } } },
    env: { PAPER_FACTORY_AGENT_RUNNERS: '0' },
  })
  assert.equal(route.config.kind, 'builtin')
  assert.equal(route.source, 'builtin_fallback')
  assert.match(String(route.warning), /PAPER_FACTORY_AGENT_RUNNERS/)
})

test('runnerRouting: deepseek_harness / antigravity 已是正式 Runner；未知 kind 仍收敛 builtin（不抛）', () => {
  for (const kind of ['deepseek_harness', 'antigravity'] as const) {
    const route = resolveRunnerRoute({
      roleId: 'subset_coder',
      group: 'coding',
      global: { default: { kind: 'builtin' } },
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
  assert.equal(unknown.config.kind, 'builtin', '未知 kind 必须收敛成 builtin 而不是炸掉流水线')
})

test('runnerRouting: registry 默认走 builtin，未注册 kind 也回落 builtin', async () => {
  cleanEnv()
  assert.deepEqual(
    listRunners().map((runner) => runner.kind),
    ['builtin', 'codex', 'claude_code', 'deepseek_harness', 'antigravity', 'custom_cli'],
  )
  assert.equal(getRunner('codex').kind, 'codex')
  assert.equal(getRunner('not-a-runner').kind, 'builtin')

  // 缺省配置 → 委托 runAgentStep（用脚本化假 LLM 走 submit_result 收尾）
  const temp = makeTempWorkspace()
  try {
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('c1', 'submit_result', { summary: '来自 builtin 循环' })] },
    ])
    const input = makeStepInput(temp, llm, {
      role: {
        role_id: 'subset_coder',
        group: 'coding',
        system_prompt: '你是编码 Agent。',
        output_schema: {
          type: 'object',
          required: ['summary'],
          properties: { summary: { type: 'string' } },
        },
        temperature: 0,
      },
    })
    const result = await runStepWithRunner(input, null)
    assert.equal(result.finished, true)
    assert.equal(result.finalPayload?.summary, '来自 builtin 循环')
    assert.equal(llm.requests.length, 1)
  } finally {
    temp.cleanup()
  }
})

test('runnerRouting: probeAllRunners 给出 /api/v1/runners 的条目形状（未安装 = available:false）', async () => {
  const items = await probeAllRunners({
    codex: { binary: path.join(ROOT, 'no-such-codex-binary') },
    claude_code: { binary: path.join(ROOT, 'no-such-claude-binary') },
  })
  const byKind = new Map(items.map((item) => [item.kind as string, item]))

  const builtin = byKind.get('builtin')
  assert.ok(builtin)
  assert.equal(builtin!.available, true)
  assert.equal(builtin!.binary, null)
  assert.equal(builtin!.version, 'in-process')

  for (const kind of ['codex', 'claude_code']) {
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

  // custom_cli 没配 command_template → 明确提示怎么配
  const custom = byKind.get('custom_cli')
  assert.ok(custom)
  assert.equal(custom!.available, false)
  assert.match(String(custom!.message), /command_template/)

  // 预留位也在列表里（前端能显示「未实现」而不是假装不存在）
  assert.ok(items.some((item) => String(item.kind) === 'deepseek_harness'))
  assert.ok(items.some((item) => String(item.kind) === 'antigravity'))
})

test('runnerRouting: 配置中心读写 —— 分组/角色覆盖、优先级、脱敏、非法配置 422', () => {
  cleanEnv()
  const store = new ScientistStore(makeDataDir('store-config'))

  const view0 = store.getRunnerConfigView()
  assert.equal(view0.default.kind, 'builtin', '缺省必须是 builtin（零破坏）')
  assert.deepEqual(view0.groups, {})
  assert.deepEqual(view0.roles, {})
  assert.deepEqual(view0.kinds, [
    'builtin',
    'codex',
    'claude_code',
    'deepseek_harness',
    'antigravity',
    'custom_cli',
  ])
  assert.deepEqual(view0.planned_kinds, [])
  assert.equal(view0.env_default, null)
  assert.equal(view0.runners_disabled, false)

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
  assert.equal(fallbackRoute.source, 'builtin_fallback')
  assert.equal(fallbackRoute.config.kind, 'builtin')

  // 新增的两个 Runner 现在可以正常绑定
  const antigravityBound = store.updateRunnerConfig({ default: { kind: 'antigravity' } })
  assert.equal(antigravityBound.default.kind, 'antigravity')
  // 非法配置：未知 kind / custom_cli 缺模板 / 未知分组 / 未知角色
  assert.throws(() => store.updateRunnerConfig({ default: { kind: 'nope' } as never }), /未知 Runner/)
  assert.throws(() => store.updateRunnerConfig({ default: { kind: 'custom_cli' } }), /command_template/)
  assert.throws(() => store.updateRunnerConfig({ groups: { nope: { kind: 'builtin' } } }), /未知角色分组/)
  assert.throws(() => store.updateRunnerConfig({ roles: { nope: { kind: 'builtin' } } }), /未注册的子 Agent 角色/)

  // replace：清空后只剩默认槽位
  const replaced = store.updateRunnerConfig({ default: { kind: 'codex' }, replace: true })
  assert.equal(replaced.default.kind, 'codex')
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
