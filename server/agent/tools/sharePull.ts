/**
 * R6b · `share_pull`（规格 §3.5）：把只读共享目录 `/share` 里的东西拉到任务工作区。
 *
 * 真正的复制由宿主执行（`store.pullFromShareForProject`），并写时间线
 * `file_pulled_from_share`。容器内 `/share` 是 `:ro`，模型既不能也不应该直接往共享目录写；
 * 需要写回时由宿主侧 `share_push` 通道处理。
 */
import type { RegisteredTool, ToolSpec } from '../types'

export const SHARE_PULL_NAME = 'share_pull'

const spec: ToolSpec = {
  name: SHARE_PULL_NAME,
  description:
    '把只读共享目录 /share 中的文件或目录复制到任务工作区（预下载的模型权重、数据集等）。' +
    'remote_path 是相对 /share 的路径，local_path 是相对 /workspace 的路径；不接受绝对路径与 `..`。' +
    '复制大目录可能要几十秒，之后用 list_files/read_file 检查结果。',
  parameters: {
    type: 'object',
    properties: {
      remote_path: {
        type: 'string',
        description: '共享目录内相对路径，如 models/llama-3-8b 或 huggingface/hub',
      },
      local_path: {
        type: 'string',
        description: '任务工作区相对路径，如 .cache/models/llama-3-8b',
      },
    },
    required: ['remote_path', 'local_path'],
    additionalProperties: false,
  },
  parallelSafe: false,
}

function readPath(args: Record<string, unknown>, key: string): string | null {
  const value = args[key]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}GB`
}

export const sharePullTool: RegisteredTool = {
  spec,
  handler: async (args, ctx) => {
    const remotePath = readPath(args, 'remote_path')
    const localPath = readPath(args, 'local_path')
    if (!remotePath || !localPath) {
      return {
        ok: false,
        content: 'share_pull 需要 remote_path 与 local_path（都是相对路径）',
        error_kind: 'invalid_arguments',
        hint: '例如 {"remote_path":"models/llama-3-8b","local_path":".cache/models/llama-3-8b"}',
      }
    }
    if (!ctx.share) {
      return {
        ok: false,
        content: '当前运行环境没有启用 /share 拉取通道（宿主未注入 share 能力）',
        error_kind: 'handler_error',
        hint: '共享缓存只在绑定了项目容器的 run 里可用；也可以在容器内读 /share（只读）。',
      }
    }
    try {
      const result = await ctx.share.pull({ remote_path: remotePath, local_path: localPath })
      return {
        ok: true,
        content: `已从 /share/${result.remote_path ?? remotePath} 复制到 /workspace/${result.local_path ?? localPath}：${result.files} 个文件，${humanBytes(result.bytes)}`,
        data: {
          remote_path: result.remote_path,
          local_path: result.local_path,
          files: result.files,
          bytes: result.bytes,
        },
      }
    } catch (err) {
      const message = (err as Error)?.message ?? String(err)
      const status = (err as { status?: number })?.status
      if (status === 400) {
        return {
          ok: false,
          content: `share_pull 路径被拒绝：${message}`,
          error_kind: 'scope_denied',
          hint: 'remote_path / local_path 必须是相对路径，且不能包含 `..` 或绝对路径。',
        }
      }
      return {
        ok: false,
        content: `share_pull 失败：${message}`,
        error_kind: 'not_found',
        hint: '先确认共享目录里确实有这个路径（容器内 ls /share 是只读的，可以直接看）。',
      }
    }
  },
}

export default sharePullTool
