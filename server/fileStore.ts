import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type {
  ApplyPatchResult,
  FindEntry,
  FindResult,
  GrepMatch,
  GrepResult,
  RollbackResult,
  ViewFileResult,
} from '../frontend/src/api/types'

export class WorkspaceFileError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export interface SerializedWorkspace {
  rootLabel?: string
  rootDir?: string
  files?: Record<string, string>
  headSha?: string | null
}

const IGNORED_DIRS = new Set(['.git', '.logs', '__pycache__', 'node_modules', '.pytest_cache'])

/** R2：内部产物目录（spill 日志等），不进 git 快照（§3.5） */
const INTERNAL_EXCLUDE_ENTRIES = ['.pf/']

function normalizeRelPath(raw: string): string {
  const cleaned = raw.replace(/\\/g, '/').trim()
  if (!cleaned || cleaned === '.' || cleaned === './') return '.'
  if (cleaned.includes('\0')) {
    throw new WorkspaceFileError(400, '非法路径：包含空字节')
  }
  if (cleaned.startsWith('/')) {
    throw new WorkspaceFileError(403, `路径越界：不允许绝对路径 (${raw})`)
  }
  const parts: string[] = []
  for (const segment of cleaned.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      throw new WorkspaceFileError(403, `路径穿越被拦截：${raw}`)
    }
    if (segment === '.git' || segment === '.logs') {
      throw new WorkspaceFileError(403, `受保护的内部目录禁止直接访问：${raw}`)
    }
    parts.push(segment)
  }
  return parts.length > 0 ? parts.join('/') : '.'
}

function globToRegExp(glob: string): RegExp {
  const trimmed = glob.trim() || '*'
  let re = '^'
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (ch === '*') {
      if (trimmed[i + 1] === '*') {
        re += '.*'
        i += 1
      } else {
        re += '[^/]*'
      }
    } else if (ch === '?') {
      re += '[^/]'
    } else if ('\\^$+?.()|[]{}'.includes(ch)) {
      re += `\\${ch}`
    } else {
      re += ch
    }
  }
  re += '$'
  return new RegExp(re, 'i')
}

function buildUnifiedDiff(relPath: string, before: string, after: string): string {
  const oldLines = before === '' ? [] : before.split('\n')
  const newLines = after === '' ? [] : after.split('\n')
  const header = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
  ]
  const body: string[] = []
  const maxLen = Math.max(oldLines.length, newLines.length)
  for (let i = 0; i < maxLen; i += 1) {
    const o = oldLines[i]
    const n = newLines[i]
    if (o === n) {
      if (o !== undefined) body.push(` ${o}`)
    } else {
      if (o !== undefined) body.push(`-${o}`)
      if (n !== undefined) body.push(`+${n}`)
    }
  }
  return [...header, ...body].join('\n')
}

export class DiskFileWorkspace {
  readonly rootDir: string
  readonly rootLabel: string
  private realRootDir: string
  private gitAvailable = true

  constructor(rootDir: string, initialFiles: Record<string, string> = {}) {
    this.rootDir = path.resolve(rootDir)
    this.rootLabel = this.rootDir
    fs.mkdirSync(this.rootDir, { recursive: true })
    this.realRootDir = fs.realpathSync(this.rootDir)

    const hasExistingUserFiles = this.listRawFiles().length > 0
    if (!hasExistingUserFiles) {
      for (const [key, content] of Object.entries(initialFiles)) {
        const normalized = normalizeRelPath(key)
        if (normalized === '.') continue
        const abs = this.resolveSafePath(normalized, true)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, content, 'utf-8')
      }
    }
    this.ensureGitRepo()
  }

  static fromDirOrLegacy(
    rootDir: string,
    legacy?: SerializedWorkspace,
  ): DiskFileWorkspace {
    return new DiskFileWorkspace(rootDir, legacy?.files ?? {})
  }

  serialize(): SerializedWorkspace {
    return {
      rootDir: this.rootDir,
      rootLabel: this.rootDir,
      headSha: this.getHeadSha(),
    }
  }

  private runGit(args: string[]): string {
    return execFileSync('git', args, {
      cwd: this.rootDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim()
  }

  private ensureGitRepo(): void {
    try {
      const gitDir = path.join(this.rootDir, '.git')
      if (!fs.existsSync(gitDir)) {
        this.runGit(['init'])
        this.runGit(['config', 'user.name', 'Paper Factory'])
        this.runGit(['config', 'user.email', 'paper-factory@local'])
        const gitignorePath = path.join(this.rootDir, '.gitignore')
        if (!fs.existsSync(gitignorePath)) {
          fs.writeFileSync(
            gitignorePath,
            '.logs/\n__pycache__/\n*.pyc\n*.tmp\n',
            'utf-8',
          )
        }
        this.runGit(['add', '-A'])
        const status = this.runGit(['status', '--porcelain'])
        if (status) {
          this.runGit(['commit', '-m', 'init workspace'])
        }
      }
    } catch {
      this.gitAvailable = false
    }
  }

  getHeadSha(): string | null {
    if (!this.gitAvailable) return null
    try {
      const sha = this.runGit(['rev-parse', 'HEAD'])
      return sha || null
    } catch {
      return null
    }
  }

  /**
   * 内部产物目录（R2 工具输出 spill 日志等）不进 git 快照（§3.5）。
   * 写 `.git/info/exclude` 而不是改用户 `.gitignore`：语义等价、不动用户文件。
   */
  private ensureInternalExcludes(): void {
    try {
      const infoDir = path.join(this.rootDir, '.git', 'info')
      fs.mkdirSync(infoDir, { recursive: true })
      const excludePath = path.join(infoDir, 'exclude')
      const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf-8') : ''
      const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()))
      const missing = INTERNAL_EXCLUDE_ENTRIES.filter((entry) => !present.has(entry))
      if (missing.length === 0) return
      const prefix = existing && !existing.endsWith('\n') ? '\n' : ''
      fs.appendFileSync(excludePath, `${prefix}${missing.join('\n')}\n`, 'utf-8')
    } catch {
      /* 非致命：排除失败时退化为原行为 */
    }
  }

  private commitSnapshot(message: string): { sha: string | null; skippedReason: string | null } {
    if (!this.gitAvailable) {
      return { sha: null, skippedReason: '宿主机未安装 git 或仓库不可用' }
    }
    try {
      this.ensureGitRepo()
      this.ensureInternalExcludes()
      this.runGit(['add', '-A', '--', '.', ':!.pf'])
      const status = this.runGit(['status', '--porcelain'])
      if (!status) {
        return { sha: this.getHeadSha(), skippedReason: null }
      }
      this.runGit(['commit', '-m', message])
      return { sha: this.getHeadSha(), skippedReason: null }
    } catch (err) {
      return {
        sha: this.getHeadSha(),
        skippedReason: `git 快照失败: ${(err as Error).message}`,
      }
    }
  }

  private resolveSafePath(relPath: string, allowMissing = false): string {
    const normalized = normalizeRelPath(relPath)
    if (normalized === '.') return this.realRootDir
    const candidate = path.resolve(this.realRootDir, normalized)
    if (candidate !== this.realRootDir && !candidate.startsWith(`${this.realRootDir}${path.sep}`)) {
      throw new WorkspaceFileError(403, `路径越界：${relPath}`)
    }

    // Check existing nearest ancestor via realpathSync to prevent symlink escape
    let probe = candidate
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe)
      if (parent === probe) break
      probe = parent
    }
    if (fs.existsSync(probe)) {
      const realProbe = fs.realpathSync(probe)
      if (
        realProbe !== this.realRootDir &&
        !realProbe.startsWith(`${this.realRootDir}${path.sep}`)
      ) {
        throw new WorkspaceFileError(403, `软链逃逸被拦截：${relPath}`)
      }
    }

    if (!allowMissing && !fs.existsSync(candidate)) {
      throw new WorkspaceFileError(404, `文件不存在：${relPath}`)
    }
    return candidate
  }

  listRawFiles(): string[] {
    const out: string[] = []
    const walk = (absDir: string, relPrefix: string) => {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
        const abs = path.join(absDir, entry.name)
        if (entry.isSymbolicLink()) {
          try {
            const realTarget = fs.realpathSync(abs)
            if (
              realTarget !== this.realRootDir &&
              !realTarget.startsWith(`${this.realRootDir}${path.sep}`)
            ) {
              continue
            }
          } catch {
            continue
          }
        }
        if (entry.isDirectory()) {
          walk(abs, rel)
        } else if (entry.isFile()) {
          out.push(rel)
        }
      }
    }
    walk(this.realRootDir, '')
    return out.sort()
  }

  viewFile(relPath: string, startLine = 1, endLine = 2000): ViewFileResult {
    const normalized = normalizeRelPath(relPath)
    if (normalized === '.') {
      throw new WorkspaceFileError(400, '请指定具体文件路径')
    }
    const abs = this.resolveSafePath(normalized, false)
    const stat = fs.statSync(abs)
    if (stat.isDirectory()) {
      throw new WorkspaceFileError(400, `目标是一个目录而非文件：${normalized}`)
    }
    const raw = fs.readFileSync(abs, 'utf-8')
    const allLines = raw.split('\n')
    const totalLines = allLines.length
    const start = Math.max(1, Math.floor(startLine))
    const end = Math.min(totalLines, Math.max(start, Math.floor(endLine)))
    const slice = allLines.slice(start - 1, end)
    const width = Math.max(4, String(end).length)
    const formatted = slice
      .map((line, index) => `${String(start + index).padStart(width, ' ')}\t${line}`)
      .join('\n')

    return {
      path: normalized,
      start_line: start,
      end_line: end,
      total_lines: totalLines,
      truncated: end < totalLines,
      size_bytes: stat.size,
      content: formatted,
    }
  }

  applyPatch(
    relPath: string,
    searchBlock: string,
    replaceBlock: string,
    createIfMissing = false,
  ): ApplyPatchResult {
    const normalized = normalizeRelPath(relPath)
    if (normalized === '.') {
      throw new WorkspaceFileError(400, '文件路径不能为空')
    }

    const abs = this.resolveSafePath(normalized, true)
    const exists = fs.existsSync(abs)

    if (!exists) {
      if (!createIfMissing) {
        throw new WorkspaceFileError(404, `文件不存在且 create_if_missing=false：${normalized}`)
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, replaceBlock, 'utf-8')
      const snap = this.commitSnapshot(`create ${normalized}`)
      const afterLines = replaceBlock === '' ? 0 : replaceBlock.split('\n').length
      return {
        path: normalized,
        created: true,
        diff: buildUnifiedDiff(normalized, '', replaceBlock),
        lines_before: 0,
        lines_after: afterLines,
        commit_sha: snap.sha,
        snapshot_skipped_reason: snap.skippedReason,
      }
    }

    const before = fs.readFileSync(abs, 'utf-8')
    let after: string
    if (searchBlock === '') {
      after = replaceBlock
    } else {
      const idx = before.indexOf(searchBlock)
      if (idx === -1) {
        throw new WorkspaceFileError(409, 'search_block 在目标文件中未找到，请重新加载文件后再保存')
      }
      if (before.indexOf(searchBlock, idx + 1) !== -1) {
        throw new WorkspaceFileError(409, 'search_block 在目标文件中匹配多处，请提供更精确上下文')
      }
      after = before.slice(0, idx) + replaceBlock + before.slice(idx + searchBlock.length)
    }

    fs.writeFileSync(abs, after, 'utf-8')
    const snap = this.commitSnapshot(`patch ${normalized}`)
    return {
      path: normalized,
      created: false,
      diff: buildUnifiedDiff(normalized, before, after),
      lines_before: before === '' ? 0 : before.split('\n').length,
      lines_after: after === '' ? 0 : after.split('\n').length,
      commit_sha: snap.sha,
      snapshot_skipped_reason: snap.skippedReason,
    }
  }

  findFiles(globPattern = '*', relDir = '.', maxResults = 400): FindResult {
    const baseDir = normalizeRelPath(relDir)
    const startAbs = this.resolveSafePath(baseDir, false)
    if (!fs.statSync(startAbs).isDirectory()) {
      throw new WorkspaceFileError(400, `目标不是目录：${baseDir}`)
    }

    const matcher = globToRegExp(globPattern)
    const dirSet = new Set<string>()
    const entries: FindEntry[] = []

    const walk = (absDir: string, relFromRoot: string) => {
      let children: fs.Dirent[]
      try {
        children = fs.readdirSync(absDir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of children) {
        if (IGNORED_DIRS.has(entry.name)) continue
        // 文件清单不展示隐藏文件/目录（.pf / .git / .env …）；也避免隐藏目录占满 maxResults
        if (entry.name.startsWith('.')) continue
        const abs = path.join(absDir, entry.name)
        const rel = relFromRoot ? `${relFromRoot}/${entry.name}` : entry.name
        if (entry.isSymbolicLink()) {
          try {
            const realTarget = fs.realpathSync(abs)
            if (
              realTarget !== this.realRootDir &&
              !realTarget.startsWith(`${this.realRootDir}${path.sep}`)
            ) {
              continue
            }
          } catch {
            continue
          }
        }
        if (entry.isDirectory()) {
          dirSet.add(rel)
          walk(abs, rel)
        } else if (entry.isFile()) {
          const relativeToBase =
            baseDir === '.'
              ? rel
              : rel.startsWith(`${baseDir}/`)
                ? rel.slice(baseDir.length + 1)
                : rel
          if (
            matcher.test(relativeToBase) ||
            matcher.test(entry.name) ||
            globPattern.trim() === '*'
          ) {
            let sizeBytes = 0
            try {
              sizeBytes = fs.statSync(abs).size
            } catch {
              sizeBytes = 0
            }
            entries.push({
              path: rel,
              size_bytes: sizeBytes,
              is_dir: false,
            })
          }
        }
      }
    }

    walk(startAbs, baseDir === '.' ? '' : baseDir)

    const dirEntries: FindEntry[] = Array.from(dirSet)
      .sort()
      .map((dirPath) => ({ path: dirPath, size_bytes: 0, is_dir: true }))

    entries.sort((a, b) => a.path.localeCompare(b.path))
    const combined = [...dirEntries, ...entries]
    const truncated = combined.length > maxResults
    return {
      pattern: globPattern,
      root: baseDir,
      entries: combined.slice(0, maxResults),
      truncated,
    }
  }

  grepFiles(pattern: string, relDir = '.', maxResults = 200): GrepResult {
    const baseDir = normalizeRelPath(relDir)
    this.resolveSafePath(baseDir, false)
    let regex: RegExp
    try {
      regex = new RegExp(pattern, 'i')
    } catch {
      const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      regex = new RegExp(escaped, 'i')
    }

    const matches: GrepMatch[] = []
    let truncated = false
    const allFiles = this.listRawFiles()

    for (const relPath of allFiles) {
      if (baseDir !== '.' && !relPath.startsWith(`${baseDir}/`) && relPath !== baseDir) {
        continue
      }
      const abs = path.join(this.realRootDir, relPath)
      let stat: fs.Stats
      try {
        stat = fs.statSync(abs)
      } catch {
        continue
      }
      if (stat.size > 2 * 1024 * 1024) continue

      let content: string
      try {
        const buf = fs.readFileSync(abs)
        if (buf.includes(0)) continue // skip binary files
        content = buf.toString('utf-8')
      } catch {
        continue
      }

      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        if (regex.test(lines[i])) {
          matches.push({
            path: relPath,
            line_number: i + 1,
            text: lines[i].slice(0, 300),
          })
          if (matches.length >= maxResults) {
            truncated = true
            break
          }
        }
      }
      if (truncated) break
    }

    return {
      pattern,
      root: baseDir,
      engine: 'disk-regex',
      matches,
      truncated,
    }
  }

  rollback(commitSha: string, removeUntracked = true): RollbackResult {
    if (!this.gitAvailable) {
      throw new WorkspaceFileError(500, '宿主机 Git 不可用，无法执行快照回滚')
    }
    const cleanSha = commitSha.trim()
    if (!/^[0-9a-fA-F]{4,40}$/.test(cleanSha)) {
      throw new WorkspaceFileError(400, `非法的 commit SHA：${commitSha}`)
    }
    let resolvedSha: string
    try {
      resolvedSha = this.runGit(['rev-parse', '--verify', `${cleanSha}^{commit}`])
    } catch {
      throw new WorkspaceFileError(404, `未找到目标快照 commit：${commitSha}`)
    }

    try {
      if (removeUntracked) {
        this.runGit(['reset', '--hard', resolvedSha])
        this.runGit(['clean', '-fd', '-e', '.logs', '-e', '.gitignore'])
      } else {
        this.runGit(['checkout', resolvedSha, '--', '.'])
      }
    } catch (err) {
      throw new WorkspaceFileError(500, `Git 回滚失败：${(err as Error).message}`)
    }

    const headSha = this.getHeadSha()
    return {
      commit_sha: resolvedSha,
      head_sha: headSha,
      removed_untracked: removeUntracked,
      output: `HEAD is now at ${resolvedSha.slice(0, 10)} (git workspace restored)`,
    }
  }

  // -------------------------------------------------------------------------
  // R4（§3.7）· 回滚与丢弃标记
  // -------------------------------------------------------------------------

  /** `rollback` 的语义别名（规格 §3.7 用 `restoreToSha`；行为与 `rollback(sha)` 一致） */
  restoreToSha(commitSha: string): RollbackResult {
    return this.rollback(commitSha, true)
  }

  /**
   * 给某个 commit 打 tag（`pf_discarded_<attempt_id>`）：
   * 回滚会丢掉提交，但被丢弃的尝试必须可追溯（R7 回放会用）。
   */
  tagCommit(tagName: string, sha?: string | null): string | null {
    if (!this.gitAvailable) return null
    const cleanTag = String(tagName ?? '').trim()
    if (!/^[A-Za-z0-9._-]{1,120}$/.test(cleanTag)) return null
    const target = (sha ?? this.getHeadSha() ?? '').trim()
    if (!/^[0-9a-fA-F]{4,40}$/.test(target)) return null
    try {
      this.runGit(['tag', '-f', cleanTag, target])
      return cleanTag
    } catch {
      return null
    }
  }
}
