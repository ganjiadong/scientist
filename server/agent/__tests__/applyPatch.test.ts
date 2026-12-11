/**
 * R2 · apply_patch 解析与唯一匹配（§3.3 / §5.1）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { applyPatchTool, parsePatchText, sha256Of } from '../tools/applyPatch'
import { grepTool } from '../tools/grep'
import { readFileTool } from '../tools/readFile'
import type { ToolContext } from '../types'
import { makeRole, makeTempWorkspace, makeToolContext, toolCall } from './helpers'

function bigFile(lines: number): string {
  const out: string[] = []
  for (let i = 1; i <= lines; i += 1) out.push(`line_${String(i).padStart(4, '0')} = ${i}`)
  return `${out.join('\n')}\n`
}

function run(temp: ReturnType<typeof makeTempWorkspace>, patch: string, extra: Partial<ToolContext> = {}) {
  const call = toolCall('call_patch', 'apply_patch', { patch })
  return applyPatchTool.handler({ patch }, makeToolContext(temp, call, extra))
}

test('apply_patch: 4000 行文件改 3 行，未触及区域 sha256 完全一致', async () => {
  const before = bigFile(4000)
  const temp = makeTempWorkspace({ 'big.py': before })
  try {
    const patch = [
      '*** Begin Patch',
      '*** Update File: big.py',
      '@@',
      ' line_0050 = 50',
      '-line_0051 = 51',
      '+LINE_0051 = 51',
      ' line_0052 = 52',
      '@@',
      ' line_2000 = 2000',
      '-line_2001 = 2001',
      '+LINE_2001 = 2001',
      ' line_2002 = 2002',
      '@@',
      ' line_3900 = 3900',
      '-line_3901 = 3901',
      '+LINE_3901 = 3901',
      ' line_3902 = 3902',
      '*** End Patch',
    ].join('\n')

    const outcome = await run(temp, patch)
    assert.equal(outcome.ok, true, outcome.content)

    const after = temp.read('big.py')
    const beforeLines = before.split('\n')
    const afterLines = after.split('\n')
    assert.equal(afterLines.length, beforeLines.length)

    // 未触及区域：头部 49 行 + 尾部 100 行
    assert.equal(
      sha256Of(afterLines.slice(0, 49).join('\n')),
      sha256Of(beforeLines.slice(0, 49).join('\n')),
    )
    assert.equal(
      sha256Of(afterLines.slice(-100).join('\n')),
      sha256Of(beforeLines.slice(-100).join('\n')),
    )

    const changed = afterLines.filter((line, index) => line !== beforeLines[index])
    assert.deepEqual(changed, ['LINE_0051 = 51', 'LINE_2001 = 2001', 'LINE_3901 = 3901'])

    const files = (outcome.data?.files ?? []) as Array<Record<string, unknown>>
    assert.equal(files.length, 1)
    assert.equal(files[0].kind, 'update')
    assert.equal(files[0].added, 3)
    assert.equal(files[0].removed, 3)
    assert.equal(files[0].before_sha, sha256Of(before))
    assert.equal(files[0].after_sha, sha256Of(after))
    assert.notEqual(files[0].before_sha, files[0].after_sha)
  } finally {
    temp.cleanup()
  }
})

test('apply_patch: @@ 块多处匹配 → 报错含出现次数与前 3 处行号', async () => {
  const content = 'x = 1\ny = 0\nx = 1\ny = 0\nx = 1\n'
  const temp = makeTempWorkspace({ 'dup.py': content })
  try {
    const patch = [
      '*** Begin Patch',
      '*** Update File: dup.py',
      '@@',
      ' x = 1',
      '+x = 2',
      '*** End Patch',
    ].join('\n')
    const outcome = await run(temp, patch)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error_kind, 'conflict')
    assert.match(outcome.content, /匹配 3 处/)
    assert.match(outcome.content, /第 1、3、5 行/)
    // 没有写入
    assert.equal(temp.read('dup.py'), content)
  } finally {
    temp.cleanup()
  }
})

test('apply_patch: 上下文找不到 → 工具错误（含 hint），文件不变', async () => {
  const temp = makeTempWorkspace({ 'a.py': 'def f():\n    return 1\n' })
  try {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.py',
      '@@',
      ' def f():',
      '-    return 2',
      '+    return 3',
      '*** End Patch',
    ].join('\n')
    const outcome = await run(temp, patch)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error_kind, 'not_found')
    assert.match(outcome.content, /找不到匹配（0 处）/)
    assert.ok(outcome.hint)
    assert.equal(temp.read('a.py'), 'def f():\n    return 1\n')
  } finally {
    temp.cleanup()
  }
})

test('apply_patch: Add File 已存在 → 报错；新建与删除可用', async () => {
  const temp = makeTempWorkspace({ 'exists.yaml': 'a: 1\n' })
  try {
    const dupAdd = await run(
      temp,
      ['*** Begin Patch', '*** Add File: exists.yaml', '+b: 2', '*** End Patch'].join('\n'),
    )
    assert.equal(dupAdd.ok, false)
    assert.equal(dupAdd.error_kind, 'conflict')
    assert.match(dupAdd.content, /已存在/)
    assert.equal(temp.read('exists.yaml'), 'a: 1\n')

    const create = await run(
      temp,
      [
        '*** Begin Patch',
        '*** Add File: configs/ablation_wd.yaml',
        '+lr: 1e-4',
        '+wd: 0.05',
        '*** End Patch',
      ].join('\n'),
    )
    assert.equal(create.ok, true, create.content)
    assert.equal(temp.read('configs/ablation_wd.yaml'), 'lr: 1e-4\nwd: 0.05\n')

    const del = await run(
      temp,
      ['*** Begin Patch', '*** Delete File: exists.yaml', '*** End Patch'].join('\n'),
    )
    assert.equal(del.ok, true, del.content)
    assert.equal(temp.exists('exists.yaml'), false)
  } finally {
    temp.cleanup()
  }
})

test('apply_patch: 整份补丁原子性 —— 一个文件失败则全部不落盘', async () => {
  const temp = makeTempWorkspace({ 'ok.py': 'a = 1\n', 'bad.py': 'b = 1\n' })
  try {
    const patch = [
      '*** Begin Patch',
      '*** Update File: ok.py',
      '@@',
      '-a = 1',
      '+a = 2',
      '*** Update File: bad.py',
      '@@',
      '-c = 9',
      '+c = 10',
      '*** End Patch',
    ].join('\n')
    const outcome = await run(temp, patch)
    assert.equal(outcome.ok, false)
    assert.equal(temp.read('ok.py'), 'a = 1\n')
    assert.equal(temp.read('bad.py'), 'b = 1\n')
  } finally {
    temp.cleanup()
  }
})

test('apply_patch: writing 组写目录白名单（限 paper/）', async () => {
  const temp = makeTempWorkspace({ 'workspace/a.py': 'x = 1\n' })
  try {
    const patch = [
      '*** Begin Patch',
      '*** Update File: workspace/a.py',
      '@@',
      '-x = 1',
      '+x = 2',
      '*** End Patch',
    ].join('\n')
    const denied = await run(temp, patch, {
      role: makeRole({ role_id: 'initial_drafter', group: 'writing' }),
      write_scope: ['paper/'],
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.error_kind, 'scope_denied')
    assert.equal(temp.read('workspace/a.py'), 'x = 1\n')

    const allowed = await run(
      temp,
      [
        '*** Begin Patch',
        '*** Update File: paper/draft.md',
        '*** End Patch',
      ].join('\n'),
      { role: makeRole({ group: 'writing' }), write_scope: ['paper/'] },
    )
    // paper/draft.md 不存在 → not_found（但已经不是 scope_denied）
    assert.equal(allowed.ok, false)
    assert.equal(allowed.error_kind, 'not_found')
  } finally {
    temp.cleanup()
  }
})

test('apply_patch: 解析器拒绝非法补丁', () => {
  assert.equal(parsePatchText('not a patch').ok, false)
  assert.equal(parsePatchText('*** Begin Patch\n*** End Patch').ok, false)
  const ok = parsePatchText(
    ['*** Begin Patch', '*** Update File: a.py', '@@ anchor', ' keep', '-old', '+new', '*** End Patch'].join('\n'),
  )
  assert.equal(ok.ok, true)
  assert.equal(ok.ops.length, 1)
  const op = ok.ops[0]
  assert.equal(op.kind, 'update')
  if (op.kind === 'update') {
    assert.equal(op.path, 'a.py')
    assert.equal(op.chunks.length, 1)
    assert.deepEqual(op.chunks[0].old_lines, ['keep', 'old'])
    assert.deepEqual(op.chunks[0].new_lines, ['keep', 'new'])
    assert.equal(op.chunks[0].anchor, 'anchor')
  }
})

test('只读工具：read_file 分页元数据 + grep include 过滤', async () => {
  const lines = Array.from({ length: 400 }, (_, i) => `row_${i + 1} = ${i + 1}`)
  const temp = makeTempWorkspace({
    'workspace/data.py': `${lines.join('\n')}\n`,
    'workspace/notes.md': 'row_1 出现了一次\n',
  })
  try {
    const readArgs = { path: 'workspace/data.py', offset: 1, limit: 100 }
    const read = await readFileTool.handler(
      readArgs,
      makeToolContext(temp, toolCall('call_read', 'read_file', readArgs)),
    )
    assert.equal(read.ok, true, read.content)
    assert.equal(read.data?.total_lines, 401)
    assert.equal(read.data?.truncated, true)
    assert.equal(read.data?.next_offset, 101)
    assert.match(read.content, /^# workspace\/data\.py · lines 1-100 \/ 401/)
    assert.match(read.content, /sha256=[0-9a-f]{64}/)
    assert.match(read.content, /^ *1\trow_1 = 1$/m)

    const grepArgs = { pattern: 'row_1 ', include: '**/*.md' }
    const grep = await grepTool.handler(
      grepArgs,
      makeToolContext(temp, toolCall('call_grep', 'grep', grepArgs)),
    )
    assert.equal(grep.ok, true, grep.content)
    assert.equal(grep.data?.count, 1)
    assert.match(grep.content, /workspace\/notes\.md:1:/)
  } finally {
    temp.cleanup()
  }
})