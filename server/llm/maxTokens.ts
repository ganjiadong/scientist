/**
 * 端点级输出上限（`llm_profiles.max_tokens`）的解析口径 · 精简版。
 *
 * 为什么放在端点：输出上限是**模型能力**属性，不是角色属性。用户在配置中心
 * 「添加 / 编辑端点」时填一次，31 个角色就不用各写一遍（也不会有角色写 262144、
 * 另一个写 2048 的漂移）。
 *
 * 解析优先级（高 → 低）——**只有两级**：
 * 1. `AgentStepInput.maxTokens` —— 流水线级覆盖（`prompt_overrides`）；
 *    ⚠️ 这是高级逃生口，**角色不该用它**（角色级 `max_tokens` 已经从链路里摘除）；
 * 2. 端点 profile 的 `max_tokens`；
 * 3. 都没有 → 返回 `null` = 「不额外限制」，实际请求上限由
 *    `clampOutputTokens` 用「窗口 − prompt − 256」算出来（`clampOutputMaxTokens`）。
 *
 * 历史上的角色 front-matter `max_tokens` / 配置中心 `role_params.max_tokens` 与
 * 4096 兜底**全部不再参与解析**（字段保留在文件与类型里，见
 * `server/roles/registry.ts` 的 `@deprecated` 标注）。
 */

import { clampOutputTokens } from '../context/tokens'

/** 输出上限的两级来源 */
export interface OutputMaxTokensSource {
  /**
   * 优先级 1：pipeline 级显式覆盖（`AgentStepInput.maxTokens`，来自 `prompt_overrides`）。
   * ⚠️ 角色不该用它：角色级 `max_tokens` 已从解析链摘除。
   */
  step_max_tokens?: number | null
  /** 优先级 2：端点（LLM profile）配置 */
  endpoint_max_tokens?: number | null
}

/** 解析结果：值 + 来源（来源只用于日志可读性） */
export type OutputMaxTokensSourceKind = 'step' | 'endpoint' | 'auto'

export interface ResolvedOutputMaxTokens {
  /** `null` = 不额外限制 → 交给「窗口余量」 */
  value: number | null
  source: OutputMaxTokensSourceKind
}

/**
 * 保存校验的上限：只防手滑（把 4096 敲成 40960000），不是模型能力上限
 * —— 真的有 1M 输出的模型只要不超过它就照原样存。
 */
export const MAX_OUTPUT_TOKENS_LIMIT = 4_000_000

/**
 * 「不额外限制」的占位值：交给 `clampOutputTokens(requested, window, prompt)` 时
 * 用它表示「有多大给多大」，真正的上限就是 `窗口 − prompt − 256`（下限 512）。
 */
export const WINDOW_ROOM_OUTPUT_TOKENS = Number.MAX_SAFE_INTEGER

/**
 * 把一个候选值收敛成「合法输出上限」或 `null`（= 未设置）。
 *
 * 非法口径（NaN / Infinity / < 1 / 非数字字符串）一律当未设置，
 * 而不是抛错：运行期不能让一条脏配置把整步打挂；保存期由
 * `store.normalizeProfileMaxTokens` 负责 400。
 */
export function asOutputTokenLimit(value: unknown): number | null {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value.trim())
        : Number.NaN
  if (!Number.isFinite(n)) return null
  const floored = Math.floor(n)
  return floored >= 1 ? floored : null
}

/** 按两级链给出最终请求值（未收敛；收敛在 `clampOutputTokens`） */
export function resolveOutputMaxTokens(
  source: OutputMaxTokensSource = {},
): number | null {
  return resolveOutputMaxTokensWithSource(source).value
}

/** 按两级链给出「值 + 来源」（日志要能说清是端点给的还是窗口余量） */
export function resolveOutputMaxTokensWithSource(
  source: OutputMaxTokensSource = {},
): ResolvedOutputMaxTokens {
  const step = asOutputTokenLimit(source.step_max_tokens)
  if (step !== null) return { value: step, source: 'step' }
  const endpoint = asOutputTokenLimit(source.endpoint_max_tokens)
  if (endpoint !== null) return { value: endpoint, source: 'endpoint' }
  return { value: null, source: 'auto' }
}

/** 日志口径：`auto(窗口余量)` / `262144(端点)` / `8192(流水线覆盖)` */
export function describeOutputMaxTokens(resolved: ResolvedOutputMaxTokens): string {
  if (resolved.value === null) return 'auto(窗口余量)'
  const label = resolved.source === 'step' ? '流水线覆盖' : '端点'
  return `${resolved.value}(${label})`
}

/**
 * 把解析结果交给「窗口余量」收敛——**这里才是真正决定发给服务端的 max_tokens 的地方**。
 *
 * - 有显式值（端点 / 流水线覆盖）→ 按 `窗口 − prompt − 256` 封顶后放行；
 * - `null`（都没设置）→ 不额外限制，直接取窗口余量本身。
 *
 * 下限 512 与 256 的协议余量由 `context/tokens.ts::clampOutputTokens` 统一负责，
 * 这里只是把「null = 无穷大」翻译成它认识的数字。
 */
export function clampOutputMaxTokens(
  resolved: number | null | undefined,
  window: number,
  promptTokens: number,
): number {
  const requested =
    typeof resolved === 'number' && Number.isFinite(resolved) && resolved >= 1
      ? resolved
      : WINDOW_ROOM_OUTPUT_TOKENS
  return clampOutputTokens(requested, window, promptTokens)
}
