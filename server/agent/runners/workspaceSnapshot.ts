/**
 * Phase 5 · 步骤级非侵入式 Git Snapshot 与一键回滚（安全模型第 4 层闭环）
 *
 * 外部 CLI 在容器里自己改代码，平台**不拦**它的写操作（那是 CLI 的职责），但必须留一条退路：
 *
 * - 读写角色每次执行**前**打一个轻量快照：
 *   `git stash create`（拿到当前工作树的临时提交）→ `git update-ref refs/pf/snapshots/<run>/<step> <hash>`；
 *   工作区干净时直接指向 `HEAD`；
 * - **绝不**污染用户分支的提交历史、也**绝不**改动暂存区（`stash create` 只造对象 + 写一个 ref）；
 * - 步骤结束后用 `git diff --stat <ref>` 算出本次改动规模，写进 `runner_meta.post_diff_stat`；
 * - `rollbackWorkspaceToSnapshot()` 先把当前脏状态打成 `refs/pf/snapshots/pre-rollback-<ts>` 保险，
 *   再把工作区文件恢复到指定快照（**始终排除 `.pf/`** —— 那里是任务包 / `cli_home` / 结果文件，
 *   回滚不该把它们弄丢）；
 * - 非 Git 工作区一律**静默跳过**（不报错、不降级）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { safeSegment } from './promptContract'

export interface WorkspaceSnapshotOptions {
  runId: string
  stepKey: string
  /** 单条 git 命令超时（毫秒，默认 20s） */
  timeoutMs?: number
}

export interface WorkspaceSnapshot {
  ok: boolean
  /** 非 Git 工作区 / 空仓库 → true（调用方当作「没有快照」处理） */
  skipped: boolean
  /** `refs/pf/snapshots/<run>/<step>`（`skipped` 时为 null） */
  ref: string | null
  /** ref 指向的 tree-ish（`git stash create` 的结果或 `HEAD`） */
  commit: string | null
  /** 打快照时工作区是否有未提交改动 */
  dirty: boolean
  reason?: string
}

export interface RollbackResult {
  ok: boolean
  /** 回滚前的保险快照 ref（有脏改动时才有） */
  safetyRef: string | null
  /** 被恢复（写回内容）的路径 */
  restoredPaths: string[]
  /** 被删除的路径（快照之后新增的文件） */
  removedPaths: string[]
  error?: string
}

/** `.pf/` 是平台元数据目录：任何 git pathspec 都排除它 */
const PF_EXCLUDE = ':(exclude).pf'

interface GitResult {
  ok: boolean
  status: number | null
  stdout: string
  stderr: string
}

function git(cwd: string, args: string[], timeoutMs = 20_000): GitResult {
  const result = spawnSync('git', args, {
    cwd,
    timeout: timeoutMs,
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...process.env,
      // 快照 / 回滚不应被 hooks 或交互式提示卡住
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    },
  })
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout ?? '').trim(),
    stderr: String(result.stderr ?? '').trim(),
  }
}

/** 工作区是否是合法 Git 仓库（且至少有一次提交） */
export function isGitWorktree(workspaceRoot: string | null | undefined): boolean {
  const root = String(workspaceRoot ?? '').trim()
  if (!root || !fs.existsSync(root)) return false
  const inside = git(root, ['rev-parse', '--is-inside-work-tree'], 8_000)
  if (!inside.ok || inside.stdout !== 'true') return false
  const head = git(root, ['rev-parse', '--verify', 'HEAD'], 8_000)
  return head.ok && head.stdout.length > 0
}

function splitPaths(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('.pf/'))
}

/**
 * 打一个非侵入式快照。
 *
 * 干净工作区 → 指向 `HEAD`；有未提交改动 → `git stash create` 的临时提交
 * （只产生对象 + 我们自己的 ref，不动 `HEAD`、不动 index、不动 `refs/stash`）。
 */
export function createWorkspaceSnapshot(
  workspaceRoot: string | null | undefined,
  options: WorkspaceSnapshotOptions,
): WorkspaceSnapshot {
  const root = String(workspaceRoot ?? '').trim()
  const timeoutMs = options.timeoutMs ?? 20_000
  const empty: WorkspaceSnapshot = { ok: true, skipped: true, ref: null, commit: null, dirty: false }
  if (!root || !fs.existsSync(root)) return { ...empty, reason: 'workspace_missing' }
  if (!isGitWorktree(root)) return { ...empty, reason: 'not_a_git_worktree' }

  const head = git(root, ['rev-parse', '--verify', 'HEAD'], timeoutMs)
  if (!head.ok || !head.stdout) return { ...empty, reason: 'no_head_commit' }

  const status = git(root, ['status', '--porcelain'], timeoutMs)
  const dirty = status.ok && status.stdout.length > 0

  let commit = head.stdout
  if (dirty) {
    const stash = git(root, ['stash', 'create'], timeoutMs)
    if (stash.ok && stash.stdout) commit = stash.stdout
    // `stash create` 返回空 = 只有未跟踪文件（stash 不管它们）：退回 HEAD，够用且不误导
  }

  const ref = `refs/pf/snapshots/${safeSegment(options.runId, 'run')}/${safeSegment(options.stepKey, 'step')}`
  const updated = git(root, ['update-ref', ref, commit], timeoutMs)
  if (!updated.ok) {
    return {
      ok: false,
      skipped: false,
      ref: null,
      commit,
      dirty,
      reason: updated.stderr || 'update_ref_failed',
    }
  }
  return { ok: true, skipped: false, ref, commit, dirty }
}

/** 快照之后工作区改动的规模（`git diff --stat`，排除 `.pf/`）；无改动返回 null */
export function postDiffStat(
  workspaceRoot: string | null | undefined,
  snapshotRef: string | null | undefined,
  timeoutMs = 20_000,
): string | null {
  const root = String(workspaceRoot ?? '').trim()
  const ref = String(snapshotRef ?? '').trim()
  if (!root || !ref || !isGitWorktree(root)) return null
  const diff = git(root, ['diff', '--stat', ref, '--', '.', PF_EXCLUDE], timeoutMs)
  if (!diff.ok) return null
  return diff.stdout.length > 0 ? diff.stdout : null
}

/**
 * 一键回滚到指定快照。
 *
 * 顺序（每一步都可失败即停，绝不半途丢弃脏改动）：
 * 1. 校验 ref 存在；
 * 2. 当前脏状态先打 `refs/pf/snapshots/pre-rollback-<ts>` 保险（有脏改动才打）；
 * 3. `git checkout <ref> -- .`（排除 `.pf/`）恢复被改 / 被删的已跟踪文件；
 * 4. 删掉「快照之后新增」的已跟踪文件（`--diff-filter=A`）；
 * 5. 返回恢复/删除清单。
 */
export function rollbackWorkspaceToSnapshot(
  workspaceRoot: string | null | undefined,
  snapshotRef: string | null | undefined,
  options: { timeoutMs?: number; now?: () => number } = {},
): RollbackResult {
  const root = String(workspaceRoot ?? '').trim()
  const ref = String(snapshotRef ?? '').trim()
  const timeoutMs = options.timeoutMs ?? 30_000
  const fail = (error: string): RollbackResult => ({ ok: false, safetyRef: null, restoredPaths: [], removedPaths: [], error })

  if (!root || !fs.existsSync(root)) return fail('workspace_missing')
  if (!ref) return fail('snapshot_ref_missing')
  if (!isGitWorktree(root)) return fail('not_a_git_worktree')

  const verify = git(root, ['rev-parse', '--verify', `${ref}^{commit}`], timeoutMs)
  if (!verify.ok) return fail(`snapshot_ref_not_found: ${ref}`)

  // 1) 保险快照：脏状态下先留退路
  let safetyRef: string | null = null
  const status = git(root, ['status', '--porcelain'], timeoutMs)
  if (status.ok && status.stdout.length > 0) {
    const stash = git(root, ['stash', 'create'], timeoutMs)
    if (stash.ok && stash.stdout) {
      const stamp = new Date((options.now ?? Date.now)()).toISOString().replace(/[^0-9]/g, '').slice(0, 14)
      const candidate = `refs/pf/snapshots/pre-rollback-${stamp}`
      if (git(root, ['update-ref', candidate, stash.stdout], timeoutMs).ok) safetyRef = candidate
    }
  }

  // 2) **先算清单**再 checkout：`git checkout <ref> -- .` 之后工作区已与 ref 一致，
  //    那时再取 diff 会得到空集 —— `restoredPaths` 就会「明明恢复了文件却报空」。
  const restored = splitPaths(
    git(root, ['diff', '--name-only', '--diff-filter=MD', ref, '--', '.', PF_EXCLUDE], timeoutMs).stdout,
  )
  const added = splitPaths(
    git(root, ['diff', '--name-only', '--diff-filter=A', ref, '--', '.', PF_EXCLUDE], timeoutMs).stdout,
  )

  // 3) 恢复快照里的已跟踪文件（排除 .pf/）
  const checkout = git(root, ['checkout', ref, '--', '.', PF_EXCLUDE], timeoutMs)
  if (!checkout.ok) {
    return { ok: false, safetyRef, restoredPaths: [], removedPaths: [], error: checkout.stderr || 'checkout_failed' }
  }

  // 4) 删掉快照之后新增的已跟踪文件（否则「回滚」会留下一堆不该在的文件）
  const removed: string[] = []
  for (const relative of added) {
    if (relative.startsWith('.pf/') || relative.includes('..')) continue
    const target = path.join(root, ...relative.split('/'))
    try {
      fs.rmSync(target, { force: true })
      removed.push(relative)
    } catch {
      /* 删不掉就留着（不把回滚变成半成品错误） */
    }
  }

  return { ok: true, safetyRef, restoredPaths: [...new Set([...restored, ...removed])], removedPaths: removed }
}
