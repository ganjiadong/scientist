/**
 * R7（§3.4 / §5.1）· tool_calls 表：一次工具循环后行数 === `step.tool_calls.length`，
 * 失败行 `ok=0` 且 `exit_code` 正确；同时覆盖按 name / ok 过滤的查询接口数据源。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { PipelineStepArtifact } from '../../../frontend/src/api/types'
import { PaperFactoryDb } from '../../db'
import type { PipelineRecord } from '../../pipelineEngine'
import { ScientistStore } from '../../store'
import { ChangeLedger } from '../changeLedger'

function probeOf(db: PaperFactoryDb): {
  recordStepToolCalls: (run: PipelineRecord, step: PipelineStepArtifact) => void
  changeLedger: ChangeLedger
} {
  // 绕过 store 构造函数（只要 db + 账本两个依赖）—— 被测的是真实方法体
  const probe = Object.create(ScientistStore.prototype) as Record<string, unknown>
  probe.db = db
  probe.changeLedger = new ChangeLedger({ now: () => '2024-01-01T00:00:00.000Z' })
  return probe as unknown as {
    recordStepToolCalls: (run: PipelineRecord, step: PipelineStepArtifact) => void
    changeLedger: ChangeLedger
  }
}

function fakeRun(): PipelineRecord {
  return {
    id: 'pipe_tc',
    attempts: [
      {
        attempt_id: 'att_1',
        pipeline_id: 'pipe_tc',
        node_id: 'subset_coder',
        scope_key: 'idea_a',
        attempt_no: 1,
        status: 'succeeded',
        started_at: '2024-01-01T00:00:00.000Z',
        step_id: 'step_1',
      },
    ],
    state: { current_scope_key: 'idea_a' },
  } as unknown as PipelineRecord
}

function fakeStep(overrides: Partial<PipelineStepArtifact> = {}): PipelineStepArtifact {
  return {
    step_id: 'step_1',
    step_index: 0,
    stage: 2,
    role_id: 'subset_coder',
    role_display_name: '子集编码器',
    llm_profile_name: 'p1',
    model: 'gpt-4o-mini',
    model_source: 'global_default',
    execution_kind: 'live',
    verdict: 'Good',
    output_type: 'diff',
    output_summary: {},
    output: {},
    duration_ms: 1000,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:01:00.000Z',
    conversation: [],
    scope_key: 'idea_a',
    tool_calls: [
      {
        call_id: 'c1',
        name: 'exec_command',
        arguments: { cmd: 'python train.py' },
        ok: true,
        duration_ms: 1200,
        exit_code: 0,
      },
      {
        call_id: 'c2',
        name: 'exec_command',
        arguments: { cmd: 'python eval.py' },
        ok: false,
        duration_ms: 300,
        exit_code: 2,
        hint: 'exit=2',
      },
      {
        call_id: 'c3',
        name: 'apply_patch',
        arguments: { files: [{ path: 'src/model.py' }] },
        ok: true,
        duration_ms: 20,
        data: {
          files: [
            {
              path: 'src/model.py',
              kind: 'update',
              before_sha: 'sha_before',
              after_sha: 'sha_after',
              added: 12,
              removed: 3,
            },
          ],
        },
      },
    ],
    ...overrides,
  }
}

test('toolCalls: 一次工具循环 → tool_calls 行数 === step.tool_calls.length（失败行 ok=0 且 exit_code 正确）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-toolcalls-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    const probe = probeOf(db)
    const step = fakeStep()
    probe.recordStepToolCalls(fakeRun(), step)

    const rows = db.listToolCalls('pipe_tc')
    assert.equal(rows.length, step.tool_calls!.length)

    const failed = rows.filter((row) => Number(row.ok) === 0)
    assert.equal(failed.length, 1)
    assert.equal(failed[0]!.name, 'exec_command')
    assert.equal(Number(failed[0]!.exit_code), 2)
    assert.equal(String(failed[0]!.error_hint), 'exit=2')

    const rowsAgain = db.listToolCalls('pipe_tc', { name: 'exec_command' })
    assert.equal(rowsAgain.length, 2, '按 name 过滤')
    const okRows = db.listToolCalls('pipe_tc', { name: 'exec_command', ok: true })
    assert.equal(okRows.length, 1, '按 ok=true 过滤')
    const badRows = db.listToolCalls('pipe_tc', { ok: false })
    assert.equal(badRows.length, 1, '按 ok=false 过滤')

    // 幂等：重复写不产生重复行（tool_call_id 由 (run, step, call_id) 决定）
    probe.recordStepToolCalls(fakeRun(), step)
    assert.equal(db.listToolCalls('pipe_tc').length, 3)

    // §3.5：apply_patch 的 data.files 落账本（同一步被写两次 → revision 递增，不覆盖历史）
    const changes = db.listFileChanges('pipe_tc')
    assert.equal(changes.length, 2)
    assert.equal(String(changes[0]!.path), 'src/model.py')
    assert.equal(Number(changes[0]!.lines_added), 12)
    assert.deepEqual(changes.map((row) => Number(row.revision)), [1, 2])
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('toolCalls: 没有工具调用的步不写行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-toolcalls-empty-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    const probe = probeOf(db)
    probe.recordStepToolCalls(fakeRun(), fakeStep({ tool_calls: [] }))
    assert.equal(db.listToolCalls('pipe_tc').length, 0)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})