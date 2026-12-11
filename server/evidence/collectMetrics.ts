/**
 * R3 · 指标采集（§3.2 两条解析通道）
 *
 * 通道 A：宿主在 exec 边界解析**完整日志**里的 `[PF_METRIC] {...}` 行（不是截断尾巴）。
 * 通道 B：步骤结束前扫描 `/workspace/artifacts/**\/metrics.json`。
 *
 * 两条通道都只产出「宿主看到的东西」：非法 JSON 只记 warn 证据，不产生 metric。
 * 去重规则：同 `(name, source_ref, code_git_sha)` 只保留最新。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {
  computeConfigSnapshot,
  computeProtocolHash,
  detectEvalScriptSha,
  newEvidenceId,
  readWorkspaceText,
} from './protocol'
import type {
  EvidenceRecord,
  MetricCollectionInput,
  MetricCollectionResult,
  MetricRecord,
  ParsedMetric,
} from './types'

export const METRIC_MARKER = '[PF_METRIC]'
/** artifacts 下的指标文件名（通道 B 约定） */
export const METRICS_FILE_NAME = 'metrics.json'
/** 单份日志最大解析字节（完整日志可能很大；4MB 与 store.readTaskLogs 上限一致） */
export const MAX_LOG_PARSE_BYTES = 4 * 1024 * 1024

function nowIso(): string {
  return new Date().toISOString()
}

function newMetricId(): string {
  return `met_${crypto.randomBytes(6).toString('hex')}`
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/**
 * 单个标记 / metrics.json 条目 → ParsedMetric。
 * 返回 `{ ok: false, reason }` 时**不产生 metric**，调用方只落 warn 证据。
 */
export function normalizeParsedMetric(
  raw: unknown,
  fallbackSplit = 'test',
): { ok: true; metric: ParsedMetric } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: '期望一个 JSON 对象' }
  }
  const obj = raw as Record<string, unknown>
  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (!name) return { ok: false, reason: '缺少 name' }
  const value = asNumber(obj.value)
  if (value === null) return { ok: false, reason: `name=${name} 的 value 不是有限数字` }
  const split =
    typeof obj.split === 'string' && obj.split.trim() ? obj.split.trim() : fallbackSplit
  const seedRaw = obj.seed
  const seed =
    typeof seedRaw === 'number' && Number.isFinite(seedRaw)
      ? Math.trunc(seedRaw)
      : typeof seedRaw === 'string' && seedRaw.trim() !== '' && Number.isFinite(Number(seedRaw))
        ? Math.trunc(Number(seedRaw))
        : null
  const higherIsBetter = typeof obj.higher_is_better === 'boolean' ? obj.higher_is_better : true
  return { ok: true, metric: { name, value, split, seed, higher_is_better: higherIsBetter } }
}

/**
 * 通道 A 解析：从完整日志里抽 `[PF_METRIC] {...}` 行。
 * 同一 task 同一 name 多次打印 → 只保留最后一条，之前的记为 superseded。
 */
export function parseMetricMarkers(text: string): {
  metrics: ParsedMetric[]
  warnings: Array<{ line: number; raw: string; reason: string }>
  superseded: Array<{ name: string; line: number; value: number }>
} {
  const warnings: Array<{ line: number; raw: string; reason: string }> = []
  const superseded: Array<{ name: string; line: number; value: number }> = []
  const byName = new Map<string, { metric: ParsedMetric; line: number }>()
  const order: string[] = []
  const lines = (text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const at = line.indexOf(METRIC_MARKER)
    if (at < 0) continue
    const payloadText = line.slice(at + METRIC_MARKER.length).trim()
    if (!payloadText) {
      warnings.push({ line: i + 1, raw: line.slice(at).slice(0, 200), reason: '标记行后面没有 JSON' })
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(payloadText)
    } catch (err) {
      warnings.push({
        line: i + 1,
        raw: line.slice(at).slice(0, 200),
        reason: 'JSON 非法：' + ((err as Error).message ?? 'parse error'),
      })
      continue
    }
    const normalized = normalizeParsedMetric(parsed)
    if (!normalized.ok) {
      warnings.push({ line: i + 1, raw: line.slice(at).slice(0, 200), reason: normalized.reason })
      continue
    }
    const key = normalized.metric.name
    const previous = byName.get(key)
    if (previous) {
      superseded.push({ name: key, line: previous.line, value: previous.metric.value })
    } else {
      order.push(key)
    }
    byName.set(key, { metric: normalized.metric, line: i + 1 })
  }
  const metrics: ParsedMetric[] = []
  for (const key of order) {
    const entry = byName.get(key)
    if (entry) metrics.push(entry.metric)
  }
  return { metrics, warnings, superseded }
}

/** 递归列出工作区 `artifacts/` 下所有 metrics.json（相对路径，排序稳定） */
export function listMetricsFiles(rootDir: string, subDir = 'artifacts', maxFiles = 200): string[] {
  const out: string[] = []
  const walk = (absDir: string, relPrefix: string): void => {
    if (out.length >= maxFiles) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= maxFiles) return
      if (entry.name === '.git' || entry.name === '.logs' || entry.name === 'node_modules') continue
      const rel = `${relPrefix}/${entry.name}`
      const abs = path.join(absDir, entry.name)
      if (entry.isDirectory()) {
        walk(abs, rel)
      } else if (entry.isFile() && entry.name === METRICS_FILE_NAME) {
        out.push(rel)
      }
    }
  }
  walk(path.resolve(rootDir, subDir), subDir)
  return out.sort()
}

export interface MetricsFileParse {
  metrics: ParsedMetric[]
  /** metrics.json 里声明的 config 路径（用于 config_hash） */
  configPath: string | null
  /** metrics.json 里自述的 code_sha（宿主不用它，只用于比对记 warn） */
  claimedCodeSha: string | null
  error?: string
}

/** 通道 B 解析：`{"metrics": [...], "config": "...", "code_sha": "..."}` */
export function parseMetricsFile(text: string): MetricsFileParse {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return {
      metrics: [],
      configPath: null,
      claimedCodeSha: null,
      error: 'JSON 非法：' + ((err as Error).message ?? 'parse error'),
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { metrics: [], configPath: null, claimedCodeSha: null, error: '期望一个 JSON 对象' }
  }
  const obj = parsed as Record<string, unknown>
  const rawMetrics = Array.isArray(obj.metrics)
    ? obj.metrics
    : obj.name !== undefined
      ? [obj]
      : []
  const metrics: ParsedMetric[] = []
  for (const item of rawMetrics) {
    const normalized = normalizeParsedMetric(item)
    if (normalized.ok) metrics.push(normalized.metric)
  }
  return {
    metrics,
    configPath: typeof obj.config === 'string' && obj.config.trim() ? obj.config.trim() : null,
    claimedCodeSha: typeof obj.code_sha === 'string' && obj.code_sha.trim() ? obj.code_sha.trim() : null,
  }
}

/** 台账去重键（§3.2：同 name + source_ref + code_git_sha 只保留最新） */
export function metricDedupeKey(metric: Pick<MetricRecord, 'name' | 'source_ref' | 'code_git_sha'>): string {
  return `${metric.name}\u0000${metric.source_ref}\u0000${metric.code_git_sha}`
}

/**
 * 合并台账：同键用新条目替换旧条目（保持原有顺序，新键追加到尾部）。
 * 「同序」是给 R4 / 前端的保证：`state.metric_ledger` 与 `pipeline_metrics` 表同一顺序。
 */
export function mergeLedger(ledger: MetricRecord[], incoming: MetricRecord[]): MetricRecord[] {
  const out = [...ledger]
  const indexByKey = new Map<string, number>()
  out.forEach((item, index) => indexByKey.set(metricDedupeKey(item), index))
  for (const metric of incoming) {
    const key = metricDedupeKey(metric)
    const existing = indexByKey.get(key)
    if (existing === undefined) {
      indexByKey.set(key, out.length)
      out.push(metric)
    } else {
      out[existing] = metric
    }
  }
  return out
}

/**
 * 取当前 scope 内「protocol 最新、按 higher_is_better 最优」的一条 metric（§3.3）。
 * 纯函数：只读台账，不猜数字。
 */
export function selectBestMetric(
  ledger: MetricRecord[],
  options: { stepIds?: string[]; name?: string; higherIsBetter?: boolean } = {},
): MetricRecord | null {
  const stepIds = options.stepIds && options.stepIds.length > 0 ? new Set(options.stepIds) : null
  const scoped = ledger.filter((metric) => {
    if (stepIds && !stepIds.has(metric.attempt_id)) return false
    if (options.name && metric.name !== options.name) return false
    return true
  })
  if (scoped.length === 0) return null
  // 1) 找「最新协议」：按该协议组内最新 created_at 比较
  const latestByProtocol = new Map<string, string>()
  for (const metric of scoped) {
    const prev = latestByProtocol.get(metric.protocol_hash)
    if (!prev || metric.created_at > prev) latestByProtocol.set(metric.protocol_hash, metric.created_at)
  }
  let activeProtocol: string | null = null
  let activeAt = ''
  for (const [protocol, at] of latestByProtocol) {
    if (activeProtocol === null || at > activeAt) {
      activeProtocol = protocol
      activeAt = at
    }
  }
  const sameProtocol = scoped.filter((metric) => metric.protocol_hash === activeProtocol)
  if (sameProtocol.length === 0) return null
  const higherIsBetter =
    typeof options.higherIsBetter === 'boolean'
      ? options.higherIsBetter
      : sameProtocol[sameProtocol.length - 1].higher_is_better
  let best = sameProtocol[0]
  for (const metric of sameProtocol) {
    const better = higherIsBetter ? metric.value > best.value : metric.value < best.value
    const tie = metric.value === best.value && metric.created_at >= best.created_at
    if (better || tie) best = metric
  }
  return best
}

/**
 * 采集入口（宿主侧唯一写者）。
 * - `exec_logs`：通道 A 的完整日志（task_id 一一绑定）
 * - `scan_artifacts !== false`：通道 B 扫 artifacts
 * 返回的 `metrics` 是**本次新增/替换后的完整台账**（已按规则去重）。
 */
export function collectMetrics(input: MetricCollectionInput): MetricCollectionResult {
  const created_at = (input.now ?? nowIso)()
  const evidence: EvidenceRecord[] = []
  const headSha = input.head_sha ?? ''
  const evalScriptSha = detectEvalScriptSha(input.root_dir)
  const baseConfig = computeConfigSnapshot(input.root_dir)
  const configCache = new Map<string, { config_hash: string; dataset_id: string }>()
  configCache.set('', { config_hash: baseConfig.config_hash, dataset_id: baseConfig.dataset_id })
  const configOf = (extra: string | null): { config_hash: string; dataset_id: string } => {
    const key = extra ?? ''
    const hit = configCache.get(key)
    if (hit) return hit
    const snap = computeConfigSnapshot(input.root_dir, extra ? [extra] : [])
    const value = { config_hash: snap.config_hash, dataset_id: snap.dataset_id }
    configCache.set(key, value)
    return value
  }

  if (!headSha) {
    evidence.push({
      evidence_id: newEvidenceId('ev'),
      pipeline_id: input.pipeline_id,
      step_id: input.step_id,
      metric_id: null,
      kind: 'head_sha_missing',
      ref: input.root_dir,
      detail: '工作区 git HEAD 不可用（宿主机无 git 或仓库异常），code_git_sha 记为空串',
      created_at,
    })
  }
  if (baseConfig.paths.length === 0) {
    evidence.push({
      evidence_id: newEvidenceId('ev'),
      pipeline_id: input.pipeline_id,
      step_id: input.step_id,
      metric_id: null,
      kind: 'config_missing',
      ref: input.root_dir,
      detail: '未探测到配置文件（config.yaml / configs/base.yaml 等），config_hash 为 sha256("{}")',
      created_at,
    })
  }

  const collected: MetricRecord[] = []

  // ---- 通道 A：stdout 标记行
  for (const log of input.exec_logs ?? []) {
    const text = (log.text ?? '').slice(0, MAX_LOG_PARSE_BYTES)
    const parsed = parseMetricMarkers(text)
    for (const warn of parsed.warnings) {
      evidence.push({
        evidence_id: newEvidenceId('ev'),
        pipeline_id: input.pipeline_id,
        step_id: input.step_id,
        metric_id: null,
        kind: 'malformed_marker',
        ref: `${log.task_id}:${warn.line}`,
        detail: `${warn.reason} · ${warn.raw}`,
        created_at,
      })
    }
    for (const stale of parsed.superseded) {
      evidence.push({
        evidence_id: newEvidenceId('ev'),
        pipeline_id: input.pipeline_id,
        step_id: input.step_id,
        metric_id: null,
        kind: 'superseded',
        ref: `${log.task_id}:${stale.line}`,
        detail: `${stale.name}=${stale.value} 被同一 task 后面的标记行覆盖（只保留最后一条）`,
        created_at,
      })
    }
    for (const metric of parsed.metrics) {
      const config = configOf(null)
      collected.push({
        metric_id: newMetricId(),
        pipeline_id: input.pipeline_id,
        idea_id: input.idea_id ?? null,
        attempt_id: input.attempt_id,
        name: metric.name,
        value: metric.value,
        higher_is_better: metric.higher_is_better,
        split: metric.split,
        seed: metric.seed,
        config_hash: config.config_hash,
        code_git_sha: headSha,
        protocol_hash: computeProtocolHash({
          split: metric.split,
          seed: metric.seed,
          eval_script_sha: evalScriptSha,
          dataset_id: config.dataset_id,
          metric_name: metric.name,
          higher_is_better: metric.higher_is_better,
        }),
        source: 'stdout_marker',
        source_ref: log.task_id,
        created_at,
      })
    }
  }

  // ---- 通道 B：artifacts/**/metrics.json
  if (input.scan_artifacts !== false) {
    for (const rel of listMetricsFiles(input.root_dir)) {
      const text = readWorkspaceText(input.root_dir, rel)
      if (text === null) continue
      const parsed = parseMetricsFile(text)
      if (parsed.error) {
        evidence.push({
          evidence_id: newEvidenceId('ev'),
          pipeline_id: input.pipeline_id,
          step_id: input.step_id,
          metric_id: null,
          kind: 'malformed_marker',
          ref: rel,
          detail: parsed.error,
          created_at,
        })
        continue
      }
      if (parsed.claimedCodeSha && headSha && parsed.claimedCodeSha !== headSha) {
        evidence.push({
          evidence_id: newEvidenceId('ev'),
          pipeline_id: input.pipeline_id,
          step_id: input.step_id,
          metric_id: null,
          kind: 'code_sha_mismatch',
          ref: rel,
          detail: `metrics.json 自述 code_sha=${parsed.claimedCodeSha.slice(0, 12)} 与宿主 HEAD=${headSha.slice(0, 12)} 不一致，保留宿主值`,
          created_at,
        })
      }
      const config = configOf(parsed.configPath)
      for (const metric of parsed.metrics) {
        collected.push({
          metric_id: newMetricId(),
          pipeline_id: input.pipeline_id,
          idea_id: input.idea_id ?? null,
          attempt_id: input.attempt_id,
          name: metric.name,
          value: metric.value,
          higher_is_better: metric.higher_is_better,
          split: metric.split,
          seed: metric.seed,
          config_hash: config.config_hash,
          code_git_sha: headSha,
          protocol_hash: computeProtocolHash({
            split: metric.split,
            seed: metric.seed,
            eval_script_sha: evalScriptSha,
            dataset_id: config.dataset_id,
            metric_name: metric.name,
            higher_is_better: metric.higher_is_better,
          }),
          source: 'metrics_file',
          source_ref: rel,
          created_at,
        })
      }
    }
  }

  // ---- 去重（同 name + source_ref + code_git_sha 只保留最新）
  const deduped: MetricRecord[] = []
  const indexByKey = new Map<string, number>()
  for (const metric of collected) {
    const key = metricDedupeKey(metric)
    const existing = indexByKey.get(key)
    if (existing === undefined) {
      indexByKey.set(key, deduped.length)
      deduped.push(metric)
    } else {
      const replaced = deduped[existing]
      if (replaced.metric_id !== metric.metric_id) {
        evidence.push({
          evidence_id: newEvidenceId('ev'),
          pipeline_id: input.pipeline_id,
          step_id: input.step_id,
          metric_id: metric.metric_id,
          kind: 'superseded',
          ref: metric.source_ref,
          detail: `${metric.name}: ${replaced.value} → ${metric.value}（同 (name, source_ref, code_git_sha) 只保留最新）`,
          created_at,
        })
      }
      deduped[existing] = metric
    }
  }

  // 与既有台账同键（name + source_ref + code_git_sha）但值变了 → 记 superseded（旧值被覆盖）
  for (const metric of deduped) {
    const key = metricDedupeKey(metric)
    const previous = (input.ledger ?? []).find((item) => metricDedupeKey(item) === key)
    if (previous && previous.value !== metric.value) {
      evidence.push({
        evidence_id: newEvidenceId('ev'),
        pipeline_id: input.pipeline_id,
        step_id: input.step_id,
        metric_id: metric.metric_id,
        kind: 'superseded',
        ref: metric.source_ref,
        detail: `${metric.name}: ${previous.value} → ${metric.value}（同 (name, source_ref, code_git_sha) 只保留最新）`,
        created_at,
      })
    }
  }

  for (const metric of deduped) {
    evidence.push({
      evidence_id: newEvidenceId('ev'),
      pipeline_id: input.pipeline_id,
      step_id: input.step_id,
      metric_id: metric.metric_id,
      kind: metric.source,
      ref: metric.source_ref,
      detail: `${metric.name}=${metric.value} split=${metric.split} seed=${metric.seed ?? 'null'} protocol=${metric.protocol_hash.slice(0, 12)}`,
      created_at,
    })
  }

  return {
    metrics: mergeLedger(input.ledger ?? [], deduped),
    evidence,
  }
}
