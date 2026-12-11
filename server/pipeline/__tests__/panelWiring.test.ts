/**
 * R8b · 评审团真正扇出（`runLiveStep` 里接的是 `panelPlanFor` / `runReviewPanel`）
 *
 * 断言：
 * 1. `n_reviewers=3` → 3 次评审（3 个 rubric 侧重，互相不可见），step 的 `score` = 中位数；
 * 2. `must_fix` 并集去重后写回 step（`applyLiveOutputToState` 的 `peer_reviewer` 分支不改也能工作）；
 * 3. `usage` 是三次之和（成本不漏记）；事件带 `panel_variant` 索引；
 * 4. `n_reviewers=1` → 只调 1 次（退化为既有行为）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { toolCall } from '../../agent/__tests__/helpers'
import { makeHarness, requestText } from './engineHarness'

const AUTHOR_CLAIM = 'AUTHOR-CLAIM：本阶段实验极其充分，无需任何补充实验。'

function reviewPayload(input: {
  score: number
  rubric: [number, number, number, number]
  mustFix: string[]
  refs: string[]
}) {
  return {
    verdict: input.score >= 6 ? 'Accept' : 'Rebuttal',
    score: input.score,
    decision: input.score >= 6 ? 'Accept' : 'WeakAccept',
    weaknesses: input.mustFix,
    strengths: ['方法清晰'],
    rationale: '按 rubric 打分',
    rubric_scores: {
      correctness: input.rubric[0],
      novelty: input.rubric[1],
      clarity: input.rubric[2],
      evidence: input.rubric[3],
    },
    must_fix: input.mustFix,
    evidence_refs: input.refs,
    summary: `评审完成（score=${input.score}）`,
  }
}

const REVIEWS = [
  reviewPayload({ score: 9, rubric: [9, 9, 9, 9], mustFix: ['workspace/a.py:1 缺 seed'], refs: ['met_a1'] }),
  reviewPayload({
    score: 4,
    rubric: [4, 4, 4, 4],
    mustFix: ['workspace/a.py:1 缺 seed', 'workspace/b.py:2 无消融'],
    refs: ['met_b2'],
  }),
  reviewPayload({ score: 6, rubric: [6, 6, 6, 6], mustFix: [], refs: ['artifacts/c/metrics.json'] }),
]

function script(index: number) {
  const payload = REVIEWS[index]
  if (!payload) throw new Error(`panel 只应调 3 次，实际第 ${index + 1} 次`)
  return { tool_calls: [toolCall(`panel_${index}`, 'submit_result', payload)] }
}

test('panelWiring: 3 个变体 → 中位数评分 / must_fix 去重 / usage 求和 / 事件带 panel_variant', async () => {
  const h = makeHarness({
    role: 'peer_reviewer',
    script,
    prepare: (run) => {
      // 作者叙述（不应出现在任何一次评审请求里）
      run.steps.push({
        step_id: 'step_author',
        step_index: 0,
        stage: 2,
        role_id: 'fullset_coder',
        role_display_name: '全集编码器',
        status: 'succeeded',
        verdict: 'Good',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        duration_ms: 1,
        output: { summary: AUTHOR_CLAIM },
        output_summary: { text: AUTHOR_CLAIM },
        llm_response: AUTHOR_CLAIM,
        tool_calls: [],
      } as never)
    },
  })
  try {
    await h.step()
    assert.equal(h.savedSteps.length, 1)
    const step = h.savedSteps[0]
    const payload = step.output as Record<string, unknown>
    // ① 中位数：9 / 4 / 6 → 6
    assert.equal(payload.score, 6, `聚合评分应为中位数 6，实际 ${String(payload.score)}`)
    assert.equal(payload.n_reviewers, 3)
    assert.deepEqual(payload.rubric_scores, {
      correctness: 6,
      novelty: 6,
      clarity: 6,
      evidence: 6,
    })
    // ② must_fix 并集去重
    assert.deepEqual(step.output.weaknesses, ['workspace/a.py:1 缺 seed', 'workspace/b.py:2 无消融'])
    assert.equal((step.output.must_fix as string[]).length, 2)
    // 争议：correctness 极差 9-4=5 > 4
    assert.equal(payload.has_controversy, true)
    assert.deepEqual(
      (payload.controversial as Array<{ dimension: string }>).map((item) => item.dimension),
      ['correctness', 'novelty', 'clarity', 'evidence'],
    )
    // ③ 下游 peer_reviewer 分支照常工作（不改代码）
    assert.equal(h.run.state.peer_reviews.length, 1)
    assert.equal(h.run.state.peer_reviews[0].score, 6)
    assert.deepEqual(h.run.state.peer_reviews[0].weaknesses, [
      'workspace/a.py:1 缺 seed',
      'workspace/b.py:2 无消融',
    ])
    // ④ usage 是三次之和（每次假 LLM：in=100 / out=50）
    assert.equal(step.usage?.input_tokens, 300)
    assert.equal(step.usage?.output_tokens, 150)
    assert.equal((step.tool_calls ?? []).length, 3)
    // ⑤ 事件：3 个 variant + 1 次汇总
    const started = h.run.events.filter((event) => event.event_type === 'panel_variant_started')
    assert.equal(started.length, 3)
    assert.deepEqual(
      started.map((event) => event.payload.panel_variant),
      [1, 2, 3],
    )
    const aggregated = h.run.events.filter((event) => event.event_type === 'review_panel_aggregated')
    assert.equal(aggregated.length, 1)
    assert.equal(aggregated[0].payload.n_reviewers, 3)
    assert.equal(aggregated[0].payload.score, 6)
    // ⑥ 三个变体的 rubric 侧重不同，且都看不到作者叙述
    assert.equal(h.llm.requests.length, 3)
    const texts = h.llm.requests.map((request) => requestText(request))
    assert.ok(texts[0].includes('方法严谨性'), '第 1 个变体应是方法严谨性')
    assert.ok(texts[1].includes('实验充分性'), '第 2 个变体应是实验充分性')
    assert.ok(texts[2].includes('写作与可复现性'), '第 3 个变体应是写作与可复现性')
    for (const text of texts) {
      assert.equal(text.includes(AUTHOR_CLAIM), false, '评审变体不应看到作者 summary')
    }
  } finally {
    h.cleanup()
  }
})

test('panelWiring: n_reviewers=1 退化为单次评审（既有行为）', async () => {
  const previous = process.env.PAPER_FACTORY_N_REVIEWERS
  process.env.PAPER_FACTORY_N_REVIEWERS = '1'
  const h = makeHarness({
    role: 'peer_reviewer',
    script: (index) => {
      if (index > 0) throw new Error('n_reviewers=1 时不应有第 2 次调用')
      return { tool_calls: [toolCall('single', 'submit_result', REVIEWS[0])] }
    },
  })
  try {
    await h.step()
    assert.equal(h.llm.requests.length, 1)
    const events = h.run.events.map((event) => event.event_type)
    assert.equal(events.includes('review_panel_aggregated'), false, '单人评审不走评审团')
    assert.equal(h.savedSteps.length, 1)
    // 单评审直接用自己给的 score（9）
    assert.equal(h.savedSteps[0].output.score, 9)
    assert.equal(h.savedSteps[0].usage?.input_tokens, 100)
  } finally {
    if (previous === undefined) delete process.env.PAPER_FACTORY_N_REVIEWERS
    else process.env.PAPER_FACTORY_N_REVIEWERS = previous
    h.cleanup()
  }
})
