/**
 * R2 · `list_files`（§3.2）：glob 列文件，复用 `DiskFileWorkspace.findFiles`。
 * 200 条上限（按 max_results 收紧，不可放大）。
 */
import type { RegisteredTool, ToolHandlerOutcome, ToolSpec } from '../types'

export const LIST_FILES_DEFAULT_LIMIT = 200
export const LIST_FILES_MAX_LIMIT = 200

const spec: ToolSpec = {
  name: 'list_files',
  description:
    '按 glob 列出工作区内的文件与目录（不读内容）。pattern 支持 * 与 **，例如 **/*.py、configs/*.yaml；dir 限定起始目录。' +
    `最多返回 ${LIST_FILES_MAX_LIMIT} 条。不确定文件在哪时先用这个。`,
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'glob 模式，默认 *' },
      dir: { type: 'string', description: '起始目录（工作区相对），默认 .' },
      max_results: { type: 'integer', description: `返回条数，默认 ${LIST_FILES_DEFAULT_LIMIT}，上限 ${LIST_FILES_MAX_LIMIT}` },
    },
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

function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

export const listFilesTool: RegisteredTool = {
  spec,
  handler: (args, ctx): ToolHandlerOutcome => {
    const pattern = readString(args, 'pattern') ?? '*'
    const dir = readString(args, 'dir') ?? '.'
    const maxResults = Math.min(
      LIST_FILES_MAX_LIMIT,
      Math.max(1, readInt(args, 'max_results') ?? LIST_FILES_DEFAULT_LIMIT),
    )

    let result
    try {
      result = ctx.workspace.findFiles(pattern, dir, maxResults)
    } catch (err) {
      const message = (err as Error)?.message ?? String(err)
      const status = (err as { status?: number })?.status
      if (status === 404) {
        return {
          ok: false,
          content: `目录不存在：${dir}`,
          error_kind: 'not_found',
          hint: 'dir 必须是工作区内已存在的目录；先用 list_files dir=. 看顶层结构。',
        }
      }
      if (status === 403) {
        return { ok: false, content: `路径被拒绝：${message}`, error_kind: 'scope_denied' }
      }
      return { ok: false, content: `list_files 失败：${message}`, error_kind: 'handler_error' }
    }

    const lines = result.entries.map((entry) =>
      entry.is_dir ? `${entry.path}/` : `${entry.path}  (${humanBytes(entry.size_bytes)})`,
    )
    const header = `# pattern=${result.pattern} dir=${result.root} · ${result.entries.length} 条${
      result.truncated ? '（已截断，请收窄 pattern 或 dir）' : ''
    }`
    return {
      ok: true,
      content: [header, ...lines].join('\n'),
      data: {
        pattern: result.pattern,
        dir: result.root,
        count: result.entries.length,
        truncated: result.truncated,
        entries: result.entries.slice(0, 50).map((e) => e.path),
      },
    }
  },
}

export default listFilesTool
