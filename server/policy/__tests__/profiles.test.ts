/** R6（§5.1）：三档权限 + 26 角色映射 + 三层强制 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ROLE_ORDER } from '../../roles/registry'
import { YOLO } from '../../agent/runtime/policy'
import type { ToolCallRequest } from '../../agent/types'
import { createToolPolicy } from '../index'
import {
  PERMISSION_PROFILES,
  ROLE_PERMISSION_PROFILES,
  checkWritePath,
  isPathWritable,
  permissionProfileForRole,
  profileNameForRole,
} from '../profiles'

const call = (name: string, args: Record<string, unknown> = {}): ToolCallRequest => ({
  id: `call_${name}`,
  name,
  arguments: args,
})
const ctx = (roleId: string, group?: string) =>
  ({ role: { role_id: roleId, ...(group ? { group } : {}) }, cwd: '.' }) as never

test('profiles: 26 个角色都有档位（覆盖 ROLE_ORDER）', () => {
  assert.equal(ROLE_ORDER.length, 26)
  for (const roleId of ROLE_ORDER) {
    const name = profileNameForRole(roleId)
    assert.ok(PERMISSION_PROFILES[name], `${roleId} 的档位 ${name} 不存在`)
  }
  assert.equal(Object.keys(ROLE_PERMISSION_PROFILES).length, 26)
  // §3.4 表的三档分布：13 / 9 / 4
  const counts = Object.values(ROLE_PERMISSION_PROFILES).reduce<Record<string, number>>((acc, value) => {
    acc[value] = (acc[value] ?? 0) + 1
    return acc
  }, {})
  assert.deepEqual(counts, { read_only: 13, workspace_write: 9, danger_full_access: 4 })
})

test('profiles: read_only 档调用 apply_patch → forbidden（工具层）', async () => {
  const policy = createToolPolicy({ runtime: YOLO, role_id: 'peer_reviewer' })
  const decision = await policy.check(call('apply_patch', { path: 'paper/x.md', patch: '*** Begin Patch' }), ctx('peer_reviewer', 'review'))
  assert.equal(decision.decision, 'forbidden')
  if (decision.decision === 'forbidden') assert.match(decision.justification, /read_only/)
})

test('profiles: 写作档写 workspace/** → forbidden；写 paper/** → allow（写域）', async () => {
  const policy = createToolPolicy({ runtime: YOLO, role_id: 'initial_drafter' })
  const outside = await policy.check(call('apply_patch', { path: 'workspace/train.py' }), ctx('initial_drafter', 'writing'))
  assert.equal(outside.decision, 'forbidden')
  const inside = await policy.check(call('apply_patch', { path: 'paper/draft.md' }), ctx('initial_drafter', 'writing'))
  assert.equal(inside.decision, 'allow')
})

test('profiles: 编码档写工作区允许；写 /share 与系统目录一律拒绝', async () => {
  const policy = createToolPolicy({ runtime: YOLO, role_id: 'baseline_coder' })
  assert.equal((await policy.check(call('write_file', { path: 'workspace/a.py', content: 'x' }), ctx('baseline_coder', 'coding'))).decision, 'allow')
  const share = await policy.check(call('write_file', { path: '/share/models/a.bin' }), ctx('baseline_coder', 'coding'))
  assert.equal(share.decision, 'forbidden')
  const system = await policy.check(call('write_file', { path: '/etc/passwd' }), ctx('baseline_coder', 'coding'))
  assert.equal(system.decision, 'forbidden')
})

test('profiles: read_only 档的 exec 只放行查看类命令', async () => {
  const policy = createToolPolicy({ runtime: YOLO, role_id: 'peer_reviewer' })
  assert.equal((await policy.check(call('exec_command', { cmd: 'ls -al' }), ctx('peer_reviewer', 'review'))).decision, 'allow')
  const denied = await policy.check(call('exec_command', { cmd: 'pip install numpy' }), ctx('peer_reviewer', 'review'))
  assert.equal(denied.decision, 'forbidden')
})

test('profiles: 路径判定纯函数（glob + 目录本身 + 动态路径）', () => {
  const readOnly = permissionProfileForRole('peer_reviewer')
  assert.equal(isPathWritable(readOnly, 'paper/x.md'), false)
  assert.equal(checkWritePath(readOnly, 'paper/x.md').code, 'outside_profile')
  const coder = permissionProfileForRole('baseline_coder')
  assert.equal(isPathWritable(coder, 'artifacts/run/res.json'), true)
  assert.equal(isPathWritable(coder, 'configs/exp.yaml'), true)
  assert.equal(checkWritePath(coder, '/share/x').code, 'share_readonly')
  assert.equal(checkWritePath(coder, '$OUT/x.log').code, 'dynamic_path')
})
