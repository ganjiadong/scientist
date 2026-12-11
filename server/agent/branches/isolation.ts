/**
 * R8 · 分支隔离 L1（`dir` 模式，规格 §3.4）
 *
 * - 每分支一个 `DiskFileWorkspace`，root = `<task_dir>/branches/<scope_id>`；
 * - 工具看到的相对路径以分支根为根（`workspace/train.py` 实际落在 `branches/idea_3/workspace/train.py`），
 *   路径穿越防护仍然生效（每个分支独立 `resolveSafePath` 的 rootDir）；
 * - 分支结束按 `idea_selector` 结果**文件级合并**回主工作区，冲突写 `.conflict`。
 * - `PAPER_FACTORY_BRANCH_ISOLATION=dir|container`（`container` 本轮**未实现**，显式报错而不是静默降级）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DiskFileWorkspace } from '../../fileStore'

export const BRANCH_ISOLATION_ENV = 'PAPER_FACTORY_BRANCH_ISOLATION'
export type BranchIsolationMode = 'dir' | 'container'

export const BRANCHES_DIR = 'branches'

export function resolveBranchIsolationMode(
  env: Record<string, string | undefined> = process.env,
): BranchIsolationMode {
  const raw = (env[BRANCH_ISOLATION_ENV] ?? '').trim().toLowerCase()
  if (!raw || raw === 'dir') return 'dir'
  if (raw === 'container') return 'container'
  throw new Error(`${BRANCH_ISOLATION_ENV}=${raw} 非法（允许 dir | container）`)
}

/** 分支根目录：`<task_dir>/branches/<scope_id>` */
export function branchRoot(taskDir: string, scopeId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(scopeId)) {
    throw new Error(`scope_id 含非法字符：${scopeId}（只允许字母数字 . _ -）`)
  }
  return path.join(path.resolve(taskDir), BRANCHES_DIR, scopeId)
}

/** 每个分支一个 Workspace 实例（路径穿越防护以分支根为界） */
export function createBranchWorkspace(taskDir: string, scopeId: string): DiskFileWorkspace {
  const mode = resolveBranchIsolationMode()
  if (mode === 'container') {
    throw new Error(
      'PAPER_FACTORY_BRANCH_ISOLATION=container 本轮未实现（L3 需要镜像 / 显存 / 挂载编排）；请用 dir。',
    )
  }
  return new DiskFileWorkspace(branchRoot(taskDir, scopeId), {})
}

function walkFiles(root: string, rel = ''): string[] {
  const dir = rel ? path.join(root, rel) : root
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '.gitignore' || entry.name === 'node_modules' || entry.name === '.logs') continue
    const nextRel = rel ? path.join(rel, entry.name) : entry.name
    if (entry.isDirectory()) out.push(...walkFiles(root, nextRel))
    else if (entry.isFile()) out.push(nextRel.replace(/\\/g, '/'))
  }
  return out
}

export interface BranchMergeResult {
  scope_id: string
  copied: string[]
  /** 目标文件已有不同内容 → 写 `<file>.conflict`，不覆盖 */
  conflicts: string[]
  deleted: string[]
  skipped: string[]
}

/**
 * 文件级合并：`fromRoot`（选中分支）→ `toRoot`（主工作区）。
 * 目标已有同路径但内容不同 → 保留双方，写 `.conflict`（§6：默认文件级复制）。
 */
export function mergeBranch(input: {
  fromRoot: string
  toRoot: string
  /** 只合并这些前缀（缺省 = 全部） */
  include?: string[]
  /** true = 目标不同内容直接覆盖（不写 .conflict） */
  overwrite?: boolean
}): BranchMergeResult {
  const from = path.resolve(input.fromRoot)
  const to = path.resolve(input.toRoot)
  const scopeId = path.basename(from)
  const include = (input.include ?? []).map((prefix) => prefix.replace(/^\.\//, ''))
  const result: BranchMergeResult = {
    scope_id: scopeId,
    copied: [],
    conflicts: [],
    deleted: [],
    skipped: [],
  }
  const files = walkFiles(from).sort()
  for (const rel of files) {
    if (include.length > 0 && !include.some((prefix) => rel === prefix || rel.startsWith(prefix))) {
      result.skipped.push(rel)
      continue
    }
    const source = path.join(from, rel)
    const target = path.join(to, rel)
    const content = fs.readFileSync(source)
    if (fs.existsSync(target)) {
      const existing = fs.readFileSync(target)
      if (existing.equals(content)) {
        result.skipped.push(rel)
        continue
      }
      if (input.overwrite) {
        fs.writeFileSync(target, content)
        result.copied.push(rel)
        continue
      }
      const conflictPath = `${target}.conflict`
      fs.writeFileSync(conflictPath, content)
      result.conflicts.push(rel)
      continue
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
    result.copied.push(rel)
  }
  return result
}

/** 合并结果 → 人读摘要（写事件 `branch_merged` 的 payload） */
export function describeMerge(result: BranchMergeResult): string {
  return (
    `分支 ${result.scope_id} 合并：复制 ${result.copied.length} 个 · ` +
    `冲突 ${result.conflicts.length} 个${result.conflicts.length > 0 ? `（${result.conflicts.join(', ')} 已写 .conflict）` : ''} · ` +
    `跳过 ${result.skipped.length} 个`
  )
}

// ---------------------------------------------------------------------------
// 部分成功（§3.8）
// ---------------------------------------------------------------------------

export type BranchOutcomeStatus = 'succeeded' | 'failed' | 'eliminated' | 'waiting_gpu'

export interface BranchOutcome {
  scope_id: string
  status: BranchOutcomeStatus
  reason?: string
}

export interface RunOutcomeArbitration {
  /** `continue` = 至少一个分支成功；`no_improvement` = 全部失败 */
  status: 'continue' | 'no_improvement'
  /** 写进 `run.state.finished_reason` 的一句话 */
  finished_reason: string | null
  /** 被淘汰的作用域（调用方据此 `eliminate_scope`） */
  eliminated: string[]
}

/**
 * 分支失败**不**杀死 run（§3.8）：只淘汰该作用域；
 * 全部分支失败 → run 结束为 `no_improvement`（不是 `failed`），并列出每个分支的原因。
 */
export function arbitrateBranchOutcomes(outcomes: BranchOutcome[]): RunOutcomeArbitration {
  const eliminated = outcomes.filter((item) => item.status !== 'succeeded').map((item) => item.scope_id)
  const succeeded = outcomes.filter((item) => item.status === 'succeeded')
  if (succeeded.length > 0) {
    return { status: 'continue', finished_reason: null, eliminated }
  }
  const detail = outcomes
    .map((item) => `${item.scope_id}: ${item.status}${item.reason ? `（${item.reason}）` : ''}`)
    .join('；')
  return {
    status: 'no_improvement',
    finished_reason: `所有分支均未成功：${detail}`,
    eliminated,
  }
}
