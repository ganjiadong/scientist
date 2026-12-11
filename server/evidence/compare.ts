/**
 * R3 · 严格比较（§3.5）
 *
 * `compareMetrics(run, scope)` 是**纯函数**：只读台账，不看 LLM 的 verdict。
 * R4 的门禁可以直接调用它，返回 `StrictlyBetter | NotBetter | Invalid`。
 *
 * 关键语义：
 * 1. baseline / candidate 都由「哪一步产出的 metric」定位（step → role 映射由调用方给）。
 * 2. candidate 的 `protocol_hash` 必须与 baseline 相同，否则判 `Invalid`（不进入更好/更差讨论）。
 * 3. `higher_is_better` 双向；差值小于 `min_delta`（默认 0）视为 `NotBetter`。
 * 4. 两侧各有 ≥3 个同协议 seed 时用「均值 ± 标准差」判显著，否则只做点估计。
 */
import type { MetricRecordLike } from './types'

export type ComparisonVerdict = 'StrictlyBetter' | 'NotBetter' | 'Invalid'

export interface ComparisonScope {
  /** baseline 的产出角色（默认 ['baseline_coder']） */
  baseline_roles?: string[]
  /** candidate 的产出角色（默认 ['fullset_coder', 'fullset_engineer']） */
  candidate_roles?: string[]
  /** 直接指定 step_id（优先于 roles） */
  baseline_step_ids?: string[]
  candidate_step_ids?: string[]
  /** 噪声阈值（默认 0） */
  min_delta?: number
  /** 'auto'（默认）：两侧都 ≥3 seed 时用均值±标准差 */
  seed_policy?: 'auto' | 'point' | 'mean_stdev'
  /** 覆盖指标方向（缺省用台账里的 higher_is_better） */
  higher_is_better?: boolean
}

export interface MetricComparison {
  verdict: ComparisonVerdict
  reason: string
  protocol_hash: string | null
  baseline_metric_id: string | null
  candidate_metric_id: string | null
  baseline_metric_value: number | null
  candidate_metric_value: number | null
  /** cand - base（保留原 state.comparison 语义） */
  delta: number
  /** 按 higher_is_better 归一化后的改进量（越大越好） */
  improvement: number
  n_seeds: number
  stdev: number | null
  min_delta: number
  higher_is_better: boolean
  aggregation: 'point' | 'mean_stdev'
}

export interface ComparisonRunLike {
  state?: { metric_ledger?: MetricRecordLike[] | null } | null
}

export interface StepRoleLike {
  step_id: string
  role_id: string
}

/** 最少 seed 数（§3.5 第 5 点） */
export const MIN_SEEDS_FOR_SIGNIFICANCE = 3

function ledgerOf(run: ComparisonRunLike | MetricRecordLike[] | null | undefined): MetricRecordLike[] {
  if (!run) return []
  if (Array.isArray(run)) return run
  const ledger = run.state?.metric_ledger
  return Array.isArray(ledger) ? ledger : []
}

function latestOf(metrics: MetricRecordLike[]): MetricRecordLike | null {
  let best: MetricRecordLike | null = null
  for (const metric of metrics) {
    if (!best || metric.created_at >= best.created_at) best = metric
  }
  return best
}

function mean(values: number[]): number {
  if (values.length === 0) return 0
  return values.reduce((acc, v) => acc + v, 0) / values.length
}

function sampleStdev(values: number[]): number | null {
  if (values.length < 2) return null
  const m = mean(values)
  const variance = values.reduce((acc, v) => acc + (v - m) ** 2, 0) / (values.length - 1)
  return Math.sqrt(variance)
}

function round(value: number, digits = 6): number {
  return Number(value.toFixed(digits))
}

function scopeStepIds(
  explicit: string[] | undefined,
  roles: string[] | undefined,
  steps: StepRoleLike[],
): string[] {
  if (explicit && explicit.length > 0) return explicit
  if (!roles || roles.length === 0) return []
  const wanted = new Set(roles)
  return steps.filter((step) => wanted.has(step.role_id)).map((step) => step.step_id)
}

function invalid(reason: string, base: Partial<MetricComparison> = {}): MetricComparison {
  return {
    verdict: 'Invalid',
    reason,
    protocol_hash: null,
    baseline_metric_id: null,
    candidate_metric_id: null,
    baseline_metric_value: null,
    candidate_metric_value: null,
    delta: 0,
    improvement: 0,
    n_seeds: 0,
    stdev: null,
    min_delta: 0,
    higher_is_better: true,
    aggregation: 'point',
    ...base,
  }
}

/**
 * 纯计算比较：不询问 LLM，不读 step.output。
 */
export function compareMetrics(
  run: ComparisonRunLike | MetricRecordLike[] | null | undefined,
  scope: ComparisonScope = {},
  steps: StepRoleLike[] = [],
): MetricComparison {
  const ledger = ledgerOf(run)
  const minDelta = Number.isFinite(scope.min_delta) ? Number(scope.min_delta) : 0
  const baselineSteps = scopeStepIds(
    scope.baseline_step_ids,
    scope.baseline_roles ?? ['baseline_coder'],
    steps,
  )
  const candidateSteps = scopeStepIds(
    scope.candidate_step_ids,
    scope.candidate_roles ?? ['fullset_coder', 'fullset_engineer'],
    steps,
  )
  if (baselineSteps.length === 0) {
    return invalid('台账中找不到 baseline 步骤产出的指标（缺少 baseline_coder 的 metric）', {
      min_delta: minDelta,
    })
  }
  if (candidateSteps.length === 0) {
    return invalid('台账中找不到 candidate 步骤产出的指标（缺少 fullset_coder/fullset_engineer 的 metric）', {
      min_delta: minDelta,
    })
  }
  const baselineSet = new Set(baselineSteps)
  const candidateSet = new Set(candidateSteps)
  const baselineMetrics = ledger.filter((metric) => baselineSet.has(metric.attempt_id))
  const candidateMetrics = ledger.filter((metric) => candidateSet.has(metric.attempt_id))
  const baselineLatest = latestOf(baselineMetrics)
  if (!baselineLatest) {
    return invalid('台账中没有 baseline 指标', { min_delta: minDelta })
  }
  const candidateLatest = latestOf(candidateMetrics)
  if (!candidateLatest) {
    return invalid('台账中没有 candidate 指标', { min_delta: minDelta })
  }
  const protocol = baselineLatest.protocol_hash
  if (candidateLatest.protocol_hash !== protocol) {
    return invalid(
      `协议不一致：baseline protocol=${protocol.slice(0, 12)} / candidate protocol=${candidateLatest.protocol_hash.slice(0, 12)}，请用相同 split/seed/评测脚本重跑`,
      {
        protocol_hash: protocol,
        baseline_metric_id: baselineLatest.metric_id,
        candidate_metric_id: candidateLatest.metric_id,
        baseline_metric_value: baselineLatest.value,
        candidate_metric_value: candidateLatest.value,
        min_delta: minDelta,
      },
    )
  }

  const higherIsBetter =
    typeof scope.higher_is_better === 'boolean'
      ? scope.higher_is_better
      : baselineLatest.higher_is_better
  const direction = higherIsBetter ? 1 : -1

  const sameProtocol = (metrics: MetricRecordLike[]): MetricRecordLike[] =>
    metrics.filter((metric) => metric.protocol_hash === protocol)
  const baselineGroup = sameProtocol(baselineMetrics)
  const candidateGroup = sameProtocol(candidateMetrics)
  const baselineSeeds = new Set(
    baselineGroup.map((metric) => metric.seed).filter((seed): seed is number => typeof seed === 'number'),
  )
  const candidateSeeds = new Set(
    candidateGroup.map((metric) => metric.seed).filter((seed): seed is number => typeof seed === 'number'),
  )
  const policy = scope.seed_policy ?? 'auto'
  const useMean =
    policy === 'mean_stdev' ||
    (policy === 'auto' &&
      baselineGroup.length >= MIN_SEEDS_FOR_SIGNIFICANCE &&
      candidateGroup.length >= MIN_SEEDS_FOR_SIGNIFICANCE &&
      baselineSeeds.size >= MIN_SEEDS_FOR_SIGNIFICANCE &&
      candidateSeeds.size >= MIN_SEEDS_FOR_SIGNIFICANCE)

  const baseValue = useMean ? mean(baselineGroup.map((m) => m.value)) : baselineLatest.value
  const candValue = useMean ? mean(candidateGroup.map((m) => m.value)) : candidateLatest.value
  const delta = round(candValue - baseValue)
  const improvement = round(direction * delta)
  const baseStdev = useMean ? sampleStdev(baselineGroup.map((m) => m.value)) : null
  const candStdev = useMean ? sampleStdev(candidateGroup.map((m) => m.value)) : null
  const stdev =
    baseStdev !== null && candStdev !== null
      ? round(Math.sqrt((baseStdev ** 2 + candStdev ** 2) / 2))
      : (candStdev ?? baseStdev)
  // 显著性门槛：min_delta 与（多 seed 时的）合并标准差取大者
  const threshold = useMean ? Math.max(minDelta, stdev ?? 0) : minDelta
  const strictlyBetter = improvement > threshold

  return {
    verdict: strictlyBetter ? 'StrictlyBetter' : 'NotBetter',
    reason: strictlyBetter
      ? `${useMean ? '多 seed 均值' : '点估计'}改进 ${improvement} > 阈值 ${threshold}`
      : `改进 ${improvement} 未超过阈值 ${threshold}（${useMean ? '多 seed 均值±标准差' : '点估计'}）`,
    protocol_hash: protocol,
    baseline_metric_id: useMean ? (baselineGroup[baselineGroup.length - 1]?.metric_id ?? null) : baselineLatest.metric_id,
    candidate_metric_id: useMean
      ? (candidateGroup[candidateGroup.length - 1]?.metric_id ?? null)
      : candidateLatest.metric_id,
    baseline_metric_value: round(baseValue),
    candidate_metric_value: round(candValue),
    delta,
    improvement,
    n_seeds: useMean ? Math.min(baselineSeeds.size, candidateSeeds.size) : 0,
    stdev,
    min_delta: minDelta,
    higher_is_better: higherIsBetter,
    aggregation: useMean ? 'mean_stdev' : 'point',
  }
}
