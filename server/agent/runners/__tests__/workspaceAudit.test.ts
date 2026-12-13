/**
 * Runner 层 · 只读角色工作区变更审计（纯函数，不需要真 git 仓库）
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isAuditIgnoredPath,
  newAuditViolations,
  parsePorcelainPaths,
  readOnlyViolationNote,
} from '../workspaceAudit'

test('parsePorcelainPaths：跳过 XY 前缀、处理重命名与删引号', () => {
  const raw = [
    ' M src/train.py',
    '?? notes/idea.md',
    'R  old/path.py -> new/path.py',
    '" M quoted file.py"',
    '',
  ].join('\n')
  assert.deepEqual(parsePorcelainPaths(raw), [
    'src/train.py',
    'notes/idea.md',
    'new/path.py',
    'quoted file.py',
  ])
})

test('newAuditViolations：只报新引入的改动，且排除 .pf/ 与已有脏文件', () => {
  const before = parsePorcelainPaths(' M src/already_dirty.py')
  const after = parsePorcelainPaths(
    [
      ' M src/already_dirty.py',
      ' M src/train.py',
      '?? .pf/runs/run_test/steps/s1/result.json',
      '?? .pf/tmp/s1/codex-home/config.toml',
    ].join('\n'),
  )
  assert.deepEqual(newAuditViolations(before, after), ['src/train.py'])
})

test('newAuditViolations：任一侧没有基线（非 git 仓库）→ 不报违规', () => {
  assert.deepEqual(newAuditViolations(null, ['src/train.py']), [])
  assert.deepEqual(newAuditViolations(['a.py'], null), [])
})

test('isAuditIgnoredPath / readOnlyViolationNote：路径排除与可读警告', () => {
  assert.equal(isAuditIgnoredPath('.pf/runs/x/result.json'), true)
  assert.equal(isAuditIgnoredPath('.pf'), true)
  assert.equal(isAuditIgnoredPath('./.pf/tmp/a/b'), true)
  assert.equal(isAuditIgnoredPath('src/train.py'), false)

  assert.equal(readOnlyViolationNote([]), null)
  const note = readOnlyViolationNote(['src/a.py', 'src/b.py']) ?? ''
  assert.match(note, /read_only_violation=2/)
  assert.match(note, /src\/a\.py, src\/b\.py/)
})
