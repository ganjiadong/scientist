/**
 * R3 · CoE 完整性报告重建（§3.6 / §3.7）
 *
 * `buildCoeReport(run)` 是**计算式**：草稿数字对齐台账、引用核验 fail-closed、
 * 代码-方法一致性只由审计器的工具调用产物支撑。被审计方的自述 JSON 不再作为证据。
 *
 * 旧 run 没有台账（`state.metric_ledger` 缺省为空）→ `generated_by:'legacy'` 并跳过数字对齐。
 */
import type {
  CoeAuditReport,
  CoeCitationCheck,
  CoeMethodCodeAlignment,
} from '../../frontend/src/api/types'
import type { MetricRecordLike } from './types'

// ---------------------------------------------------------------------------
// 数字提取（§3.6；容易踩坑的地方都在这里）
// ---------------------------------------------------------------------------

export type NumberWhitelist = 'year' | 'section' | 'table' | 'page' | 'param_scale'

export interface ExtractedNumber {
  /** 论文里的原文（含 % 后缀） */
  raw: string
  /** 解析出的数值（百分比用原数，例如 81.2） */
  text: number
  percent: boolean
  /** 上下文（±40 字符） */
  context: string
  /** 命中的白名单（不参与台账对齐） */
  whitelisted?: NumberWhitelist
  /** 对齐时匹配到多条台账 */
  ambiguous?: boolean
}

/** §3.6 规范正则（先提取再过滤） */
const NUMBER_RE = /(?<![\w.])(-?\d+(?:\.\d+)?)(?:\s*%|\\%)?(?![\w])/g
const CONTEXT_WINDOW = 40

function contextOf(text: string, start: number, end: number): string {
  const from = Math.max(0, start - CONTEXT_WINDOW)
  const to = Math.min(text.length, end + CONTEXT_WINDOW)
  return text.slice(from, to).replace(/\s+/g, ' ').trim()
}

function classify(
  raw: string,
  text: string,
  start: number,
  matchEnd: number,
): NumberWhitelist | null {
  const isInteger = !raw.includes('.')
  const numeric = Number(raw)
  if (isInteger && Number.isInteger(numeric) && numeric >= 1900 && numeric <= 2100) return 'year'
  // 章节号形如 1.2.3（≥3 段）；两位小数的数值（0.812 / 81.2）不是章节号
  if (/^\d{1,2}(?:\.\d{1,2}){2,}$/.test(raw)) return 'section'
  // 章节号的后续段（1.2.3 里只被正则抓到 "1.2"）：紧跟 ".数字" 视为章节号
  if (/^\.\d/.test(text.slice(matchEnd, matchEnd + 2))) return 'section'
  const before = text.slice(Math.max(0, start - 12), start)
  if (/(?:table|tab\.|figure|fig\.?|表|图)\s*$/i.test(before)) return 'table'
  if (/(?:^|\s)(?:p\.|pp\.|page|页码|第)\s*$/i.test(before)) return 'page'
  const after = text.slice(matchEnd, matchEnd + 1)
  const afterNext = text.slice(matchEnd + 1, matchEnd + 2)
  if (/[kKmMbB]/.test(after) && !/[\w]/.test(afterNext)) return 'param_scale'
  return null
}

/**
 * 从草稿（自由文本或 sections 字典）提取数字。
 * 白名单（年份 / 章节号 / 表号图号 / 页码 / 参数量后缀）不进对齐。
 */
export function extractNumbers(draft: string | Record<string, string> | null | undefined): ExtractedNumber[] {
  const text =
    typeof draft === 'string'
      ? draft
      : draft
        ? Object.values(draft).join('\n\n')
        : ''
  if (!text.trim()) return []
  const out: ExtractedNumber[] = []
  NUMBER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = NUMBER_RE.exec(text)) !== null) {
    const rawValue = match[1]
    const start = match.index
    const end = match.index + match[0].length
    const numeric = Number(rawValue)
    if (!Number.isFinite(numeric)) continue
    const percent = /%\s*$/.test(match[0]) || /\\%$/.test(match[0])
    const whitelisted = classify(rawValue, text, start, end)
    out.push({
      raw: match[0].trim(),
      text: numeric,
      percent,
      context: contextOf(text, start, end),
      ...(whitelisted ? { whitelisted } : {}),
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// 引用解析（§3.7）
// ---------------------------------------------------------------------------

export interface ExtractedCitation {
  ref_id: string
  raw: string
}

const REF_SECTION_RE = /(?:^|\n)\s*(?:#+\s*)?(references|bibliography|参考文献)\s*:?\s*\n/i
const AUTHOR_YEAR_RE =
  /^[A-Z][\w'’-]+(?:\s+(?:and|&)\s+[A-Z][\w'’-]+)?(?:\s+et\s+al\.)?[^\n]{0,120}?\b(?:19|20)\d{2}\b/

/**
 * 确定性引用解析：识别 `[12]` 编号 + `Author et al., Venue Year` 两种模式。
 * 解析不出时返回空数组，由调用方记 `citations_unparseable`。
 */
export function extractCitations(
  sections: Record<string, string> | string | null | undefined,
): ExtractedCitation[] {
  const text =
    typeof sections === 'string' ? sections : sections ? Object.values(sections).join('\n\n') : ''
  if (!text.trim()) return []
  const sectionMatch = REF_SECTION_RE.exec(text)
  const refBody = sectionMatch ? text.slice(sectionMatch.index + sectionMatch[0].length) : ''
  const scope = refBody || text
  const out: ExtractedCitation[] = []
  const seen = new Set<string>()
  const push = (citation: ExtractedCitation): void => {
    if (seen.has(citation.raw)) return
    seen.add(citation.raw)
    out.push(citation)
  }
  if (refBody) {
    for (const line of refBody.split(/\r?\n/)) {
      const lineText = line.trim()
      if (lineText.length < 8) continue
      const numbered = /^\[?(\d{1,3})[\].)]\s+(.+)$/.exec(lineText)
      if (numbered) {
        push({ ref_id: `[${numbered[1]}]`, raw: lineText.slice(0, 300) })
        continue
      }
      if (AUTHOR_YEAR_RE.test(lineText)) {
        push({ ref_id: `ref_${out.length + 1}`, raw: lineText.slice(0, 300) })
      }
    }
  }
  if (out.length === 0) {
    const markerRe = /\[(\d{1,3})\]/g
    let m: RegExpExecArray | null
    while ((m = markerRe.exec(scope)) !== null) {
      push({ ref_id: `[${m[1]}]`, raw: m[0] })
    }
  }
  return out
}

/** 单条引用核验记录（fail-closed 判定只认 `verified === true && evidence.ref`） */
export interface CitationCheckInput {
  ref_id?: unknown
  title?: unknown
  venue?: unknown
  verified?: unknown
  note?: unknown
  evidence?: unknown
}

export interface CitationSummary {
  total: number
  verified: number
  unverified: number
  checks: CoeCitationCheck[]
}

/** §3.7：缺 `evidence` 视为未核验（**不再**是 `verified !== false`） */
export function summarizeCitationChecks(raw: unknown): CitationSummary {
  const list = Array.isArray(raw) ? raw : []
  const checks: CoeCitationCheck[] = []
  let verified = 0
  list.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const record = item as CitationCheckInput
    const evidence =
      record.evidence && typeof record.evidence === 'object'
        ? (record.evidence as Record<string, unknown>)
        : null
    const evidenceRef = evidence && typeof evidence.ref === 'string' ? evidence.ref.trim() : ''
    const passed = record.verified === true && Boolean(evidenceRef)
    if (passed) verified += 1
    const baseNote = typeof record.note === 'string' ? record.note : ''
    const note = passed
      ? baseNote
      : `${baseNote}${baseNote ? ' · ' : ''}缺少可核验证据（evidence.ref），按未核验处理`
    checks.push({
      ref_id: typeof record.ref_id === 'string' && record.ref_id ? record.ref_id : `ref_${index + 1}`,
      title: typeof record.title === 'string' ? record.title : '',
      venue: typeof record.venue === 'string' ? record.venue : '',
      verified: passed,
      note,
    })
  })
  return { total: checks.length, verified, unverified: checks.length - verified, checks }
}
/** 工具调用记录的宽松读入形态（`ToolCallRecord` / 前端 `PipelineToolCallView` 都可传入） */
export interface CoeToolCallLike {
  name?: string
  arguments?: Record<string, unknown> | null
  data?: Record<string, unknown> | null
}

export interface CoeStepLike {
  step_id: string
  role_id: string
  output?: Record<string, unknown> | null
  tool_calls?: CoeToolCallLike[] | null
}


export interface CoeRunLike {
  id?: string
  title?: string
  state?: {
    metric_ledger?: MetricRecordLike[] | null
    h_best?: { title?: string } | null
    comparison?: {
      baseline_metric_value?: number
      candidate_metric_value?: number
    } | null
  } | null
  steps?: CoeStepLike[] | null
}

const DRAFT_ROLES = ['paper_enhancer', 'rebuttal_coder', 'initial_drafter']
const BASELINE_ROLES = ['baseline_coder']
const CANDIDATE_ROLES = ['fullset_coder', 'fullset_engineer']
/** 数字对齐容差 */
const ALIGN_TOLERANCE = 1e-6

function nowIso(): string {
  return new Date().toISOString()
}

function latestMatching(
  ledger: MetricRecordLike[],
  stepIds: Set<string>,
): MetricRecordLike | null {
  let best: MetricRecordLike | null = null
  for (const metric of ledger) {
    if (!stepIds.has(metric.attempt_id)) continue
    if (!best || metric.created_at >= best.created_at) best = metric
  }
  return best
}

function sectionsOf(output: Record<string, unknown> | null | undefined): Record<string, string> {
  const sectionsRaw =
    output?.sections && typeof output.sections === 'object'
      ? (output.sections as Record<string, unknown>)
      : {}
  const sections: Record<string, string> = {}
  for (const [key, value] of Object.entries(sectionsRaw)) {
    sections[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }
  if (Object.keys(sections).length === 0 && typeof output?.llm_response === 'string') {
    sections.draft = output.llm_response
  }
  return sections
}

function alignNumber(
  number: ExtractedNumber,
  ledger: MetricRecordLike[],
  primaryProtocol: string | null,
): { metric: MetricRecordLike; ambiguous: boolean } | null {
  const target = number.percent ? number.text / 100 : number.text
  const matches = ledger.filter((metric) => {
    const tol = ALIGN_TOLERANCE * Math.max(1, Math.abs(metric.value))
    if (Math.abs(metric.value - target) <= tol) return true
    if (Math.abs(metric.value - number.text) <= tol) return true
    return false
  })
  if (matches.length === 0) return null
  if (matches.length === 1) return { metric: matches[0], ambiguous: false }
  const sameProtocol = primaryProtocol
    ? matches.filter((metric) => metric.protocol_hash === primaryProtocol)
    : []
  const pool = sameProtocol.length > 0 ? sameProtocol : matches
  let best = pool[0]
  for (const metric of pool) {
    if (metric.created_at >= best.created_at) best = metric
  }
  return { metric: best, ambiguous: pool.length > 1 }
}

/** 方法-代码对齐：只由审计器的工具调用产物支撑（读了哪些文件） */
function auditedPaths(toolCalls: CoeToolCallLike[] | null | undefined): string[] {
  const paths: string[] = []
  for (const call of toolCalls ?? []) {
    if (call.name !== 'read_file' && call.name !== 'grep' && call.name !== 'apply_patch') continue
    const args = (call.arguments ?? {}) as Record<string, unknown>
    const rel = typeof args.path === 'string' ? args.path : ''
    if (rel && !paths.includes(rel)) paths.push(rel)
  }
  return paths
}

/**
 * 计算式 CoE 报告（不依赖 LLM 自述；R8 的隔离评审器可以在无作者上下文下调用）。
 */
export function buildCoeReport(run: CoeRunLike): CoeAuditReport {
  const ledger = Array.isArray(run.state?.metric_ledger) ? (run.state?.metric_ledger ?? []) : []
  const steps = run.steps ?? []
  const issues: string[] = []

  const draftStep = [...steps].reverse().find((step) => DRAFT_ROLES.includes(step.role_id))
  const draftSections = sectionsOf(draftStep?.output)
  const draftTitle =
    (typeof draftStep?.output?.draft_title === 'string' && String(draftStep.output.draft_title)) ||
    run.state?.h_best?.title ||
    run.title ||
    ''
  const draftWordCount = Object.values(draftSections).reduce((acc, text) => acc + text.length, 0)

  // ---- 消融指标：只从台账取（缺省退回宿主计算的 comparison）
  const stepIdsByRole = (roles: string[]): Set<string> =>
    new Set(steps.filter((step) => roles.includes(step.role_id)).map((step) => step.step_id))
  const baselineMetric = latestMatching(ledger, stepIdsByRole(BASELINE_ROLES))
  const candidateMetric = latestMatching(ledger, stepIdsByRole(CANDIDATE_ROLES))
  const ablationMetrics: Record<string, number> = {}
  if (baselineMetric) ablationMetrics.baseline = baselineMetric.value
  else if (typeof run.state?.comparison?.baseline_metric_value === 'number') {
    ablationMetrics.baseline = run.state.comparison.baseline_metric_value
  }
  if (candidateMetric) ablationMetrics.full_method = candidateMetric.value
  else if (typeof run.state?.comparison?.candidate_metric_value === 'number') {
    ablationMetrics.candidate = run.state.comparison.candidate_metric_value
  }

  // ---- 引用核验（fail-closed）
  const refStep = [...steps].reverse().find((step) => step.role_id === 'ref_verifier')
  let citation = summarizeCitationChecks(refStep?.output?.citation_checks)
  const extractedCitations = extractCitations(draftSections)
  if (citation.total === 0) {
    if (extractedCitations.length === 0) {
      issues.push(
        '参考文献无法解析（citations_unparseable）：草稿没有可识别的参考文献列表，ref_verifier 需先规范化引用格式',
      )
    } else {
      issues.push(
        `引用未经核验：ref_verifier 没有提供逐条 citation_checks（草稿里解析出 ${extractedCitations.length} 条引用）`,
      )
      citation = {
        total: extractedCitations.length,
        verified: 0,
        unverified: extractedCitations.length,
        checks: extractedCitations.map((item) => ({
          ref_id: item.ref_id,
          title: '',
          venue: '',
          verified: false,
          note: '未核验：缺少 evidence.ref',
        })),
      }
    }
  } else if (citation.unverified > 0) {
    issues.push(`有 ${citation.unverified} 条引用缺少可核验证据（evidence.ref），已按未核验处理`)
  }

  // ---- 方法-代码一致性（只由审计器的工具调用产物支撑）
  const auditorStep = [...steps].reverse().find((step) => step.role_id === 'method_code_auditor')
  const audited = auditedPaths(auditorStep?.tool_calls)
  const rawAlignments = Array.isArray(auditorStep?.output?.method_code_alignments)
    ? (auditorStep?.output?.method_code_alignments as unknown[])
    : []
  const methodCodeAlignments: CoeMethodCodeAlignment[] = rawAlignments
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, index) => {
      const aligned = audited.length > 0 && item.aligned !== false
      return {
        component: String(item.component ?? `Component ${index + 1}`),
        paper_claim: String(item.paper_claim ?? ''),
        code_symbol: String(item.code_symbol ?? ''),
        aligned,
        note:
          String(item.note ?? '') +
          (audited.length > 0 ? ` · 审计读取: ${audited.slice(0, 5).join(', ')}` : ' · 缺少工具证据'),
      }
    })
  if (rawAlignments.length > 0 && audited.length === 0) {
    issues.push('方法-代码对齐缺少工具证据（method_code_auditor 没有读取任何代码文件）')
  }

  // ---- 数字对齐（旧 run 无台账 → legacy，跳过）
  const unmatchedNumbers: Array<{ raw: string; context: string }> = []
  let numbersFound = 0
  let numbersAligned = 0
  const generatedBy: 'computed' | 'legacy' = ledger.length > 0 ? 'computed' : 'legacy'
  if (generatedBy === 'computed') {
    const numbers = extractNumbers(draftSections).filter((number) => !number.whitelisted)
    numbersFound = numbers.length
    const protocolCounts = new Map<string, string>()
    for (const metric of ledger) {
      const prev = protocolCounts.get(metric.protocol_hash)
      if (!prev || metric.created_at > prev) protocolCounts.set(metric.protocol_hash, metric.created_at)
    }
    let primaryProtocol: string | null = null
    let primaryAt = ''
    for (const [protocol, at] of protocolCounts) {
      if (primaryProtocol === null || at > primaryAt) {
        primaryProtocol = protocol
        primaryAt = at
      }
    }
    for (const number of numbers) {
      const hit = alignNumber(number, ledger, primaryProtocol)
      if (hit) {
        numbersAligned += 1
        if (hit.ambiguous) number.ambiguous = true
      } else {
        unmatchedNumbers.push({ raw: number.raw, context: number.context })
        issues.push(
          `论文中的数字 ${number.raw} 没有对应的实验记录（上下文："${number.context}"）`,
        )
      }
    }
  }

  return {
    generated_at: nowIso(),
    draft_title: draftTitle,
    draft_word_count: draftWordCount,
    draft_sections: draftSections,
    ablation_metrics: ablationMetrics,
    citation_checks: citation.checks,
    method_code_alignments: methodCodeAlignments,
    integrity_passed: issues.length === 0,
    issues,
    numbers_found: numbersFound,
    numbers_aligned: numbersAligned,
    unmatched_numbers: unmatchedNumbers,
    citation_verified: citation.verified,
    citation_unverified: citation.unverified,
    generated_by: generatedBy,
  }
}
