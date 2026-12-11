/**
 * R2 · `read_file`（§3.2）：读文本文件，**带行号**返回。
 * 默认 250 行 / 上限 2000 行 / 64KB，返回 total_lines、truncated、next_offset。
 */
import type { ToolHandlerOutcome, ToolSpec } from '../types'
import type { RegisteredTool } from '../types'
import { readWorkspaceText, sha256Of } from './applyPatch'

export const READ_FILE_DEFAULT_LINES = 250
export const READ_FILE_MAX_LINES = 2000
export const READ_FILE_MAX_BYTES = 64 * 1024

const spec: ToolSpec = {
  name: 'read_file',
  description:
    '读取工作区内一个文本文件，返回带行号的内容。offset 为起始行号（1-based，默认 1），limit 为行数（默认 250，上限 2000）。' +
    '返回头部会给出 total_lines / truncated / next_offset；文件很长时请按 next_offset 分段读取。修改文件前必须先读它。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '工作区相对路径，例如 workspace/train.py' },
      offset: { type: 'integer', description: '起始行号，1-based，默认 1' },
      limit: { type: 'integer', description: `读取行数，默认 ${READ_FILE_DEFAULT_LINES}，上限 ${READ_FILE_MAX_LINES}` },
    },
    required: ['path'],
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

function failure(
  content: string,
  errorKind: ToolHandlerOutcome['error_kind'],
  hint?: string,
): ToolHandlerOutcome {
  return { ok: false, content, error_kind: errorKind, ...(hint ? { hint } : {}) }
}

export const readFileTool: RegisteredTool = {
  spec,
  handler: (args, ctx): ToolHandlerOutcome => {
    const relPath = readString(args, 'path')
    if (!relPath) return failure('read_file 需要参数 path（非空字符串）', 'invalid_arguments')

    const offsetRaw = readInt(args, 'offset') ?? 1
    const limitRaw = readInt(args, 'limit') ?? READ_FILE_DEFAULT_LINES
    const offset = Math.max(1, offsetRaw)
    const limit = Math.min(READ_FILE_MAX_LINES, Math.max(1, limitRaw))

    let view
    try {
      view = ctx.workspace.viewFile(relPath, offset, offset + limit - 1)
    } catch (err) {
      const message = (err as Error)?.message ?? String(err)
      const status = (err as { status?: number })?.status
      if (status === 404) {
        return failure(
          `文件不存在：${relPath}`,
          'not_found',
          '先用 list_files（pattern 如 **/*.py）确认实际路径，再用 read_file 读取。',
        )
      }
      if (status === 403) return failure(`路径被拒绝：${message}`, 'scope_denied')
      if (status === 400) return failure(message, 'invalid_arguments')
      return failure(`read_file 失败：${message}`, 'handler_error')
    }

    if (view.size_bytes === 0) {
      return {
        ok: true,
        content: `# ${view.path} · 空文件（0 字节，total_lines=0）`,
        data: { path: view.path, total_lines: 0, truncated: false, next_offset: null },
      }
    }

    // 行数上限已由 viewFile 施加；这里再施加 64KB 字节上限
    const allLines = view.content.split('\n')
    const kept: string[] = []
    let usedBytes = 0
    for (const line of allLines) {
      const cost = Buffer.byteLength(line, 'utf8') + 1
      if (kept.length > 0 && usedBytes + cost > READ_FILE_MAX_BYTES) break
      kept.push(line)
      usedBytes += cost
      if (usedBytes > READ_FILE_MAX_BYTES) break
    }

    const keptCount = kept.length
    const endLine = Math.min(view.end_line, view.start_line + keptCount - 1)
    const byteTruncated = keptCount < allLines.length
    const truncated = byteTruncated || view.truncated || endLine < view.total_lines
    const nextOffset = truncated ? endLine + 1 : null

    // 给 write_file 的 expected_sha256 用：整文件内容的 sha256
    let fileSha: string | null = null
    try {
      const raw = readWorkspaceText(ctx.workspace.rootDir, view.path)
      if (raw !== null) fileSha = sha256Of(raw)
    } catch {
      fileSha = null
    }

    const header =
      `# ${view.path} · lines ${view.start_line}-${endLine} / ${view.total_lines} · ` +
      `${view.size_bytes} bytes · truncated=${truncated}` +
      (nextOffset ? ` · next_offset=${nextOffset}` : '') +
      (fileSha ? ` · sha256=${fileSha}` : '')

    const content = [header, kept.join('\n')].join('\n')
    return {
      ok: true,
      content,
      data: {
        path: view.path,
        start_line: view.start_line,
        end_line: endLine,
        total_lines: view.total_lines,
        truncated,
        next_offset: nextOffset,
        size_bytes: view.size_bytes,
        sha256: fileSha,
      },
    }
  },
}

export default readFileTool
