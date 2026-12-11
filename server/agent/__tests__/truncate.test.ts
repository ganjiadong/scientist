/**
 * R2 · 工具输出截断与 spill（§3.5 / §5.1）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_STREAM_BUDGET_BYTES,
  SPILL_DIR,
  spillToolOutput,
  truncateText,
  truncateToolOutput,
} from '../truncate'
import { makeTempWorkspace } from './helpers'

function buildStdout(lines: number): string {
  const out: string[] = []
  for (let i = 1; i <= lines; i += 1) {
    out.push(`[epoch ${String(i).padStart(4, '0')}] loss=0.1234 lr=1e-4 ${'x'.repeat(60)}`)
  }
  return out.join('\n')
}

test('truncate: 200KB stdout → 返回 ≤12KB、头尾都在、spill 行数等于真实行数', () => {
  const text = buildStdout(2400)
  const totalBytes = Buffer.byteLength(text)
  assert.ok(totalBytes > 200 * 1024, `构造的输出应超过 200KB，实际 ${totalBytes}`)

  const temp = makeTempWorkspace()
  try {
    const result = truncateToolOutput(text, {
      spill: { rootDir: temp.root, callId: 'call_abc', text, stream: 'stdout' },
    })

    assert.equal(result.meta.truncated, true)
    assert.equal(result.meta.total_bytes, totalBytes)
    assert.ok(result.meta.returned_bytes <= DEFAULT_STREAM_BUDGET_BYTES)
    assert.ok(result.meta.head_bytes > 0 && result.meta.tail_bytes > 0)
    assert.ok(Buffer.byteLength(result.content) <= DEFAULT_STREAM_BUDGET_BYTES + 200)

    const sourceLines = text.split('\n')
    assert.ok(result.content.includes(sourceLines[0]), '头部内容必须在')
    assert.ok(result.content.includes(sourceLines[sourceLines.length - 1]), '尾部内容必须在')
    assert.match(result.content, /\.\.\. \[省略 \d+ 字节 \/ \d+ 行\] \.\.\./)

    // spill 元数据与落盘内容
    assert.equal(result.meta.spill_path, `${SPILL_DIR}/tool_call_abc.stdout.log`)
    assert.equal(result.spill?.lines, sourceLines.length)
    const spilled = temp.read(result.meta.spill_path ?? '')
    assert.equal(Buffer.byteLength(spilled), totalBytes)
    assert.equal(spilled.split('\n').length, sourceLines.length)
    assert.match(result.meta.note, /完整输出已写入/)
  } finally {
    temp.cleanup()
  }
})

test('truncate: 未超限时原样返回且 meta.truncated=false', () => {
  const text = 'hello\nworld\n'
  const result = truncateText(text)
  assert.equal(result.meta.truncated, false)
  assert.equal(result.content, text)
  assert.equal(result.meta.returned_bytes, Buffer.byteLength(text))
})

test('truncate: 自定义 maxBytes 时头部与尾部额度各自生效', () => {
  const text = `head-${'a'.repeat(400)}\n${'b'.repeat(2000)}\ntail-${'c'.repeat(400)}`
  const result = truncateText(text, { maxBytes: 400, headBytes: 200, tailBytes: 200 })
  assert.equal(result.meta.truncated, true)
  assert.ok(result.meta.head_bytes <= 200)
  assert.ok(result.meta.tail_bytes <= 200)
  assert.ok(result.content.startsWith('head-'))
  assert.ok(result.content.endsWith('c'.repeat(100).slice(0, 50)))
  assert.match(result.content, /省略/)
})

test('truncate: 多字节字符不会被切断（无替换字符）', () => {
  const text = Array.from({ length: 2000 }, (_, i) => `第 ${i} 行：训练日志 loss 下降`).join('\n')
  const result = truncateText(text)
  assert.equal(result.meta.truncated, true)
  assert.equal(result.content.includes('\uFFFD'), false)
})

test('truncate: spillToolOutput 直接落盘并返回工作区相对路径', () => {
  const temp = makeTempWorkspace()
  try {
    const written = spillToolOutput({ rootDir: temp.root, callId: 'call_x y', text: 'a\nb\n' })
    assert.equal(written.spill_path, `${SPILL_DIR}/tool_call_x_y.log`)
    assert.equal(temp.read(written.spill_path), 'a\nb\n')
    assert.equal(written.lines, 2)
  } finally {
    temp.cleanup()
  }
})
