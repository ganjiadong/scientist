/**
 * Phase 5 · 步骤级 Git Snapshot（非侵入式）与一键回滚
 *
 * 锁死的语义：
 * 1. 非 Git 工作区 / 空仓库 → **静默跳过**（`skipped: true`，不报错）；
 * 2. 干净工作区 → 快照指向 `HEAD`；有未提交改动 → 指向 `git stash create` 的临时提交；
 * 3. **非侵入**：不动 `HEAD`、不动分支 ref、不动暂存区（脏改动仍在）；
 * 4. 回滚：恢复到快照时的工作树，**保留 `.pf/` 平台目录**，并先把当前脏状态打保险快照。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import {
  createWorkspaceSnapshot,
  isGitWorktree,
  postDiffStat,
  rollbackWorkspaceToSnapshot,
} from '../workspaceSnapshot'

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 失败: ${result.stderr}`)
  return String(result.stdout ?? '').trim()
}

function makeRepo(): string {
  const root = tempDir('pf-snap-')
  git(root, ['init', '-q'])
  git(root, ['config', 'user.email', 'pf@example.com'])
  git(root, ['config', 'user.name', 'Paper Factory'])
  git(root, ['config', 'commit.gpgsign', 'false'])
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'train.py'), 'print("v1")\n')
  fs.writeFileSync(path.join(root, '.gitignore'), '.pf/\n')
  git(root, ['add', '.'])
  git(root, ['commit', '-q', '-m', 'init'])
  return root
}

test('workspaceSnapshot: 非 Git 目录静默跳过（不抛错、不建 ref）', () => {
  const root = tempDir('pf-nogit-')
  try {
    assert.equal(isGitWorktree(root), false)
    const snapshot = createWorkspaceSnapshot(root, { runId: 'run_1', stepKey: 'subset_coder__s2' })
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.skipped, true)
    assert.equal(snapshot.ref, null)
    assert.match(String(snapshot.reason), /not_a_git_worktree/)
    assert.equal(postDiffStat(root, 'refs/pf/snapshots/x/y'), null)
    // 回滚在非 Git 目录上给可读错误（调用方 400，不是 500）
    const rolled = rollbackWorkspaceToSnapshot(root, 'refs/pf/snapshots/x/y')
    assert.equal(rolled.ok, false)
    assert.match(String(rolled.error), /not_a_git_worktree/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('workspaceSnapshot: 干净工作区 → 指向 HEAD，且不改动 HEAD / 分支', () => {
  const root = makeRepo()
  try {
    const head = git(root, ['rev-parse', 'HEAD'])
    const snapshot = createWorkspaceSnapshot(root, { runId: 'run_1', stepKey: 'subset_coder__s2' })
    assert.equal(snapshot.ok, true)
    assert.equal(snapshot.skipped, false)
    assert.equal(snapshot.dirty, false)
    assert.equal(snapshot.commit, head)
    assert.equal(snapshot.ref, 'refs/pf/snapshots/run_1/subset_coder__s2')
    assert.equal(git(root, ['rev-parse', snapshot.ref as string]), head)
    // 非侵入：HEAD 不变
    assert.equal(git(root, ['rev-parse', 'HEAD']), head)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('workspaceSnapshot: 有未提交改动 → 快照记录当前工作树，HEAD / 暂存区保持原样', () => {
  const root = makeRepo()
  try {
    const beforeHead = git(root, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(root, 'src', 'train.py'), 'print("v2-dirty")\n')

    const snapshot = createWorkspaceSnapshot(root, { runId: 'run_1', stepKey: 'subset_coder__s2' })
    assert.equal(snapshot.dirty, true)
    assert.notEqual(snapshot.commit, beforeHead, '脏工作区应记录 stash 提交（含未提交内容）')
    assert.equal(snapshot.ref, 'refs/pf/snapshots/run_1/subset_coder__s2')

    // 非侵入：HEAD 未变、工作区改动仍在（没被 stash 走）
    assert.equal(git(root, ['rev-parse', 'HEAD']), beforeHead)
    assert.match(fs.readFileSync(path.join(root, 'src', 'train.py'), 'utf8'), /v2-dirty/)
    assert.match(git(root, ['status', '--porcelain']), /src\/train\.py/)

    // 快照里确实含 v2（不是 HEAD 的 v1）
    const snapshotBlob = git(root, ['show', `${snapshot.commit}:src/train.py`])
    assert.match(snapshotBlob, /v2-dirty/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('workspaceSnapshot: 步骤后的 post_diff_stat 只统计本步改动（排除 .pf/）', () => {
  const root = makeRepo()
  try {
    const snapshot = createWorkspaceSnapshot(root, { runId: 'run_1', stepKey: 'subset_coder__s2' })
    assert.equal(postDiffStat(root, snapshot.ref), null, '没改动时返回 null')

    fs.writeFileSync(path.join(root, 'src', 'train.py'), 'print("v3")\n')
    fs.writeFileSync(path.join(root, 'src', 'eval.py'), 'print("eval")\n')
    fs.mkdirSync(path.join(root, '.pf', 'runs', 'run_1'), { recursive: true })
    fs.writeFileSync(path.join(root, '.pf', 'runs', 'run_1', 'result.json'), '{"ok":true}')

    const stat = postDiffStat(root, snapshot.ref)
    assert.ok(stat, '有改动时必须给出 diff stat')
    assert.match(stat as string, /train\.py/)
    assert.equal((stat as string).includes('.pf/'), false, '.pf/ 平台目录不进 diff 统计')
    // 未跟踪文件不在 `git diff` 视野里（与 git 语义一致：`--diff-filter` 只覆盖已跟踪路径）
    assert.equal((stat as string).includes('eval.py'), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('workspaceSnapshot: 回滚还原被改的文件、删除「快照后新增且已跟踪」的文件，并保留 .pf/ 与保险快照', () => {
  const root = makeRepo()
  try {
    // 快照点（干净）
    const snapshot = createWorkspaceSnapshot(root, { runId: 'run_1', stepKey: 'subset_coder__s2' })
    assert.equal(snapshot.skipped, false)

    // 「CLI 把工作区改坏了」：改文件 + 新增并加入暂存 + 未跟踪文件 + 写平台元数据
    fs.writeFileSync(path.join(root, 'src', 'train.py'), 'print("broken")\n')
    fs.writeFileSync(path.join(root, 'src', 'extra.py'), 'print("extra")\n')
    git(root, ['add', 'src/extra.py'])
    fs.writeFileSync(path.join(root, 'src', 'untracked.bin'), 'binary')
    fs.mkdirSync(path.join(root, '.pf', 'runs', 'run_1'), { recursive: true })
    fs.writeFileSync(path.join(root, '.pf', 'runs', 'run_1', 'result.json'), '{"ok":true}')

    const result = rollbackWorkspaceToSnapshot(root, snapshot.ref, { now: () => Date.UTC(2026, 0, 1) })
    assert.equal(result.ok, true)
    assert.equal(result.error, undefined)
    assert.ok(result.safetyRef, '回滚前必须打保险快照')
    assert.equal(result.safetyRef, 'refs/pf/snapshots/pre-rollback-20260101000000')

    // 1) 被改的文件恢复
    assert.match(fs.readFileSync(path.join(root, 'src', 'train.py'), 'utf8'), /v1/)
    // 2) 快照之后新增的**已跟踪**文件被删掉
    assert.equal(fs.existsSync(path.join(root, 'src', 'extra.py')), false)
    assert.deepEqual(result.removedPaths, ['src/extra.py'])
    // 2b) `restoredPaths` 必须列出真的被恢复的路径（清单要在 checkout **之前**取 diff，
    //     否则 checkout 之后工作区已与 ref 一致，diff 为空 → 回滚明明生效却报空清单）
    assert.ok(
      result.restoredPaths.includes('src/train.py'),
      `restoredPaths 应包含被修改的文件，实际 ${JSON.stringify(result.restoredPaths)}`,
    )
    // 3) 未跟踪文件保持原样（可能正是用户刚下好的权重，删了更危险）
    assert.equal(fs.existsSync(path.join(root, 'src', 'untracked.bin')), true)
    // 4) .pf/ 平台目录必须保留（任务包 / cli_home / result.json 不属于回滚范围）
    assert.equal(fs.existsSync(path.join(root, '.pf', 'runs', 'run_1', 'result.json')), true)
    // 5) 保险快照真的能取回「回滚前」的内容
    const safetyBlob = git(root, ['show', `${result.safetyRef}:src/train.py`])
    assert.match(safetyBlob, /broken/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('workspaceSnapshot: ref 不存在 / 空 ref → 可读错误（不产生半成品回滚）', () => {
  const root = makeRepo()
  try {
    const missing = rollbackWorkspaceToSnapshot(root, 'refs/pf/snapshots/nope/nope')
    assert.equal(missing.ok, false)
    assert.match(String(missing.error), /snapshot_ref_not_found/)
    const empty = rollbackWorkspaceToSnapshot(root, '')
    assert.equal(empty.ok, false)
    assert.match(String(empty.error), /snapshot_ref_missing/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
