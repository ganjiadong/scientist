/**
 * R8 · 角色能力契约（规格 §3.2 / §5.1 `manifest.test.ts`）
 *
 * 断言：
 * 1. 26 个角色的 manifest 完整（`permission_profile` / `can_spawn` / `context_isolation` / 预算）；
 * 2. `allowed_tools ⊆ permission_profile.tools`，矛盾 → 启动失败；
 * 3. `permission_profile` 必须等于 R6 档位表（防两份表漂移）；
 * 4. 没有 `can_spawn` 的角色**看不到** spawn 工具；
 * 5. `context_isolation: evidence_only` 正好是 5 个评审/审计角色；
 * 6. **26 段 prompt 正文一字未改**（R8 只加 front-matter 字段）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  CONTEXT_ISOLATION_MODES,
  parseRolePrompt,
  PERMISSION_PROFILE_NAMES,
  ROLE_ORDER,
  ROLE_PROMPTS,
  RolePromptError,
  validateRoleContracts,
} from '../registry'
import { PERMISSION_PROFILES, ROLE_PERMISSION_PROFILES } from '../../policy/profiles'
import {
  canSpawnRole,
  isDepthAllowed,
  MAX_SPAWN_DEPTH,
  SPAWN_TOOL_NAMES,
  spawnableRolesOf,
  spawnToolsForRole,
} from '../../agent/subagents/registry'

const SNAPSHOT_PATH = path.join(process.cwd(), 'server', 'roles', '__tests__', 'prompts.snapshot.json')

test('manifest: 26 角色 manifest 完整（档位 / 可派生 / 上下文隔离 / 预算）', () => {
  assert.equal(ROLE_PROMPTS.size, 26)
  for (const roleId of ROLE_ORDER) {
    const prompt = ROLE_PROMPTS.get(roleId)
    assert.ok(prompt, `缺少角色 ${roleId}`)
    const fm = prompt!.front_matter
    assert.ok(
      PERMISSION_PROFILE_NAMES.includes(fm.permission_profile),
      `${roleId} 的 permission_profile 非法：${fm.permission_profile}`,
    )
    assert.ok(Array.isArray(fm.can_spawn), `${roleId} 的 can_spawn 必须是数组`)
    assert.ok(
      (CONTEXT_ISOLATION_MODES as readonly string[]).includes(fm.context_isolation),
      `${roleId} 的 context_isolation 非法：${fm.context_isolation}`,
    )
    assert.ok(fm.max_turns > 0 && fm.max_wall_clock_ms > 0, `${roleId} 缺预算`)
    for (const child of fm.can_spawn) {
      assert.ok(ROLE_ORDER.includes(child), `${roleId} 的 can_spawn 指向未知角色 ${child}`)
    }
  }
})

test('manifest: allowed_tools ⊆ permission_profile.tools（26 角色逐个断言）', () => {
  for (const [roleId, prompt] of ROLE_PROMPTS) {
    const fm = prompt.front_matter
    const profile = PERMISSION_PROFILES[fm.permission_profile]
    assert.ok(profile, `${roleId} 的档位不存在`)
    for (const tool of fm.allowed_tools) {
      assert.ok(
        profile.tools.includes(tool),
        `${roleId} 声明的 ${tool} 不在档位 ${fm.permission_profile} 的能力面里`,
      )
    }
  }
})

test('manifest: 契约矛盾（read_only + 写工具）→ 启动失败并指名文件', () => {
  const text = [
    '---',
    'role_id: peer_reviewer',
    'display_name: 同行评审器',
    'stage: 5',
    'group: review',
    'workspace_scope: research',
    'description: x',
    'permission_profile: read_only',
    'can_spawn: []',
    'context_isolation: evidence_only',
    'allowed_tools: [read_file, write_file, submit_result]',
    'max_turns: 12',
    'max_wall_clock_ms: 360000',
    'temperature: 0.2',
    'max_tokens: 2560',
    'output_schema: PeerReview',
    '---',
    '',
    '正文',
  ].join('\n')
  assert.throws(
    () => parseRolePrompt(text, '/tmp/prompts/bad_contract.md'),
    (err: unknown) => {
      assert.ok(err instanceof RolePromptError)
      assert.ok((err as RolePromptError).message.includes('/tmp/prompts/bad_contract.md'))
      assert.ok((err as RolePromptError).message.includes('契约矛盾'))
      return true
    },
  )
})

test('manifest: 未知 permission_profile / 非数组 can_spawn / 未知 context_isolation → 启动失败', () => {
  const base = fs.readFileSync(path.join(process.cwd(), 'server', 'roles', 'prompts', 'peer_reviewer.md'), 'utf-8')
  assert.throws(
    () => parseRolePrompt(base.replace('permission_profile: read_only', 'permission_profile: root'), '/tmp/a.md'),
    /未知 permission_profile/,
  )
  assert.throws(
    () => parseRolePrompt(base.replace('can_spawn: []', 'can_spawn: peer_reviewer'), '/tmp/b.md'),
    /can_spawn 必须是数组写法/,
  )
  assert.throws(
    () => parseRolePrompt(base.replace('context_isolation: evidence_only', 'context_isolation: fresh'), '/tmp/c.md'),
    /未知 context_isolation/,
  )
})

test('manifest: permission_profile 必须与 R6 档位表一致（防两份表漂移）', () => {
  for (const [roleId, prompt] of ROLE_PROMPTS) {
    assert.equal(
      prompt.front_matter.permission_profile,
      ROLE_PERMISSION_PROFILES[roleId],
      `${roleId} 的 front-matter 档位与 R6 表不一致`,
    )
  }
  // 负例：手工塞一个矛盾条目 → validateRoleContracts 必须抛错
  const victim = ROLE_PROMPTS.get('peer_reviewer')!
  const broken = new Map(ROLE_PROMPTS)
  broken.set('peer_reviewer', {
    ...victim,
    front_matter: { ...victim.front_matter, permission_profile: 'workspace_write' },
  })
  assert.throws(() => validateRoleContracts(broken), /契约矛盾/)
})

test('manifest: 没有 can_spawn 的角色看不到 spawn 工具，白名单角色才看得到', () => {
  const spawners: string[] = []
  for (const [roleId, prompt] of ROLE_PROMPTS) {
    const tools = spawnToolsForRole(roleId)
    if (prompt.front_matter.can_spawn.length === 0) {
      assert.deepEqual(tools, [], `${roleId} 不应看到 spawn 工具`)
      // 硬编码调用也必须被拒（白名单是唯一判据）
      assert.equal(canSpawnRole(roleId, 'ablation_coder'), false)
    } else {
      spawners.push(roleId)
      assert.deepEqual(tools, [...SPAWN_TOOL_NAMES])
    }
  }
  assert.deepEqual(spawners, ['ablation_planner'], `唯一可派生角色应为 ablation_planner，实际 ${spawners}`)
  assert.deepEqual(spawnableRolesOf('ablation_planner'), ['ablation_coder'])
  assert.equal(canSpawnRole('ablation_planner', 'ablation_coder'), true)
  // 评审团不走 spawn（§3.2）：peer_reviewer 的 can_spawn 必须为空
  assert.deepEqual(spawnableRolesOf('peer_reviewer'), [])
})

test('manifest: 嵌套深度上限 2', () => {
  assert.equal(MAX_SPAWN_DEPTH, 2)
  assert.equal(isDepthAllowed(1), true)
  assert.equal(isDepthAllowed(2), true)
  assert.equal(isDepthAllowed(3), false)
})

test('manifest: context_isolation=evidence_only 正好是 5 个评审/审计角色', () => {
  const isolated = [...ROLE_PROMPTS.values()]
    .filter((prompt) => prompt.front_matter.context_isolation === 'evidence_only')
    .map((prompt) => prompt.role_id)
    .sort()
  assert.deepEqual(isolated, [
    'meta_reviewer',
    'method_code_auditor',
    'peer_reviewer',
    'ref_verifier',
    'spec_auditor',
  ])
})

test('manifest: 26 段 prompt 正文一字未改（R8 只加 front-matter 字段）', () => {
  const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf-8')) as {
    prompts: Record<string, string>
  }
  for (const [roleId, body] of Object.entries(snapshot.prompts)) {
    assert.equal(
      ROLE_PROMPTS.get(roleId)!.system_prompt,
      body,
      `${roleId} 的正文被改动了（R8 只允许改 front-matter）`,
    )
  }
})
