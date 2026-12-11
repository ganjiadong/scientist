/**
 * R2 · `stop_command`（§3.2 / §3.6）：终止由 exec_command 启动的后台任务。
 *
 * 复用 `store.killTask(taskId)`（发 SIGTERM 到容器内进程组），回状态与 exit_code。
 * 僵尸任务会持续占用显存，步骤结束时的兜底清理也走同一条路径（pipelineEngine onFinish）。
 */
import type {
  AgentExecStopResult,
  RegisteredTool,
  ToolHandlerOutcome,
  ToolSpec,
} from '../types'
import { execFailure, missingExecOutcome } from './execCommand'

export const STOP_COMMAND_NAME = 'stop_command'

const spec: ToolSpec = {
  name: STOP_COMMAND_NAME,
  description:
    '终止由 exec_command 启动的后台任务（对容器内进程组发 SIGTERM）。' +
    '返回终止后的 status / exit_code；若任务已经结束，会说明它已处于终态。',
  parameters: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'exec_command 返回的 task_id' },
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

export const stopCommandTool: RegisteredTool = {
  spec,
  handler: async (args, ctx): Promise<ToolHandlerOutcome> => {
    const exec = ctx.exec
    if (!exec) return missingExecOutcome(STOP_COMMAND_NAME)

    const taskId = readString(args, 'task_id')
    if (!taskId) {
      return {
        ok: false,
        content: 'stop_command 需要参数 task_id（非空字符串）',
        error_kind: 'invalid_arguments',
        hint: 'task_id 来自 exec_command 返回的 running 结果。',
      }
    }
    let result: AgentExecStopResult
    try {
      result = await exec.stop({ task_id: taskId })
    } catch (err) {
      return execFailure(STOP_COMMAND_NAME, err)
    }

    // 已终止/已结束的任务不再属于本步的后台任务清单
    const index = ctx.state.background_task_ids.indexOf(result.task_id)
    if (index >= 0) ctx.state.background_task_ids.splice(index, 1)

    const content = result.terminated
      ? `已终止 task=${result.task_id}：status=${result.status} exit_code=${
          result.exit_code === null ? 'n/a' : result.exit_code
        }${result.signal ? ` signal=${result.signal}` : ''}`
      : `task=${result.task_id} 已处于终态（status=${result.status} exit_code=${
          result.exit_code === null ? 'n/a' : result.exit_code
        }），无需终止。`

    return {
      ok: true,
      content: result.reason ? `${content}\n${result.reason}` : content,
      task_id: result.task_id,
      ...(typeof result.exit_code === 'number' ? { exit_code: result.exit_code } : {}),
      data: {
        task_id: result.task_id,
        status: result.status,
        exit_code: result.exit_code,
        terminated: result.terminated,
        signal: result.signal,
      },
    }
  },
}

export default stopCommandTool
