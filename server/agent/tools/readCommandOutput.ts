/**
 * R2 · `read_command_output`（§3.2 / §3.6）：增量读取后台任务的输出。
 *
 * 复用 `store.readTaskLogs(taskId, offset, limit)`：`offset` 为字节偏移（默认 0），
 * 返回 `data` + `next_offset` + `eof`，内容经 12KB 头尾截断（超限 spill 到 `.pf/artifacts`）。
 */
import type {
  AgentExecLogChunk,
  RegisteredTool,
  ToolHandlerOutcome,
  ToolSpec,
} from '../types'
import { execFailure, missingExecOutcome, truncateStreamWithSpill } from './execCommand'

export const READ_COMMAND_OUTPUT_NAME = 'read_command_output'
/** 单次读取上限 1MB（再经 12KB 回灌截断） */
export const READ_OUTPUT_MAX_BYTES = 1024 * 1024
/** 默认读取量 64KB */
export const READ_OUTPUT_DEFAULT_BYTES = 64 * 1024

const spec: ToolSpec = {
  name: READ_COMMAND_OUTPUT_NAME,
  description:
    '增量读取由 exec_command 启动的后台任务的输出（按字节 offset，默认 0）。' +
    '返回 status / exit_code / data / next_offset / eof；下一次用 next_offset 继续读，看到 eof=true 说明任务已结束且日志读完。' +
    '单次回灌最多 12KB（头尾），完整内容会落盘到 .pf/artifacts 供 read_file / grep 查看。',
  parameters: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'exec_command 返回的 task_id' },
      offset: { type: 'integer', description: '起始字节偏移，默认 0；通常填上一次返回的 next_offset' },
      limit: {
        type: 'integer',
        description: `本次最多读取的字节数，默认 ${READ_OUTPUT_DEFAULT_BYTES}，上限 ${READ_OUTPUT_MAX_BYTES}`,
      },
    },
    required: ['task_id'],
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

export const readCommandOutputTool: RegisteredTool = {
  spec,
  handler: async (args, ctx): Promise<ToolHandlerOutcome> => {
    const exec = ctx.exec
    if (!exec) return missingExecOutcome(READ_COMMAND_OUTPUT_NAME)

    const taskId = readString(args, 'task_id')
    if (!taskId) {
      return {
        ok: false,
        content: 'read_command_output 需要参数 task_id（非空字符串）',
        error_kind: 'invalid_arguments',
        hint: 'task_id 来自 exec_command 返回的 running 结果。',
      }
    }
    const offset = Math.max(0, readInt(args, 'offset') ?? 0)
    const limit = Math.min(
      READ_OUTPUT_MAX_BYTES,
      Math.max(1, readInt(args, 'limit') ?? READ_OUTPUT_DEFAULT_BYTES),
    )

    let chunk: AgentExecLogChunk
    try {
      chunk = await exec.readOutput({ task_id: taskId, offset, limit })
    } catch (err) {
      return execFailure(READ_COMMAND_OUTPUT_NAME, err)
    }

    const body = truncateStreamWithSpill(chunk.data, {
      rootDir: ctx.workspace.rootDir,
      callId: `${ctx.call.id}_read`,
      stream: 'combined',
    })

    const header =
      `task=${chunk.task_id} status=${chunk.status} exit_code=${chunk.exit_code === null ? 'n/a' : chunk.exit_code} · ` +
      `offset ${chunk.offset}–${chunk.next_offset} / ${chunk.size} bytes · eof=${chunk.eof}` +
      (body.truncated ? ' · truncated' : '')
    const lines = [header, body.content || '(该区间暂无输出)']
    if (body.spill_path) {
      lines.push(`--- spill --- 本次读取的完整片段：${body.spill_path}`)
    }
    if (!chunk.eof) {
      lines.push(`--- next --- 继续读取请用 read_command_output(task_id="${chunk.task_id}", offset=${chunk.next_offset})`)
    }

    return {
      ok: chunk.status !== 'killed' && chunk.status !== 'timeout',
      content: lines.join('\n'),
      ...(typeof chunk.exit_code === 'number' ? { exit_code: chunk.exit_code } : {}),
      task_id: chunk.task_id,
      ...(body.spill_path ? { spill_path: body.spill_path } : {}),
      ...(body.truncated
        ? {
            truncated: {
              truncated: true,
              total_bytes: body.total_bytes,
              returned_bytes: Buffer.byteLength(body.content, 'utf8'),
              head_bytes: body.total_bytes > 0 ? Math.floor(body.content.length / 2) : 0,
              tail_bytes: body.total_bytes > 0 ? Math.floor(body.content.length / 2) : 0,
              ...(body.spill_path ? { spill_path: body.spill_path } : {}),
              note: body.note,
            },
          }
        : {}),
      data: {
        task_id: chunk.task_id,
        status: chunk.status,
        exit_code: chunk.exit_code,
        offset: chunk.offset,
        next_offset: chunk.next_offset,
        size: chunk.size,
        eof: chunk.eof,
        truncated: body.truncated,
      },
    }
  },
}

export default readCommandOutputTool
