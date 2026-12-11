/**
 * R3 · 声明校验（§3.4，D18 的正面修法）
 *
 * 编码类角色在 `submit_result` 里写的 `primary_metric_value` 只是 **Claim**：
 * 宿主用台账核对它，不一致就让步骤失败（回灌具体错误文本，模型可自修）。
 *
 * **绝不允许「回退到声明值」的降级路径**：本文件只读台账，不写台账、不写 state。
 */
import type { MetricRecord } from './types'

/** 与 `pipelineEngine.ts` 的 CODING_ROLES 同集合语义（这里独立导出，避免循环依赖） */
export const METRIC_CLAIM_ROLES: ReadonlySet<string> = new Set([
  'baseline_coder',
  'subset_coder',
  'subset_engineer',
  'fullset_coder',
  'fullset_engineer',
  'ablation_coder',
])

export interface ClaimValidationInput {
  role_id: string
  payload: Record<string, unknown>
  ledger: MetricRecord[]
  /** 本步已知的 exec task_id（宿主侧真相） */
  step_task_ids: string[]
  /** 当前工作区 HEAD */
  head_sha: string | null
}

export interface ClaimValidationResult {
  ok: boolean
  /** 失败时回灌给模型的具体错误文本（含实测值） */
  error?: string
  /** 校验通过时对应的台账条目 */
  metric_id?: string
  /** 本步没有任何台账指标且模型也没声明来源 → 旧字段兼容模式（数字一律不进 state） */
  legacy_compat?: boolean
}

/** §3.4 容差：abs(claimed - ledger) <= 1e-6 * max(1, abs(ledger)) */
export function withinMetricTolerance(claimed: number, ledgerValue: number): boolean {
  return Math.abs(claimed - ledgerValue) <= 1e-6 * Math.max(1, Math.abs(ledgerValue))
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 本步台账里是否有任何指标（用于区分「旧字段兼容」与「有实测却不说来源」） */
export function stepMetrics(
  ledger: MetricRecord[],
  stepTaskIds: string[],
): MetricRecord[] {
  if (stepTaskIds.length === 0) return []
  const ids = new Set(stepTaskIds)
  return ledger.filter((metric) => ids.has(metric.source_ref))
}

/**
 * 四条校验（§3.4 表）+ 一条「有实测就必须声明来源」的 fail-closed 判定。
 * 返回 `ok: true` 时也只是「声明与台账一致」，不代表台账被修改。
 */
export function validateMetricClaim(input: ClaimValidationInput): ClaimValidationResult {
  if (!METRIC_CLAIM_ROLES.has(input.role_id)) return { ok: true }
  const payload = input.payload ?? {}
  const claimed = finiteNumber(payload.primary_metric_value)
  const name = str(payload.primary_metric_name) || str(payload.primary_metric)
  const taskId = str(payload.metric_source_task_id)
  const stepIds = input.step_task_ids ?? []
  const known = stepMetrics(input.ledger, stepIds)

  if (claimed === null && !taskId) return { ok: true }

  // ① 声明的 task 必须存在且属于本步
  if (taskId) {
    if (!stepIds.includes(taskId)) {
      return {
        ok: false,
        error: `找不到 task_id=${taskId} 或不属于本步，请检查你的命令记录`,
      }
    }
    // ② 台账里必须存在 (name, source_ref=task_id) 的 metric
    const candidates = input.ledger.filter((metric) => metric.source_ref === taskId)
    const named = name ? candidates.filter((metric) => metric.name === name) : candidates
    if (named.length === 0) {
      return {
        ok: false,
        error: name
          ? `该 task 没有产出 [PF_METRIC] 记录（name=${name}），请确认评测代码是否打印了标记行`
          : `该 task 没有产出 [PF_METRIC] 记录，请确认评测代码是否打印了标记行`,
      }
    }
    const metric = named[named.length - 1]
    // ③ 数值容差
    if (claimed !== null && !withinMetricTolerance(claimed, metric.value)) {
      return {
        ok: false,
        error: `声明值 ${claimed} 与实测 ${metric.value} 不一致（${taskId}），请使用实测值`,
      }
    }
    // ④ commit 一致性
    const claimedSha = str(payload.code_git_sha) || str(payload.code_commit)
    const head = input.head_sha ?? ''
    if (claimedSha && head && claimedSha !== head && metric.code_git_sha === head) {
      return {
        ok: false,
        error: `声明来自 commit ${claimedSha.slice(0, 12)}，但当前 HEAD 是 ${head.slice(0, 12)}，请重跑评测`,
      }
    }
    return { ok: true, metric_id: metric.metric_id }
  }

  // 没声明来源但要交数字：本步已有实测 → 强制声明来源（不允许拿别的步骤/别的跑次的数字）
  if (known.length > 0) {
    const sample = known[known.length - 1]
    return {
      ok: false,
      error:
        `缺少 metric_source_task_id：本步已有实测指标（${sample.name}=${sample.value}，task=${sample.source_ref}），` +
        '请在 submit_result 里用 metric_source_task_id 声明它来自哪次 exec_command',
    }
  }

  // 本步完全没有实测指标：旧字段兼容模式 —— 声明值不校验，但**也不会进入 state / 台账**
  return { ok: true, legacy_compat: true }
}
