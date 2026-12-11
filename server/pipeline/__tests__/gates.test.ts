/**
 * R4 · §3.3 门禁真值表（**表驱动，逐行覆盖**）
 *
 * 规格 §3.3 的表格共 48 行（Stage 1: 8 · Stage 2: 14 · Stage 3: 3 · Stage 4: 9 · Stage 5: 5 · Stage 6: 9）。
 * `GATE_TABLE_ROW_COUNT` 是硬编码的行数守门：少一行、多一行都失败。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { PipelineMetricView } from '../../../frontend/src/api/types'
import {
  GATE_TABLE_ROW_COUNT,
  evaluateGate,
  makeGateContext,
  scopedLoops,
  type GateContextPatch,
} from '../gates'
import type { IdeaScopeState, Transition } from '../workflow'

const SCOPE = 'idea_1'

function scope(ideaId = SCOPE, status: IdeaScopeState['status'] = 'coding'): IdeaScopeState {
  return { idea_id: ideaId, title: `想法 ${ideaId}`, status, loops: {} }
}

function metric(overrides: Partial<PipelineMetricView> = {}): PipelineMetricView {
  return {
    metric_id: 'met_1',
    attempt_id: 'step_1',
    name: 'val_score',
    value: 0.9,
    higher_is_better: true,
    split: 'test',
    seed: 42,
    config_hash: 'cfg',
    code_git_sha: 'abc123',
    protocol_hash: 'proto',
    source: 'stdout_marker',
    source_ref: 'task_1',
    created_at: '2024-01-01T00:00:00.000Z',
    ...overrides,
  }
}

interface Row {
  /** 表里的行号（便于失败定位） */
  id: string
  node: string
  ctx: Omit<GateContextPatch, 'node_id'>
  /** 允许同一行覆盖多个节点（§3.3 的「rebuttal_planner / rebuttal_coder / paper_enhancer」） */
  nodes?: string[]
  expect: (transition: Transition) => void
}

const isGoto = (nodes: string[]) => (t: Transition) => {
  assert.equal(t.kind, 'goto')
  assert.deepEqual((t as Extract<Transition, { kind: 'goto' }>).nodes, nodes)
  assert.ok(t.reason.length > 0, 'reason 不能为空')
}

const isLoopBack = (to: string, loopId: string, resumeChain?: string[]) => (t: Transition) => {
  assert.equal(t.kind, 'loop_back')
  const cast = t as Extract<Transition, { kind: 'loop_back' }>
  assert.equal(cast.to, to)
  assert.equal(cast.loop_id, loopId)
  if (resumeChain) assert.deepEqual(cast.resume_chain, resumeChain)
}

const isEnd = (status: string) => (t: Transition) => {
  assert.equal(t.kind, 'end')
  assert.equal((t as Extract<Transition, { kind: 'end' }>).status, status)
}

const isEliminate = (scopeId: string) => (t: Transition) => {
  assert.equal(t.kind, 'eliminate_scope')
  assert.equal((t as Extract<Transition, { kind: 'eliminate_scope' }>).scope_id, scopeId)
}

const ROWS: Row[] = [
  // ------------------------------- Stage 1 -------------------------------
  {
    id: 'S1-1 limitation_extractor 总是',
    node: 'limitation_extractor',
    ctx: {},
    expect: isGoto(['limitation_verifier']),
  },
  {
    id: 'S1-2 limitation_verifier Verified',
    node: 'limitation_verifier',
    ctx: { verdict: 'Verified' },
    expect: isGoto(['idea_generator']),
  },
  {
    id: 'S1-3 limitation_verifier NeedsRevision 且轮次未尽',
    node: 'limitation_verifier',
    ctx: { verdict: 'NeedsRevision', loops: scopedLoops('__run__', { limitation: 0 }) },
    expect: isLoopBack('limitation_extractor', 'limitation', ['limitation_verifier']),
  },
  {
    id: 'S1-4 limitation_verifier NeedsRevision 且用尽',
    node: 'limitation_verifier',
    ctx: {
      verdict: 'NeedsRevision',
      loops: scopedLoops('__run__', { limitation: 3 }),
      budget: { max_limitation_rounds: 3 },
    },
    expect: isEnd('failed'),
  },
  {
    id: 'S1-5 idea_generator 有想法',
    node: 'idea_generator',
    ctx: { parsed: { ideas: [{ idea_id: 'idea_1' }] } },
    expect: isGoto(['novelty_checker']),
  },
  {
    id: 'S1-6 idea_generator ideas 为空',
    node: 'idea_generator',
    ctx: { parsed: { ideas: [] } },
    expect: isEnd('failed'),
  },
  {
    id: 'S1-7 novelty_checker 至少 1 个达标',
    node: 'novelty_checker',
    ctx: { parsed: { ideas: [{ idea_id: 'idea_1', novelty_score: 0.9 }] } },
    expect: isGoto(['baseline_coder']),
  },
  {
    id: 'S1-8 novelty_checker 全部低于阈值',
    node: 'novelty_checker',
    ctx: { parsed: { ideas: [{ idea_id: 'idea_1', novelty_score: 0.1 }] } },
    expect: isEnd('no_improvement'),
  },

  // ------------------------------- Stage 2 -------------------------------
  {
    id: 'S2-1 baseline_coder 有 baseline metric',
    node: 'baseline_coder',
    ctx: { metrics: [metric()], scopes: { [SCOPE]: scope() } },
    expect: isGoto(['subset_coder']),
  },
  {
    id: 'S2-2 baseline_coder 无 metric',
    node: 'baseline_coder',
    ctx: { metrics: [], parsed: {}, scopes: { [SCOPE]: scope() } },
    expect: isEnd('failed'),
  },
  {
    id: 'S2-3 subset_coder 总是',
    node: 'subset_coder',
    ctx: { scope_key: SCOPE, scopes: { [SCOPE]: scope() } },
    expect: isGoto(['subset_critic']),
  },
  {
    id: 'S2-4 subset_critic Good',
    node: 'subset_critic',
    ctx: { scope_key: SCOPE, verdict: 'Good', scopes: { [SCOPE]: scope() } },
    expect: isGoto(['fullset_coder']),
  },
  {
    id: 'S2-5 subset_critic Engineer 且轮次未尽',
    node: 'subset_critic',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Engineer',
      loops: scopedLoops(SCOPE, { eng_subset: 0 }),
      scopes: { [SCOPE]: scope() },
    },
    expect: isLoopBack('subset_engineer', 'eng_subset', ['subset_critic']),
  },
  {
    id: 'S2-6 subset_critic Engineer 用尽视为 Bad',
    node: 'subset_critic',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Engineer',
      loops: scopedLoops(SCOPE, { eng_subset: 2 }),
      budget: { n_eng: 2 },
      scopes: { [SCOPE]: scope() },
    },
    expect: isEliminate(SCOPE),
  },
  {
    id: 'S2-7 subset_critic Bad',
    node: 'subset_critic',
    ctx: { scope_key: SCOPE, verdict: 'Bad', scopes: { [SCOPE]: scope() } },
    expect: isEliminate(SCOPE),
  },
  {
    id: 'S2-8 fullset_coder 总是',
    node: 'fullset_coder',
    ctx: { scope_key: SCOPE, scopes: { [SCOPE]: scope() } },
    expect: isGoto(['fullset_critic']),
  },
  {
    id: 'S2-9 fullset_critic Good',
    node: 'fullset_critic',
    ctx: { scope_key: SCOPE, verdict: 'Good', scopes: { [SCOPE]: scope() } },
    expect: isGoto(['spec_auditor']),
  },
  {
    id: 'S2-10 fullset_critic Engineer 且轮次未尽',
    node: 'fullset_critic',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Engineer',
      loops: scopedLoops(SCOPE, { eng_full: 0 }),
      scopes: { [SCOPE]: scope() },
    },
    expect: isLoopBack('fullset_engineer', 'eng_full', ['fullset_critic']),
  },
  {
    id: 'S2-11 fullset_critic 用尽 / Bad',
    node: 'fullset_critic',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Engineer',
      loops: scopedLoops(SCOPE, { eng_full: 2 }),
      budget: { n_eng: 2 },
      scopes: { [SCOPE]: scope() },
    },
    expect: isEliminate(SCOPE),
  },
  {
    id: 'S2-12 spec_auditor Passed',
    node: 'spec_auditor',
    ctx: { scope_key: SCOPE, verdict: 'Passed', scopes: { [SCOPE]: scope() } },
    expect: isGoto(['idea_evolver']),
  },
  {
    id: 'S2-13 spec_auditor Failed 且轮次未尽（必须重跑 fullset_critic）',
    node: 'spec_auditor',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Failed',
      loops: scopedLoops(SCOPE, { eng_spec: 0 }),
      scopes: { [SCOPE]: scope() },
    },
    expect: isLoopBack('fullset_engineer', 'eng_spec', ['fullset_critic', 'spec_auditor']),
  },
  {
    id: 'S2-14 spec_auditor 用尽',
    node: 'spec_auditor',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Failed',
      loops: scopedLoops(SCOPE, { eng_spec: 2 }),
      budget: { n_eng: 2 },
      scopes: { [SCOPE]: scope() },
    },
    expect: isEliminate(SCOPE),
  },

  // ------------------------------- Stage 3 -------------------------------
  {
    id: 'S3-1 idea_evolver 继续演化（轮次未尽且 good 不足）',
    node: 'idea_evolver',
    ctx: {
      loops: scopedLoops('__run__', { evolve: 0 }),
      budget: { max_evolve_rounds: 2, target_good_ideas: 2 },
      good_ideas: [{ idea_id: 'idea_1' }],
    },
    expect: isGoto(['subset_coder']),
  },
  {
    id: 'S3-2 idea_evolver 达 target 或轮次用尽',
    node: 'idea_evolver',
    ctx: {
      loops: scopedLoops('__run__', { evolve: 2 }),
      budget: { max_evolve_rounds: 2, target_good_ideas: 2 },
    },
    expect: isGoto(['idea_selector']),
  },
  {
    id: 'S3-3 idea_selector 选出 h_best',
    node: 'idea_selector',
    ctx: { good_ideas: [{ idea_id: 'idea_1' }], budget: { h_best: 1 } },
    expect: isGoto(['ablation_planner']),
  },

  // ------------------------------- Stage 4 -------------------------------
  {
    id: 'S4-1 ablation_planner 有 experiments',
    node: 'ablation_planner',
    ctx: {
      scope_key: SCOPE,
      parsed: { experiments: [{ name: 'no_route' }, { name: 'no_sparse' }] },
      scopes: { [SCOPE]: scope(SCOPE, 'ablation') },
    },
    expect: isGoto(['ablation_coder']),
  },
  {
    id: 'S4-2 ablation_coder 总是',
    node: 'ablation_coder',
    ctx: { scope_key: SCOPE, scopes: { [SCOPE]: scope(SCOPE, 'ablation') } },
    expect: isGoto(['ablation_critic']),
  },
  {
    id: 'S4-3 ablation_critic Good',
    node: 'ablation_critic',
    ctx: { scope_key: SCOPE, verdict: 'Good', scopes: { [SCOPE]: scope(SCOPE, 'ablation') } },
    expect: isGoto(['result_comparator']),
  },
  {
    id: 'S4-4 ablation_critic Refine 且未用尽',
    node: 'ablation_critic',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Refine',
      loops: scopedLoops(SCOPE, { ablation_refine: 0 }),
      scopes: { [SCOPE]: scope(SCOPE, 'ablation') },
    },
    expect: isLoopBack('fullset_engineer', 'ablation_refine', ['ablation_coder']),
  },
  {
    id: 'S4-5 ablation_critic Refine 用尽',
    node: 'ablation_critic',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Refine',
      loops: scopedLoops(SCOPE, { ablation_refine: 1 }),
      scopes: { [SCOPE]: scope(SCOPE, 'ablation') },
    },
    expect: isGoto(['result_comparator']),
  },
  {
    id: 'S4-6 result_comparator StrictlyBetter',
    node: 'result_comparator',
    ctx: { scope_key: SCOPE, verdict: 'StrictlyBetter', scopes: { [SCOPE]: scope() } },
    expect: (t) => {
      isGoto(['initial_drafter'])(t)
      assert.equal((t as { rollback?: boolean }).rollback, undefined)
    },
  },
  {
    id: 'S4-7 result_comparator NotBetter（回滚）',
    node: 'result_comparator',
    ctx: { scope_key: SCOPE, verdict: 'NotBetter', scopes: { [SCOPE]: scope() } },
    expect: (t) => {
      isGoto(['initial_drafter'])(t)
      assert.equal((t as { rollback?: boolean }).rollback, true)
    },
  },
  {
    id: 'S4-8 result_comparator Invalid 且未用尽',
    node: 'result_comparator',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Invalid',
      loops: scopedLoops(SCOPE, { protocol_retry: 0 }),
      scopes: { [SCOPE]: scope() },
    },
    expect: isLoopBack('ablation_coder', 'protocol_retry', ['ablation_critic', 'result_comparator']),
  },
  {
    id: 'S4-9 result_comparator Invalid 用尽（淘汰 + 回滚）',
    node: 'result_comparator',
    ctx: {
      scope_key: SCOPE,
      verdict: 'Invalid',
      loops: scopedLoops(SCOPE, { protocol_retry: 2 }),
      scopes: { [SCOPE]: scope() },
    },
    expect: (t) => {
      isEliminate(SCOPE)(t)
      assert.equal((t as { rollback?: boolean }).rollback, true)
    },
  },

  // ------------------------------- Stage 5 -------------------------------
  {
    id: 'S5-1 initial_drafter 有 sections',
    node: 'initial_drafter',
    ctx: { parsed: { sections: ['intro', 'method'] } },
    expect: isGoto(['peer_reviewer']),
  },
  {
    id: 'S5-2 peer_reviewer 分数达标且 Accept',
    node: 'peer_reviewer',
    ctx: { verdict: 'Accept', parsed: { score: 9 }, budget: { review_accept_threshold: 8 } },
    expect: isGoto(['meta_reviewer']),
  },
  {
    id: 'S5-3 peer_reviewer 未过且轮次未尽（链式）',
    node: 'peer_reviewer',
    ctx: {
      verdict: 'Rebuttal',
      parsed: { score: 5 },
      loops: scopedLoops('__run__', { peer_review: 0 }),
      budget: { review_accept_threshold: 8, n_peer: 2 },
    },
    expect: (t) => {
      isGoto(['rebuttal_planner', 'rebuttal_coder', 'paper_enhancer', 'peer_reviewer'])(t)
      assert.equal((t as { chain?: boolean }).chain, true)
    },
  },
  {
    id: 'S5-4 peer_reviewer 轮次用尽（low_score）',
    node: 'peer_reviewer',
    ctx: {
      verdict: 'Rebuttal',
      parsed: { score: 5 },
      loops: scopedLoops('__run__', { peer_review: 2 }),
      budget: { review_accept_threshold: 8, n_peer: 2 },
    },
    expect: (t) => {
      isGoto(['meta_reviewer'])(t)
      assert.deepEqual((t as { flags?: string[] }).flags, ['low_score'])
    },
  },
  {
    id: 'S5-5 rebuttal_planner / rebuttal_coder / paper_enhancer 链式后继',
    node: 'rebuttal_planner',
    nodes: ['rebuttal_planner', 'rebuttal_coder', 'paper_enhancer'],
    ctx: {},
    expect: isGoto(['rebuttal_coder']),
  },

  // ------------------------------- Stage 6 -------------------------------
  {
    id: 'S6-1 meta_reviewer Accept（两节点并行 ready）',
    node: 'meta_reviewer',
    ctx: { verdict: 'Accept' },
    expect: isGoto(['ref_verifier', 'method_code_auditor']),
  },
  {
    id: 'S6-2 meta_reviewer Refine 且轮次未尽',
    node: 'meta_reviewer',
    ctx: {
      verdict: 'Refine',
      loops: scopedLoops('__run__', { meta_review: 0 }),
      budget: { n_meta: 1 },
    },
    expect: isGoto(['paper_enhancer']),
  },
  {
    id: 'S6-3 meta_reviewer Refine 用尽',
    node: 'meta_reviewer',
    ctx: {
      verdict: 'Refine',
      loops: scopedLoops('__run__', { meta_review: 1 }),
      budget: { n_meta: 1 },
    },
    expect: isEnd('no_improvement'),
  },
  {
    id: 'S6-4 ref_verifier Passed（join）',
    node: 'ref_verifier',
    ctx: { verdict: 'Passed' },
    expect: isGoto([]),
  },
  {
    id: 'S6-5 ref_verifier Failed 且轮次未尽',
    node: 'ref_verifier',
    ctx: {
      verdict: 'Failed',
      loops: scopedLoops('__run__', { ref_retry: 0 }),
      budget: { n_meta: 1 },
    },
    expect: isLoopBack('paper_enhancer', 'ref_retry', [
      'peer_reviewer',
      'meta_reviewer',
      'ref_verifier',
    ]),
  },
  {
    id: 'S6-6 ref_verifier 用尽',
    node: 'ref_verifier',
    ctx: {
      verdict: 'Failed',
      loops: scopedLoops('__run__', { ref_retry: 1 }),
      budget: { n_meta: 1 },
    },
    expect: isEnd('failed'),
  },
  {
    id: 'S6-7 method_code_auditor 通过（join → completed）',
    node: 'method_code_auditor',
    ctx: { verdict: 'Passed', done: ['ref_verifier::__run__'] },
    expect: isEnd('completed'),
  },
  {
    id: 'S6-8 method_code_auditor 未通过且轮次未尽',
    node: 'method_code_auditor',
    ctx: {
      verdict: 'Failed',
      loops: scopedLoops('__run__', { integrity_retry: 0 }),
      budget: { n_eng: 2 },
    },
    expect: isLoopBack('fullset_engineer', 'integrity_retry', [
      'fullset_critic',
      'spec_auditor',
      'method_code_auditor',
    ]),
  },
  {
    id: 'S6-9 method_code_auditor 用尽',
    node: 'method_code_auditor',
    ctx: {
      verdict: 'Failed',
      loops: scopedLoops('__run__', { integrity_retry: 2 }),
      budget: { n_eng: 2 },
    },
    expect: isEnd('failed'),
  },
]

test(`gates: §3.3 全表 ${GATE_TABLE_ROW_COUNT} 行逐行覆盖`, () => {
  assert.equal(
    ROWS.length,
    GATE_TABLE_ROW_COUNT,
    `§3.3 表共 ${GATE_TABLE_ROW_COUNT} 行，测试仅覆盖 ${ROWS.length} 行`,
  )
  for (const row of ROWS) {
    const nodes = row.nodes ?? [row.node]
    for (const node of nodes) {
      const transition = evaluateGate(
        makeGateContext({
          node_id: node,
          ...row.ctx,
        }),
      )
      try {
        if (node === 'rebuttal_planner') row.expect(transition)
        else if (node === 'rebuttal_coder')
          isGoto(['paper_enhancer'])(transition)
        else if (node === 'paper_enhancer')
          isGoto(['peer_reviewer'])(transition)
        else row.expect(transition)
      } catch (err) {
        throw new Error(`[${row.id}] 行断言失败：${(err as Error).message}`)
      }
    }
  }
})

test('gates: block_goal 必须经 validateBlockRequest 校验（R2B）', () => {
  const rejected = evaluateGate(
    makeGateContext({
      node_id: 'limitation_extractor',
      block_request: { reason: '做不下去', needs: '再想想' },
      consecutive_failures: 0,
    }),
  )
  assert.equal(rejected.kind, 'goto', '未指向外部资源的阻塞声明不得通过')

  const accepted = evaluateGate(
    makeGateContext({
      node_id: 'limitation_extractor',
      block_request: { reason: '显存不足', needs: 'GPU 显存 / cuda 环境' },
    }),
  )
  assert.equal(accepted.kind, 'block_goal')
  assert.equal((accepted as { needs: string }).needs, 'GPU 显存 / cuda 环境')

  const byFailures = evaluateGate(
    makeGateContext({
      node_id: 'limitation_extractor',
      block_request: { reason: '反复失败', needs: '人工介入' },
      consecutive_failures: 2,
    }),
  )
  assert.equal(byFailures.kind, 'block_goal')
})
