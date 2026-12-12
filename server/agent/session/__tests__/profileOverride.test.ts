/**
 * R5（§4）· per-agent 档位：**只允许收紧**
 *
 * 解析顺序：`agent_sessions.runtime_profile` → `ROLE_RUNTIME_OVERRIDES[role]` → run 级档位。
 * 关键约束：会话覆盖只能把档位变得更严；想放宽时返回 base 并给 `warning: 'profile_cannot_be_loosened'`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CONSERVATIVE_GRANULAR,
  PROFILE_CANNOT_BE_LOOSENED,
  READONLY_UNTRUSTED,
  YOLO,
  resolveSessionRuntimeProfile,
} from '../../runtime/policy'
import { makeSessionDb, makeSessionManager } from './harness'

test('profileOverride: 会话覆盖只能收紧（strict → readonly 生效，来源 = session）', () => {
  const resolution = resolveSessionRuntimeProfile(CONSERVATIVE_GRANULAR, 'subset_coder', 'readonly')
  assert.equal(resolution.profile.approval_policy, 'untrusted')
  assert.equal(resolution.profile.sandbox_mode, 'read_only')
  assert.equal(resolution.source, 'session')
  assert.equal(resolution.warning, undefined)
  assert.equal(resolution.requested, 'readonly')
  assert.deepEqual(resolution.loosened, [])
})

test('profileOverride: 放宽被拒（strict → yolo 不生效，返回 base + warning）', () => {
  const resolution = resolveSessionRuntimeProfile(CONSERVATIVE_GRANULAR, 'subset_coder', 'yolo')
  assert.equal(resolution.profile.approval_policy, CONSERVATIVE_GRANULAR.approval_policy)
  assert.equal(resolution.profile.sandbox_mode, CONSERVATIVE_GRANULAR.sandbox_mode)
  assert.equal(resolution.source, 'run', '没生效就不能自称 session 来源')
  assert.equal(resolution.warning, PROFILE_CANNOT_BE_LOOSENED)
  assert.ok(resolution.loosened.includes('approval_policy'), '被拒维度要能审计')
  assert.ok(resolution.loosened.includes('sandbox_mode'))
})

test('profileOverride: 未设覆盖时继承 run 级；角色级收紧（只读角色）仍然生效', () => {
  const inherited = resolveSessionRuntimeProfile(CONSERVATIVE_GRANULAR, 'subset_coder', null)
  assert.equal(inherited.source, 'run')
  assert.equal(inherited.profile.approval_policy, CONSERVATIVE_GRANULAR.approval_policy)
  assert.equal(inherited.profile.sandbox_mode, CONSERVATIVE_GRANULAR.sandbox_mode)
  assert.equal(inherited.warning, undefined)

  // 评审类角色天然只读（ROLE_RUNTIME_OVERRIDES），来源标 role
  const roleTightened = resolveSessionRuntimeProfile(YOLO, 'peer_reviewer', null)
  assert.equal(roleTightened.source, 'role')
  assert.equal(roleTightened.profile.sandbox_mode, 'read_only')
  assert.equal(roleTightened.profile.approval_policy, 'never', 'yolo 的「不打断」不被角色覆盖改写')

  // 会话覆盖比角色覆盖更严时，来源仍是 session
  const sessionStricter = resolveSessionRuntimeProfile(YOLO, 'peer_reviewer', 'readonly')
  assert.equal(sessionStricter.source, 'session')
  assert.equal(sessionStricter.profile.approval_policy, READONLY_UNTRUSTED.approval_policy)
  assert.equal(sessionStricter.profile.sandbox_mode, 'read_only')
})

test('profileOverride: 非法覆盖名不生效（不会静默回退到 yolo）', () => {
  const resolution = resolveSessionRuntimeProfile(CONSERVATIVE_GRANULAR, 'subset_coder', 'not-a-profile')
  assert.equal(resolution.profile.approval_policy, CONSERVATIVE_GRANULAR.approval_policy)
  assert.equal(resolution.profile.sandbox_mode, CONSERVATIVE_GRANULAR.sandbox_mode)
  assert.equal(resolution.source, 'run')
  assert.equal(resolution.warning, undefined, '非法值不是「放宽」，不给放宽告警')
})

test('profileOverride: 会话覆盖只影响该会话（A=readonly，B 仍继承 run）', async () => {
  const temp = makeSessionDb('pf-r5-profile-')
  try {
    const { manager, registry } = makeSessionManager(temp.db, {
      // run 级 base 固定成 strict，便于断言「收紧 / 放宽」
      deps: { getBaseRuntimeProfile: () => ({ ...CONSERVATIVE_GRANULAR }) },
    })
    const sessionA = await manager.createSession({
      projectId: 'proj_profile',
      pipelineId: 'run_profile',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
    })
    const sessionB = await manager.createSession({
      projectId: 'proj_profile',
      pipelineId: 'run_profile',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder_copy',
      scopeKey: '__run__',
      attemptNo: 1,
    })

    // B 没设覆盖 → 继承 run
    const beforeB = manager.sessionView(registry.load(sessionB.id)!)
    assert.equal(beforeB.runtime_profile, null)
    assert.equal(beforeB.effective_profile.source, 'run')
    assert.equal(beforeB.effective_profile.approval_policy, CONSERVATIVE_GRANULAR.approval_policy)

    // A 收紧到 readonly
    const tightened = manager.setRuntimeProfile(sessionA.id, 'readonly')
    assert.equal(tightened.warning, undefined)
    assert.equal(tightened.session.runtime_profile, 'readonly')
    assert.equal(tightened.session.effective_profile.source, 'session')
    assert.equal(tightened.session.effective_profile.sandbox_mode, 'read_only')
    assert.equal(tightened.session.effective_profile.approval_policy, 'untrusted')

    // B 完全没被带动
    const afterB = manager.sessionView(registry.load(sessionB.id)!)
    assert.equal(afterB.runtime_profile, null)
    assert.equal(afterB.effective_profile.source, 'run')
    assert.equal(afterB.effective_profile.sandbox_mode, CONSERVATIVE_GRANULAR.sandbox_mode)
  } finally {
    temp.cleanup()
  }
})

test('profileOverride: PATCH 放宽被拒 → 值留档但生效值不变，响应带 warning', async () => {
  const temp = makeSessionDb('pf-r5-profile-warn-')
  try {
    const { manager, registry } = makeSessionManager(temp.db, {
      deps: { getBaseRuntimeProfile: () => ({ ...CONSERVATIVE_GRANULAR }) },
    })
    const session = await manager.createSession({
      projectId: 'proj_profile2',
      pipelineId: 'run_profile2',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
    })

    const rejected = manager.setRuntimeProfile(session.id, 'yolo')
    assert.equal(rejected.warning, PROFILE_CANNOT_BE_LOOSENED)
    assert.equal(rejected.session.runtime_profile, 'yolo', '请求值留档（意图可审计）')
    assert.equal(
      rejected.session.effective_profile.sandbox_mode,
      CONSERVATIVE_GRANULAR.sandbox_mode,
      '生效值仍然是 base（放宽无效）',
    )
    assert.equal(rejected.session.effective_profile.source, 'run')
    assert.equal(rejected.session.effective_profile.warning, PROFILE_CANNOT_BE_LOOSENED)

    // 清空覆盖 → 完全回到 run
    const cleared = manager.setRuntimeProfile(session.id, null)
    assert.equal(cleared.session.runtime_profile, null)
    assert.equal(cleared.session.effective_profile.source, 'run')
  } finally {
    temp.cleanup()
  }
})

test('profileOverride: 会话 execution_mode 覆盖（PATCH mode）+ 生效来源回显', async () => {
  const temp = makeSessionDb('pf-r5-mode-')
  try {
    const { manager } = makeSessionManager(temp.db, {
      deps: { getRunExecutionMode: () => 'auto' },
    })
    const session = await manager.createSession({
      projectId: 'proj_mode',
      pipelineId: 'run_mode',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'attached',
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
    })
    assert.equal(session.execution_mode, null)
    const inherit = manager.sessionView(session)
    assert.equal(inherit.effective_execution_mode, 'auto')
    assert.equal(inherit.execution_mode_source, 'run')

    const manual = manager.setExecutionMode(session.id, 'manual')
    assert.equal(manual.execution_mode, 'manual')
    assert.equal(manual.effective_execution_mode, 'manual')
    assert.equal(manual.execution_mode_source, 'session')

    const backToInherit = manager.setExecutionMode(session.id, null)
    assert.equal(backToInherit.execution_mode, null)
    assert.equal(backToInherit.execution_mode_source, 'run')
  } finally {
    temp.cleanup()
  }
})
