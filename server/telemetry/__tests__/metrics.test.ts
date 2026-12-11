/**
 * R7（§3.8 / §5.1）· `/metrics`：输出必须能被 Prometheus 文本格式解析
 * （逐行正则校验），且 7 个序列名齐全（没有样本时也输出 0 基线）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PaperFactoryDb } from '../../db'
import {
  METRIC_NAMES,
  collectMetricsSnapshot,
  escapeLabelValue,
  formatMetricValue,
  renderMetrics,
  type MetricsSnapshot,
} from '../metrics'

/** Prometheus 文本样本行：`name{labels} value`（name 可带 `_total`） */
const SAMPLE_LINE = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})? -?(\d+(\.\d+)?|[+-]?Inf|NaN)$/
const COMMENT_LINE = /^# (HELP|TYPE) /

function assertParsable(text: string): string[] {
  const lines = text.split('\n').filter((line) => line.length > 0)
  for (const line of lines) {
    if (COMMENT_LINE.test(line)) continue
    assert.match(line, SAMPLE_LINE, `不可解析的样本行: ${line}`)
  }
  return lines
}

const SNAPSHOT: MetricsSnapshot = {
  steps: [{ pipeline_id: 'pipe_x', role_id: 'subset_coder', verdict: 'Good', count: 3 }],
  tools: [{ name: 'exec_command', ok: 0, count: 12 }],
  toolDurations: [{ name: 'exec_command', duration_sum: 812341 }],
  tokens: [{ model: 'gpt-4o-mini', prompt_tokens: 182734, completion_tokens: 1000 }],
  costs: [{ pipeline_id: 'pipe_x', cost_usd: 1.834 }],
  compactions: [{ pipeline_id: 'pipe_x', count: 7 }],
  approvals_pending: 1,
}

test('metrics: 输出逐行可被 Prometheus 文本解析，且 7 个序列齐全', () => {
  const text = renderMetrics(SNAPSHOT)
  const lines = assertParsable(text)
  for (const name of METRIC_NAMES) {
    assert.ok(
      lines.some((line) => line.startsWith(`${name}{`) || line.startsWith(`${name} `)),
      `缺少序列 ${name}`,
    )
  }
  assert.ok(
    lines.includes('pf_pipeline_steps_total{pipeline="pipe_x",role="subset_coder",verdict="Good"} 3'),
  )
  assert.ok(lines.includes('pf_tool_calls_total{name="exec_command",ok="false"} 12'))
  assert.ok(lines.includes('pf_tool_call_duration_ms_sum{name="exec_command"} 812341'))
  assert.ok(lines.includes('pf_llm_tokens_total{model="gpt-4o-mini",kind="input"} 182734'))
  assert.ok(lines.includes('pf_llm_tokens_total{model="gpt-4o-mini",kind="output"} 1000'))
  assert.ok(lines.includes('pf_llm_cost_usd_total{pipeline="pipe_x"} 1.834'))
  assert.ok(lines.includes('pf_context_compactions_total{pipeline="pipe_x"} 7'))
  assert.ok(lines.includes('pf_approvals_pending 1'))
})

test('metrics: 空快照也输出 0 基线（便于告警差分）', () => {
  const text = renderMetrics({
    steps: [],
    tools: [],
    toolDurations: [],
    tokens: [],
    costs: [],
    compactions: [],
    approvals_pending: 0,
  })
  const lines = assertParsable(text)
  for (const name of METRIC_NAMES) {
    assert.ok(lines.includes(`${name} 0`), `缺少 0 基线 ${name}`)
  }
})

test('metrics: label 转义与数字格式', () => {
  assert.equal(escapeLabelValue('a"b\\c\nd'), 'a\\"b\\\\c\\nd')
  assert.equal(formatMetricValue(3), '3')
  assert.equal(formatMetricValue(1.834), '1.834')
  assert.equal(formatMetricValue(0), '0')
  assert.equal(formatMetricValue(Number.NaN), '0')
  const text = renderMetrics({
    ...SNAPSHOT,
    steps: [{ pipeline_id: 'pipe"x', role_id: 'r', verdict: 'v', count: 1 }],
  })
  assertParsable(text)
  assert.ok(text.includes('pipeline="pipe\\"x"'))
})

test('metrics: 从 DB 聚合（tool_calls / approvals）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-metrics-'))
  const db = new PaperFactoryDb(path.join(dir, 'test.db'))
  db.db.exec('PRAGMA foreign_keys = OFF')
  try {
    db.insertToolCalls([
      {
        tool_call_id: 'c1',
        pipeline_id: 'pipe_m',
        seq_in_step: 1,
        name: 'exec_command',
        args_json: '{}',
        ok: true,
        duration_ms: 100,
        created_at: '2024-01-01T00:00:00.000Z',
      },
      {
        tool_call_id: 'c2',
        pipeline_id: 'pipe_m',
        seq_in_step: 2,
        name: 'exec_command',
        args_json: '{}',
        ok: false,
        duration_ms: 300,
        created_at: '2024-01-01T00:00:01.000Z',
      },
    ])
    db.db
      .prepare(
        `INSERT INTO approvals
           (approval_id, pipeline_id, node_id, step_id, tool_call_id, kind, payload_json,
            justification, created_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        'ap_1',
        'pipe_m',
        'n',
        null,
        'c1',
        'exec',
        '{}',
        'j',
        '2024-01-01T00:00:00.000Z',
        '2999-01-01T00:00:00.000Z',
      )

    const snapshot = collectMetricsSnapshot(db)
    const text = renderMetrics(snapshot)
    assertParsable(text)
    assert.ok(text.includes('pf_tool_calls_total{name="exec_command",ok="true"} 1'), text)
    assert.ok(text.includes('pf_tool_calls_total{name="exec_command",ok="false"} 1'), text)
    assert.ok(text.includes('pf_tool_call_duration_ms_sum{name="exec_command"} 400'), text)
    assert.ok(text.includes('pf_approvals_pending 1'), text)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})