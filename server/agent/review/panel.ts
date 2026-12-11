/**
 * R8 · 评审团（规格 §3.6）
 *
 * `peer_reviewer` 由**控制面**扇出 3 个实例（不走 `spawn`，见 §3.2 末条）：
 * - 三个 rubric 侧重不同（方法严谨性 / 实验充分性 / 写作与可复现性）；
 * - **互相不可见**（各自独立上下文；隔离模式由 `context_isolation: evidence_only` 保证）；
 * - 汇总：分数取中位数、`must_fix` 并集去重、某项极差 > 4 标 `controversial`。
 *
 * 本文件是纯函数 + 纯配置，`panel.test.ts` 直接断言。
 */
import { median, RUBRIC_DIMENSIONS, type CoercedPeerReview, type RubricDimension } from './isolation'

/** 极差超过这个值 → 标记争议（§3.6：进入 rebuttal 的优先处理项） */
export const PANEL_CONTROVERSIAL_RANGE = 4

/** 默认评审人数（§3.6；可降到 1，仍比“无隔离评审”好） */
export const DEFAULT_N_REVIEWERS = 3
export const N_REVIEWERS_ENV = 'PAPER_FACTORY_N_REVIEWERS'
/** 评审团开关（关掉 → 退回单评审，但**隔离仍然生效**） */
export const REVIEW_PANEL_ENV = 'PAPER_FACTORY_REVIEW_PANEL'

export interface PanelVariant {
  /** `panel_1` / `panel_2` / `panel_3` */
  id: string
  /** 侧重（写进 rubric 与 instruction） */
  focus: 'rigor' | 'evidence' | 'reproducibility'
  label: string
  rubric: string
}

/** 三个侧重的 rubric（与 §3.6 一一对应） */
export const PANEL_VARIANTS: PanelVariant[] = [
  {
    id: 'panel_1',
    focus: 'rigor',
    label: '方法严谨性',
    rubric: [
      '评分侧重：**方法严谨性**。',
      '- correctness：方法推导、假设、边界条件是否成立（0–10）',
      '- novelty：相对基线的真实增量（不是措辞上的新）',
      '- clarity：方法与公式的可读性',
      '- evidence：结论是否能被台账里的数字支撑（必须引用 metric_id）',
      '只对能被代码 / 指标 / 引用证据核对的问题提 must_fix。',
    ].join('\n'),
  },
  {
    id: 'panel_2',
    focus: 'evidence',
    label: '实验充分性',
    rubric: [
      '评分侧重：**实验充分性**。',
      '- correctness：实验协议（种子、划分、基线）是否公平可比',
      '- novelty：消融是否覆盖了声明的贡献点',
      '- clarity：表格与实验设置是否自洽',
      '- evidence：每个结论是否有 `artifacts/**/metrics.json` 或 `[PF_METRIC]` 台账支撑',
      '缺少对照 / 方差 / 多 seed 的结论属于 must_fix，并给出文件或 metric_id。',
    ].join('\n'),
  },
  {
    id: 'panel_3',
    focus: 'reproducibility',
    label: '写作与可复现性',
    rubric: [
      '评分侧重：**写作与可复现性**。',
      '- correctness：论文陈述与代码行为是否一致（引用要有行号）',
      '- novelty：贡献陈述是否夸大',
      '- clarity：结构、术语、图文一致性',
      '- evidence：命令 / 配置 / 交付物是否足以复现（`repro.json`、config 路径）',
      '凡“声称做了但找不到证据”的陈述一律 must_fix，并给出路径或 task_id。',
    ].join('\n'),
  },
]

export function resolvePanelSize(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env[N_REVIEWERS_ENV])
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_N_REVIEWERS
  return Math.min(PANEL_VARIANTS.length, Math.max(1, Math.floor(raw)))
}

export function panelEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = (env[REVIEW_PANEL_ENV] ?? '').trim().toLowerCase()
  return raw !== '0' && raw !== 'off' && raw !== 'false'
}

/** 取前 n 个侧重（n=1 → 只有方法严谨性，隔离仍然生效） */
export function panelVariants(n: number = DEFAULT_N_REVIEWERS): PanelVariant[] {
  const size = Math.min(PANEL_VARIANTS.length, Math.max(1, Math.floor(n)))
  return PANEL_VARIANTS.slice(0, size)
}

export interface PanelControversy {
  dimension: RubricDimension
  /** max - min */
  range: number
  scores: number[]
}

export interface AggregatedPanel {
  /** 每个维度的中位数 */
  rubric_scores: Record<RubricDimension, number>
  /** 各评审给出的 `score` 的中位数 */
  score: number
  /** 并集去重（保序：先出现的先留） */
  must_fix: string[]
  evidence_refs: string[]
  /** 极差 > `PANEL_CONTROVERSIAL_RANGE` 的维度 */
  controversial: PanelControversy[]
  /** 是否有任何维度被标记争议（rebuttal 优先处理） */
  has_controversy: boolean
  n_reviewers: number
  /** 被丢弃的无证据意见总数（审计用） */
  dropped_opinions: number
}

/**
 * 汇总评审团（§3.6）：
 * - 分数：**中位数**（避免单个极端值）
 * - `must_fix`：并集去重
 * - 分歧：某项极差 > 4 → `controversial`
 */
export function aggregatePanel(reviews: CoercedPeerReview[]): AggregatedPanel {
  const list = reviews.filter(Boolean)
  const rubric = {} as Record<RubricDimension, number>
  const controversial: PanelControversy[] = []
  for (const dimension of RUBRIC_DIMENSIONS) {
    const scores = list.map((review) => review.rubric_scores[dimension])
    rubric[dimension] = median(scores)
    if (scores.length > 1) {
      const range = Math.max(...scores) - Math.min(...scores)
      if (range > PANEL_CONTROVERSIAL_RANGE) controversial.push({ dimension, range, scores })
    }
  }
  const mustFix: string[] = []
  const refs = new Set<string>()
  let dropped = 0
  for (const review of list) {
    for (const item of review.must_fix) {
      if (!mustFix.includes(item)) mustFix.push(item)
    }
    for (const ref of review.evidence_refs) refs.add(ref)
    dropped += review.dropped_opinions.length
  }
  return {
    rubric_scores: rubric,
    score: median(list.map((review) => review.score)),
    must_fix: mustFix,
    evidence_refs: [...refs],
    controversial,
    has_controversy: controversial.length > 0,
    n_reviewers: list.length,
    dropped_opinions: dropped,
  }
}

/** 汇总结果 → 人读摘要（写进事件 / 日志；不塞回模型上下文） */
export function describePanel(panel: AggregatedPanel): string {
  const dims = RUBRIC_DIMENSIONS.map((dim) => `${dim}=${panel.rubric_scores[dim]}`).join(' ')
  const flags = panel.has_controversy
    ? ` · 争议 ${panel.controversial.map((item) => `${item.dimension}(${item.scores.join('/')})`).join(', ')}`
    : ''
  return `评审团 ${panel.n_reviewers} 人 · ${dims} · 中位数评分 ${panel.score} · must_fix ${panel.must_fix.length} 条${flags}`
}
