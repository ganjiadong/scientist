/**
 * R2B · 档位模型（§4.1 / §3.1–3.3 / §6.1）
 *
 * 断言：默认 yolo = `never + danger_full_access`；角色覆盖只能收紧；
 * `granular` 全 false 时 prompt 规则被**自动拒绝并回灌**；`never` 档下 prompt/forbidden 都不产生人审。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { RoleManifest, ToolCallRequest } from '../../types'
import {
  CONSERVATIVE_GRANULAR,
  createRuntimeToolPolicy,
  DEFAULT_POLICY_RULES,
  evaluateRuntimePolicy,
  isLegacyRuntime,
  READONLY_UNTRUSTED,
  resolveRuntimeProfile,
  RUNTIME_PROFILE_ENV,
  runtimeProfileForRole,
  STRICT_HUMAN,
  YOLO,
  type PolicyAuditEvent,
  type RuntimeProfile,
} from '../policy'

function call(name: string, args: Record<string, unknown> = {}): ToolCallRequest {
  return { id: `call_${name}`, name, arguments: args }
}

function exec(cmd: string): ToolCallRequest {
  return call('exec_command', { cmd })
}

test('runtimeProfile: 默认解析为 never + danger_full_access（yolo）', () => {
  const profile = resolveRuntimeProfile({})
  assert.equal(profile.approval_policy, 'never')
  assert.equal(profile.sandbox_mode, 'danger_full_access')
  assert.equal(profile.name, 'yolo')
  assert.deepEqual(
    { approval: YOLO.approval_policy, sandbox: YOLO.sandbox_mode },
    { approval: 'never', sandbox: 'danger_full_access' },
  )
})

test('runtimeProfile: PAPER_FACTORY_RUNTIME_PROFILE=strict → granular + workspace_write（全 false）', () => {
  const profile = resolveRuntimeProfile({ [RUNTIME_PROFILE_ENV]: 'strict' })
  assert.equal(profile.approval_policy, 'granular')
  assert.equal(profile.sandbox_mode, 'workspace_write')
  assert.deepEqual(profile.granular, {
    rules: false,
    sandbox_approval: false,
    request_permissions: false,
  })
  assert.deepEqual(CONSERVATIVE_GRANULAR.granular, profile.granular)
})

test('runtimeProfile: readonly / legacy 预设', () => {
  const readonly = resolveRuntimeProfile({ [RUNTIME_PROFILE_ENV]: 'readonly' })
  assert.equal(readonly.approval_policy, 'untrusted')
  assert.equal(readonly.sandbox_mode, 'read_only')
  assert.equal(readonly.name, 'readonly')

  const legacy = resolveRuntimeProfile({ [RUNTIME_PROFILE_ENV]: 'legacy' })
  assert.equal(isLegacyRuntime(legacy), true)
  assert.equal(isLegacyRuntime(readonly), false)
  assert.equal(isLegacyRuntime(YOLO), false)
  assert.deepEqual(READONLY_UNTRUSTED.granular, undefined)
})

test('runtimeProfile: 角色覆盖生效（评审/审计类只读），且只能收紧不能提升', () => {
  const base = resolveRuntimeProfile({}, { role_id: 'method_code_auditor' })
  assert.equal(base.sandbox_mode, 'read_only')
  assert.equal(base.approval_policy, 'never')
  assert.equal(base.source, 'role_override')

  // read_only 起步时，普通角色不能把沙箱提升回 danger_full_access
  const fromReadonly = runtimeProfileForRole(READONLY_UNTRUSTED, 'subset_coder')
  assert.equal(fromReadonly.sandbox_mode, 'read_only')

  // coding 角色不命中覆盖表 → 保持 run 档位
  const coder = resolveRuntimeProfile({}, { role_id: 'subset_coder' })
  assert.equal(coder.sandbox_mode, 'danger_full_access')
})

test('runtimeProfile: run 级显式覆盖优先于 env', () => {
  const profile = resolveRuntimeProfile(
    { [RUNTIME_PROFILE_ENV]: 'strict' },
    { approval_policy: 'on_request', sandbox_mode: 'workspace_write' },
  )
  assert.equal(profile.approval_policy, 'on_request')
  assert.equal(profile.source, 'run_override')
  assert.equal(STRICT_HUMAN.approval_policy, 'on_request')
})

test('policy: never 档下 prompt 规则被转成「工具错误 + justification 回灌」，不产生人审', () => {
  const evaluation = evaluateRuntimePolicy(YOLO, exec('sudo apt-get install -y htop'))
  assert.equal(evaluation.decision.decision, 'forbidden')
  assert.equal(evaluation.rule_id, 'sudo')
  if (evaluation.decision.decision === 'forbidden') {
    assert.match(evaluation.decision.justification, /提权命令需要人工确认/)
    assert.match(evaluation.decision.justification, /never 档/)
    assert.match(evaluation.decision.justification, /回灌/)
  }
  assert.equal(evaluation.audit?.type, 'policy_denied')
})

test('policy: never 档下 forbidden 规则直接拒绝（rm -rf / / docker exec）', () => {
  for (const [cmd, ruleId] of [
    ['rm -rf /', 'rm_root'],
    ['docker exec -it abc sh', 'nested_docker'],
  ] as const) {
    const evaluation = evaluateRuntimePolicy(YOLO, exec(cmd))
    assert.equal(evaluation.decision.decision, 'forbidden', cmd)
    assert.equal(evaluation.rule_id, ruleId)
  }
  // 常规命令放行（yolo 不等于全部拒绝）
  assert.equal(evaluateRuntimePolicy(YOLO, exec('python workspace/train.py')).decision.decision, 'allow')
  assert.equal(evaluateRuntimePolicy(YOLO, exec('pip install -r requirements.txt')).decision.decision, 'allow')
})

test('policy: granular 全 false 时 prompt 规则被自动拒绝并回灌（不弹给用户）', () => {
  const evaluation = evaluateRuntimePolicy(CONSERVATIVE_GRANULAR, exec('sudo ls'))
  assert.equal(evaluation.decision.decision, 'forbidden')
  if (evaluation.decision.decision === 'forbidden') {
    assert.match(evaluation.decision.justification, /granular 档 rules=false/)
    assert.match(evaluation.decision.justification, /自动拒绝/)
  }
})

test('policy: on_request 档保留 prompt（唯一的人审通道）', () => {
  const evaluation = evaluateRuntimePolicy(STRICT_HUMAN, exec('sudo ls'))
  assert.equal(evaluation.decision.decision, 'prompt')
})

test('policy: 未命中规则在 never 档 allow 但发 policy_unmatched 审计', async () => {
  const audits: PolicyAuditEvent[] = []
  const policy = createRuntimeToolPolicy(YOLO, { onAudit: (event) => audits.push(event) })
  const role = { role_id: 'subset_coder' } as RoleManifest
  const decision = await policy.check(exec('python -c "print(1)"'), { role, cwd: '.' })
  assert.deepEqual(decision, { decision: 'allow' })
  assert.equal(audits.length, 1)
  assert.equal(audits[0].type, 'policy_unmatched')
  assert.equal(audits[0].rule_id, null)
  assert.equal(audits[0].approval_policy, 'never')
  assert.equal(audits[0].sandbox_mode, 'danger_full_access')
})

test('policy: untrusted + read_only 档只放行显式规则，写工具一律拒绝', async () => {
  const role = { role_id: 'peer_reviewer' } as RoleManifest
  const policy = createRuntimeToolPolicy(READONLY_UNTRUSTED, {
    rules: [{ id: 'ls_ok', pattern: /^ls\b/, decision: 'allow', justification: '只读列目录' }],
  })
  const writeDecision = await policy.check(call('write_file', { path: 'a.py', content: 'x=1' }), {
    role,
    cwd: '.',
  })
  assert.equal(writeDecision.decision, 'forbidden')

  // 未命中白名单 → 需批准 → 无人工通道 → 回灌拒绝
  const unmatched = await policy.check(exec('python -c "print(1)"'), { role, cwd: '.' })
  assert.equal(unmatched.decision, 'forbidden')

  // 命中显式 allow 规则 + 非破坏性命令 → 放行
  const allowed = await policy.check(exec('ls -al /workspace'), { role, cwd: '.' })
  assert.equal(allowed.decision, 'allow')

  // 只读档下 pip install 被沙箱档拦下（即使命中 allow 规则）
  const pip = await policy.check(exec('pip install numpy'), { role, cwd: '.' })
  assert.equal(pip.decision, 'forbidden')
})

test('policy: read_only 档拦住会改工作区的命令（rm/cp/pip install 已被显式规则放行除外）', () => {
  const readOnly: RuntimeProfile = { approval_policy: 'never', sandbox_mode: 'read_only' }
  assert.equal(evaluateRuntimePolicy(readOnly, exec('rm -rf workspace/tmp')).decision.decision, 'forbidden')
  assert.equal(evaluateRuntimePolicy(readOnly, exec('ls -al')).decision.decision, 'allow')
  assert.equal(evaluateRuntimePolicy(readOnly, exec('git commit -m x')).decision.decision, 'forbidden')
})

test('policy: 规则表本身可被 R6 替换（rules 覆盖）', () => {
  const evaluation = evaluateRuntimePolicy(
    YOLO,
    exec('echo hi'),
    { rules: [{ id: 'custom_echo', pattern: /^echo/, decision: 'forbidden', justification: '禁 echo' }] },
  )
  assert.equal(evaluation.decision.decision, 'forbidden')
  assert.equal(evaluation.rule_id, 'custom_echo')
  assert.ok(DEFAULT_POLICY_RULES.length >= 8)
})
