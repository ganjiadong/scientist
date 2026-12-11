/**
 * R2 · `apply_patch`（§3.3，D03 的正面修法）
 *
 * 只支持 Codex 风格补丁的三种指令：
 *   *** Begin Patch / *** Update File: <path> (含 @@ 上下文锚) / *** Add File: <path> / *** Delete File: <path> / *** End Patch
 *
 * 语义要点：
 * - 每个 `@@` 块编译成 `(searchBlock, replaceBlock)`，**必须唯一匹配**；否则返回工具错误（含出现次数与前 3 处行号）。
 * - 全部改动先在内存里 dry-run，任一失败则**整份补丁拒绝**（不留半成品）。
 * - 落盘统一走 `DiskFileWorkspace.applyPatch`（保留 git 快照 + diff），并回报每文件 before_sha/after_sha 与 +n/-n。
 *
 * 本文件同时导出工作区文件读写/sha 小工具，供 `write_file` 复用（避免新增公共 util 文件）。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  RegisteredTool,
  ToolErrorKind,
  ToolHandlerOutcome,
  ToolSpec,
} from '../types'
import { truncateText } from '../truncate'

// ---------------------------------------------------------------------------
// 路径与文件小工具（write_file 复用）
// ---------------------------------------------------------------------------

export class AgentPathError extends Error {
  readonly status: number
  constructor(message: string, status = 403) {
    super(message)
    this.status = status
  }
}

/** 与 fileStore.normalizeRelPath 语义对齐的最小子集：拒绝绝对路径、`..`、空字节、`.git`/`.logs` */
export function normalizeAgentPath(rawPath: string): string {
  const cleaned = (rawPath ?? '').replace(/\\/g, '/').trim()
  if (!cleaned || cleaned === '.' || cleaned === './') return '.'
  if (cleaned.includes('\0')) throw new AgentPathError('非法路径：包含空字节', 400)
  if (cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned)) {
    throw new AgentPathError(`路径越界：不允许绝对路径 (${rawPath})`, 403)
  }
  const parts: string[] = []
  for (const segment of cleaned.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') throw new AgentPathError(`路径穿越被拦截：${rawPath}`, 403)
    if (segment === '.git' || segment === '.logs') {
      throw new AgentPathError(`受保护的内部目录禁止直接访问：${rawPath}`, 403)
    }
    parts.push(segment)
  }
  return parts.length > 0 ? parts.join('/') : '.'
}

export function resolveWorkspacePath(rootDir: string, relPath: string): string {
  const normalized = normalizeAgentPath(relPath)
  const realRoot = path.resolve(rootDir)
  const candidate = normalized === '.' ? realRoot : path.resolve(realRoot, normalized)
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    throw new AgentPathError(`路径越界：${relPath}`, 403)
  }
  return candidate
}

/** 读取工作区文件原始文本；不存在返回 null */
export function readWorkspaceText(rootDir: string, relPath: string): string | null {
  const abs = resolveWorkspacePath(rootDir, relPath)
  if (!fs.existsSync(abs)) return null
  const stat = fs.statSync(abs)
  if (stat.isDirectory()) throw new AgentPathError(`目标是目录而非文件：${relPath}`, 400)
  return fs.readFileSync(abs, 'utf8')
}

export function sha256Of(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 写目录白名单（如 ['paper/']）；undefined/空 表示不限 */
export function isPathAllowed(relPath: string, scope?: string[]): boolean {
  if (!scope || scope.length === 0) return true
  const normalized = normalizeAgentPath(relPath)
  return scope.some((prefix) => {
    const clean = prefix.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '')
    if (clean === '') return true
    return normalized === clean || normalized.startsWith(`${clean}/`)
  })
}

// ---------------------------------------------------------------------------
// 解析器
// ---------------------------------------------------------------------------

export interface PatchChunk {
  /** `@@ xxx` 后面的锚文本（只用于错误信息，不参与匹配） */
  anchor?: string
  old_lines: string[]
  new_lines: string[]
  added: number
  removed: number
}

export type PatchOperation =
  | { kind: 'add'; path: string; lines: string[] }
  | { kind: 'update'; path: string; chunks: PatchChunk[] }
  | { kind: 'delete'; path: string }

export interface ParseResult {
  ok: boolean
  ops: PatchOperation[]
  error?: string
}

const BEGIN_PATCH = /^\*\*\* Begin Patch\s*$/
const END_PATCH = /^\*\*\* End Patch\s*$/
const ADD_FILE = /^\*\*\* Add File:\s*(.+?)\s*$/
const UPDATE_FILE = /^\*\*\* Update File:\s*(.+?)\s*$/
const DELETE_FILE = /^\*\*\* Delete File:\s*(.+?)\s*$/

export function parsePatchText(patchText: string): ParseResult {
  const ops: PatchOperation[] = []
  const text = (patchText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!text.trim()) return { ok: false, ops, error: '补丁为空' }
  const lines = text.split('\n')

  let index = 0
  while (index < lines.length && lines[index].trim() === '') index += 1
  if (index >= lines.length || !BEGIN_PATCH.test(lines[index].trim())) {
    return { ok: false, ops, error: '补丁必须以 `*** Begin Patch` 开头' }
  }
  index += 1

  type Cursor =
    | { kind: 'add'; path: string; lines: string[] }
    | { kind: 'update'; path: string; chunks: PatchChunk[] }

  let current: Cursor | null = null
  let draftChunk: PatchChunk | null = null

  const flushChunk = () => {
    if (current && current.kind === 'update' && draftChunk) {
      // added / removed 已在解析时按 "+"/"-" 行累计（对齐 Codex 的 +n/-n）
      // 只保留真正会改变文件的块
      if (draftChunk.new_lines.length === 0 && draftChunk.old_lines.length === 0) {
        draftChunk = null
        return
      }
      current.chunks.push(draftChunk)
      draftChunk = null
    }
  }
  const flushCursor = () => {
    flushChunk()
    if (!current) return
    if (current.kind === 'add') {
      ops.push({ kind: 'add', path: current.path, lines: current.lines })
    } else {
      ops.push({ kind: 'update', path: current.path, chunks: current.chunks })
    }
    current = null
  }

  let ended = false
  for (; index < lines.length; index += 1) {
    const line = lines[index]
    if (END_PATCH.test(line.trim())) {
      ended = true
      index += 1
      break
    }

    const add = ADD_FILE.exec(line)
    if (add) {
      flushCursor()
      current = { kind: 'add', path: add[1], lines: [] }
      continue
    }
    const update = UPDATE_FILE.exec(line)
    if (update) {
      flushCursor()
      current = { kind: 'update', path: update[1], chunks: [] }
      continue
    }
    const del = DELETE_FILE.exec(line)
    if (del) {
      flushCursor()
      ops.push({ kind: 'delete', path: del[1] })
      continue
    }
    if (line.trim().startsWith('***')) {
      return {
        ok: false,
        ops,
        error: `不支持或无法识别的补丁指令：${line.trim().slice(0, 80)}（仅支持 Update File / Add File / Delete File / End Patch）`,
      }
    }
    if (line.startsWith('@@')) {
      if (!current || current.kind !== 'update') {
        return { ok: false, ops, error: '`@@` 块只能出现在 `*** Update File:` 之内' }
      }
      flushChunk()
      const anchor = line.slice(2).trim()
      draftChunk = { ...(anchor ? { anchor } : {}), old_lines: [], new_lines: [], added: 0, removed: 0 }
      continue
    }

    if (!current) {
      return { ok: false, ops, error: `补丁内容行出现在文件指令之前：${line.slice(0, 80)}` }
    }

    if (current.kind === 'add') {
      if (line.startsWith('+')) current.lines.push(line.slice(1))
      else if (line.trim() === '') current.lines.push('')
      else {
        return {
          ok: false,
          ops,
          error: `Add File 的内容行必须以 "+" 开头：${line.slice(0, 80)}`,
        }
      }
      continue
    }

    if (!draftChunk) {
      draftChunk = { old_lines: [], new_lines: [], added: 0, removed: 0 }
    }
    if (line.startsWith('+')) {
      draftChunk.new_lines.push(line.slice(1))
      draftChunk.added += 1
    } else if (line.startsWith('-')) {
      draftChunk.old_lines.push(line.slice(1))
      draftChunk.removed += 1
    } else if (line.startsWith(' ')) {
      draftChunk.old_lines.push(line.slice(1))
      draftChunk.new_lines.push(line.slice(1))
    } else if (line.trim() === '') {
      draftChunk.old_lines.push('')
      draftChunk.new_lines.push('')
    } else {
      return {
        ok: false,
        ops,
        error: `Update File 的上下文行必须以空格 / "+" / "-" 开头：${line.slice(0, 80)}`,
      }
    }
  }

  flushCursor()

  if (!ended) {
    if (!lines.slice(index).some((l) => l.trim() !== '')) {
      return { ok: false, ops, error: '补丁缺少 `*** End Patch` 结束标记' }
    }
    return { ok: false, ops, error: '补丁缺少 `*** End Patch` 结束标记' }
  }
  if (ops.length === 0) {
    return { ok: false, ops, error: '补丁里没有任何文件操作（Update File / Add File / Delete File）' }
  }
  return { ok: true, ops }
}

// ---------------------------------------------------------------------------
// 应用器
// ---------------------------------------------------------------------------

export interface FilePatchReport {
  path: string
  kind: 'add' | 'update' | 'delete'
  before_sha: string | null
  after_sha: string | null
  added: number
  removed: number
  created: boolean
  commit_sha?: string | null
  diff?: string
}

export interface ApplyPatchOutcome {
  ok: boolean
  reports: FilePatchReport[]
  error?: string
  hint?: string
  error_kind?: ToolErrorKind
}

interface PlannedWrite {
  kind: 'add' | 'update'
  path: string
  before: string | null
  after: string
  added: number
  removed: number
}

interface PlannedDelete {
  kind: 'delete'
  path: string
  before: string
}

type Planned = PlannedWrite | PlannedDelete

function lineNumbersOf(content: string, needle: string): { count: number; lines: number[] } {
  const lines: number[] = []
  let from = 0
  let count = 0
  for (;;) {
    const idx = content.indexOf(needle, from)
    if (idx === -1) break
    count += 1
    if (lines.length < 3) {
      const before = content.slice(0, idx)
      lines.push(before.split('\n').length)
    }
    from = idx + Math.max(1, needle.length)
  }
  return { count, lines }
}

function similarLineHints(content: string, searchFirstLine: string, max = 3): string[] {
  const needle = searchFirstLine.trim()
  if (!needle) return []
  const out: string[] = []
  const contentLines = content.split('\n')
  for (let i = 0; i < contentLines.length && out.length < max; i += 1) {
    if (contentLines[i].trim() === needle) out.push(`第 ${i + 1} 行：${contentLines[i].slice(0, 120)}`)
  }
  return out
}

/** 纯计算：把补丁 dry-run 成「文件 → 最终内容」，不做任何写盘 */
export function planPatch(
  rootDir: string,
  ops: PatchOperation[],
  writeScope?: string[],
): { ok: true; plans: Planned[] } | { ok: false; error: string; error_kind: ToolErrorKind } {
  const plans: Planned[] = []
  for (const op of ops) {
    let normalized: string
    try {
      normalized = normalizeAgentPath(op.path)
    } catch (err) {
      return { ok: false, error: (err as Error).message, error_kind: 'scope_denied' }
    }
    if (!isPathAllowed(normalized, writeScope)) {
      return {
        ok: false,
        error: `补丁目标 ${normalized} 不在本角色允许写入的目录内（${(writeScope ?? []).join(', ')}）`,
        error_kind: 'scope_denied',
      }
    }

    let before: string | null
    try {
      before = readWorkspaceText(rootDir, normalized)
    } catch (err) {
      return { ok: false, error: (err as Error).message, error_kind: 'handler_error' }
    }

    if (op.kind === 'delete') {
      if (before === null) {
        return { ok: false, error: `Delete File 目标不存在：${normalized}`, error_kind: 'not_found' }
      }
      plans.push({ kind: 'delete', path: normalized, before })
      continue
    }

    if (op.kind === 'add') {
      if (before !== null) {
        return {
          ok: false,
          error: `Add File 目标已存在：${normalized}（新建请换路径；修改已有文件请用 Update File）`,
          error_kind: 'conflict',
        }
      }
      const body = op.lines.join('\n')
      const after = body === '' || body.endsWith('\n') ? body : `${body}\n`
      plans.push({
        kind: 'add',
        path: normalized,
        before: null,
        after,
        added: op.lines.length,
        removed: 0,
      })
      continue
    }

    // update
    if (before === null) {
      return {
        ok: false,
        error: `Update File 目标不存在：${normalized}（新建文件请用 Add File）`,
        error_kind: 'not_found',
      }
    }
    if (op.chunks.length === 0) {
      return { ok: false, error: `Update File 没有任何 @@ 块：${normalized}`, error_kind: 'invalid_arguments' }
    }

    let content = before
    for (const [chunkIndex, chunk] of op.chunks.entries()) {
      const searchBlock = chunk.old_lines.join('\n')
      const replaceBlock = chunk.new_lines.join('\n')
      const where = chunk.anchor ? `@@ ${chunk.anchor}` : `第 ${chunkIndex + 1} 个 @@ 块`
      if (chunk.old_lines.length === 0) {
        return {
          ok: false,
          error:
            `${normalized} · ${where}：该块只有新增行、没有任何上下文行，无法定位。` +
            '请在补丁里保留目标行前后各 2-3 行上下文（行首一个空格）后重试。',
          error_kind: 'invalid_arguments',
        }
      }
      const { count, lines } = lineNumbersOf(content, searchBlock)
      if (count === 0) {
        const near = similarLineHints(content, chunk.old_lines[0])
        return {
          ok: false,
          error:
            `${normalized} · ${where}：上下文块在文件中找不到匹配（0 处）。` +
            (near.length > 0 ? `\n最接近的位置：\n${near.join('\n')}` : ''),
          error_kind: 'not_found',
        }
      }
      if (count > 1) {
        return {
          ok: false,
          error:
            `${normalized} · ${where}：上下文块在文件中匹配 ${count} 处（第 ${lines.join('、')} 行），无法确定改哪一处。` +
            '请补充更多上下文行（把块扩大 2-3 行）后重试。',
          error_kind: 'conflict',
        }
      }
      const idx = content.indexOf(searchBlock)
      content = content.slice(0, idx) + replaceBlock + content.slice(idx + searchBlock.length)
    }

    // +n/-n：按补丁里真实的 "+" / "-" 行累计（对齐 Codex）
    let added = 0
    let removed = 0
    for (const chunk of op.chunks) {
      added += chunk.added
      removed += chunk.removed
    }
    plans.push({
      kind: 'update',
      path: normalized,
      before,
      after: content,
      added,
      removed,
    })
  }
  return { ok: true, plans }
}

/** 行级 +/- 统计：掐掉公共前后缀，剩下中段就是变更行（对锚定补丁足够精确） */
export function countLineChanges(
  before: string,
  after: string,
): { added: number; removed: number } {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  let prefix = 0
  const maxPrefix = Math.min(a.length, b.length)
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  const maxSuffix = Math.min(a.length, b.length) - prefix
  while (suffix < maxSuffix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix += 1
  }
  return {
    added: Math.max(0, b.length - prefix - suffix),
    removed: Math.max(0, a.length - prefix - suffix),
  }
}

/** 执行补丁：先全量 dry-run，全部通过才落盘 */
export function applyPatchText(
  workspace: { rootDir: string; applyPatch: (...args: any[]) => any },
  patchText: string,
  writeScope?: string[],
): ApplyPatchOutcome {
  const parsed = parsePatchText(patchText)
  if (!parsed.ok) {
    return {
      ok: false,
      reports: [],
      error: parsed.error ?? '补丁解析失败',
      error_kind: 'invalid_arguments',
      hint: '补丁格式：`*** Begin Patch` … `*** Update File: <path>` + `@@` 块（行首空格=上下文、-=删除、+=新增）… `*** End Patch`。',
    }
  }
  const planned = planPatch(workspace.rootDir, parsed.ops, writeScope)
  if (!planned.ok) {
    return {
      ok: false,
      reports: [],
      error: planned.error,
      error_kind: planned.error_kind,
      hint:
        planned.error_kind === 'conflict'
          ? '先用 read_file 重新读取该文件的当前内容，再基于新内容重做补丁。'
          : planned.error_kind === 'not_found'
            ? '上下文行必须与文件现状逐行一致：先用 read_file 读目标区域，按实际内容重做补丁。'
            : planned.error_kind === 'scope_denied'
              ? '该角色只能修改被授权的目录。'
              : '补丁格式：`*** Begin Patch` / `*** Update File: <path>` + `@@` 块（空格=上下文，-=删除，+=新增）/ `*** End Patch`。',
    }
  }

  const reports: FilePatchReport[] = []
  try {
    for (const plan of planned.plans) {
      if (plan.kind === 'delete') {
        const abs = resolveWorkspacePath(workspace.rootDir, plan.path)
        fs.rmSync(abs)
        reports.push({
          path: plan.path,
          kind: 'delete',
          before_sha: sha256Of(plan.before),
          after_sha: null,
          added: 0,
          removed: plan.before === '' ? 0 : plan.before.split('\n').length,
          created: false,
          commit_sha: null,
          diff: '',
        })
        continue
      }
      const result = workspace.applyPatch(plan.path, '', plan.after, plan.kind === 'add')
      reports.push({
        path: plan.path,
        kind: plan.kind,
        before_sha: plan.before === null ? null : sha256Of(plan.before),
        after_sha: sha256Of(plan.after),
        added: plan.added,
        removed: plan.removed,
        created: plan.kind === 'add',
        commit_sha: (result?.commit_sha ?? null) as string | null,
        diff: typeof result?.diff === 'string' ? result.diff : '',
      })
    }
  } catch (err) {
    return {
      ok: false,
      reports,
      error: `补丁落盘失败：${(err as Error)?.message ?? String(err)}`,
      error_kind: 'handler_error',
      hint: '目标文件可能已被外部修改；请 read_file 重新确认后再重试。',
    }
  }

  return { ok: true, reports }
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

const spec: ToolSpec = {
  name: 'apply_patch',
  description:
    '用上下文锚定的补丁改文件（首选方式，避免整文件覆盖）。格式：\n' +
    '*** Begin Patch\n' +
    '*** Update File: workspace/train.py\n' +
    '@@ def build_optimizer(model, cfg):\n' +
    '-    return torch.optim.Adam(model.parameters(), lr=cfg.lr)\n' +
    '+    return torch.optim.AdamW(model.parameters(), lr=cfg.lr, weight_decay=cfg.wd)\n' +
    '*** Add File: workspace/configs/ablation_wd.yaml\n' +
    '+lr: 1e-4\n' +
    '+wd: 0.05\n' +
    '*** Delete File: workspace/old.py\n' +
    '*** End Patch\n' +
    '行首一个空格=上下文行，"-"=删除行，"+"=新增行。每个 @@ 块的上下文必须在文件里**唯一匹配**，' +
    '所以请先用 read_file 读取目标区域，并保留前后各 2-3 行上下文。整份补丁要么全成功、要么全拒绝。',
  parameters: {
    type: 'object',
    properties: {
      patch: { type: 'string', description: '完整的 Codex 风格补丁文本（含 Begin/End Patch）' },
    },
    required: ['patch'],
    additionalProperties: false,
  },
  parallelSafe: false,
}

export const applyPatchTool: RegisteredTool = {
  spec,
  handler: (args, ctx): ToolHandlerOutcome => {
    const patchText = typeof args.patch === 'string' ? args.patch : ''
    if (!patchText.trim()) {
      return {
        ok: false,
        content: 'apply_patch 需要参数 patch（完整的补丁文本）',
        error_kind: 'invalid_arguments',
        hint: '补丁必须以 `*** Begin Patch` 开头、以 `*** End Patch` 结尾。',
      }
    }
    const outcome = applyPatchText(ctx.workspace as never, patchText, ctx.write_scope)
    if (!outcome.ok) {
      return {
        ok: false,
        content: outcome.error ?? '补丁被拒绝',
        error_kind: outcome.error_kind ?? 'handler_error',
        ...(outcome.hint ? { hint: outcome.hint } : {}),
      }
    }

    const lines: string[] = [`# apply_patch ok · ${outcome.reports.length} 个文件`]
    for (const report of outcome.reports) {
      const sign = report.kind === 'add' ? '+' : report.kind === 'delete' ? '-' : '~'
      lines.push(
        `${sign} ${report.path} · +${report.added}/-${report.removed} · before=${short(report.before_sha)} after=${short(report.after_sha)}` +
          (report.commit_sha ? ` · commit=${report.commit_sha.slice(0, 10)}` : ''),
      )
      if (report.diff) {
        const diffShown = truncateText(report.diff, { maxBytes: 4 * 1024 })
        lines.push('```diff', diffShown.content, '```')
      }
    }
    return {
      ok: true,
      content: lines.join('\n'),
      data: {
        files: outcome.reports.map((r) => ({
          path: r.path,
          kind: r.kind,
          before_sha: r.before_sha,
          after_sha: r.after_sha,
          added: r.added,
          removed: r.removed,
        })),
      },
    }
  },
}

function short(sha: string | null): string {
  if (!sha) return 'null'
  return sha.slice(0, 12)
}

export default applyPatchTool
