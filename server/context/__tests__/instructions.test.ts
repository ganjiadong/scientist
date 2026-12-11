/**
 * R5 · 指令分层（规格 §5.1 `instructions.test.ts`）
 *
 * 断言：三层叠加顺序正确；超 32KB 抛错（不静默截断）；`AGENTS.override.md` 优先。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  AGENTS_FILE,
  AGENTS_OVERRIDE_FILE,
  instructionDirs,
  instructionShaSnapshot,
  loadProjectInstructions,
  PROJECT_DOC_FILE_MAX_BYTES,
  PROJECT_DOC_MAX_BYTES,
  ProjectDocBudgetError,
} from '../instructions'

function tempTree(files: Record<string, string>): { root: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-instr-test-'))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf-8')
  }
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('instructions: 三层叠加顺序 share → task → override（后者覆盖前者）', () => {
  const tree = tempTree({
    'share/AGENTS.md': '实验室规范：GPU 使用需申请。',
    'tasks/t1/AGENTS.md': '任务规范：数据集在 /data/mini，评测入口 run_eval.py。',
    'tasks/t1/AGENTS.override.md': '人类覆盖：本任务必须用 --seed 42。',
  })
  try {
    const result = loadProjectInstructions({
      storage_root: path.join(tree.root, 'share'),
      task_dir: path.join(tree.root, 'tasks', 't1'),
      role_instructions: '角色指令：修改必须用 apply_patch。',
      env: {},
    })
    assert.deepEqual(
      result.layers.map((layer) => layer.source),
      ['share', 'task', 'override', 'role'],
    )
    const text = result.text
    const shareAt = text.indexOf('GPU 使用需申请')
    const taskAt = text.indexOf('数据集在 /data/mini')
    const overrideAt = text.indexOf('必须用 --seed 42')
    const roleAt = text.indexOf('修改必须用 apply_patch')
    assert.ok(shareAt >= 0 && taskAt > shareAt && overrideAt > taskAt && roleAt > overrideAt)
    // sha 变更检测
    const snapshot = instructionShaSnapshot(result)
    const again = loadProjectInstructions({
      storage_root: path.join(tree.root, 'share'),
      task_dir: path.join(tree.root, 'tasks', 't1'),
      role_instructions: '角色指令：修改必须用 apply_patch。',
      previous_sha: snapshot,
      env: {},
    })
    assert.deepEqual(again.changed, [], '内容未变时不应报告变更')
    fs.writeFileSync(path.join(tree.root, 'tasks', 't1', AGENTS_FILE), '任务规范：已更新。', 'utf-8')
    const changed = loadProjectInstructions({
      storage_root: path.join(tree.root, 'share'),
      task_dir: path.join(tree.root, 'tasks', 't1'),
      previous_sha: snapshot,
      env: {},
    })
    assert.equal(changed.changed.length, 1)
    assert.ok(changed.changed[0].path.endsWith(AGENTS_FILE))
    assert.ok(changed.changed[0].previous_sha)
  } finally {
    tree.cleanup()
  }
})

test('instructions: 总量超上限抛错（`PAPER_FACTORY_PROJECT_DOC_MAX_BYTES` 可配，不静默截断）', () => {
  // 每个文件 8KB-10 字节（单文件合法），4 层合计 ≈ 32KB；把总上限调到 20000 触发
  const big = 'A'.repeat(PROJECT_DOC_FILE_MAX_BYTES - 10)
  const tree = tempTree({
    'share/AGENTS.md': big,
    'tasks/t1/AGENTS.md': big,
    'tasks/t1/AGENTS.override.md': big,
  })
  try {
    assert.throws(
      () =>
        loadProjectInstructions({
          storage_root: path.join(tree.root, 'share'),
          task_dir: path.join(tree.root, 'tasks', 't1'),
          role_instructions: big,
          env: { PAPER_FACTORY_PROJECT_DOC_MAX_BYTES: '20000' },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ProjectDocBudgetError)
        assert.equal((err as ProjectDocBudgetError).limit, 20000)
        return true
      },
    )
    // 默认上限（32KB）下同样四层仍然通过（未超限）
    const ok = loadProjectInstructions({
      storage_root: path.join(tree.root, 'share'),
      task_dir: path.join(tree.root, 'tasks', 't1'),
      role_instructions: big,
      env: {},
    })
    assert.ok(ok.total_bytes > 20000 && ok.total_bytes <= PROJECT_DOC_MAX_BYTES)
  } finally {
    tree.cleanup()
  }
})

test('instructions: 单文件超 8KB 抛错并指名文件', () => {
  const oversized = 'B'.repeat(PROJECT_DOC_FILE_MAX_BYTES + 1)
  const tree = tempTree({ 'tasks/t1/AGENTS.md': oversized })
  try {
    assert.throws(
      () => loadProjectInstructions({ task_dir: path.join(tree.root, 'tasks', 't1'), env: {} }),
      (err: unknown) => {
        assert.ok(err instanceof ProjectDocBudgetError)
        assert.ok((err as ProjectDocBudgetError).file.endsWith(AGENTS_FILE))
        assert.equal((err as ProjectDocBudgetError).limit, PROJECT_DOC_FILE_MAX_BYTES)
        return true
      },
    )
  } finally {
    tree.cleanup()
  }
})

test('instructions: `PAPER_FACTORY_PROJECT_DOC_MAX_BYTES` 可配；查找不越过 storage 根', () => {
  const tree = tempTree({
    'AGENTS.md': '根目录规范（不应被读到）',
    'share/AGENTS.md': 'share 规范',
    'tasks/t1/AGENTS.md': '任务规范',
    AGENTS_OVERRIDE_FILE: '顶层 override（不应被读到）',
  })
  try {
    const dirs = instructionDirs(path.join(tree.root, 'tasks', 't1'), path.join(tree.root, 'share'))
    assert.equal(dirs[0], path.join(tree.root, 'share'), 'storage 根必须在最前')
    assert.equal(dirs[dirs.length - 1], path.join(tree.root, 'tasks', 't1'))
    // 上限调小到 5 字节 → 报错（`PAPER_FACTORY_PROJECT_DOC_MAX_BYTES` 可配）
    assert.throws(() =>
      loadProjectInstructions({
        storage_root: path.join(tree.root, 'share'),
        task_dir: path.join(tree.root, 'tasks', 't1'),
        max_bytes: 5,
        env: {},
      }),
    )
  } finally {
    tree.cleanup()
  }
})