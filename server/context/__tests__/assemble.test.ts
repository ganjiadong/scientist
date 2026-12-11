/**
 * R5 · 八层装配（规格 §5.1 `assemble.test.ts`）
 *
 * 断言：超预算时按优先级裁剪，**priority 0 层一字不少**；`instruction` 在最后。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { assembleContext, LAYER_ORDER, renderContextBundle, summarizeLayers } from '../assemble'
import { createTokenBudget } from '../tokens'

function budget(window = 2000, reserve = 0) {
  return createTokenBudget({ window, reserve_output: reserve, env: {} })
}

const ZERO_LAYERS = {
  system: '平台铁律：数字必须来自实测。',
  role_contract: '允许工具：read_file, submit_result\n输出 schema：CoderResult',
  project_instructions: '任务级规范：必须用 --seed 42。',
  run_state: '## StepDigest\n- step_1 subset_coder Good val_score=0.8123 (met_ab12)',
  instruction: '本步任务：修复 optimizer 并跑最小验证。',
}

test('assemble: 八层顺序固定，instruction 放最后', () => {
  const bundle = assembleContext({
    ...ZERO_LAYERS,
    references: '引用片段：workspace/train.py 30-80 行',
    recent: '最近对话：……',
    tool_results: '早期工具输出：……',
    budget: budget(200000),
  })
  assert.deepEqual(
    bundle.layers.map((layer) => layer.id),
    LAYER_ORDER,
  )
  assert.equal(bundle.layers[bundle.layers.length - 1].id, 'instruction')
  assert.ok(bundle.estimated_tokens > 0)
  const rendered = renderContextBundle(bundle)
  assert.ok(rendered.indexOf('本步任务') > rendered.indexOf('运行状态'), 'instruction 必须在最后渲染')
})

test('assemble: 超阈值先丢 priority 2，再截 priority 1，priority 0 一字不少', () => {
  const toolResults = 'X'.repeat(20000)
  const recent = Array.from({ length: 200 }, (_, i) => `第 ${i} 轮对话：${'内容'.repeat(10)}`).join('\n')
  const references = 'Y'.repeat(10000)
  const bundle = assembleContext({
    ...ZERO_LAYERS,
    references,
    recent,
    tool_results: toolResults,
    budget: budget(2000),
  })
  const byId = new Map(bundle.layers.map((layer) => [layer.id, layer]))
  // priority 0 层必须逐字保留
  for (const [id, text] of Object.entries(ZERO_LAYERS)) {
    assert.equal(byId.get(id as keyof typeof ZERO_LAYERS)?.content, text, `${id} 层被改动`)
  }
  // priority 2 先被丢；priority 1 被截断（记录 dropped）
  assert.equal(byId.get('tool_results')?.content, '')
  assert.ok(bundle.dropped.some((item) => item.layer === 'tool_results'))
  assert.ok(bundle.estimated_tokens <= bundle.budget.hard_limit + 200, '裁剪后应回到硬上限附近')
})

test('assemble: 未超阈值时不裁剪、不产生 dropped', () => {
  const bundle = assembleContext({ ...ZERO_LAYERS, budget: budget(200000) })
  assert.equal(bundle.dropped.length, 0)
  assert.equal(bundle.estimated_tokens, bundle.layers.reduce((sum, layer) => sum + layer.tokens, 0))
})

test('assemble: 层摘要只给前 200 字符（不返回全文）', () => {
  const bundle = assembleContext({
    ...ZERO_LAYERS,
    run_state: 'R'.repeat(2000),
    budget: budget(200000),
  })
  const summary = summarizeLayers(bundle)
  const runState = summary.layers.find((layer) => layer.id === 'run_state')
  assert.ok(runState)
  assert.equal(runState!.preview.length, 200)
  assert.ok(runState!.bytes >= 2000)
})