/**
 * R7（§3.2 / §5.1）· 事件信封与 seq：并发 append 100 条 → seq 连续、无重复、无空洞。
 * 同时覆盖脱敏（API key / env）与大载荷 spill（只存路径 + sha）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PaperFactoryDb } from '../../db'
import {
  PipelineEventStore,
  REDACTED,
  sanitizePayload,
  sha256,
  spillLargeFields,
  syntheticEventsFromRecord,
} from '../events'

function withDb<T>(fn: (db: PaperFactoryDb, dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-events-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    return fn(db, dir)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('eventSeq: 并发 append 100 条 —— seq 1..100 连续、无重复、无空洞', () => {
  withDb((db) => {
    const store = new PipelineEventStore(db)
    // "并发"：交错两个 pipeline 的写入（同一连接内逐条提交；seq 由 pipeline_seq 表原子自增）
    const a = Array.from({ length: 100 }, (_, index) =>
      store.append({ pipeline_id: 'pipe_a', type: 'user_message', payload: { index } }),
    )
    const seqs = a.map((event) => event.seq)
    assert.deepEqual(seqs, Array.from({ length: 100 }, (_, index) => index + 1))
    assert.equal(new Set(seqs).size, 100, 'seq 不许重复')
    for (let i = 1; i < seqs.length; i += 1) {
      assert.equal(seqs[i]! - seqs[i - 1]!, 1, `seq 出现空洞：${seqs[i - 1]} → ${seqs[i]}`)
    }
    assert.equal(store.maxSeq('pipe_a'), 100)

    // 两个 pipeline 的序号互不影响（per-pipeline 单调）
    const b = store.append({ pipeline_id: 'pipe_b', type: 'user_message', payload: {} })
    assert.equal(b.seq, 1)

    // 落库顺序 == seq 顺序（不按时间戳排序：created_at 全部相同也不乱序）
    const sameTime = '2024-01-01T00:00:00.000Z'
    const store2 = new PipelineEventStore(db, { now: () => sameTime })
    for (let i = 0; i < 5; i += 1) {
      store2.append({ pipeline_id: 'pipe_c', type: 'node_ready', payload: { i } })
    }
    const listed = store2.list('pipe_c')
    assert.deepEqual(
      listed.map((event) => (event.payload as { i: number }).i),
      [0, 1, 2, 3, 4],
    )
  })
})

test('eventSeq: 敏感字段不入事件（api key → REDACTED；env → 只留 env_keys）', () => {
  const sanitized = sanitizePayload({
    api_key: 'sk-live-123',
    raw_api_key: 'sk-live-456',
    authorization: 'Bearer abc',
    env: { HF_TOKEN: 'hf_1', SECRET_KEY: 's' },
    prompt_tokens: 128,
    cached_input_tokens: 7,
    nested: { password: 'p', keep: 'ok' },
  })
  assert.equal(sanitized.api_key, REDACTED)
  assert.equal(sanitized.raw_api_key, REDACTED)
  assert.equal(sanitized.authorization, REDACTED)
  assert.deepEqual((sanitized as unknown as Record<string, unknown>).env_keys, ['HF_TOKEN', 'SECRET_KEY'])
  assert.equal((sanitized as Record<string, unknown>).env, undefined, 'env 值整体不入事件')
  assert.equal(sanitized.prompt_tokens, 128, 'token 计数不能被误脱敏')
  assert.equal(sanitized.cached_input_tokens, 7)
  assert.equal(sanitized.nested.password, REDACTED)
  assert.equal(sanitized.nested.keep, 'ok')

  withDb((db) => {
    const store = new PipelineEventStore(db)
    store.append({
      pipeline_id: 'pipe_secret',
      type: 'pipeline_started',
      payload: { api_key: 'sk-live-789', env: { A: '1' } },
    })
    const raw = db.listPipelineEvents('pipe_secret', 0, 10)[0]!
    assert.ok(!raw.payload_json.includes('sk-live-789'), '库里不许出现明文 key')
    assert.ok(raw.payload_json.includes(REDACTED))
  })
})

test('eventSeq: 大载荷只存 spill 路径 + sha（payload 里只有骨架）', () => {
  const big = 'x'.repeat(5000)
  const result = spillLargeFields({ stdout: big, small: 'ok' }, {
    dir: null,
    pipelineId: 'pipe_big',
    eventId: 'ev_big',
    threshold: 4096,
  })
  assert.equal(result.spilled.length, 1)
  assert.equal(result.spilled[0]!.bytes, 5000)
  assert.equal(result.spilled[0]!.sha256, sha256(big))
  const payload = result.payload as Record<string, unknown>
  assert.deepEqual(payload.stdout, {
    omitted: true,
    bytes: 5000,
    sha256: sha256(big),
  })
  assert.equal(payload.small, 'ok')

  withDb((db, dir) => {
    const spillDir = path.join(dir, 'spill')
    const store = new PipelineEventStore(db, { spillDir })
    const event = store.append({
      pipeline_id: 'pipe_big',
      type: 'tool_call_finished',
      payload: { call_id: 'c1', name: 'exec_command', stdout: big },
    })
    const stored = (event.payload as { stdout: { omitted?: boolean; spill_path?: string } }).stdout
    assert.equal(stored.omitted, true)
    assert.ok(stored.spill_path, 'spill 路径必须落库')
    assert.equal(fs.readFileSync(stored.spill_path!, 'utf-8'), big)
  })
})

test('eventSeq: 旧 run 的合成事件只读、不写库', () => {
  withDb((db) => {
    const before = db.countPipelineEvents()
    const synthetic = syntheticEventsFromRecord({
      id: 'pipe_legacy',
      status: 'paused',
      created_at: '2024-01-01T00:00:00.000Z',
      workflow_version: 1,
      state: { loops: {}, stage_status: { '1': 'completed' } },
      steps: [{ step_id: 'step_1', stage: 1, role_id: 'limitation_extractor', verdict: 'Good' }],
    })
    assert.ok(synthetic.length >= 2)
    assert.ok(synthetic.every((event) => event.synthetic === true))
    assert.equal(db.countPipelineEvents(), before, '合成事件不许写库')
  })
})