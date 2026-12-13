/**
 * 输出上限收敛（256k 配置 vs 真实窗口）
 *
 * 角色 `max_tokens` 统一配到 262144（256k）后，如果模型窗口只有 128k，
 * 直接把 262144 发给 OpenAI 兼容服务端会被 400 拒绝。这里锁住收敛规则：
 * 实际请求 = min(配置值, 窗口 - prompt - 256)，下限 512。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { clampOutputTokens } from '../tokens'

test('clampOutputTokens：配置 256k、窗口 128k、prompt 2k → 收敛到窗口余量', () => {
  assert.equal(clampOutputTokens(262144, 128000, 2000), 128000 - 2000 - 256)
})

test('clampOutputTokens：配置小于余量时原样放行', () => {
  assert.equal(clampOutputTokens(1024, 128000, 2000), 1024)
})

test('clampOutputTokens：窗口 256k 时仍给 prompt 留出空间（配置值不会超过余量）', () => {
  assert.equal(clampOutputTokens(262144, 262144, 2000), 262144 - 2000 - 256)
  // 窗口比配置值更大时，配置值原样生效
  assert.equal(clampOutputTokens(262144, 524288, 2000), 262144)
})

test('clampOutputTokens：余量不足时退到下限而不是 0 或负数', () => {
  assert.equal(clampOutputTokens(262144, 128000, 127900), 512)
  assert.equal(clampOutputTokens(10, 128000, 127900), 512)
})

test('clampOutputTokens：余量够但配置值更小时用配置值', () => {
  assert.equal(clampOutputTokens(10, 128000, 127000), 10)
})

test('clampOutputTokens：非法输入不产生 NaN', () => {
  assert.equal(clampOutputTokens(Number.NaN, 128000, 100), 512)
  assert.equal(clampOutputTokens(-5, 128000, 100), 512)
})
