/**
 * R7（§3.5 / §5.1）· 变更账本：3 次 patch 同一文件 → revision 1/2/3；
 * `git diff --numstat` 交叉校验一致；产物路径不入账（只计 `artifacts_written`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ChangeLedger,
  diffLedgerAgainstGit,
  fileChangesFromToolCall,
  isArtifactPath,
  numstatCommand,
  parseNumstat,
} from '../changeLedger'

test('changeLedger: 3 次 patch 同一文件 → revision 1/2/3（产物不入账，只计数）', () => {
  const ledger = new ChangeLedger({ now: () => '2024-01-01T00:00:00.000Z' })
  const first = ledger.record({
    pipeline_id: 'pipe_1',
    path: './src/model.py',
    before_sha: 'a',
    after_sha: 'b',
    lines_added: 4,
    lines_removed: 1,
    by_attempt_id: 'att_1',
    by_role_id: 'subset_coder',
  })
  const second = ledger.record({
    pipeline_id: 'pipe_1',
    path: 'src/model.py',
    before_sha: 'b',
    after_sha: 'c',
    lines_added: 2,
    lines_removed: 0,
    by_attempt_id: 'att_1',
    by_role_id: 'subset_coder',
  })
  const third = ledger.record({
    pipeline_id: 'pipe_1',
    path: 'src/model.py',
    before_sha: 'c',
    after_sha: 'd',
    lines_added: 1,
    lines_removed: 3,
    by_attempt_id: 'att_2',
    by_role_id: 'fullset_coder',
  })
  assert.deepEqual(
    [first?.revision, second?.revision, third?.revision],
    [1, 2, 3],
  )
  assert.equal(first?.change, 'update')
  assert.equal(ledger.listForAttempt('pipe_1', 'att_2').length, 1)

  // 产物路径：不入账，只计数
  const artifact = ledger.record({
    pipeline_id: 'pipe_1',
    path: 'artifacts/run1/metrics.json',
    by_attempt_id: 'att_2',
  })
  assert.equal(artifact, null)
  assert.equal(ledger.artifacts_written, 1)
  assert.equal(ledger.list('pipe_1').length, 3)
})

test('changeLedger: 排除规则覆盖 §3.5 全部路径', () => {
  for (const path of [
    'artifacts/run1/metrics.json',
    'logs/train.log',
    '.pf/artifacts/tool_1.log',
    'train.log',
    '__pycache__/x.pyc',
    'src/__pycache__/y.pyc',
    '.cache/huggingface/blob',
    'model/.cache/tmp',
  ]) {
    assert.equal(isArtifactPath(path), true, `${path} 应被排除`)
  }
  for (const path of ['src/model.py', 'paper/main.tex', 'configs/a.yaml']) {
    assert.equal(isArtifactPath(path), false, `${path} 是代码变更`)
  }
})

test('changeLedger: git diff --numstat 交叉校验一致 → agree（产物被排除）', () => {
  const ledger = new ChangeLedger()
  ledger.record({
    pipeline_id: 'pipe_1',
    path: 'src/model.py',
    before_sha: 'a',
    after_sha: 'b',
    lines_added: 10,
    lines_removed: 2,
    by_attempt_id: 'att_1',
  })
  const numstat = parseNumstat(['10\t2\tsrc/model.py', '99\t0\tartifacts/big.json', ''].join('\n'))
  const report = diffLedgerAgainstGit(ledger.list('pipe_1'), numstat)
  assert.equal(report.agree, true, JSON.stringify(report.drifts))
  assert.deepEqual(report.drifts, [])
  assert.deepEqual(report.merged, [
    { path: 'src/model.py', lines_added: 10, lines_removed: 2, change: 'update' },
  ])
  assert.equal(report.artifacts_written, 1)
  assert.equal(numstatCommand('aaa', 'bbb'), 'git diff aaa..bbb --numstat')
})

test('changeLedger: 绕过工具的文件改动 → drift 告警，且**以 git 为准**', () => {
  const ledger = new ChangeLedger()
  ledger.record({
    pipeline_id: 'pipe_1',
    path: 'src/model.py',
    before_sha: 'a',
    after_sha: 'b',
    lines_added: 10,
    lines_removed: 2,
    by_attempt_id: 'att_1',
  })
  const numstat = parseNumstat(
    ['10\t2\tsrc/model.py', '5\t5\tsrc/extra.py', '1\t1\tsrc/ghost.py'].join('\n'),
  )
  const report = diffLedgerAgainstGit(ledger.list('pipe_1'), numstat)
  assert.equal(report.agree, false)
  const byPath = new Map(report.drifts.map((drift) => [drift.path, drift]))
  assert.equal(byPath.get('src/extra.py')?.reason, 'missing_in_ledger')
  assert.equal(byPath.get('src/ghost.py')?.reason, 'missing_in_ledger')

  // line_count_mismatch：git 比账本多改了一行 → 以 git 为准
  const mismatch = diffLedgerAgainstGit(ledger.list('pipe_1'), parseNumstat('11\t2\tsrc/model.py'))
  assert.equal(mismatch.agree, false)
  assert.equal(mismatch.drifts[0]?.reason, 'line_count_mismatch')
  assert.deepEqual(mismatch.drifts[0]?.git, { lines_added: 11, lines_removed: 2 })
  assert.deepEqual(mismatch.merged, [
    { path: 'src/model.py', lines_added: 11, lines_removed: 2, change: 'update' },
  ])
})

test('changeLedger: 工具 data 提取（apply_patch / write_file）', () => {
  const patch = fileChangesFromToolCall({
    name: 'apply_patch',
    ok: true,
    data: {
      files: [
        { path: 'src/a.py', kind: 'add', before_sha: null, after_sha: 'x', added: 3, removed: 0 },
        { path: 'src/b.py', kind: 'delete', before_sha: 'y', after_sha: null, added: 0, removed: 9 },
      ],
    },
  })
  assert.deepEqual(
    patch.map((item) => [item.path, item.change, item.lines_added, item.lines_removed]),
    [
      ['src/a.py', 'add', 3, 0],
      ['src/b.py', 'delete', 0, 9],
    ],
  )
  const write = fileChangesFromToolCall({
    name: 'write_file',
    ok: true,
    data: { path: 'src/c.py', created: true, sha256: 'z', before_sha: null },
  })
  assert.equal(write.length, 1)
  assert.equal(write[0]?.change, 'add')
  assert.equal(fileChangesFromToolCall({ name: 'exec_command', ok: true, data: {} }).length, 0)
  assert.equal(
    fileChangesFromToolCall({ name: 'apply_patch', ok: false, data: { files: [{ path: 'x' }] } })
      .length,
    0,
    '失败的调用不算变更',
  )
})

test('changeLedger: parseNumstat 处理重命名与二进制', () => {
  const rows = parseNumstat('3\t1\tsrc/{old.py => new.py}\n-\t-\tassets/logo.png\n')
  assert.equal(rows.length, 2)
  assert.equal(rows[0]?.path, 'new.py')
  assert.equal(rows[0]?.added, 3)
  assert.equal(rows[1]?.binary, true)
  assert.equal(rows[1]?.added, 0)
})