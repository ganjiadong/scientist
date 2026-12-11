/**
 * R7（§3.5）· 变更账本（对标 codex `turn_diff_tracker.rs`）
 *
 * 两层来源：
 * 1. 主来源：`apply_patch` / `write_file` 工具的 `before_sha` / `after_sha` / 行数；
 * 2. 兜底：attempt 结束时 `git diff base..head --numstat` 交叉校验 —— **不一致以 git 为准**
 *    并记 `drift` 告警（说明有绕过工具的文件改动，例如脚本自己写的产物）。
 *
 *
 * 排除规则（产物不是代码变更）：`artifacts/**`、`logs/**`、`.pf/**`、`*.log`、
 * `__pycache__/**`、`.cache/**` 不入账，只计数 `artifacts_written`。
 */
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'

export interface FileChange {
  path: string
  change: 'add' | 'update' | 'delete'
  /** null = 新增 */
  before_sha: string | null
  /** null = 删除 */
  after_sha: string | null
  lines_added: number
  lines_removed: number
  /** 本 run 内该文件的修改序号（1 起） */
  revision: number
  by_attempt_id: string
  by_role_id: string
  created_at: string
}

export interface AttemptDiff {
  attempt_id: string
  files: FileChange[]
  base_git_sha: string
  head_git_sha: string
}

/** §3.5 排除规则（相对工作区路径，POSIX 分隔符） */
export const EXCLUDED_PATTERNS: string[] = [
  'artifacts/**',
  'logs/**',
  '.pf/**',
  '*.log',
  '__pycache__/**',
  '**/__pycache__/**',
  '.cache/**',
  '**/.cache/**',
  '*.pyc',
]

function globToRegExp(pattern: string): RegExp {
  let p = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  p = p
    .replace(/\*\*\//g, '\u0001')
    .replace(/\*\*/g, '\u0002')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  p = p.replace(/\u0001/g, '(?:.*/)?').replace(/\u0002/g, '.*')
  return new RegExp(`^${p}$`, 'i')
}

const EXCLUDE_REGEXPS = EXCLUDED_PATTERNS.map(globToRegExp)

/** 规范化成 POSIX 相对路径（去掉前导 `./`） */
export function normalizeRelPath(relPath: string): string {
  return String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim()
}

/** 产物路径（不入 ChangeLedger，只计 `artifacts_written`） */
export function isArtifactPath(relPath: string): boolean {
  const p = normalizeRelPath(relPath)
  if (!p) return false
  return EXCLUDE_REGEXPS.some((re) => re.test(p))
}

export interface NumstatRow {
  path: string
  added: number
  removed: number
  change: 'add' | 'update' | 'delete'
  /** `-` `-` 表示二进制 */
  binary: boolean
}

/**
 * 解析 `git diff --numstat` 输出：
 * `<added>\t<removed>\t<path>`（二进制是 `-\t-\t<path>`）
 */
export function parseNumstat(text: string): NumstatRow[] {
  const out: NumstatRow[] = []
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const [addedRaw, removedRaw, ...rest] = parts
    let path = rest.join('\t').trim()
    // 重命名：`old => new` 或 `dir/{a => b}.ts`
    const arrow = path.indexOf(' => ')
    if (arrow >= 0) path = path.slice(arrow + 4).replace(/[{}]/g, '')
    path = normalizeRelPath(path)
    if (!path) continue
    const binary = addedRaw.trim() === '-' || removedRaw.trim() === '-'
    const added = binary ? 0 : Number(addedRaw)
    const removed = binary ? 0 : Number(removedRaw)
    out.push({
      path,
      added: Number.isFinite(added) ? added : 0,
      removed: Number.isFinite(removed) ? removed : 0,
      change: 'update',
      binary,
    })
  }
  return out
}

/** `git diff base..head --numstat` 的命令描述（真实执行由调用方注入，便于单测） */
export function numstatCommand(baseSha: string, headSha: string): string {
  return `git diff ${baseSha || 'HEAD'}..${headSha || 'HEAD'} --numstat`
}

export interface DriftDiff {
  path: string
  ledger: { lines_added: number; lines_removed: number } | null
  git: { lines_added: number; lines_removed: number } | null
  reason: 'missing_in_ledger' | 'missing_in_git' | 'line_count_mismatch'
}

export interface DriftReport {
  agree: boolean
  drifts: DriftDiff[]
  /** 以 git 为准合并后的变更（排除产物） */
  merged: Array<{
    path: string
    lines_added: number
    lines_removed: number
    change: 'add' | 'update' | 'delete'
  }>
  artifacts_written: number
}

function emptyDrift(): DriftReport {
  return { agree: true, drifts: [], merged: [], artifacts_written: 0 }
}

/**
 * 用 git 的 numstat 交叉校验账本（§3.5）。
 * - 账本有、git 没有 → `missing_in_git`（多半是工具声称改了但没落盘）
 * - git 有、账本没有 → `missing_in_ledger`（绕过工具，例如脚本自己写的）
 * - 行数不一致 → `line_count_mismatch`
 * 任何一条不一致 → `agree=false`（调用方记 `drift` 告警并以 git 为准）
 */
export function diffLedgerAgainstGit(files: FileChange[], numstat: NumstatRow[]): DriftReport {
  const report = emptyDrift()
  const ledgerByPath = new Map<string, { added: number; removed: number }>()
  for (const file of files) {
    const p = normalizeRelPath(file.path)
    if (isArtifactPath(p)) {
      report.artifacts_written += 1
      continue
    }
    const prev = ledgerByPath.get(p)
    ledgerByPath.set(p, {
      added: (prev?.added ?? 0) + file.lines_added,
      removed: (prev?.removed ?? 0) + file.lines_removed,
    })
  }
  const gitByPath = new Map<string, NumstatRow>()
  for (const row of numstat) {
    if (isArtifactPath(row.path)) {
      report.artifacts_written += 1
      continue
    }
    const prev = gitByPath.get(row.path)
    gitByPath.set(row.path, {
      path: row.path,
      added: (prev?.added ?? 0) + row.added,
      removed: (prev?.removed ?? 0) + row.removed,
      change: row.change,
      binary: row.binary,
    })
  }
  for (const [path, git] of gitByPath.entries()) {
    const ledger = ledgerByPath.get(path) ?? null
    if (!ledger) {
      report.drifts.push({
        path,
        ledger: null,
        git: { lines_added: git.added, lines_removed: git.removed },
        reason: 'missing_in_ledger',
      })
      continue
    }
    if (ledger.added !== git.added || ledger.removed !== git.removed) {
      report.drifts.push({
        path,
        ledger: { lines_added: ledger.added, lines_removed: ledger.removed },
        git: { lines_added: git.added, lines_removed: git.removed },
        reason: 'line_count_mismatch',
      })
    }
  }
  for (const [path, ledger] of ledgerByPath.entries()) {
    if (gitByPath.has(path)) continue
    report.drifts.push({
      path,
      ledger: { lines_added: ledger.added, lines_removed: ledger.removed },
      git: null,
      reason: 'missing_in_git',
    })
  }
  for (const git of gitByPath.values()) {
    report.merged.push({
      path: git.path,
      lines_added: git.added,
      lines_removed: git.removed,
      change: git.change,
    })
  }
  report.merged.sort((a, b) => a.path.localeCompare(b.path))
  report.agree = report.drifts.length === 0
  return report
}

export interface RecordChangeInput {
  pipeline_id: string
  path: string
  change?: FileChange['change']
  before_sha?: string | null
  after_sha?: string | null
  lines_added?: number
  lines_removed?: number
  by_attempt_id: string
  by_role_id?: string
  /** 内容（有则自动算 sha256；避免调用方自己算） */
  before_content?: string | null
  after_content?: string | null
  created_at?: string
}

function shaOf(content: string | null | undefined): string | null {
  if (content === null || content === undefined) return null
  return crypto.createHash('sha256').update(content).digest('hex')
}

/**
 * 进程内账本（run 级）。`revision` = 本 run 内同路径的第几次修改（1 起，含产物不计数）。
 */
export class ChangeLedger {
  private readonly byPipeline = new Map<string, FileChange[]>()
  private readonly revisions = new Map<string, number>()
  private artifactsWritten = 0
  private readonly now: () => string

  constructor(options: { now?: () => string } = {}) {
    this.now = options.now ?? (() => new Date().toISOString())
  }

  /** 记录一次文件变更；产物路径不入账，只计数 */
  record(input: RecordChangeInput): FileChange | null {
    const path = normalizeRelPath(input.path)
    if (!path) return null
    if (isArtifactPath(path)) {
      this.artifactsWritten += 1
      return null
    }
    const key = `${input.pipeline_id}::${path}`
    const revision = (this.revisions.get(key) ?? 0) + 1
    this.revisions.set(key, revision)
    const beforeSha =
      input.before_sha !== undefined ? input.before_sha : shaOf(input.before_content ?? null)
    const afterSha = input.after_sha !== undefined ? input.after_sha : shaOf(input.after_content ?? null)
    const kind: FileChange['change'] =
      input.change ?? (beforeSha === null ? 'add' : afterSha === null ? 'delete' : 'update')
    const entry: FileChange = {
      path,
      change: kind,
      before_sha: beforeSha,
      after_sha: afterSha,
      lines_added: Math.max(0, Math.round(input.lines_added ?? 0)),
      lines_removed: Math.max(0, Math.round(input.lines_removed ?? 0)),
      revision,
      by_attempt_id: input.by_attempt_id,
      by_role_id: input.by_role_id ?? '',
      created_at: input.created_at ?? this.now(),
    }
    const list = this.byPipeline.get(input.pipeline_id) ?? []
    list.push(entry)
    this.byPipeline.set(input.pipeline_id, list)
    return entry
  }

  list(pipelineId: string): FileChange[] {
    return [...(this.byPipeline.get(pipelineId) ?? [])]
  }

  listForAttempt(pipelineId: string, attemptId: string): FileChange[] {
    return this.list(pipelineId).filter((item) => item.by_attempt_id === attemptId)
  }

  attemptDiff(pipelineId: string, attemptId: string, baseSha: string, headSha: string): AttemptDiff {
    return {
      attempt_id: attemptId,
      files: this.listForAttempt(pipelineId, attemptId),
      base_git_sha: baseSha,
      head_git_sha: headSha,
    }
  }

  get artifacts_written(): number {
    return this.artifactsWritten
  }

  clear(pipelineId?: string): void {
    if (pipelineId) {
      this.byPipeline.delete(pipelineId)
      for (const key of [...this.revisions.keys()]) {
        if (key.startsWith(`${pipelineId}::`)) this.revisions.delete(key)
      }
      return
    }
    this.byPipeline.clear()
    this.revisions.clear()
    this.artifactsWritten = 0
  }
}
// ---------------------------------------------------------------------------
// 工具调用 → 文件变更（R2 的 `apply_patch` / `write_file` 已在 `data` 里回报）
// ---------------------------------------------------------------------------

export interface ToolFileChangeHint {
  path: string
  change: FileChange['change']
  before_sha: string | null
  after_sha: string | null
  lines_added: number
  lines_removed: number
}

/** 从 `ToolCallRecord.data` 提取文件变更（只认成功的 apply_patch / write_file） */
export function fileChangesFromToolCall(call: {
  name: string
  ok: boolean
  data?: Record<string, unknown> | undefined
}): ToolFileChangeHint[] {
  if (!call.ok || !call.data) return []
  const data = call.data
  if (call.name === 'apply_patch') {
    const files = data.files
    if (!Array.isArray(files)) return []
    const out: ToolFileChangeHint[] = []
    for (const raw of files) {
      if (!raw || typeof raw !== 'object') continue
      const file = raw as Record<string, unknown>
      const path = typeof file.path === 'string' ? normalizeRelPath(file.path) : ''
      if (!path) continue
      const kind = typeof file.kind === 'string' ? file.kind : 'update'
      out.push({
        path,
        change: kind === 'add' || kind === 'delete' ? kind : 'update',
        before_sha: typeof file.before_sha === 'string' ? file.before_sha : null,
        after_sha: typeof file.after_sha === 'string' ? file.after_sha : null,
        lines_added: Number(file.added ?? 0) || 0,
        lines_removed: Number(file.removed ?? 0) || 0,
      })
    }
    return out
  }
  if (call.name === 'write_file') {
    const path = typeof data.path === 'string' ? normalizeRelPath(data.path) : ''
    if (!path) return []
    const created = data.created === true
    return [
      {
        path,
        change: created ? 'add' : 'update',
        before_sha: typeof data.before_sha === 'string' ? data.before_sha : null,
        after_sha: typeof data.sha256 === 'string' ? data.sha256 : null,
        lines_added: 0,
        lines_removed: 0,
      },
    ]
  }
  return []
}

/**
 * 执行 `git diff base..head --numstat`（失败返回空串 —— 交叉校验降级为「不校验」）。
 * 只读命令，不修改工作区。
 */
export function runGitNumstat(cwd: string, baseSha: string, headSha: string): string {
  try {
    const args = ['diff', `${baseSha || 'HEAD'}..${headSha || 'HEAD'}`, '--numstat']
    const stdout = execFileSync('git', args, { cwd, encoding: 'utf-8', timeout: 20000 })
    return String(stdout ?? '')
  } catch {
    return ''
  }
}