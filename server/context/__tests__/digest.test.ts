/**
 * R5 · StepDigest（规格 §5.1 `digest.test.ts`）
 *
 * 断言：100 步历史的 digest 总量 < 8k token；最近 6 步完整渲染，更早单行。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { PipelineStepArtifact } from '../../../frontend/src/api/types'
import {
  buildStepDigest,
  DIGEST_FULL_RENDER,
  renderDigestFull,
  renderDigestLine,
  renderStepDigests,
  type StepDigest,
} from '../digest'
import { estimateTokens } from '../tokens'

function step(index: number): PipelineStepArtifact {
  const verdicts = ['Good', 'Engineer', 'Bad', 'Passed']
  return {
    step_id: `step_${String(index).padStart(3, '0')}`,
    step_index: index,
    stage: (index % 6) + 1,
    role_id: 'subset_coder',
    role_display_name: '子集编码器',
    llm_profile_name: 'p',
    model: 'm',
    model_source: 'global_default',
    execution_kind: 'live',
    verdict: verdicts[index % verdicts.length],
    output_type: 'CoderResult',
    output_summary: { text: `第 ${index} 步完成` },
    output: {
      summary: `第 ${index} 步把 optimizer 换成 SGD 并跑了 3 个 epoch，val_score 有提升。`,
      open_issues: [`第 ${index} 步还有 seed=42 的对照没跑`],
      repro_path: `artifacts/step_${index}/repro.json`,
    },
    duration_ms: 1000,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    conversation: [],
    scope_key: 'idea_1',
    tool_calls: [
      {
        call_id: `c${index}a`,
        name: 'exec_command',
        arguments: { cmd: 'python workspace/train.py --epochs 3' },
        ok: true,
        duration_ms: 100,
        exit_code: 0,
        spill_path: `.pf/artifacts/tool_${index}.log`,
      },
      {
        call_id: `c${index}b`,
        name: 'apply_patch',
        arguments: { path: 'workspace/train.py' },
        ok: true,
        duration_ms: 20,
      },
    ],
  }
}

test('digest: 100 步历史总量 < 8k token；最近 6 步完整渲染', () => {
  const digests: StepDigest[] = Array.from({ length: 100 }, (_, i) =>
    buildStepDigest({
      step: step(i),
      metrics: [{ metric_id: `met_${i}`, name: 'val_score', value: 0.8 + i / 1000 }],
    }),
  )
  const rendered = renderStepDigests(digests)
  const tokens = estimateTokens(rendered)
  assert.ok(tokens < 8000, `100 步 digest 过大：${tokens} tokens`)
  // 最近 6 步完整渲染（含摘要/指标/命令），第 94 步及更早是单行
  assert.ok(rendered.includes(renderDigestFull(digests[99])))
  assert.ok(rendered.includes(renderDigestFull(digests[100 - DIGEST_FULL_RENDER])))
  assert.ok(rendered.includes(renderDigestLine(digests[0])))
  assert.ok(!rendered.includes(renderDigestFull(digests[1])), '更早的步骤不应完整渲染')
})

test('digest: 确定性生成（同一输入两次结果一致，且不改输入）', () => {
  const artifact = step(7)
  const before = JSON.stringify(artifact)
  const a = buildStepDigest({ step: artifact })
  const b = buildStepDigest({ step: artifact })
  assert.deepEqual(a, b)
  assert.equal(JSON.stringify(artifact), before)
})

test('digest: 字段按 §3.7（≤240 字符摘要 / 只留最后 3 条命令 / files_touched / key_artifacts）', () => {
  const longSummary = '很长的总结'.repeat(200)
  const artifact: PipelineStepArtifact = {
    ...step(3),
    output: { summary: longSummary, repro_path: 'artifacts/step_3/repro.json' },
    tool_calls: [
      ...Array.from({ length: 6 }, (_, i) => ({
        call_id: `c${i}`,
        name: 'exec_command',
        arguments: { cmd: `cmd_${i}` },
        ok: true,
        duration_ms: 1,
        exit_code: i,
      })),
      {
        call_id: 'patch_1',
        name: 'apply_patch',
        arguments: { path: 'workspace/train.py' },
        ok: true,
        duration_ms: 1,
      },
    ],
  }
  const digest = buildStepDigest({ step: artifact })
  assert.equal(digest.summary.length, 240)
  assert.deepEqual(digest.commands.map((item) => item.cmd), ['cmd_3', 'cmd_4', 'cmd_5'])
  assert.equal(digest.commands[2].exit_code, 5)
  assert.ok(digest.files_touched.some((file) => file.path === 'workspace/train.py'))
  assert.ok(digest.key_artifacts.some((path) => path.endsWith('repro.json')))
  assert.equal(digest.scope_key, 'idea_1')
})

test('digest: 单行渲染格式（`[Stage2/role/scope/verdict] name=value (metric_id)`）', () => {
  const digest = buildStepDigest({
    step: step(1),
    metrics: [{ metric_id: 'met_a1b2', name: 'val_score', value: 0.812 }],
  })
  const line = renderDigestLine(digest)
  assert.ok(line.startsWith('[Stage2/subset_coder/idea_1/Engineer]'))
  assert.ok(line.includes('val_score=0.812 (met_a1b2)'))
})