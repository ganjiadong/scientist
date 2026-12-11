/**
 * R2 · `grep`（§3.2）：正则搜索，复用 `DiskFileWorkspace.grepFiles`。
 * head_limit 默认 100 / 上限 500；`include` 用 glob 过滤文件。
 */
import type { RegisteredTool, ToolHandlerOutcome, ToolSpec } from '../types'

export const GREP_DEFAULT_LIMIT = 100
export const GREP_MAX_LIMIT = 500

export type GrepOutputMode = 'content' | 'files_with_matches' | 'count'

const spec: ToolSpec = {
  name: 'grep',
  description:
    '在工作区文件内容里做正则搜索（忽略大小写，跳过二进制与大文件）。' +
    'output_mode: content（默认，path:line: text）/ files_with_matches / count。include 用 glob 限定文件类型，例如 **/*.py。' +
    `head_limit 默认 ${GREP_DEFAULT_LIMIT}，上限 ${GREP_MAX_LIMIT}。`,
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: '正则表达式（Rust/JS 风格）' },
      include: { type: 'string', description: 'glob 过滤，例如 **/*.py' },
      dir: { type: 'string', description: '起始目录（工作区相对），默认 .' },
      head_limit: { type: 'integer', description: `最多返回多少条匹配，默认 ${GREP_DEFAULT_LIMIT}` },
      output_mode: {
        type: 'string',
        enum: ['content', 'files_with_matches', 'count'],
        description: '输出形态，默认 content',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
  parallelSafe: true,
}

function readString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function readInt(args: Record<string, unknown>, key: string): number | null {
  const value = args[key]
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return Math.floor(n)
  }
  return null
}

/** 与 fileStore 的 globToRegExp 对齐的最小实现（** 跨目录，* 不跨目录） */
export function matchGlob(pattern: string, relPath: string): boolean {
  const trimmed = (pattern ?? '').trim()
  if (!trimmed || trimmed === '*') return true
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
  const regex = new RegExp(re, 'i')
  return regex.test(relPath) || regex.test(relPath.split('/').pop() ?? '')
}

export const grepTool: RegisteredTool = {
  spec,
  handler: (args, ctx): ToolHandlerOutcome => {
    const pattern = readString(args, 'pattern')
    if (!pattern) {
      return {
        ok: false,
        content: 'grep 需要参数 pattern（非空正则字符串）',
        error_kind: 'invalid_arguments',
        hint: 'pattern 是正则；要搜索字面量请转义特殊字符。',
      }
    }
    const include = readString(args, 'include')
    const dir = readString(args, 'dir') ?? '.'
    const headLimit = Math.min(
      GREP_MAX_LIMIT,
      Math.max(1, readInt(args, 'head_limit') ?? GREP_DEFAULT_LIMIT),
    )
    const modeRaw = readString(args, 'output_mode') ?? 'content'
    const mode: GrepOutputMode =
      modeRaw === 'files_with_matches' || modeRaw === 'count' ? modeRaw : 'content'

    let result
    try {
      // 多取一些再按 include 过滤，避免过滤后为空
      result = ctx.workspace.grepFiles(pattern, dir, include ? Math.min(GREP_MAX_LIMIT, headLimit * 4) : headLimit)
    } catch (err) {
      const message = (err as Error)?.message ?? String(err)
      const status = (err as { status?: number })?.status
      if (status === 404) {
        return {
          ok: false,
          content: `目录不存在：${dir}`,
          error_kind: 'not_found',
          hint: 'dir 必须是工作区内已存在的目录；先用 list_files 确认。',
        }
      }
      if (status === 403) {
        return { ok: false, content: `路径被拒绝：${message}`, error_kind: 'scope_denied' }
      }
      return { ok: false, content: `grep 失败：${message}`, error_kind: 'handler_error' }
    }

    const filtered = include
      ? result.matches.filter((m) => matchGlob(include, m.path))
      : result.matches
    const capped = filtered.slice(0, headLimit)
    const truncated = result.truncated || filtered.length > capped.length

    if (capped.length === 0) {
      return {
        ok: true,
        content: `# grep ${pattern}${include ? ` include=${include}` : ''} dir=${dir} · 0 条匹配${
          truncated ? '（已截断）' : ''
        }`,
        data: { pattern, include, dir, count: 0, truncated },
      }
    }

    const lines: string[] = []
    if (mode === 'content') {
      for (const m of capped) lines.push(`${m.path}:${m.line_number}: ${m.text}`)
    } else if (mode === 'files_with_matches') {
      const files = Array.from(new Set(capped.map((m) => m.path)))
      for (const file of files) lines.push(file)
    } else {
      const counts = new Map<string, number>()
      for (const m of capped) counts.set(m.path, (counts.get(m.path) ?? 0) + 1)
      for (const [file, count] of counts) lines.push(`${file}: ${count}`)
    }

    const header = `# grep ${pattern}${include ? ` include=${include}` : ''} dir=${dir} · ${capped.length} 条${
      truncated ? '（已截断，请收窄 pattern/include 或提高 head_limit）' : ''
    }`
    return {
      ok: true,
      content: [header, ...lines].join('\n'),
      data: { pattern, include, dir, count: capped.length, truncated },
    }
  },
}

export default grepTool
