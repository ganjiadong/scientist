/**
 * 端点级输出上限（`llm_profiles.max_tokens`）· 两级解析链 + 窗口余量收敛
 *
 * 锁死四件事：
 * 1. 解析链只有两级：`AgentStepInput.maxTokens`（流水线级覆盖，高级项）> 端点 profile；
 *    都没有 → `null`（= 不额外限制），**不再有 4096 兜底**；
 * 2. 角色 front-matter / `role_params` 的 `max_tokens` **不参与解析**（即便塞进来也不读）；
 * 3. 真正发给服务端的值一定过 `clampOutputMaxTokens(resolved, window, promptTokens)`
 *    （= `clampOutputTokens`），窗口取该端点 `context_window`，否则 OpenAI 兼容服务端会 400；
 * 4. 端点没设 `max_tokens` 时，请求上限就是「窗口 − prompt − 256」。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { buildInstructionMessage, buildSystemPrompt, estimateHistoryTokens, runAgentStep } from '../../agent/agentLoop'
import { resolveStepTools } from '../../agent/tools/registry'
import { clampOutputTokens, createTokenBudget, resetCalibration } from '../../context/tokens'
import { FAKE_CFG, makeFakeLlm, makeRole, makeStepInput, makeTempWorkspace } from '../../agent/__tests__/helpers'
import {
  asOutputTokenLimit,
  clampOutputMaxTokens,
  describeOutputMaxTokens,
  MAX_OUTPUT_TOKENS_LIMIT,
  resolveOutputMaxTokens,
  resolveOutputMaxTokensWithSource,
  WINDOW_ROOM_OUTPUT_TOKENS,
} from '../maxTokens'

// ---------------------------------------------------------------------------
// 纯函数：两级链
// ---------------------------------------------------------------------------

test('resolveOutputMaxTokens：端点值原样透出', () => {
  assert.equal(resolveOutputMaxTokens({ endpoint_max_tokens: 262144 }), 262144)
  assert.equal(resolveOutputMaxTokens({ endpoint_max_tokens: 8192 }), 8192)
})

test('resolveOutputMaxTokens：AgentStepInput.maxTokens 覆盖端点值', () => {
  assert.equal(
    resolveOutputMaxTokens({
      step_max_tokens: 8192,
      endpoint_max_tokens: 262144,
    }),
    8192,
  )
  // 端点没设时 step 也是唯一来源
  assert.equal(resolveOutputMaxTokens({ step_max_tokens: 4096 }), 4096)
})

test('resolveOutputMaxTokens：端点未设置 → null（不再 4096 兜底）', () => {
  assert.equal(resolveOutputMaxTokens({ endpoint_max_tokens: null }), null)
  assert.equal(resolveOutputMaxTokens({}), null)
  assert.equal(
    resolveOutputMaxTokens({ step_max_tokens: null, endpoint_max_tokens: null }),
    null,
  )
})

test('resolveOutputMaxTokens：角色级 max_tokens 即便传进来也不影响结果（已摘出链路）', () => {
  // 类型上已经没有 `role_max_tokens`；这里显式用 `as never` 模拟「老调用点还塞着」的情形
  const legacy = { endpoint_max_tokens: null, role_max_tokens: 4096 } as never
  assert.equal(resolveOutputMaxTokens(legacy), null)
  const legacyOverEndpoint = {
    endpoint_max_tokens: 262144,
    role_max_tokens: 512,
  } as never
  assert.equal(resolveOutputMaxTokens(legacyOverEndpoint), 262144)
})

test('resolveOutputMaxTokensWithSource：来源用于日志口径', () => {
  assert.deepEqual(resolveOutputMaxTokensWithSource({ endpoint_max_tokens: 262144 }), {
    value: 262144,
    source: 'endpoint',
  })
  assert.deepEqual(
    resolveOutputMaxTokensWithSource({ step_max_tokens: 8192, endpoint_max_tokens: 262144 }),
    { value: 8192, source: 'step' },
  )
  assert.deepEqual(resolveOutputMaxTokensWithSource({}), { value: null, source: 'auto' })
})

test('describeOutputMaxTokens：auto(窗口余量) / 端点 / 流水线覆盖', () => {
  assert.equal(describeOutputMaxTokens({ value: null, source: 'auto' }), 'auto(窗口余量)')
  assert.equal(describeOutputMaxTokens({ value: 262144, source: 'endpoint' }), '262144(端点)')
  assert.equal(describeOutputMaxTokens({ value: 8192, source: 'step' }), '8192(流水线覆盖)')
})

test('asOutputTokenLimit：非法值一律当「未设置」（0 / 负数 / 非数字 / NaN）', () => {
  assert.equal(asOutputTokenLimit(0), null)
  assert.equal(asOutputTokenLimit(-1), null)
  assert.equal(asOutputTokenLimit('abc'), null)
  assert.equal(asOutputTokenLimit(Number.NaN), null)
  assert.equal(asOutputTokenLimit(null), null)
  assert.equal(asOutputTokenLimit(undefined), null)
  assert.equal(asOutputTokenLimit(2048), 2048)
  assert.equal(asOutputTokenLimit('2048'), 2048)
  assert.equal(asOutputTokenLimit(2048.7), 2048)
  // 上限只用于保存校验，解析阶段不截断（模型真能跑到就照原样用）
  assert.ok(MAX_OUTPUT_TOKENS_LIMIT > 4096)
})

// ---------------------------------------------------------------------------
// 收敛：窗口余量才是实际上限
// ---------------------------------------------------------------------------

test('clampOutputTokens：窗口 262144、端点无 max_tokens（null）→ 262144 − prompt − 256', () => {
  const prompt = 2000
  const expected = 262144 - prompt - 256
  // null = 不额外限制 → 直接吃窗口余量
  assert.equal(clampOutputMaxTokens(null, 262144, prompt), expected)
  // 同一口径：占位值交给 clampOutputTokens 也是同一个数
  assert.equal(clampOutputTokens(WINDOW_ROOM_OUTPUT_TOKENS, 262144, prompt), expected)
  // undefined 与非法值同样按「不额外限制」处理
  assert.equal(clampOutputMaxTokens(undefined, 262144, prompt), expected)
  assert.equal(clampOutputMaxTokens(0, 262144, prompt), expected)
})

test('clampOutputMaxTokens：有显式值时按窗口余量封顶，够用时原样放行', () => {
  assert.equal(clampOutputMaxTokens(262144, 128000, 2000), 128000 - 2000 - 256)
  assert.equal(clampOutputMaxTokens(5000, 128000, 2000), 5000)
  // 余量不足 → 退到下限，不产生 0 / 负数
  assert.equal(clampOutputMaxTokens(null, 128000, 127900), 512)
})

// ---------------------------------------------------------------------------
// agentLoop 集成：真正进到 `llm(...)` 的 maxTokens
// ---------------------------------------------------------------------------

/** 复算 agentLoop 首轮请求时的 prompt 估算（同一把尺：estimateHistoryTokens） */
function promptTokensOf(input: Parameters<typeof runAgentStep>[0]): number {
  const specs = resolveStepTools(input.role, input.tools).map((tool) => tool.spec)
  return estimateHistoryTokens([
    { role: 'system', content: buildSystemPrompt(input.role, specs) },
    { role: 'user', content: buildInstructionMessage(input) },
  ])
}

test('agentLoop：端点 max_tokens=262144 + context_window=128000 → 收敛成 128000 - prompt - 256', async () => {
  resetCalibration()
  const temp = makeTempWorkspace({})
  try {
    const llm = makeFakeLlm([{ text: '完成' }])
    const input = makeStepInput(temp, llm, {
      cfg: { ...FAKE_CFG, max_tokens: 262144 },
      tokenBudget: createTokenBudget({ window: 128000, reserve_output: 262144 }),
    })
    const prompt = promptTokensOf(input)
    await runAgentStep(input)
    assert.ok(llm.options.length >= 1)
    assert.equal(llm.options[0]?.maxTokens, 128000 - prompt - 256)
  } finally {
    temp.cleanup()
  }
})

test('agentLoop：端点值 5000 原样放行（不再受角色 front-matter 影响）', async () => {
  resetCalibration()
  const temp = makeTempWorkspace({})
  try {
    const llm = makeFakeLlm([{ text: '完成' }])
    const input = makeStepInput(temp, llm, {
      role: makeRole({ max_tokens: 4096 }),
      cfg: { ...FAKE_CFG, max_tokens: 5000 },
      tokenBudget: createTokenBudget({ window: 128000, reserve_output: 5000 }),
    })
    await runAgentStep(input)
    assert.equal(llm.options[0]?.maxTokens, 5000)
  } finally {
    temp.cleanup()
  }
})

test('agentLoop：AgentStepInput.maxTokens 覆盖端点值', async () => {
  resetCalibration()
  const temp = makeTempWorkspace({})
  try {
    const llm = makeFakeLlm([{ text: '完成' }])
    const input = makeStepInput(temp, llm, {
      cfg: { ...FAKE_CFG, max_tokens: 262144 },
      maxTokens: 1024,
      tokenBudget: createTokenBudget({ window: 128000, reserve_output: 1024 }),
    })
    await runAgentStep(input)
    assert.equal(llm.options[0]?.maxTokens, 1024)
  } finally {
    temp.cleanup()
  }
})

test('agentLoop：端点未设置 → 窗口余量（角色 front-matter 的 2048 不参与）', async () => {
  resetCalibration()
  const temp = makeTempWorkspace({})
  try {
    const llm = makeFakeLlm([{ text: '完成' }])
    const input = makeStepInput(temp, llm, {
      role: makeRole({ max_tokens: 2048 }),
      cfg: { ...FAKE_CFG },
      tokenBudget: createTokenBudget({ window: 262144 }),
    })
    const prompt = promptTokensOf(input)
    await runAgentStep(input)
    const sent = llm.options[0]?.maxTokens
    assert.notEqual(sent, 2048, '角色 front-matter 的 max_tokens 不能再生效')
    assert.equal(sent, 262144 - prompt - 256)
  } finally {
    temp.cleanup()
  }
})
