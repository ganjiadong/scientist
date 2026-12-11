/**
 * R2 · `write_file`（§3.3 B 方案：受限兜底）
 *
 * 只用于新建文件，或显式要求全量重写。守卫：
 * - `mode='create'` 且文件已存在 → 拒绝（防止静默覆盖）
 * - `mode='overwrite'` 且文件已存在 → 必须带 `expected_sha256` 且匹配（先 read_file 拿 sha256）
 * - 单文件上限 256KB
 */
import type { RegisteredTool, ToolHandlerOutcome, ToolSpec } from '../types'
import {
  isPathAllowed,
  normalizeAgentPath,
  readWorkspaceText,
  sha256Of,
} from './applyPatch'

export const WRITE_FILE_MAX_BYTES = 256 * 1024

const spec: ToolSpec = {
  name: 'write_file',
  description:
    '整文件写入（兜底手段：改已有文件请优先用 apply_patch）。' +
    'mode=create 只在文件不存在时新建，已存在会被拒绝；' +
    'mode=overwrite 覆盖已有文件时**必须**带 expected_sha256（read_file 返回的头里带 sha256=...，用它）。' +
    '单文件上限 256KB，超过请拆分为多次 apply_patch。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '工作区相对路径' },
      content: { type: 'string', description: '完整文件内容' },
      mode: {
        type: 'string',
        enum: ['create', 'overwrite'],
        description: 'create=仅新建；overwrite=覆盖（需 expected_sha256）',
      },
      expected_sha256: {
        type: 'string',
        description: 'mode=overwrite 且文件已存在时必填：该文件当前内容的 sha256',
      },
    },
    required: ['path', 'content', 'mode'],
    additionalProperties: false,
  },
  parallelSafe: false,
}

function fail(
  content: string,
  error_kind: ToolHandlerOutcome['error_kind'],
  hint?: string,
): ToolHandlerOutcome {
  return { ok: false, content, error_kind, ...(hint ? { hint } : {}) }
}

export const writeFileTool: RegisteredTool = {
  spec,
  handler: (args, ctx): ToolHandlerOutcome => {
    const relPathRaw = typeof args.path === 'string' ? args.path : ''
    if (!relPathRaw.trim()) return fail('write_file 需要参数 path（非空字符串）', 'invalid_arguments')
    if (typeof args.content !== 'string') {
      return fail('write_file 需要参数 content（字符串）', 'invalid_arguments')
    }
    const mode = args.mode === 'overwrite' ? 'overwrite' : args.mode === 'create' ? 'create' : null
    if (!mode) {
      return fail('write_file 的 mode 只能是 create 或 overwrite', 'invalid_arguments')
    }
    const content = args.content
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > WRITE_FILE_MAX_BYTES) {
      return fail(
        `单文件 ${bytes} 字节，超过上限 ${WRITE_FILE_MAX_BYTES} 字节：请拆分为多次 apply_patch`,
        'too_large',
        '大文件请用 apply_patch 只改需要改的行，或分批写入。',
      )
    }

    let normalized: string
    try {
      normalized = normalizeAgentPath(relPathRaw)
    } catch (err) {
      return fail((err as Error).message, 'scope_denied')
    }
    if (normalized === '.') return fail('write_file 需要具体文件路径', 'invalid_arguments')
    if (!isPathAllowed(normalized, ctx.write_scope)) {
      return fail(
        `路径 ${normalized} 不在本角色允许写入的目录内（${(ctx.write_scope ?? []).join(', ')}）`,
        'scope_denied',
      )
    }

    let before: string | null
    try {
      before = readWorkspaceText(ctx.workspace.rootDir, normalized)
    } catch (err) {
      return fail((err as Error).message, 'handler_error')
    }

    if (mode === 'create' && before !== null) {
      return fail(
        `mode=create 但文件已存在：${normalized}（要改它请用 apply_patch；要整文件重写请用 mode=overwrite + expected_sha256）`,
        'conflict',
        '先用 read_file 读取现有内容，再用 apply_patch 做定点修改。',
      )
    }

    if (mode === 'overwrite' && before !== null) {
      const expectedRaw = typeof args.expected_sha256 === 'string' ? args.expected_sha256.trim().toLowerCase() : ''
      if (!expectedRaw) {
        return fail(
          `mode=overwrite 覆盖已有文件必须提供 expected_sha256：${normalized}（当前 sha256=${sha256Of(before)}）`,
          'conflict',
          '先 read_file 读出当前内容与 sha256，再带 expected_sha256 重试。',
        )
      }
      const actual = sha256Of(before)
      if (expectedRaw !== actual) {
        return fail(
          `expected_sha256 不匹配：文件已变化（当前 sha256=${actual}，请求里的=${expectedRaw}）：${normalized}`,
          'conflict',
          '文件已变化，请重新读取',
        )
      }
    }

    let result
    try {
      result = ctx.workspace.applyPatch(normalized, '', content, before === null)
    } catch (err) {
      return fail(`写入失败：${(err as Error)?.message ?? String(err)}`, 'handler_error')
    }

    const afterSha = sha256Of(content)
    const lines = [
      `# write_file ok · ${normalized} · mode=${mode} · ${bytes} bytes · lines=${content === '' ? 0 : content.split('\n').length}`,
      `sha256=${afterSha}${before === null ? ' · created' : ''}`,
    ]
    if (result?.commit_sha) lines.push(`commit=${String(result.commit_sha).slice(0, 10)}`)
    return {
      ok: true,
      content: lines.join('\n'),
      data: {
        path: normalized,
        mode,
        bytes,
        sha256: afterSha,
        before_sha: before === null ? null : sha256Of(before),
        created: before === null,
      },
    }
  },
}

export default writeFileTool
