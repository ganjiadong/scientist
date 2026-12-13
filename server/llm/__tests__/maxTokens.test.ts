/**
 * 端点级输出上限（`llm_profiles.max_tokens`）· 解析优先级 + 收敛
 *
 * 锁死三件事：
 * 1. 优先级链：`AgentStepInput.maxTokens` > 端点 profile > 角色 front-matter > 4096；
 * 2. 端点的值一定要走 `clampOutputTokens(requested, window, promptTokens)` 收敛
 *    （窗口取该端点 `context_window`），否则 OpenAI 兼容服务端会 400；
 * 3. 收敛不改既有行为：配置值小于余量时原样放行。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { buildInstructionMessage, buildSystemPrompt, estimateHistoryTokens, runAgentStep } from '../../agent/agentLoop'
import { resolveStepTools } from '../../agent/tools/registry'
import { resetCalibration } from '../../context/tokens'
import { createTokenBudget } from '../../context/tokens'
import { FAKE_CFG, makeFakeLlm, makeRole, makeStepInput, makeTempWorkspace } from '../../agent/__tests__/helpers'
import {
  asOutputTokenLimit,
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_OUTPUT_TOKENS_LIMIT,
  resolveOutputMaxTokens,
} from '../maxTokens'

// ---------------------------------------------------------------------------
// 纯函数：优先级链
// ---------------------------------------------------------------------------

test('resolveOutputMaxTokens：端点值覆盖角色 front-matter 值', () => {
  assert.equal(
    resolveOutputMaxTokens({ endpoint_max_tokens: 262144, role_max_tokens: 4096 }),
    262144,
  )
})

test('resolveOutputMaxTokens：AgentStepInput.maxTokens 覆盖端点值', () => {
  assert.equal(
    resolveOutputMaxTokens({
      step_max_tokens: 8192,
      endpoint_max_tokens: 262144,
      role_max_tokens: 4096,
    }),
    8192,
  )
})

test('resolveOutputMaxTokens：端点未设置 → 落到角色 front-matter 值', () => {
  assert.equal(resolveOutputMaxTokens({ endpoint_max_tokens: null, role_max_tokens: 2048 }), 2048)
  assert.equal(resolveOutputMaxTokens({ role_max_tokens: 2048 }), 2048)
})

test('resolveOutputMaxTokens：都没有 → 兜底 4096', () => {
  assert.equal(DEFAULT_MAX_OUTPUT_TOKENS, 4096)
  assert.equal(resolveOutputMaxTokens({}), 4096)
  assert.equal(
    resolveOutputMaxTokens({ step_max_tokens: null, endpoint_max_tokens: null, role_max_tokens: null }),
    4096,
  )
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
// agentLoop 集成：端点值真的进到 `llm(...)` 的 maxTokens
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

test('agentLoop：端点值覆盖角色 front-matter 的 max_tokens（4096 → 5000 原样放行）', async () => {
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

test('agentLoop：端点未设置 → 沿用角色 front-matter 值', async () => {
  resetCalibration()
  const temp = makeTempWorkspace({})
  try {
    const llm = makeFakeLlm([{ text: '完成' }])
    const input = makeStepInput(temp, llm, {
      role: makeRole({ max_tokens: 2048 }),
      cfg: { ...FAKE_CFG },
    })
    await runAgentStep(input)
    assert.equal(llm.options[0]?.maxTokens, 2048)
  } finally {
    temp.cleanup()
  }
})
