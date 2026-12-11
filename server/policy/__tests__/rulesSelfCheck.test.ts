/** R6（§5.1）：默认规则文件的自检（写错一条 → 启动失败） */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  DEFAULT_RULES,
  DEFAULT_RULES_FILE,
  ExecPolicyLoadError,
  loadRules,
  loadRulesFromFile,
  selfCheckRules,
} from '../execPolicy'

test('rulesSelfCheck: 默认规则文件可通过形状校验 + match/not_match 自检', () => {
  const rules = loadRulesFromFile(DEFAULT_RULES_FILE)
  assert.ok(rules.length >= 40)
  assert.deepEqual(
    rules.map((rule) => rule.id),
    rules.map((rule) => rule.id).filter((id, index, list) => list.indexOf(id) === index),
    'id 必须唯一',
  )
  for (const decision of ['allow', 'prompt', 'forbidden'] as const) {
    assert.ok(rules.some((rule) => rule.decision === decision), `缺少 ${decision} 类规则`)
  }
  // 每条都带 justification（拒绝时回灌给模型）
  assert.ok(rules.every((rule) => (rule.justification ?? '').length > 0))
  selfCheckRules(DEFAULT_RULES, 'memory')
})

test('rulesSelfCheck: 故意写错一条 match → 抛错（启动失败）', () => {
  const broken = JSON.parse(fs.readFileSync(DEFAULT_RULES_FILE, 'utf-8')) as Array<Record<string, unknown>>
  const target = broken.find((rule) => rule.id === 'rm_root')
  assert.ok(target)
  target.match = ['ls -al'] // 这条永远不该命中 rm_root
  assert.throws(() => loadRules(broken, 'broken.json'), ExecPolicyLoadError)
})

test('rulesSelfCheck: 形状错误（缺 justification / 非法正则 / 重复 id）→ 抛错', () => {
  assert.throws(
    () => loadRules([{ id: 'x', pattern: ['ls'], decision: 'allow' }], 'no-justification.json'),
    ExecPolicyLoadError,
  )
  assert.throws(
    () =>
      loadRules(
        [{ id: 'y', pattern: ['ls'], decision: 'allow', justification: 'ok', arg_match: '(' }],
        'bad-regex.json',
      ),
    ExecPolicyLoadError,
  )
  assert.throws(
    () =>
      loadRules(
        [
          { id: 'dup', pattern: ['ls'], decision: 'allow', justification: 'a' },
          { id: 'dup', pattern: ['ls'], decision: 'allow', justification: 'b' },
        ],
        'dup-id.json',
      ),
    ExecPolicyLoadError,
  )
})

test('rulesSelfCheck: 非法 JSON → 启动失败', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-rules-')), 'bad.json')
  fs.writeFileSync(file, '[{"id": ', 'utf-8')
  assert.throws(() => loadRulesFromFile(file), ExecPolicyLoadError)
})

test('rulesSelfCheck: not_match 断言同样生效', () => {
  const broken = JSON.parse(fs.readFileSync(DEFAULT_RULES_FILE, 'utf-8')) as Array<Record<string, unknown>>
  const target = broken.find((rule) => rule.id === 'rm_force')
  assert.ok(target)
  target.not_match = ['rm -f a.log'] // 这条恰恰必须命中 → 自检失败
  assert.throws(() => loadRules(broken, 'not-match.json'), ExecPolicyLoadError)
})
