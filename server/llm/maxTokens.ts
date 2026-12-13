/**
 * 端点级输出上限（`llm_profiles.max_tokens`）的解析口径。
 *
 * 为什么放在端点：输出上限是**模型能力**属性，不是角色属性。用户在配置中心
 * 「添加 / 编辑端点」时填一次，31 个角色就不用各写一遍（也不会有角色写 262144、
 * 另一个写 2048 的漂移）。
 *
 * 解析优先级（高 → 低）：
 * 1. `AgentStepInput.maxTokens` —— per-step 覆盖（例如流水线 `prompt_overrides`）；
 * 2. 端点 profile 的 `max_tokens`；
 * 3. 角色 front-matter 的 `max_tokens`（历史回退值；配置中心 `role_params` 同级）；
 * 4. 兜底 `DEFAULT_MAX_OUTPUT_TOKENS`（4096）。
 *
 * **收敛不在这里做**：真正发给服务端的值还要过
 * `clampOutputTokens(requested, window, promptTokens)`（`context/tokens.ts`），
 * 窗口取该端点的 `context_window`（缺省 128000）。
 */

/** 四级都没设置时的兜底输出上限 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096

/**
 * 保存校验的上限：只防手滑（把 4096 敲成 40960000），不是模型能力上限
 * —— 真的有 1M 输出的模型只要不超过它就照原样存。
 */
export const MAX_OUTPUT_TOKENS_LIMIT = 4_000_000

/** 输出上限的三级来源 */
export interface OutputMaxTokensSource {
  /** 优先级 1：per-step / per-session 显式覆盖（`AgentStepInput.maxTokens`） */
  step_max_tokens?: number | null
  /** 优先级 2：端点（LLM profile）配置 */
  endpoint_max_tokens?: number | null
  /** 优先级 3：角色 front-matter（或配置中心 `role_params`）历史值 */
  role_max_tokens?: number | null
}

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

/** 按优先级链给出最终请求值（未收敛；收敛在 `clampOutputTokens`） */
export function resolveOutputMaxTokens(source: OutputMaxTokensSource = {}): number {
  return (
    asOutputTokenLimit(source.step_max_tokens) ??
    asOutputTokenLimit(source.endpoint_max_tokens) ??
    asOutputTokenLimit(source.role_max_tokens) ??
    DEFAULT_MAX_OUTPUT_TOKENS
  )
}
