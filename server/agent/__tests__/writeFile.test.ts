/**
 * R2 · write_file 守卫（§3.3 B / §5.1）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { sha256Of } from '../tools/applyPatch'
import { WRITE_FILE_MAX_BYTES, writeFileTool } from '../tools/writeFile'
import type { ToolContext } from '../types'
import { makeTempWorkspace, makeToolContext, toolCall } from './helpers'

function run(
  temp: ReturnType<typeof makeTempWorkspace>,
  args: Record<string, unknown>,
  extra: Partial<ToolContext> = {},
) {
  return writeFileTool.handler(args, makeToolContext(temp, toolCall('call_write', 'write_file', args), extra))
}

test('write_file: mode=create 已存在被拒', async () => {
  const temp = makeTempWorkspace({ 'a.py': 'x = 1\n' })
  try {
    const outcome = await run(temp, { path: 'a.py', content: 'y = 2\n', mode: 'create' })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error_kind, 'conflict')
    assert.match(outcome.content, /已存在/)
    assert.equal(temp.read('a.py'), 'x = 1\n')
  } finally {
    temp.cleanup()
  }
})

test('write_file: mode=create 新建成功并回报 sha256', async () => {
  const temp = makeTempWorkspace()
  try {
    const outcome = await run(temp, { path: 'new/train.py', content: 'print(1)\n', mode: 'create' })
    assert.equal(outcome.ok, true, outcome.content)
    assert.equal(temp.read('new/train.py'), 'print(1)\n')
    assert.equal(outcome.data?.sha256, sha256Of('print(1)\n'))
    assert.equal(outcome.data?.created, true)
  } finally {
    temp.cleanup()
  }
})

test('write_file: mode=overwrite 无 expected_sha256 被拒', async () => {
  const temp = makeTempWorkspace({ 'a.py': 'x = 1\n' })
  try {
    const outcome = await run(temp, { path: 'a.py', content: 'x = 2\n', mode: 'overwrite' })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error_kind, 'conflict')
    assert.match(outcome.content, /必须提供 expected_sha256/)
    assert.equal(temp.read('a.py'), 'x = 1\n')
  } finally {
    temp.cleanup()
  }
})

test('write_file: mode=overwrite expected_sha256 不匹配被拒（文件已变化）', async () => {
  const temp = makeTempWorkspace({ 'a.py': 'x = 1\n' })
  try {
    const outcome = await run(temp, {
      path: 'a.py',
      content: 'x = 2\n',
      mode: 'overwrite',
      expected_sha256: sha256Of('别的旧内容'),
    })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error_kind, 'conflict')
    assert.match(outcome.content, /不匹配/)
    assert.match(outcome.hint ?? '', /重新读取/)
    assert.equal(temp.read('a.py'), 'x = 1\n')
  } finally {
    temp.cleanup()
  }
})

test('write_file: mode=overwrite 带正确 expected_sha256 才允许覆盖', async () => {
  const temp = makeTempWorkspace({ 'a.py': 'x = 1\n' })
  try {
    const outcome = await run(temp, {
      path: 'a.py',
      content: 'x = 2\n',
      mode: 'overwrite',
      expected_sha256: sha256Of('x = 1\n'),
    })
    assert.equal(outcome.ok, true, outcome.content)
    assert.equal(temp.read('a.py'), 'x = 2\n')
    assert.equal(outcome.data?.sha256, sha256Of('x = 2\n'))
    assert.equal(outcome.data?.created, false)
  } finally {
    temp.cleanup()
  }
})

test('write_file: 超过 256KB 被拒并要求拆分', async () => {
  const temp = makeTempWorkspace()
  try {
    const big = 'a'.repeat(WRITE_FILE_MAX_BYTES + 1)
    const outcome = await run(temp, { path: 'big.txt', content: big, mode: 'create' })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error_kind, 'too_large')
    assert.equal(temp.exists('big.txt'), false)
  } finally {
    temp.cleanup()
  }
})
