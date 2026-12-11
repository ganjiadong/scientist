/**
 * R8 · 分支隔离 dir 模式（规格 §5.1 `branchIsolation.test.ts`）
 * 1. 两个分支同名文件互不影响；
 * 2. 合并后主工作区内容 = 选中分支；
 * 3. 目标文件已有不同内容 → 写 `.conflict`，不覆盖（§6）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  branchRoot,
  createBranchWorkspace,
  describeMerge,
  mergeBranch,
  resolveBranchIsolationMode,
  BRANCH_ISOLATION_ENV,
} from '../isolation'

function tempTaskDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pf-branch-'))
}

test('branchIsolation: 两个分支同名文件互不影响', () => {
  const taskDir = tempTaskDir()
  const ideaA = createBranchWorkspace(taskDir, 'idea_1')
  const ideaB = createBranchWorkspace(taskDir, 'idea_2')
  ideaA.applyPatch('workspace/train.py', '', 'lr = 1e-4\n', true)
  ideaB.applyPatch('workspace/train.py', '', 'lr = 3e-4\n', true)

  assert.equal(fs.readFileSync(path.join(branchRoot(taskDir, 'idea_1'), 'workspace/train.py'), 'utf8').trim(), 'lr = 1e-4')
  assert.equal(fs.readFileSync(path.join(branchRoot(taskDir, 'idea_2'), 'workspace/train.py'), 'utf8').trim(), 'lr = 3e-4')
  // 分支根互不相同，也不在主工作区里
  assert.notEqual(ideaA.rootDir, ideaB.rootDir)
  assert.ok(ideaA.rootDir.includes(path.join('branches', 'idea_1')))
})

test('branchIsolation: 合并后主工作区内容 = 选中分支', () => {
  const taskDir = tempTaskDir()
  const branch = createBranchWorkspace(taskDir, 'idea_2')
  branch.applyPatch('workspace/train.py', '', 'lr = 3e-4\n', true)
  branch.applyPatch('paper/main.tex', '', '\\section{Method}\n', true)

  const merged = mergeBranch({
    fromRoot: branchRoot(taskDir, 'idea_2'),
    toRoot: taskDir,
  })
  assert.equal(merged.conflicts.length, 0)
  assert.deepEqual(merged.copied.sort(), ['paper/main.tex', 'workspace/train.py'])
  assert.equal(fs.readFileSync(path.join(taskDir, 'workspace/train.py'), 'utf8').trim(), 'lr = 3e-4')
  assert.ok(describeMerge(merged).includes('idea_2'))
})

test('branchIsolation: 冲突写 .conflict 并保留双方（默认不覆盖）', () => {
  const taskDir = tempTaskDir()
  fs.mkdirSync(path.join(taskDir, 'workspace'), { recursive: true })
  fs.writeFileSync(path.join(taskDir, 'workspace/train.py'), 'lr = 1e-4\n', 'utf8')
  const branch = createBranchWorkspace(taskDir, 'idea_3')
  branch.applyPatch('workspace/train.py', '', 'lr = 3e-4\n', true)

  const merged = mergeBranch({ fromRoot: branchRoot(taskDir, 'idea_3'), toRoot: taskDir })
  assert.deepEqual(merged.conflicts, ['workspace/train.py'])
  assert.equal(merged.copied.length, 0)
  assert.equal(fs.readFileSync(path.join(taskDir, 'workspace/train.py'), 'utf8').trim(), 'lr = 1e-4')
  assert.equal(fs.readFileSync(path.join(taskDir, 'workspace/train.py.conflict'), 'utf8').trim(), 'lr = 3e-4')

  // overwrite=true 时才直接覆盖（供“选中分支胜出”的显式场景）
  const forced = mergeBranch({ fromRoot: branchRoot(taskDir, 'idea_3'), toRoot: taskDir, overwrite: true })
  assert.deepEqual(forced.copied, ['workspace/train.py'])
  assert.equal(fs.readFileSync(path.join(taskDir, 'workspace/train.py'), 'utf8').trim(), 'lr = 3e-4')
})

test('branchIsolation: 非法 scope_id 拒绝（防目录穿越）', () => {
  const taskDir = tempTaskDir()
  assert.throws(() => branchRoot(taskDir, '../etc'), /scope_id 含非法字符/)
})

test('branchIsolation: 模式开关 dir 默认、container 明确“未实现”', () => {
  assert.equal(resolveBranchIsolationMode({}), 'dir')
  assert.equal(resolveBranchIsolationMode({ [BRANCH_ISOLATION_ENV]: 'dir' }), 'dir')
  assert.equal(resolveBranchIsolationMode({ [BRANCH_ISOLATION_ENV]: 'container' }), 'container')
  assert.throws(() => resolveBranchIsolationMode({ [BRANCH_ISOLATION_ENV]: 'magic' }), /非法/)
  const previous = process.env[BRANCH_ISOLATION_ENV]
  process.env[BRANCH_ISOLATION_ENV] = 'container'
  try {
    assert.throws(() => createBranchWorkspace(tempTaskDir(), 'idea_1'), /本轮未实现/)
  } finally {
    if (previous === undefined) delete process.env[BRANCH_ISOLATION_ENV]
    else process.env[BRANCH_ISOLATION_ENV] = previous
  }
})
