/**
 * 只读角色的**工作区变更审计**。
 *
 * 只读角色（`readOnly === true`，例如 reviewer / planner / 评审类角色）在外部 CLI 里
 * 只应该读文件、把结构化结果写到 stdout 或 `.pf/runs/.../result.json`。但 `custom_cli` /
 * `deepseek_harness` / `antigravity` 这类 Runner 无法从机制上限制子进程写文件——
 * 所以运行前后各取一次 `git status --porcelain`，把**新出现的**工作区改动记成警告，
 * 方便排查「只读角色偷偷改了源码」。
 *
 * 语义边界（宁可漏报也不误报）：
 * - 只有工作区是 git 仓库（且 `git` 可用）时才审计，否则返回 `null` 表示"无基线"；
 * - 只报**新引入**的条目：会话开始前就已经脏的文件不算违规；
 * - `.pf/` 下的运行产物（prompt.md / result.json / 临时 home）是本框架自己的文件，全部排除。
 */
import { execFileSync } from 'node:child_process'

/** 审计排除的前缀（框架自身产物，不属于用户源码） */
export const AUDIT_IGNORED_PREFIXES = ['.pf/', '.pf', '.codex-home/', '.claude-home/'] as const

const MAX_REPORTED_FILES = 20

/** 解析 `git status --porcelain` 输出为路径列表（兼容重命名的 `old -> new`） */
export function parsePorcelainPaths(text: string): string[] {
  const files: string[] = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue
    let rest = line.slice(3)
    if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) rest = rest.slice(1, -1)
    const arrow = rest.indexOf(' -> ')
    if (arrow >= 0) rest = rest.slice(arrow + 4)
    const norm = rest
      .replace(/\\/g, '/')
      .replace(/^"|"$/g, '')
      .trim()
    if (norm) files.push(norm)
  }
  return files
}

/**
 * 取工作区当前状态快照。**非 git 仓库 / git 不可用 → `null`**（表示审计不可用，不报违规）。
 */
export function snapshotGitStatus(
  workspaceRoot: string,
  options: { gitBin?: string; timeoutMs?: number } = {},
): string[] | null {
  const root = String(workspaceRoot ?? '').trim()
  if (!root) return null
  try {
    const out = execFileSync(options.gitBin ?? 'git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd: root,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 20000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    return parsePorcelainPaths(String(out ?? ''))
  } catch {
    return null
  }
}

export function isAuditIgnoredPath(file: string): boolean {
  const norm = String(file ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
  return AUDIT_IGNORED_PREFIXES.some((prefix) =>
    prefix.endsWith('/') ? norm.startsWith(prefix) : norm === prefix || norm.startsWith(`${prefix}/`),
  )
}

/**
 * 新出现的违规文件（`after` 减 `before`，排除 `.pf/`）。任一快照为 `null` → 空数组。
 */
export function newAuditViolations(before: string[] | null, after: string[] | null): string[] {
  if (!before || !after) return []
  const base = new Set(before)
  const seen = new Set<string>()
  const fresh: string[] = []
  for (const file of after) {
    if (base.has(file) || isAuditIgnoredPath(file) || seen.has(file)) continue
    seen.add(file)
    fresh.push(file)
  }
  return fresh
}

/** 进 `notes` / 日志的警告行（`null` = 没有违规） */
export function readOnlyViolationNote(files: readonly string[]): string | null {
  const list = files.filter(Boolean)
  if (list.length === 0) return null
  const shown = list.slice(0, MAX_REPORTED_FILES).join(', ')
  const more = list.length > MAX_REPORTED_FILES ? ` 等 ${list.length} 个` : ''
  return `read_only_violation=${list.length}：只读角色写入工作区（${shown}${more}）`
}
