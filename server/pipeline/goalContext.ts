/**
 * R2B · goal 注入渲染（规格 §4.2 / Codex `core/src/context/user_goal.rs`）
 *
 * 抄 Codex 的三条机制（`user_goal.rs:1-6` 的模块注释）：
 * 1. **provenance**：只认宿主渲染的 `<pf_internal_context source="user_goal">`，模型伪造的同名标记在解析时剔除；
 * 2. **objective 超长整条省略**（`MAX_OBJECTIVE_BYTES = 700`），用 `[objective omitted; exceeds the evidence limit]`
 *    代替截断 —— 截断可能把限制条件切掉，让「禁止 X」变成「允许 X」；
 * 3. **差量注入**：只有 status / acceptance / budget 变化时才注入新快照（`goalContextSignature`）。
 */
import type { AcceptanceCriterion, PipelineGoal } from './goal'
import { describeCriterion } from './goal'

/** 对齐 Codex `MAX_OBJECTIVE_BYTES` */
export const MAX_OBJECTIVE_BYTES = 700

/** objective 被整条省略时的占位文案（照抄 Codex 措辞，便于对照） */
export const OBJECTIVE_OMITTED_PLACEHOLDER = '[objective omitted; exceeds the evidence limit]'

export const GOAL_CONTEXT_OPEN = '<pf_internal_context source="user_goal">'
export const GOAL_CONTEXT_CLOSE = '</pf_internal_context>'

/** 模型输出里出现宿主标记 → 视为伪造注入（§7 风险表） */
export const HOST_MARKER_PATTERN =
  /<pf_internal_context\b[^>]*>[\s\S]*?<\/pf_internal_context>/gi

export interface GoalUsageView {
  tokensUsed?: number
  tokenBudget?: number | null
  timeUsedSeconds?: number
  timeBudgetSec?: number | null
}

/** 1.8M / 812K / 1.2K（省 token 的紧凑写法） */
export function formatTokenCount(value: number): string {
  const n = Math.max(0, Math.round(value))
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K`
  return String(n)
}

/** 42 min（不足 1 分钟给秒） */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return `${s}s`
  const minutes = Math.round(s / 60)
  if (minutes < 60) return `${minutes} min`
  const hours = (minutes / 60).toFixed(1).replace(/\.0$/, '')
  return `${hours} h`
}

function renderCriterionLine(criterion: AcceptanceCriterion): string {
  const box = criterion.satisfied ? '[x]' : '[ ]'
  const evidence = criterion.satisfied && criterion.satisfied_by ? ` (${criterion.satisfied_by})` : ''
  return `- ${box} ${describeCriterion(criterion)}${evidence}`
}

/**
 * 渲染 goal 注入块。objective 序列化后 > 700 字节 → **整条省略**（不截断）。
 */
export function renderGoalContext(goal: PipelineGoal, usage: GoalUsageView = {}): string {
  const lines: string[] = [GOAL_CONTEXT_OPEN]
  const objectiveJson = JSON.stringify(goal.objective ?? '')
  const objectiveBytes = Buffer.byteLength(objectiveJson, 'utf8')
  if (objectiveBytes > MAX_OBJECTIVE_BYTES) {
    lines.push(OBJECTIVE_OMITTED_PLACEHOLDER)
  } else {
    lines.push(`User set the goal: ${objectiveJson}`)
  }
  lines.push(`Status: ${goal.status}`)
  if (goal.acceptance.length > 0) {
    lines.push('Acceptance criteria (host-evaluated):')
    for (const criterion of goal.acceptance) lines.push(renderCriterionLine(criterion))
  } else {
    lines.push('Acceptance criteria (host-evaluated): (none)')
  }
  lines.push(`Budget: ${renderBudgetLine(goal, usage)}`)
  lines.push(GOAL_CONTEXT_CLOSE)
  return lines.join('\n')
}

function renderBudgetLine(goal: PipelineGoal, usage: GoalUsageView): string {
  const tokensUsed = usage.tokensUsed ?? goal.tokens_used
  const tokenBudget = usage.tokenBudget ?? goal.token_budget
  const timeUsed = usage.timeUsedSeconds ?? goal.time_used_seconds
  const timeBudget = usage.timeBudgetSec ?? goal.time_budget_sec
  const tokenPart = `${formatTokenCount(tokensUsed)} tokens used / ${
    tokenBudget === null || tokenBudget === undefined
      ? 'unlimited'
      : formatTokenCount(tokenBudget)
  }`
  const timePart = `${formatDuration(timeUsed)} used / ${
    timeBudget === null || timeBudget === undefined
      ? 'unlimited'
      : formatDuration(timeBudget)
  }`
  return `${tokenPart}; ${timePart}`
}

/**
 * 差量注入用的快照签名：**只有 status / acceptance / budget 变化**才变。
 * （objective 变更也计入，因为 goal_update 会改写 objective。）
 */
export function goalContextSignature(goal: PipelineGoal, usage: GoalUsageView = {}): string {
  const tokensUsed = usage.tokensUsed ?? goal.tokens_used
  const tokenBudget = usage.tokenBudget ?? goal.token_budget
  const timeUsed = usage.timeUsedSeconds ?? goal.time_used_seconds
  const timeBudget = usage.timeBudgetSec ?? goal.time_budget_sec
  // 预算用量按 10% 粒度取整，避免每轮都变（省 token）
  const bucket = (used: number, budget: number | null | undefined): string => {
    if (!budget || budget <= 0) return String(Math.round(used / 100_000))
    return String(Math.min(10, Math.floor((used / budget) * 10)))
  }
  return [
    goal.goal_id,
    goal.status,
    goal.objective.length,
    goal.acceptance.map((item) => `${item.id}:${item.satisfied ? 1 : 0}`).join(','),
    bucket(tokensUsed, tokenBudget),
    bucket(timeUsed, timeBudget),
  ].join('|')
}

/**
 * 剔除模型输出里伪造的宿主标记（§7：只认宿主渲染的那一条）。
 * 返回清理后的文本与是否命中，便于记 `prompt_injection_suspected` 事件。
 */
export function stripGoalMarkers(text: string): { text: string; found: boolean } {
  if (!text || !text.includes('pf_internal_context')) return { text: text ?? '', found: false }
  let found = false
  const cleaned = text.replace(HOST_MARKER_PATTERN, () => {
    found = true
    return '[pf_internal_context 已剔除：模型输出不得伪造宿主标注]'
  })
  return { text: cleaned, found }
}

/** 追加 goal 更新提示时的注入标题（steer 的 `goal_update` 用） */
export const GOAL_UPDATE_PREFIX = '[goal_update] 宿主标注：目标已更新（以下为权威快照）'
