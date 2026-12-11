/**
 * R8 · 隔离评审器（规格 §3.6 / D47 的正解）
 *
 * 对标 Codex 的 guardian：**评审必须在一个只有证据、没有作者叙述的上下文里进行。**
 *
 * `context_isolation: evidence_only` 的角色启动时：
 * - **不注入**任何 `StepDigest.summary`（作者的说辞）——注意 `renderDigestLine` 本来就不含 summary，
 *   而 `renderDigestFull` 含；这里只允许前者；
 * - **不注入**作者与评审的对话（`recent` 层清空）；
 * - **注入**：角色 manifest、`AGENTS.md`（project_instructions）、rubric、`metric_ledger`、
 *   `ChangeLedger` 的代码 diff、草稿正文、`CoeAuditReport`。
 *
 * 第二步是**输出侧的 fail-closed**：`must_fix` 里没有 `evidence_refs` 的意见一律丢弃
 * （`coercePeerReview`），不进 rebuttal 计划。
 */
import type { ContextLayerId } from '../../context/assemble'
import { renderDigestLine, type StepDigest } from '../../context/digest'
import { getRolePrompt } from '../../roles/registry'
import type { TokenBudget } from '../../context/tokens'

/** §3.6：评审必须给出的四个维度（0–10） */
export const RUBRIC_DIMENSIONS = ['correctness', 'novelty', 'clarity', 'evidence'] as const
export type RubricDimension = (typeof RUBRIC_DIMENSIONS)[number]
export type RubricScores = Record<RubricDimension, number>

/** 评审必须自己核对的东西（写进 role_contract，不属于 prompt 正文） */
export const EVIDENCE_ONLY_CONTRACT_LINES = [
  '- 隔离模式：evidence_only —— 你看不到作者的任何步骤自述（summary）与对话历史；只能看证据本身。',
  '- 必须输出 rubric_scores{correctness, novelty, clarity, evidence}（每项 0–10）与 must_fix[]、evidence_refs[]。',
  '- 每条 must_fix 必须能在 evidence_refs 里找到对应锚点（文件:行号 / metric_id / task_id / step_id），否则该条被宿主丢弃。',
  '- 需要核对细节时用 read_file / grep / exec_command 自己去查，不要采信任何转述。',
].join('\n')

/** 结论里可被接受的证据锚点（路径 / 行号 / metric_id / step_id / task_id） */
const EVIDENCE_PATTERNS: RegExp[] = [
  /[\w./-]+\.(?:py|ts|tsx|js|json|yaml|yml|md|tex|bib|csv|log|txt|sh)(?::\d+)?/i,
  /\bmet_[A-Za-z0-9]+/,
  /\bstep_[A-Za-z0-9]+/,
  /\btask_[A-Za-z0-9]+/,
  /\b(?:artifacts|workspace|paper|configs|branches|\.pf)\/[\w./-]+/,
]

export function isEvidenceOnlyRole(roleId: string): boolean {
  return getRolePrompt(roleId)?.front_matter.context_isolation === 'evidence_only'
}

/** 文本里是否带可核对的证据锚点 */
export function hasEvidenceRef(text: string): boolean {
  const value = (text ?? '').trim()
  if (!value) return false
  return EVIDENCE_PATTERNS.some((pattern) => pattern.test(value))
}

export interface EvidenceOnlyInput {
  /** 历史 digest（**只允许**用 `renderDigestLine` 渲染，绝不能带 summary） */
  digests: StepDigest[]
  /** R3 metric ledger（`name=value (metric_id)` 的宿主渲染文本） */
  metric_ledger: string
  /** R7 ChangeLedger（代码 diff / 变更摘要，宿主渲染） */
  change_ledger: string
  /** 评审对象：草稿正文 */
  draft_text: string
  /** R3 CoE 审计报告（宿主渲染；缺省 = 未生成） */
  coe_report?: string
  /** 评分细则（本次评审的 rubric 侧重） */
  rubric: string
  /** `AGENTS.md` 分层指令（`project_instructions` 层） */
  project_instructions: string
  /** 角色契约层文本（允许的工具 / schema / 预算） */
  role_contract: string
  /** 本步任务 */
  instruction: string
  budget: TokenBudget
  /** 平台铁律（`system` 层） */
  system: string
}

export interface EvidenceOnlyContext {
  /** 装配层内容（键 = 层 id；`recent` 恒为空 = 没有作者对话） */
  layers: Record<ContextLayerId, string>
  /** 被丢弃的作者叙述条数（审计 + 测试断言用） */
  dropped_summaries: number
}

/**
 * 构造「只有证据」的上下文层内容。
 * **纯函数**：不做 IO、不读模型、不看时钟 —— 便于 `reviewIsolation.test.ts` 直接断言 prompt dump。
 */
export function buildEvidenceOnlyLayers(input: EvidenceOnlyInput): EvidenceOnlyContext {
  const evidenceLines: string[] = []
  let dropped = 0
  for (const digest of input.digests) {
    if (digest.summary.trim()) dropped += 1
    // 只渲染单行事实（判决 / 指标），**不含 summary**
    evidenceLines.push(renderDigestLine(digest))
  }
  const runState = [
    '## 隔离评审模式（evidence_only）',
    '作者的全部步骤自述（StepDigest.summary）与对话历史已按 §3.6 移除；下列内容均为宿主生成的证据。',
    '',
    '## 评分细则（rubric）',
    input.rubric.trim() || '（缺省 rubric）',
    '',
    '## 历史步骤事实（仅判决 / 指标 / 未解决项计数，无作者叙述）',
    evidenceLines.length > 0 ? evidenceLines.join('\n') : '（尚无历史步骤）',
    '',
    '## 指标台账（metric_ledger：parse 自进程输出，不是模型自报）',
    input.metric_ledger.trim() || '（台账为空）',
  ].join('\n')

  const references = [
    input.change_ledger.trim() ? `### 代码变更账本（ChangeLedger · 宿主记录）\n${input.change_ledger.trim()}` : '',
    input.coe_report?.trim() ? `### CoE 审计报告（宿主计算）\n${input.coe_report.trim()}` : '### CoE 审计报告\n（尚未生成）',
    input.draft_text.trim() ? `### 评审对象（草稿正文原文）\n${input.draft_text.trim()}` : '### 评审对象\n（无草稿正文）',
  ]
    .filter((part) => part.trim().length > 0)
    .join('\n\n')

  return {
    layers: {
      system: input.system,
      role_contract: [input.role_contract, EVIDENCE_ONLY_CONTRACT_LINES].filter(Boolean).join('\n'),
      project_instructions: input.project_instructions,
      run_state: runState,
      references,
      // §3.6：作者 / 其他评审的对话一律不注入
      recent: '',
      tool_results: '',
      instruction: input.instruction,
    },
    dropped_summaries: dropped,
  }
}

/** `buildEvidenceOnlyLayers` 的结果 → 给模型看的单一文本（= prompt dump，测试直接断言它） */
export function renderEvidenceOnlyPrompt(layers: Record<ContextLayerId, string>): string {
  const order: ContextLayerId[] = [
    'system',
    'role_contract',
    'project_instructions',
    'run_state',
    'references',
    'recent',
    'tool_results',
    'instruction',
  ]
  return order
    .map((id) => ({ id, text: (layers[id] ?? '').trim() }))
    .filter((layer) => layer.text.length > 0)
    .map((layer) => `# ${layer.id}\n${layer.text}`)
    .join('\n\n')
}

// ---------------------------------------------------------------------------
// 输出侧：没有 evidence_refs 的意见无效
// ---------------------------------------------------------------------------

export interface ReviewOpinion {
  text: string
  evidence_refs: string[]
}

export interface CoercedPeerReview {
  rubric_scores: RubricScores
  /** 有证据锚点、去重后的 must_fix */
  must_fix: string[]
  evidence_refs: string[]
  /** 因为没有 evidence_refs 被丢弃的意见（审计 + 测试断言用） */
  dropped_opinions: string[]
  /** 四个维度的中位数（缺维度按已给维度算；全缺 → 0） */
  score: number
  /** 是否给出了完整 rubric（缺维度 → false，宿主会把本步判为证据不足） */
  rubric_complete: boolean
}

function clampScore(value: unknown): number | null {
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return Math.min(10, Math.max(0, Math.round(num * 100) / 100))
}

function refsOf(item: unknown): string[] {
  if (typeof item === 'string') return []
  if (!item || typeof item !== 'object') return []
  const record = item as Record<string, unknown>
  const raw = record.evidence_refs ?? record.evidence_ref
  if (Array.isArray(raw)) return raw.map(String).map((r) => r.trim()).filter(Boolean)
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()]
  return []
}

function textOf(item: unknown): string {
  if (typeof item === 'string') return item.trim()
  if (!item || typeof item !== 'object') return ''
  const record = item as Record<string, unknown>
  const text = record.text ?? record.issue ?? record.item ?? record.must_fix
  return typeof text === 'string' ? text.trim() : ''
}

/**
 * 规整一份评审输出，并**丢弃没有证据锚点的意见**（§3.6）。
 * 同时把 `score` 折算成四分位 rubric 的中位数（供 `applyLiveOutputToState` 继续用）。
 */
export function coercePeerReview(payload: Record<string, unknown> | null): CoercedPeerReview {
  const raw = payload ?? {}
  const rubricRaw =
    raw.rubric_scores && typeof raw.rubric_scores === 'object'
      ? (raw.rubric_scores as Record<string, unknown>)
      : {}
  const scores = {} as RubricScores
  let complete = true
  for (const dim of RUBRIC_DIMENSIONS) {
    const value = clampScore(rubricRaw[dim])
    if (value === null) complete = false
    scores[dim] = value ?? 0
  }

  const opinionsRaw: unknown[] = []
  if (Array.isArray(raw.must_fix)) opinionsRaw.push(...raw.must_fix)
  if (Array.isArray(raw.weaknesses)) opinionsRaw.push(...raw.weaknesses)
  if (Array.isArray(raw.issues)) opinionsRaw.push(...raw.issues)

  const explicitRefs = Array.isArray(raw.evidence_refs)
    ? raw.evidence_refs.map(String).map((r) => r.trim()).filter(Boolean)
    : []

  const mustFix: string[] = []
  const dropped: string[] = []
  const refs = new Set<string>(explicitRefs)
  for (const item of opinionsRaw) {
    const text = textOf(item)
    if (!text) continue
    const itemRefs = refsOf(item).filter((ref) => ref.trim().length > 0)
    const usable = itemRefs.length > 0 || hasEvidenceRef(text)
    if (!usable) {
      dropped.push(text)
      continue
    }
    for (const ref of itemRefs) refs.add(ref)
    if (!mustFix.some((existing) => existing === text)) mustFix.push(text)
  }
  return {
    rubric_scores: scores,
    must_fix: mustFix,
    evidence_refs: [...refs],
    dropped_opinions: dropped,
    // rubric 不完整 → 评分不可用（0）；宿主据此把本步判为「证据不足」而不是放行
    score: complete ? median(RUBRIC_DIMENSIONS.map((dim) => scores[dim])) : 0,
    rubric_complete: complete,
  }
}

export function median(values: number[]): number {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b)
  if (clean.length === 0) return 0
  const mid = Math.floor(clean.length / 2)
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2
}
