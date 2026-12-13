/**
 * 流水线预算：默认值、可调字段与三档「科研规模预设」。
 *
 * 从 `PipelinePage.tsx` 抽出（新建弹窗 / 编辑弹窗共用），避免页面主体继续膨胀。
 */
import type { PipelineBudgetConfig } from '../../api/types'

/** 标准实验流程（沿用既有默认预算） */
export const DEFAULT_BUDGET: PipelineBudgetConfig = {
  max_limitation_rounds: 3,
  n_seed: 3,
  n_eng: 2,
  n_0: 2,
  max_evolve_rounds: 2,
  n_k: 2,
  n_e: 2,
  target_good_ideas: 2,
  h_best: 1,
  n_abl: 2,
  review_accept_threshold: 8,
  n_peer: 2,
  n_meta: 1,
  max_total_agent_calls: 400,
  // R5（§3.8）：成本 / token / 墙钟闸门（0 = 不限）
  max_cost_usd: 0,
  max_tokens_per_step: 0,
  max_tokens_total: 0,
  max_wall_clock_sec: 0,
}

/** 高级预算参数的逐项微调字段（14 项） */
export const BUDGET_FIELDS: Array<{ key: keyof PipelineBudgetConfig; label: string; step?: number }> = [
  { key: 'n_seed', label: '种子想法 n_seed' },
  { key: 'n_0', label: '首轮评估 n_0' },
  { key: 'target_good_ideas', label: 'Good 目标数' },
  { key: 'h_best', label: 'h_best' },
  { key: 'max_evolve_rounds', label: '最大进化轮' },
  { key: 'n_k', label: '进化想法 n_k' },
  { key: 'n_e', label: '未测种子 n_e' },
  { key: 'n_eng', label: '工程精修轮 n_eng' },
  { key: 'max_limitation_rounds', label: '局限轮上限' },
  { key: 'n_abl', label: '消融轮 n_abl' },
  { key: 'review_accept_threshold', label: '审稿阈值', step: 0.5 },
  { key: 'n_peer', label: 'Rebuttal 轮 n_peer' },
  { key: 'n_meta', label: '元评审轮 n_meta' },
  { key: 'max_total_agent_calls', label: '总调用硬上限' },
]

export interface BudgetPreset {
  key: 'quick' | 'standard' | 'full'
  label: string
  hint: string
  /** 选中的代价标签（时间 / 调用量直觉） */
  badge: string
  budget: PipelineBudgetConfig
}

/** 三档科研规模预设：一键切换，展开高级面板后仍可逐项微调 */
export const BUDGET_PRESETS: BudgetPreset[] = [
  {
    key: 'quick',
    label: '快速原型验证',
    hint: '轻量化：适合本地模型几分钟跑通六阶段全流程',
    badge: '≤ 80 次调用',
    budget: {
      ...DEFAULT_BUDGET,
      n_seed: 1,
      n_0: 1,
      target_good_ideas: 1,
      h_best: 1,
      max_evolve_rounds: 1,
      n_k: 1,
      n_e: 1,
      n_eng: 1,
      max_limitation_rounds: 1,
      n_abl: 1,
      n_peer: 1,
      n_meta: 1,
      max_total_agent_calls: 80,
    },
  },
  {
    key: 'standard',
    label: '标准实验流程',
    hint: '默认预算：平衡时间成本与实验深度',
    badge: '≤ 400 次调用',
    budget: { ...DEFAULT_BUDGET },
  },
  {
    key: 'full',
    label: '完整论文冲顶',
    hint: '深度搜索：多想法并行进化 + 完整消融与多轮 rebuttal',
    badge: '≤ 600 次调用',
    budget: {
      ...DEFAULT_BUDGET,
      n_seed: 5,
      n_0: 3,
      target_good_ideas: 3,
      h_best: 2,
      max_evolve_rounds: 3,
      n_k: 3,
      n_e: 2,
      n_eng: 3,
      max_limitation_rounds: 3,
      n_abl: 3,
      n_peer: 3,
      n_meta: 2,
      max_total_agent_calls: 600,
    },
  },
]

/** 当前预算与哪一档预设完全一致（用于高亮） */
export function matchPresetKey(budget: PipelineBudgetConfig): BudgetPreset['key'] | null {
  for (const preset of BUDGET_PRESETS) {
    const same = BUDGET_FIELDS.every(
      (field) => Number(budget[field.key] ?? 0) === Number(preset.budget[field.key] ?? 0),
    )
    if (same) return preset.key
  }
  return null
}
