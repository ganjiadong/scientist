/**
 * R5 · token 计量与校准（规格 §3.2）
 *
 * 两件事：
 * 1. `estimateTokens` —— 本地确定性估算（拉丁 chars/3.8 + CJK 1 token/字 + 4 固定开销）。
 * 2. **校准** —— 每次真实调用后用 `usage.input_tokens` 记录 `actual / estimated`，
 *    取最近 5 次的滑动中位数修正估算，比值夹在 `[0.6, 1.6]`。
 *
 * 这就是 Codex `AutoCompactWindowPrefill::{ServerObserved, Estimated}` 的思路：
 * 有真实值就用真实值，没有就用估算。**窗口大小不写死**——从 `LlmProfile.context_window`
 * 或 `PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW` 读。
 */

/** CJK 字符按 1 token/字 计 */
const CJK_PATTERN =
  /[\u1100-\u11ff\u2e80-\u2eff\u3000-\u303f\u3040-\u30ff\u3100-\u312f\u3130-\u318f\u31a0-\u31bf\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g

/** 拉丁/数字/符号的平均 chars per token（OpenAI 系经验值） */
export const LATIN_CHARS_PER_TOKEN = 3.8
/** 每条消息的固定协议开销 */
export const TOKEN_FIXED_OVERHEAD = 4
/** 校准滑动窗口长度 */
export const CALIBRATION_WINDOW = 5
/** 校准比值夹取区间 */
export const CALIBRATION_MIN = 0.6
export const CALIBRATION_MAX = 1.6

/** 默认上下文窗口（`PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW`，配置中心可改） */
export const DEFAULT_CONTEXT_WINDOW = 128000
export const CONTEXT_WINDOW_ENV = 'PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW'
/** 摘要压缩阈值比例（`PAPER_FACTORY_COMPACT_THRESHOLD`） */
export const DEFAULT_COMPACT_RATIO = 0.75
export const COMPACT_THRESHOLD_ENV = 'PAPER_FACTORY_COMPACT_THRESHOLD'
/** 预算硬重置阈值比例（§3.2：0.92 × (window - reserve_output)） */
export const DEFAULT_HARD_LIMIT_RATIO = 0.92

export interface TokenBudget {
  window: number
  /** = 该角色 max_tokens */
  reserve_output: number
  /** 默认 0.75 × (window - reserve_output) */
  compact_threshold: number
  /** 默认 0.92 × (window - reserve_output) */
  hard_limit: number
}

/** 可用输入预算（窗口减去输出预留；不小于 1 防止除零） */
export function usableInputBudget(window: number, reserveOutput = 0): number {
  const usable = Math.floor(window - Math.max(0, reserveOutput))
  return usable > 0 ? usable : Math.max(1, Math.floor(window))
}

/**
 * 把「角色配置的输出上限」收敛到「窗口 - 已用 prompt」。
 *
 * 背景：角色 `max_tokens` 可以配到 262144（256k），但模型实际窗口可能只有 128k；
 * 直接把 262144 发给 OpenAI 兼容服务端会被 400（max_tokens 超过上下文余量）。
 * 这里按窗口余量收敛，并留 256 token 的协议余量；下限 512，避免把正常请求压没。
 *
 * 模型真有 256k 窗口时，把 `PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW` 也设为 262144，
 * 收敛后就是配置值本身。
 */
export function clampOutputTokens(
  requested: number,
  window: number,
  promptTokens: number,
  floor = 512,
): number {
  if (!Number.isFinite(requested) || requested <= 0) return Math.max(1, floor)
  const room = Math.floor(window - Math.max(0, promptTokens) - 256)
  if (room <= floor) return Math.max(1, floor)
  return Math.max(1, Math.min(Math.floor(requested), room))
}

export interface TokenBudgetInput {
  window?: number | null
  reserve_output?: number | null
  /** 缺省 `PAPER_FACTORY_COMPACT_THRESHOLD` / 0.75 */
  compact_ratio?: number | null
  /** 缺省 0.92 */
  hard_limit_ratio?: number | null
  env?: Record<string, string | undefined>
}

function positiveOr(value: unknown, fallback: number): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** 环境变量里的默认窗口（未配置 → 128000，但**每次调用都读**，不缓存写死） */
export function resolveContextWindow(
  env: Record<string, string | undefined> = process.env,
  explicit?: number | null,
): number {
  const fromProfile = positiveOr(explicit, 0)
  if (fromProfile > 0) return Math.floor(fromProfile)
  return Math.floor(positiveOr(env[CONTEXT_WINDOW_ENV], DEFAULT_CONTEXT_WINDOW))
}

export function resolveCompactRatio(
  env: Record<string, string | undefined> = process.env,
  explicit?: number | null,
): number {
  const ratio = positiveOr(explicit ?? env[COMPACT_THRESHOLD_ENV], DEFAULT_COMPACT_RATIO)
  // 只接受 (0, 1) 区间，避免配置错把阈值推到窗口之外
  return ratio > 0 && ratio < 1 ? ratio : DEFAULT_COMPACT_RATIO
}

export function createTokenBudget(input: TokenBudgetInput = {}): TokenBudget {
  const env = input.env ?? process.env
  const window = resolveContextWindow(env, input.window)
  const reserve = Math.max(0, Math.floor(positiveOr(input.reserve_output, 0)))
  const usable = usableInputBudget(window, reserve)
  const compactRatio = resolveCompactRatio(env, input.compact_ratio)
  const hardRatio = positiveOr(input.hard_limit_ratio, DEFAULT_HARD_LIMIT_RATIO)
  const compact = Math.max(1, Math.floor(usable * compactRatio))
  const hard = Math.max(compact, Math.floor(usable * Math.min(0.999, hardRatio)))
  return {
    window,
    reserve_output: reserve,
    compact_threshold: compact,
    hard_limit: hard,
  }
}

/** 本地估算（未校准）：CJK 1 token/字 + 拉丁 chars/3.8，向上取整 + 固定开销 */
export function estimateTokens(text: string): number {
  if (!text) return TOKEN_FIXED_OVERHEAD
  const cjk = text.match(CJK_PATTERN)?.length ?? 0
  const latinChars = Math.max(0, text.length - cjk)
  const tokens = cjk + latinChars / LATIN_CHARS_PER_TOKEN
  return Math.ceil(tokens) + TOKEN_FIXED_OVERHEAD
}

// ---------------------------------------------------------------------------
// 校准（进程级滑动窗口；测试提供 reset）
// ---------------------------------------------------------------------------

const ratios: number[] = []

function clampRatio(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1
  return Math.min(CALIBRATION_MAX, Math.max(CALIBRATION_MIN, value))
}

/**
 * 记录一次真实调用：`estimated` 与 `actual` 都可能为 0（provider 未返回 usage），
 * 无效样本直接忽略，避免把校准器污染成 0。
 */
export function recordActualUsage(estimated: number, actual: number): void {
  if (!Number.isFinite(estimated) || estimated <= 0) return
  if (!Number.isFinite(actual) || actual <= 0) return
  ratios.push(clampRatio(actual / estimated))
  while (ratios.length > CALIBRATION_WINDOW) ratios.shift()
}

/** 当前校准比值（滑动中位数；无样本 → 1） */
export function calibrationRatio(): number {
  if (ratios.length === 0) return 1
  const sorted = [...ratios].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median =
    sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return clampRatio(median)
}

/** 已记录的校准样本数（可观测用） */
export function calibrationSamples(): number {
  return ratios.length
}

export function resetCalibration(): void {
  ratios.length = 0
}

/** 校准后的估算（装配/压缩判定都用它） */
export function estimateTokensWithCalibration(text: string): number {
  return Math.ceil(estimateTokens(text) * calibrationRatio())
}

/** 多段文本合计（校准只施加一次，避免逐段取整放大误差） */
export function estimateTotal(tokens: readonly number[]): number {
  return tokens.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
}
