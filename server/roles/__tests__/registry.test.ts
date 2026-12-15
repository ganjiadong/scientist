/**
 * R5 · Prompt 库注册表（规格 §5.1 `registry.test.ts`）
 *
 * 1. **26 段 prompt 与冻结快照一致**（R9 富化后的基线，防内容漂移）；
 * 2. front-matter 缺字段 → 抛错并指名文件；
 * 3. `output_schema` 不存在 → 抛错；
 * 4. `roles.ts` 的兼容导出与 registry 一致。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  KNOWN_TOOL_NAMES,
  OUTPUT_SCHEMA_NAMES,
  parseRolePrompt,
  ROLE_ORDER,
  ROLE_PROMPTS,
  RolePromptError,
} from '../registry'
import { AGENT_GROUPS, AGENT_ROLES, ROLE_MAP } from '../../roles'

const SNAPSHOT_PATH = path.join(process.cwd(), 'server', 'roles', '__tests__', 'prompts.snapshot.json')

function loadSnapshot(): { source: string; prompts: Record<string, string> } {
  return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf-8')) as {
    source: string
    prompts: Record<string, string>
  }
}

const BASE_LINES = [
  'role_id: subset_coder',
  'display_name: 子集编码器',
  'stage: 2',
  'group: coding',
  'workspace_scope: experiment',
  'description: x',
  'permission_profile: workspace_write',
  'can_spawn: []',
  'context_isolation: none',
  'allowed_tools: [read_file, submit_result]',
  'max_turns: 40',
  'max_wall_clock_ms: 1200000',
  'temperature: 0.2',
  'max_tokens: 4096',
  'output_schema: CoderResult',
]

function docWith(replace: (lines: string[]) => string[]): string {
  return ['---', ...replace([...BASE_LINES]), '---', '', '你是子集编码器。'].join('\n')
}

test('registry: 26 段 system prompt 与冻结快照一致（含全局 I/O 协议）', () => {
  const snapshot = loadSnapshot()
  const ids = Object.keys(snapshot.prompts)
  assert.equal(ids.length, 26, `快照应有 26 个 prompt，实际 ${ids.length}`)
  assert.equal(ROLE_PROMPTS.size, 26, `registry 应加载 26 个角色，实际 ${ROLE_PROMPTS.size}`)
  for (const id of ids) {
    const prompt = ROLE_PROMPTS.get(id)
    assert.ok(prompt, `registry 缺少角色：${id}`)
    assert.equal(
      prompt!.system_prompt,
      snapshot.prompts[id],
      `${id} 的 system prompt 与冻结快照不一致（内容漂移）`,
    )
  }
})

test('registry: 26 段 prompt 均注入全局工作区协议（/workspace + /share）', () => {
  for (const [id, prompt] of ROLE_PROMPTS) {
    assert.ok(prompt.system_prompt.includes('全局工作区与文件 I/O 协议'), `${id} 缺少全局 I/O 协议`)
    assert.ok(prompt.system_prompt.includes('/share'), `${id} 缺少 /share 共享目录说明`)
    assert.ok(prompt.system_prompt.includes('pf_share_pull'), `${id} 缺少共享目录拉取说明`)
  }
})

test('registry: roles.ts 兼容导出与 registry 完全一致（导出名不变）', () => {
  assert.equal(AGENT_ROLES.length, 26)
  assert.deepEqual(
    AGENT_ROLES.map((role) => role.role_id),
    ROLE_ORDER,
  )
  for (const role of AGENT_ROLES) {
    const prompt = ROLE_PROMPTS.get(role.role_id)!
    assert.equal(role.display_name, prompt.front_matter.display_name)
    assert.equal(role.stage, prompt.front_matter.stage)
    assert.equal(role.group, prompt.front_matter.group)
    assert.equal(role.default_system_prompt, prompt.system_prompt)
    assert.equal(role.default_temperature, prompt.front_matter.temperature)
    assert.equal(role.default_max_tokens, prompt.front_matter.max_tokens)
    assert.ok(AGENT_GROUPS.includes(role.group))
    assert.equal(ROLE_MAP.get(role.role_id)?.role_id, role.role_id)
  }
})

test('registry: front-matter 缺字段 → 启动失败并指名文件', () => {
  const text = docWith((lines) => lines.filter((line) => !line.startsWith('allowed_tools')))
  assert.throws(
    () => parseRolePrompt(text, '/tmp/prompts/broken_role.md'),
    (err: unknown) => {
      assert.ok(err instanceof RolePromptError)
      assert.ok((err as RolePromptError).message.includes('/tmp/prompts/broken_role.md'))
      assert.ok((err as RolePromptError).message.includes('allowed_tools'))
      return true
    },
  )
})

test('registry: output_schema 不存在 → 启动失败', () => {
  const text = docWith((lines) =>
    lines.map((line) => (line.startsWith('output_schema') ? 'output_schema: NotARealSchema' : line)),
  )
  assert.throws(
    () => parseRolePrompt(text, '/tmp/prompts/bad_schema.md'),
    (err: unknown) => {
      assert.ok(err instanceof RolePromptError)
      assert.ok((err as RolePromptError).message.includes('output_schema 不存在'))
      return true
    },
  )
})

test('registry: 未知工具名 / 未知 group 也会启动失败', () => {
  const badTool = docWith((lines) =>
    lines.map((line) =>
      line.startsWith('allowed_tools') ? 'allowed_tools: [rm_rf_everything]' : line,
    ),
  )
  assert.throws(() => parseRolePrompt(badTool, '/tmp/a.md'), /未知工具名/)
  const badGroup = docWith((lines) =>
    lines.map((line) => (line === 'group: coding' ? 'group: magic' : line)),
  )
  assert.throws(() => parseRolePrompt(badGroup, '/tmp/b.md'), /未知 group/)
  // 非法的 front-matter 写法（缩进行）→ 报错并带行号
  assert.throws(
    () => parseRolePrompt(['---', '  nested: nope', '---', '', '正文'].join('\n'), '/tmp/c.md'),
    /非法的缩进行/,
  )
})

test('registry: 每个角色的 allowed_tools 都是已知工具，且都能收尾', () => {
  for (const [id, prompt] of ROLE_PROMPTS) {
    for (const tool of prompt.front_matter.allowed_tools) {
      assert.ok(KNOWN_TOOL_NAMES.includes(tool), `${id} 声明了未知工具 ${tool}`)
    }
    assert.ok(prompt.front_matter.allowed_tools.includes('submit_result'), `${id} 缺 submit_result`)
    assert.ok(
      OUTPUT_SCHEMA_NAMES.includes(prompt.front_matter.output_schema),
      `${id} 的 output_schema 非法`,
    )
    assert.ok(prompt.front_matter.max_turns > 0)
    assert.ok(prompt.front_matter.max_wall_clock_ms > 0)
  }
})