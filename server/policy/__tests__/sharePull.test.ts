/**
 * R6b（§5.1 补）：`/share` 只读下的显式搬运（宿主侧 pull/push）
 *
 * 重点覆盖**路径防穿越**：`../`、绝对路径、`/share` 前缀重复、NUL、软链逃逸。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  SharePathError,
  normalizeRelativePath,
  pullFromShare,
  pushToShare,
  resolveInsideRoot,
} from '../../shareTransfer'

function makeRoots(): { sharedRoot: string; workspaceRoot: string; cleanup: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-share-'))
  const sharedRoot = path.join(base, 'share')
  const workspaceRoot = path.join(base, 'tasks', 'p1')
  fs.mkdirSync(path.join(sharedRoot, 'models', 'nested'), { recursive: true })
  fs.mkdirSync(workspaceRoot, { recursive: true })
  fs.writeFileSync(path.join(sharedRoot, 'models', 'weights.bin'), 'x'.repeat(16))
  fs.writeFileSync(path.join(sharedRoot, 'models', 'nested', 'config.json'), '{"a":1}')
  return {
    sharedRoot,
    workspaceRoot,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  }
}

test('sharePull: 目录拉取（文件数/字节数正确，嵌套目录保留）', () => {
  const roots = makeRoots()
  try {
    const result = pullFromShare(roots, 'models', 'workspace/.cache/models')
    assert.equal(result.ok, true)
    assert.equal(result.files, 2)
    assert.equal(result.bytes, 16 + 7)
    assert.equal(result.remote_path, 'models')
    assert.equal(result.local_path, 'workspace/.cache/models')
    assert.equal(
      fs.readFileSync(path.join(roots.workspaceRoot, 'workspace/.cache/models/nested/config.json'), 'utf-8'),
      '{"a":1}',
    )
  } finally {
    roots.cleanup()
  }
})

test('sharePull: 单文件拉取 + `/share/` 前缀自动剥一层（不产生 share/share）', () => {
  const roots = makeRoots()
  try {
    const result = pullFromShare(roots, '/share/models/weights.bin', './weights.bin')
    assert.equal(result.remote_path, 'models/weights.bin')
    assert.equal(result.local_path, 'weights.bin')
    assert.equal(fs.existsSync(path.join(roots.workspaceRoot, 'weights.bin')), true)
    assert.equal(fs.existsSync(path.join(roots.workspaceRoot, 'share')), false)
  } finally {
    roots.cleanup()
  }
})

test('sharePull: 防穿越 —— `..` / 绝对路径 / NUL / 空 一律拒绝', () => {
  const roots = makeRoots()
  try {
    assert.throws(() => pullFromShare(roots, '../etc/passwd', 'a.txt'), SharePathError)
    assert.throws(() => pullFromShare(roots, 'models/../../secret', 'a.txt'), SharePathError)
    assert.throws(() => pullFromShare(roots, '/etc/passwd', 'a.txt'), SharePathError)
    assert.throws(() => pullFromShare(roots, 'models', '/tmp/escape.txt'), SharePathError)
    assert.throws(() => pullFromShare(roots, 'models', '../escape.txt'), SharePathError)
    assert.throws(() => normalizeRelativePath('a\0b'), SharePathError)
    assert.throws(() => normalizeRelativePath('   '), SharePathError)
    assert.throws(() => normalizeRelativePath('/share'), SharePathError)
  } finally {
    roots.cleanup()
  }
})

test('sharePull: 软链逃逸被拒绝（根目录外的软链目标）', () => {
  const roots = makeRoots()
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-outside-'))
  try {
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
    let linkCreated = false
    try {
      fs.symlinkSync(outside, path.join(roots.sharedRoot, 'link'), 'junction')
      linkCreated = true
    } catch {
      linkCreated = false
    }
    if (!linkCreated) {
      // Windows 上无权限创建软链时跳过（CI/容器里会走上面的分支）
      assert.ok(true)
      return
    }
    assert.throws(() => resolveInsideRoot(roots.sharedRoot, 'link/secret.txt', 'remote_path'), SharePathError)
  } finally {
    fs.rmSync(outside, { recursive: true, force: true })
    roots.cleanup()
  }
})

test('sharePush: 反向复制（工作区 → 共享目录）并同样防穿越', () => {
  const roots = makeRoots()
  try {
    fs.mkdirSync(path.join(roots.workspaceRoot, 'results'), { recursive: true })
    fs.writeFileSync(path.join(roots.workspaceRoot, 'results', 'summary.json'), '{"ok":true}')
    const result = pushToShare(roots, 'results/summary.json', 'models/summary.json')
    assert.equal(result.files, 1)
    assert.equal(
      fs.readFileSync(path.join(roots.sharedRoot, 'models/summary.json'), 'utf-8'),
      '{"ok":true}',
    )
    assert.throws(() => pushToShare(roots, 'results/summary.json', '../../escape.json'), SharePathError)
  } finally {
    roots.cleanup()
  }
})

test('sharePull: 源不存在 → 明确的 400 语义错误', () => {
  const roots = makeRoots()
  try {
    assert.throws(() => pullFromShare(roots, 'models/missing.bin', 'x.bin'), SharePathError)
  } finally {
    roots.cleanup()
  }
})
