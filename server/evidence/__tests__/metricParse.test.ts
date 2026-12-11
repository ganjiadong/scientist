/**
 * R3 §5.1 · `metricParse.test.ts`
 * 合法标记行解析成功；非法 JSON 产生 warn 而非 metric；同一 task 多次打印取最后一条并记 `superseded`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { makeTempWorkspace } from '../../agent/__tests__/helpers'
import { collectMetrics, parseMetricMarkers } from '../collectMetrics'

const MARKER =
  '[PF_METRIC] {"name":"val_score","value":0.8123,"split":"test","seed":42,"higher_is_better":true}'

test('metricParse: 合法标记行解析成功（split / seed / higher_is_better 全部来自输出）', () => {
  const parsed = parseMetricMarkers(`epoch 1 done\n${MARKER}\ntail`)
  assert.equal(parsed.metrics.length, 1)
  assert.deepEqual(parsed.metrics[0], {
    name: 'val_score',
    value: 0.8123,
    split: 'test',
    seed: 42,
    higher_is_better: true,
  })
  assert.equal(parsed.warnings.length, 0)
  assert.equal(parsed.superseded.length, 0)
})

test('metricParse: 非法 JSON 只产生 warn 证据，不产生 metric', () => {
  const parsed = parseMetricMarkers('[PF_METRIC] {"name":"val_score","value":')
  assert.equal(parsed.metrics.length, 0)
  assert.equal(parsed.warnings.length, 1)
  assert.match(parsed.warnings[0].reason, /JSON 非法/)
  // 字段缺失也算 warn
  const missing = parseMetricMarkers('[PF_METRIC] {"name":"val_score"}')
  assert.equal(missing.metrics.length, 0)
  assert.match(missing.warnings[0].reason, /value/)
})

test('metricParse: 同一 task 多次打印取最后一条并记 superseded', () => {
  const text = [
    '[PF_METRIC] {"name":"val_score","value":0.5,"split":"test","seed":1}',
    '[PF_METRIC] {"name":"val_score","value":0.6,"split":"test","seed":1}',
    '[PF_METRIC] {"name":"val_score","value":0.7,"split":"test","seed":1}',
  ].join('\n')
  const parsed = parseMetricMarkers(text)
  assert.equal(parsed.metrics.length, 1)
  assert.equal(parsed.metrics[0].value, 0.7)
  assert.equal(parsed.superseded.length, 2)
  assert.deepEqual(
    parsed.superseded.map((item) => item.value),
    [0.5, 0.6],
  )
})

test('metricParse: collectMetrics 走通道 A，去重键是 (name, source_ref, code_git_sha)', () => {
  const temp = makeTempWorkspace({ 'configs/base.yaml': 'dataset: LongBench\nlr: 0.001\n' })
  try {
    const first = collectMetrics({
      pipeline_id: 'pipe_t',
      attempt_id: 'step_1',
      step_id: 'step_1',
      root_dir: temp.root,
      head_sha: 'sha_head',
      exec_logs: [{ task_id: 'task_a', text: MARKER }],
      scan_artifacts: false,
      now: () => '2025-01-01T00:00:00.000Z',
    })
    assert.equal(first.metrics.length, 1)
    const metric = first.metrics[0]
    assert.equal(metric.source, 'stdout_marker')
    assert.equal(metric.source_ref, 'task_a')
    assert.equal(metric.attempt_id, 'step_1')
    assert.equal(metric.code_git_sha, 'sha_head')
    assert.equal(metric.config_hash.length, 64)
    assert.equal(metric.protocol_hash.length, 64)
    assert.ok(first.evidence.some((item) => item.kind === 'stdout_marker'))

    // 同 task 再打印一次（值变了）→ 同键覆盖，只保留最新，并记 superseded
    const second = collectMetrics({
      pipeline_id: 'pipe_t',
      attempt_id: 'step_1',
      step_id: 'step_1',
      root_dir: temp.root,
      head_sha: 'sha_head',
      exec_logs: [
        { task_id: 'task_a', text: '[PF_METRIC] {"name":"val_score","value":0.9,"split":"test","seed":42}' },
      ],
      scan_artifacts: false,
      ledger: first.metrics,
      now: () => '2025-01-01T00:05:00.000Z',
    })
    assert.equal(second.metrics.length, 1)
    assert.equal(second.metrics[0].value, 0.9)
    assert.equal(second.metrics[0].source_ref, 'task_a')
    assert.ok(second.evidence.some((item) => item.kind === 'superseded'))
  } finally {
    temp.cleanup()
  }
})

test('metricParse: 通道 B 读 artifacts/**/metrics.json，非法文件只记 warn', () => {
  const temp = makeTempWorkspace({
    'artifacts/run1/metrics.json': JSON.stringify({
      metrics: [{ name: 'val_score', value: 0.77, split: 'test', seed: 7, higher_is_better: true }],
      config: 'configs/base.yaml',
      code_sha: 'sha_from_agent',
    }),
    'artifacts/run2/metrics.json': '{ not json',
    'configs/base.yaml': 'dataset: OpenBookQA\n',
  })
  try {
    const result = collectMetrics({
      pipeline_id: 'pipe_b',
      attempt_id: 'step_b',
      step_id: 'step_b',
      root_dir: temp.root,
      head_sha: 'sha_host',
      scan_artifacts: true,
    })
    assert.equal(result.metrics.length, 1)
    assert.equal(result.metrics[0].source, 'metrics_file')
    assert.equal(result.metrics[0].source_ref, 'artifacts/run1/metrics.json')
    // code_sha 与宿主不一致 → 保留宿主值 + 记 warn（这是「Agent 试图声明 commit」的审计信号）
    assert.equal(result.metrics[0].code_git_sha, 'sha_host')
    assert.ok(result.evidence.some((item) => item.kind === 'code_sha_mismatch'))
    // 非法 metrics.json 只产 warn 证据
    assert.ok(
      result.evidence.some(
        (item) => item.kind === 'malformed_marker' && item.ref === 'artifacts/run2/metrics.json',
      ),
    )
  } finally {
    temp.cleanup()
  }
})
