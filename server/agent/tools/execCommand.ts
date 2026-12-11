/**
 * R2 · `exec_command`（§3.2 / §3.4 / §3.5 / §3.6）：在项目容器内执行命令。
 *
 * 语义（对齐 store.execInSession 的「最多等 N 秒后返回快照」）：
 * - 命令在 `yield_ms`（默认 10s，上限 15s）内结束 → 返回 exit_code + stdout/stderr 各 12KB（头 6KB + 尾 6KB），
 *   超出部分 spill 到工作区 `.pf/artifacts/tool_<call_id>.log`。
 * - 仍未结束 → 返回 `{running: true, task_id, tail}`，模型可用 `read_command_output` 轮询、
 *   用 `stop_command` 终止，或直接 `submit_result` 把任务留在后台（训练场景）。
 * - 非零退出码 → `ok=false` + `buildHint` 生成的定位提示（工具失败是消息，不是异常）。
 */
import type {
  AgentExecSnapshot,
  RegisteredTool,
  ToolHandlerOutcome,
  ToolSpec,
} from '../types'
import { buildHint } from '../hints'
import { DEFAULT_STREAM_BUDGET_BYTES, truncateToolOutput } from '../truncate'
import { withGlobalGate } from '../concurrency'

export const EXEC_COMMAND_NAME = 'exec_command'
/** 默认 yield（§3.2） */
export const EXEC_DEFAULT_YIELD_MS = 10_000
/** yield 上限（§3.2；与 store.execInSession 的 15s 硬上限一致） */
export const EXEC_MAX_YIELD_MS = 15_000
/** stdout / stderr 各 12KB（头 6KB + 尾 6KB，§3.5） */
export const EXEC_STREAM_BUDGET_BYTES = DEFAULT_STREAM_BUDGET_BYTES
/** running 时回灌的尾输出上限 */
export const EXEC_TAIL_BYTES = 12 * 1024

/** 缺容器执行能力时的统一降级（registry 优雅报错的唯一实现点） */
export function missingExecOutcome(toolName: string): ToolHandlerOutcome {
  return {
    ok: false,
    content: `当前运行环境未提供容器执行能力（${toolName} 不可用）。`,
    error_kind: 'handler_error',
    hint: '改用 read_file / list_files / grep 在宿主工作区里完成任务，或直接报告阻塞原因。',
  }
}

/** 把「读快照」过程中的异常翻译成工具错误 */
export function execFailure(toolName: string, err: unknown): ToolHandlerOutcome {
  const message = (err as Error)?.message ?? String(err)
  const status = (err as { status?: number })?.status
  if (status === 404) {
    return {
      ok: false,
      content: `${toolName} 失败：${message}`,
      error_kind: 'not_found',
      hint: 'task_id 可能已失效（容器重启或任务已被清理）：用 exec_command 重新执行命令拿到新的 task_id。',
    }
  }
  return {
    ok: false,
    content: `${toolName} 失败：${message}`,
    error_kind: 'handler_error',
    hint: '容器会话可能已停止或不可用：确认 cwd 在 /workspace 下；必要时改走文件工具完成任务并报告阻塞。',
  }
}

export interface StreamTruncation {
  content: string
  truncated: boolean
  spill_path?: string
  total_bytes: number
  note: string
}

/**
 * 单流截断 + 超限才 spill（避免每条小命令都写文件）。
 * stdout / stderr 分开调用，各自 12KB 额度（§3.5）。
 */
export function truncateStreamWithSpill(
  text: string,
  options: {
    rootDir: string
    callId: string
    stream: 'stdout' | 'stderr' | 'combined'
  },
): StreamTruncation {
  const raw = text ?? ''
  const totalBytes = Buffer.byteLength(raw, 'utf8')
  const oversized = totalBytes > EXEC_STREAM_BUDGET_BYTES
  const result = truncateToolOutput(raw, {
    maxBytes: EXEC_STREAM_BUDGET_BYTES,
    ...(oversized
      ? {
          spill: {
            rootDir: options.rootDir,
            callId: options.callId,
            text: raw,
            stream: options.stream,
          },
        }
      : {}),
  })
  const spillPath = result.spill?.spill_path ?? result.meta.spill_path
  return {
    content: result.content,
    truncated: result.meta.truncated,
    ...(spillPath ? { spill_path: spillPath } : {}),
    total_bytes: totalBytes,
    note: result.meta.note,
  }
}

const spec: ToolSpec = {
  name: EXEC_COMMAND_NAME,
  description:
    '在项目容器内执行一条 shell 命令（工作目录默认 /workspace）。' +
    `最多等待 yield_ms（默认 ${EXEC_DEFAULT_YIELD_MS}，上限 ${EXEC_MAX_YIELD_MS}）毫秒：` +
    '命令结束则返回 exit_code 与 stdout/stderr（各 12KB 头尾，超限部分落盘 .pf/artifacts 可用 read_file 读）；' +
    '仍未结束则返回 running=true 与 task_id，后续用 read_command_output 增量查看、用 stop_command 终止。' +
    '退出码非 0 会回灌 stderr/stdout 尾部与一句定位提示，请据此自行修复后重试。',
  parameters: {
    type: 'object',
    properties: {
      cmd: { type: 'string', description: '要执行的 shell 命令，例如 python workspace/train.py' },
      cwd: {
        type: 'string',
        description: '容器内工作目录（绝对路径，默认 /workspace）',
      },
      yield_ms: {
        type: 'integer',
        description: `返回前最多等待的毫秒数，默认 ${EXEC_DEFAULT_YIELD_MS}，上限 ${EXEC_MAX_YIELD_MS}`,
      },
      timeout_ms: {
        type: 'integer',
        description: '期望的命令超时（毫秒，仅记录；容器侧超时由容器模板 timeout_sec 控制）',
      },
    },
    required: ['cmd'],
    additionalProperties: false,
  },
  parallelSafe: false,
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

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function isRunningStatus(status: string): boolean {
  return status === 'running' || status === 'pending' || status === 'starting'
}

/** running 分支：返回 task_id + tail，并登记到步骤内后台任务表（供步骤结束清理） */
function runningOutcome(
  cmd: string,
  snapshot: AgentExecSnapshot,
  ctx: { rootDir: string; callId: string; state: { background_task_ids: string[] } },
  durationMs: number,
  timeoutMs: number | null,
): ToolHandlerOutcome {
  if (snapshot.task_id && !ctx.state.background_task_ids.includes(snapshot.task_id)) {
    ctx.state.background_task_ids.push(snapshot.task_id)
  }
  const tail = truncateStreamWithSpill(snapshot.tail || snapshot.stdout, {
    rootDir: ctx.rootDir,
    callId: `${ctx.callId}_tail`,
    stream: 'combined',
  })
  const content = [
    `$ ${cmd}`,
    `status=running task=${snapshot.task_id}（已等待 ${durationMs}ms 仍未结束，进程继续在后台运行）`,
    `--- tail (最近 ${EXEC_TAIL_BYTES} 字节，next_offset=${snapshot.next_offset}) ---`,
    tail.content || '(暂无输出)',
    '--- 下一步 ---',
    `1) 用 read_command_output(task_id="${snapshot.task_id}", offset=${snapshot.next_offset}) 增量查看；`,
    `2) 用 stop_command(task_id="${snapshot.task_id}") 终止；`,
    '3) 或直接 submit_result 结束本步，把任务留在后台继续跑（coding 角色需在结果里用 keep_running_tasks 声明要保留的 task_id）。',
  ].join('\n')

  return {
    ok: true,
    content,
    task_id: snapshot.task_id,
    truncated: {
      truncated: tail.truncated,
      total_bytes: tail.total_bytes,
      returned_bytes: Buffer.byteLength(tail.content, 'utf8'),
      head_bytes: 0,
      tail_bytes: Buffer.byteLength(tail.content, 'utf8'),
      ...(tail.spill_path ? { spill_path: tail.spill_path } : {}),
      note: tail.note,
    },
    data: {
      running: true,
      task_id: snapshot.task_id,
      status: snapshot.status,
      exit_code: snapshot.exit_code,
      next_offset: snapshot.next_offset,
      duration_ms: durationMs,
      ...(snapshot.cwd ? { cwd: snapshot.cwd } : {}),
      ...(timeoutMs !== null ? { timeout_ms: timeoutMs, timeout_enforced: false } : {}),
      tail: tail.content,
    },
  }
}

function finishedOutcome(
  cmd: string,
  snapshot: AgentExecSnapshot,
  ctx: { rootDir: string; callId: string },
  durationMs: number,
  timeoutMs: number | null,
): ToolHandlerOutcome {
  const stdout = truncateStreamWithSpill(snapshot.stdout, {
    rootDir: ctx.rootDir,
    callId: ctx.callId,
    stream: 'stdout',
  })
  const stderr = truncateStreamWithSpill(snapshot.stderr, {
    rootDir: ctx.rootDir,
    callId: ctx.callId,
    stream: 'stderr',
  })
  const exitCode = typeof snapshot.exit_code === 'number' ? snapshot.exit_code : null
  const ok = (exitCode === null ? snapshot.status === 'succeeded' : exitCode === 0) &&
    snapshot.status !== 'killed' &&
    snapshot.status !== 'timeout'

  const content = [
    `$ ${cmd}`,
    `status=${snapshot.status} exit_code=${exitCode === null ? 'n/a' : exitCode} task=${snapshot.task_id} (${durationMs}ms)` +
      (snapshot.cwd ? ` cwd=${snapshot.cwd}` : ''),
    `--- stdout (${stdout.total_bytes} bytes${stdout.truncated ? ', truncated' : ''}) ---`,
    stdout.content || '(空)',
    `--- stderr (${stderr.total_bytes} bytes${stderr.truncated ? ', truncated' : ''}) ---`,
    stderr.content || '(空)',
  ]
  if (stdout.spill_path) content.push(`--- spill --- 完整 stdout：${stdout.spill_path}（可用 read_file / grep 查看）`)
  if (stderr.spill_path) content.push(`--- spill --- 完整 stderr：${stderr.spill_path}`)

  const hint = ok
    ? undefined
    : (buildHint({
        exit_code: exitCode,
        stdout: snapshot.stdout.slice(-4000),
        stderr: snapshot.stderr,
      }) ??
      `命令以非零状态结束（status=${snapshot.status}, exit=${exitCode === null ? 'n/a' : exitCode}）：先读回灌里 stderr 的尾部定位第一个错误，再定点修，不要整文件重写。`)

  const spillPath = stdout.spill_path ?? stderr.spill_path
  return {
    ok,
    content: content.join('\n'),
    exit_code: exitCode,
    task_id: snapshot.task_id,
    ...(spillPath ? { spill_path: spillPath } : {}),
    ...(hint ? { hint } : {}),
    ...(stdout.truncated || stderr.truncated
      ? {
          truncated: {
            truncated: true,
            total_bytes: stdout.total_bytes + stderr.total_bytes,
            returned_bytes:
              Buffer.byteLength(stdout.content, 'utf8') + Buffer.byteLength(stderr.content, 'utf8'),
            head_bytes: EXEC_STREAM_BUDGET_BYTES / 2,
            tail_bytes: EXEC_STREAM_BUDGET_BYTES / 2,
            ...(spillPath ? { spill_path: spillPath } : {}),
            note: stdout.truncated ? stdout.note : stderr.note,
          },
        }
      : {}),
    data: {
      running: false,
      task_id: snapshot.task_id,
      status: snapshot.status,
      exit_code: exitCode,
      duration_ms: durationMs,
      next_offset: snapshot.next_offset,
      stdout_bytes: stdout.total_bytes,
      stderr_bytes: stderr.total_bytes,
      truncated: stdout.truncated || stderr.truncated,
      ...(snapshot.cwd ? { cwd: snapshot.cwd } : {}),
      ...(timeoutMs !== null ? { timeout_ms: timeoutMs, timeout_enforced: false } : {}),
      tail: (snapshot.tail || '').trim() ? snapshot.tail : (stdout.content.slice(-2000) || ''),
      ...(ok ? {} : { error_kind: 'handler_error' as const }),
    },
  }
}

export const execCommandTool: RegisteredTool = {
  spec,
  handler: async (args, ctx): Promise<ToolHandlerOutcome> => {
    const exec = ctx.exec
    if (!exec) return missingExecOutcome(EXEC_COMMAND_NAME)

    const cmd = readString(args, 'cmd')
    if (!cmd) {
      return {
        ok: false,
        content: 'exec_command 需要参数 cmd（非空字符串）',
        error_kind: 'invalid_arguments',
        hint: '给出要执行的完整命令，例如 python workspace/train.py',
      }
    }

    const cwd = readString(args, 'cwd')
    const yieldMs = clamp(readInt(args, 'yield_ms') ?? EXEC_DEFAULT_YIELD_MS, 0, EXEC_MAX_YIELD_MS)
    const timeoutMs = readInt(args, 'timeout_ms')

    if (ctx.signal.aborted) {
      return {
        ok: false,
        content: '命令未执行：本步已取消（abort）',
        error_kind: 'handler_error',
      }
    }

    const startedAt = Date.now()
    let snapshot: AgentExecSnapshot
    try {
      // R8b（§3.5）：CPU 类工作走 `MAX_CONCURRENT_CPU_TASKS` 闸门（GPU 类留给 P2 的租约）
      snapshot = await withGlobalGate('cpu', () =>
        exec.run({
          cmd,
          ...(cwd ? { cwd } : {}),
          wait_ms: yieldMs,
          ...(timeoutMs !== null ? { timeout_ms: timeoutMs } : {}),
        }),
      )
    } catch (err) {
      return execFailure(EXEC_COMMAND_NAME, err)
    }
    const durationMs = Math.max(0, Date.now() - startedAt)

    if (isRunningStatus(snapshot.status)) {
      return runningOutcome(
        cmd,
        snapshot,
        { rootDir: ctx.workspace.rootDir, callId: ctx.call.id, state: ctx.state },
        durationMs,
        timeoutMs,
      )
    }
    return finishedOutcome(cmd, snapshot, { rootDir: ctx.workspace.rootDir, callId: ctx.call.id }, durationMs, timeoutMs)
  },
}

export default execCommandTool
