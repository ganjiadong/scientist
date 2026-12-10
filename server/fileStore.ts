import crypto from 'node:crypto'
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

interface Snapshot {
  sha: string
  files: Map<string, string>
  createdAt: string
}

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

export interface SerializedWorkspace {
  rootLabel: string
  files: Record<string, string>
  snapshots: Array<{ sha: string; files: Record<string, string>; createdAt: string }>
  headSha: string | null
}

export class VirtualFileWorkspace {
  readonly rootLabel: string
  private files = new Map<string, string>()
  private snapshots = new Map<string, Snapshot>()
  private headSha: string | null = null

  constructor(rootLabel: string, initialFiles: Record<string, string> = {}, skipInitSnapshot = false) {
    this.rootLabel = rootLabel
    for (const [key, content] of Object.entries(initialFiles)) {
      const normalized = normalizeRelPath(key)
      if (normalized !== '.') {
        this.files.set(normalized, content)
      }
    }
    if (!skipInitSnapshot) {
      this.commitSnapshot('init')
    }
  }

  static fromSerialized(data: SerializedWorkspace): VirtualFileWorkspace {
    const ws = new VirtualFileWorkspace(data.rootLabel, data.files ?? {}, true)
    ws.snapshots.clear()
    for (const snap of data.snapshots ?? []) {
      ws.snapshots.set(snap.sha, {
        sha: snap.sha,
        files: new Map(Object.entries(snap.files ?? {})),
        createdAt: snap.createdAt,
      })
    }
    ws.headSha = data.headSha ?? null
    if (ws.snapshots.size === 0) {
      ws.commitSnapshot('restored')
    }
    return ws
  }

  serialize(): SerializedWorkspace {
    const snaps = Array.from(this.snapshots.values())
      .slice(-25)
      .map((s) => ({
        sha: s.sha,
        files: Object.fromEntries(s.files.entries()),
        createdAt: s.createdAt,
      }))
    return {
      rootLabel: this.rootLabel,
      files: Object.fromEntries(this.files.entries()),
      snapshots: snaps,
      headSha: this.headSha,
    }
  }

  private commitSnapshot(seed: string): string {
    const hash = crypto
      .createHash('sha1')
      .update(`${seed}:${Date.now()}:${Math.random()}`)
      .digest('hex')
    const clone = new Map<string, string>(this.files)
    this.snapshots.set(hash, { sha: hash, files: clone, createdAt: new Date().toISOString() })
    if (this.snapshots.size > 40) {
      const oldest = this.snapshots.keys().next().value
      if (oldest) this.snapshots.delete(oldest)
    }
    this.headSha = hash
    return hash
  }

  listRawFiles(): string[] {
    return Array.from(this.files.keys()).sort()
  }

  viewFile(relPath: string, startLine = 1, endLine = 2000): ViewFileResult {
    const normalized = normalizeRelPath(relPath)
    if (normalized === '.' || !this.files.has(normalized)) {
      throw new WorkspaceFileError(404, `文件不存在：${relPath}`)
    }
    const raw = this.files.get(normalized) ?? ''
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
      size_bytes: Buffer.byteLength(raw, 'utf-8'),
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

    const exists = this.files.has(normalized)
    if (!exists) {
      if (!createIfMissing) {
        throw new WorkspaceFileError(404, `文件不存在且 create_if_missing=false：${normalized}`)
      }
      this.files.set(normalized, replaceBlock)
      const sha = this.commitSnapshot(`create:${normalized}`)
      const afterLines = replaceBlock === '' ? 0 : replaceBlock.split('\n').length
      return {
        path: normalized,
        created: true,
        diff: buildUnifiedDiff(normalized, '', replaceBlock),
        lines_before: 0,
        lines_after: afterLines,
        commit_sha: sha,
        snapshot_skipped_reason: null,
      }
    }

    const before = this.files.get(normalized) ?? ''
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

    this.files.set(normalized, after)
    const sha = this.commitSnapshot(`patch:${normalized}`)
    return {
      path: normalized,
      created: false,
      diff: buildUnifiedDiff(normalized, before, after),
      lines_before: before === '' ? 0 : before.split('\n').length,
      lines_after: after === '' ? 0 : after.split('\n').length,
      commit_sha: sha,
      snapshot_skipped_reason: null,
    }
  }

  findFiles(globPattern = '*', relDir = '.', maxResults = 400): FindResult {
    const baseDir = normalizeRelPath(relDir)
    const matcher = globToRegExp(globPattern)
    const dirSet = new Set<string>()
    const entries: FindEntry[] = []

    for (const [filePath, content] of this.files.entries()) {
      if (baseDir !== '.' && !filePath.startsWith(`${baseDir}/`)) {
        continue
      }
      const relative = baseDir === '.' ? filePath : filePath.slice(baseDir.length + 1)
      const segments = relative.split('/')
      let acc = baseDir === '.' ? '' : baseDir
      for (let i = 0; i < segments.length - 1; i += 1) {
        acc = acc ? `${acc}/${segments[i]}` : segments[i]
        dirSet.add(acc)
      }
      const baseName = segments[segments.length - 1]
      if (matcher.test(relative) || matcher.test(baseName) || globPattern.trim() === '*') {
        entries.push({
          path: filePath,
          size_bytes: Buffer.byteLength(content, 'utf-8'),
          is_dir: false,
        })
      }
    }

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
    let regex: RegExp
    try {
      regex = new RegExp(pattern, 'i')
    } catch {
      const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      regex = new RegExp(escaped, 'i')
    }

    const matches: GrepMatch[] = []
    let truncated = false
    const sorted = Array.from(this.files.entries()).sort(([a], [b]) => a.localeCompare(b))
    for (const [filePath, content] of sorted) {
      if (baseDir !== '.' && !filePath.startsWith(`${baseDir}/`)) continue
      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        if (regex.test(lines[i])) {
          matches.push({
            path: filePath,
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
      engine: 'node-regex',
      matches,
      truncated,
    }
  }

  rollback(commitSha: string, removeUntracked = true): RollbackResult {
    const target =
      this.snapshots.get(commitSha) ??
      Array.from(this.snapshots.values()).find((snap) => snap.sha.startsWith(commitSha))
    if (!target) {
      throw new WorkspaceFileError(404, `未找到目标快照 commit：${commitSha}`)
    }
    if (removeUntracked) {
      this.files = new Map(target.files)
    } else {
      for (const [k, v] of target.files.entries()) {
        this.files.set(k, v)
      }
    }
    this.headSha = target.sha
    return {
      commit_sha: target.sha,
      head_sha: this.headSha,
      removed_untracked: removeUntracked,
      output: `HEAD is now at ${target.sha.slice(0, 10)} (virtual workspace snapshot restored)`,
    }
  }
}
