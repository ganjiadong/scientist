/**
 * R2 B 波 · exec_command / read_command_output / stop_command（§5.1 execCommand.test.ts）
 *
 * 用**假 exec 能力**驱动，不依赖 docker：
 * - 长命令在 yield_ms 后返回 running（task_id + tail）
 * - read_command_output 能增量读到后续输出
 * - stop_command 后状态为 killed，且从步骤内后台任务清单移除
 * - 非零退出码 → ok=false + exit_code + 确定性 hint
 * - 缺 exec 能力 → 优雅报错（不抛异常）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentExecCapability } from '../../types'
import { makeTempWorkspace, makeToolContext, toolCall } from '../../__tests__/helpers'
import { execCommandTool } from '../execCommand'
import { readCommandOutputTool } from '../readCommandOutput'
import { stopCommandTool } from '../stopCommand'
import fs from 'node:fs'
import path from 'node:path'

interface FakeExecOptions {
  running?: boolean
  stdout?: string
  stderr?: string
  status?: string
  exit_code?: number | null
  taskId?: string
}

interface FakeExecState {
  status: string
  exit_code: number | null
  log: string
  runs: Array<{ cmd: string; cwd?: string; wait_ms?: number; timeout_ms?: number }>
  reads: Array<{ task_id: string; offset?: number; limit?: number }>
  stops: string[]
}

function makeFakeExec(options: FakeExecOptions = {}): {
  capability: AgentExecCapability
  state: FakeExecState
} {
  const state: FakeExecState = {
    status: options.status ?? (options.running ? 'running' : 'succeeded'),
    exit_code: options.exit_code === undefined ? (options.running ? null : 0) : options.exit_code,
    log: options.stdout ?? '',
    runs: [],
    reads: [],
    stops: [],
  }
  const taskId = options.taskId ?? 'task_fake'
  const capability: AgentExecCapability = {
    run: async (request) => {
      state.runs.push(request)
      const running = state.status === 'running' || state.status === 'pending'
      return {
        task_id: taskId,
        status: state.status,
        exit_code: state.exit_code,
        stdout: running ? state.log.slice(-4096) : state.log,
        stderr: options.stderr ?? '',
        tail: state.log.slice(-4096),
        next_offset: Buffer.byteLength(state.log, 'utf8'),
        cwd: request.cwd ?? '/workspace',
        log_path: '/tmp/logs/' + taskId + '.log',
      }
    },
    readOutput: async (request) => {
      state.reads.push(request)
      const offset = request.offset ?? 0
      const limit = request.limit ?? 64 * 1024
      const buf = Buffer.from(state.log, 'utf8')
      const end = Math.min(buf.length, offset + limit)
      const running = state.status === 'running' || state.status === 'pending'
      return {
        task_id: taskId,
        status: state.status,
        exit_code: state.exit_code,
        data: buf.subarray(offset, end).toString('utf8'),
        offset,
        next_offset: end,
        eof: !running && end >= buf.length,
        size: buf.length,
      }
    },
    stop: async (request) => {
      state.stops.push(request.task_id)
      const wasRunning = state.status === 'running' || state.status === 'pending'
      if (wasRunning) {
        state.status = 'killed'
        state.exit_code = -15
      }
      return {
        task_id: request.task_id,
        status: state.status,
        exit_code: state.exit_code,
        terminated: wasRunning,
        signal: wasRunning ? 'SIGTERM' : null,
        reason: wasRunning ? '已向容器进程组发送 SIGTERM' : '任务已处于终态',
      }
    },
  }
  return { capability, state }
}

test('exec_command: 长命令在 yield_ms 后返回 running（task_id + tail）并登记后台任务', async () => {
  const temp = makeTempWorkspace()
  try {
    const log = Array.from({ length: 20 }, (_, i) => `epoch ${i + 1}: loss=${(1 / (i + 1)).toFixed(3)}`).join('\n') + '\n'
    const fake = makeFakeExec({ running: true, stdout: log })
    const call = toolCall('call_exec_1', 'exec_command', { cmd: 'python workspace/train.py --epochs 50', yield_ms: 1200 })
    const ctx = makeToolContext(temp, call, { exec: fake.capability })

    const outcome = await execCommandTool.handler(call.arguments, ctx)

    assert.equal(outcome.ok, true)
    assert.equal(outcome.data?.running, true)
    assert.equal(outcome.task_id, 'task_fake')
    assert.match(outcome.content, /status=running task=task_fake/)
    assert.match(outcome.content, /read_command_output\(task_id="task_fake"/)
    assert.match(outcome.content, /epoch 20: loss=0\.050/)
    // yield_ms 原样透传，且只等一次
    assert.equal(fake.state.runs.length, 1)
    assert.equal(fake.state.runs[0].wait_ms, 1200)
    // 后台任务登记到步骤内清单（供步骤结束清理）
    assert.deepEqual(ctx.state.background_task_ids, ['task_fake'])
  } finally {
    temp.cleanup()
  }
})

test('exec_command: yield_ms 超过 15s 上限时被夹到 15000', async () => {
  const temp = makeTempWorkspace()
  try {
    const fake = makeFakeExec({ running: true, stdout: 'booting\n' })
    const call = toolCall('call_exec_yield', 'exec_command', { cmd: 'sleep 999', yield_ms: 600000 })
    const ctx = makeToolContext(temp, call, { exec: fake.capability })
    await execCommandTool.handler(call.arguments, ctx)
    assert.equal(fake.state.runs[0].wait_ms, 15000)
  } finally {
    temp.cleanup()
  }
})

test('read_command_output: 能增量读到后续输出，next_offset 连续推进', async () => {
  const temp = makeTempWorkspace()
  try {
    const fake = makeFakeExec({ running: true, stdout: 'epoch 1\n' })
    const execCall = toolCall('call_exec_2', 'exec_command', { cmd: 'python train.py' })
    const execCtx = makeToolContext(temp, execCall, { exec: fake.capability })
    await execCommandTool.handler(execCall.arguments, execCtx)

    // 第一段：从头读到当前全部
    const read1 = toolCall('call_read_1', 'read_command_output', { task_id: 'task_fake', offset: 0 })
    const read1Ctx = makeToolContext(temp, read1, { exec: fake.capability })
    const first = await readCommandOutputTool.handler(read1.arguments, read1Ctx)
    assert.equal(first.ok, true)
    assert.match(first.content, /epoch 1/)
    assert.equal(first.data?.next_offset, Buffer.byteLength('epoch 1\n', 'utf8'))
    assert.equal(first.data?.eof, false)

    // 任务继续产出
    fake.state.log += 'epoch 2\n'

    const read2 = toolCall('call_read_2', 'read_command_output', {
      task_id: 'task_fake',
      offset: Number(first.data?.next_offset),
    })
    const read2Ctx = makeToolContext(temp, read2, { exec: fake.capability })
    const second = await readCommandOutputTool.handler(read2.arguments, read2Ctx)
    assert.equal(second.ok, true)
    assert.match(second.content, /epoch 2/)
    assert.doesNotMatch(second.content, /epoch 1/)
    assert.equal(fake.state.reads.at(-1)?.offset, Buffer.byteLength('epoch 1\n', 'utf8'))

    // 任务结束后 eof=true
    fake.state.status = 'succeeded'
    fake.state.exit_code = 0
    const read3 = toolCall('call_read_3', 'read_command_output', {
      task_id: 'task_fake',
      offset: Number(second.data?.next_offset),
    })
    const read3Ctx = makeToolContext(temp, read3, { exec: fake.capability })
    const third = await readCommandOutputTool.handler(read3.arguments, read3Ctx)
    assert.equal(third.data?.eof, true)
    assert.equal(third.data?.status, 'succeeded')
  } finally {
    temp.cleanup()
  }
})

test('stop_command: 终止后状态为 killed 并从后台任务清单移除', async () => {
  const temp = makeTempWorkspace()
  try {
    const fake = makeFakeExec({ running: true, stdout: 'training...\n' })
    const execCall = toolCall('call_exec_3', 'exec_command', { cmd: 'python train.py' })
    const execCtx = makeToolContext(temp, execCall, { exec: fake.capability })
    await execCommandTool.handler(execCall.arguments, execCtx)
    assert.deepEqual(execCtx.state.background_task_ids, ['task_fake'])

    const stopCall = toolCall('call_stop_1', 'stop_command', { task_id: 'task_fake' })
    const stopCtx = makeToolContext(temp, stopCall, { exec: fake.capability })
    const stopped = await stopCommandTool.handler(stopCall.arguments, stopCtx)

    assert.equal(stopped.ok, true)
    assert.equal(stopped.data?.status, 'killed')
    assert.equal(stopped.data?.terminated, true)
    assert.match(stopped.content, /已终止 task=task_fake/)
    assert.deepEqual(fake.state.stops, ['task_fake'])
  } finally {
    temp.cleanup()
  }
})

test('exec_command: 非零退出码 → ok=false + exit_code + 确定性 hint', async () => {
  const temp = makeTempWorkspace()
  try {
    const fake = makeFakeExec({
      status: 'failed',
      exit_code: 1,
      stdout: 'loading config...\n',
      stderr: 'ModuleNotFoundError: No module named torch\n',
    })
    const call = toolCall('call_exec_4', 'exec_command', { cmd: 'python train.py' })
    const ctx = makeToolContext(temp, call, { exec: fake.capability })
    const outcome = await execCommandTool.handler(call.arguments, ctx)

    assert.equal(outcome.ok, false)
    assert.equal(outcome.exit_code, 1)
    assert.match(outcome.content, /--- stdout/)
    assert.match(outcome.content, /--- stderr/)
    assert.match(outcome.content, /ModuleNotFoundError/)
    // hints.ts 的 module_not_found 规则
    assert.match(outcome.hint ?? '', /依赖缺失|pip install/)
  } finally {
    temp.cleanup()
  }
})

test('exec_command: 大输出按 12KB 头尾截断并 spill 到 .pf/artifacts', async () => {
  const temp = makeTempWorkspace()
  try {
    const big = 'HEAD-MARK\n' + 'x'.repeat(200 * 1024) + '\nTAIL-MARK\n'
    const fake = makeFakeExec({ stdout: big })
    const call = toolCall('call_exec_big', 'exec_command', { cmd: 'cat big.log' })
    const ctx = makeToolContext(temp, call, { exec: fake.capability })
    const outcome = await execCommandTool.handler(call.arguments, ctx)

    assert.equal(outcome.ok, true)
    assert.equal(outcome.truncated?.truncated, true)
    assert.match(outcome.content, /HEAD-MARK/)
    assert.match(outcome.content, /TAIL-MARK/)
    assert.ok(outcome.spill_path, '超限输出必须给出 spill 路径')
    assert.match(outcome.spill_path ?? '', /^\.pf\/artifacts\//)
    const spillAbs = path.join(temp.root, outcome.spill_path ?? '')
    assert.equal(fs.existsSync(spillAbs), true)
    assert.equal(fs.readFileSync(spillAbs, 'utf-8').length, big.length)
  } finally {
    temp.cleanup()
  }
})

test('exec 类工具在缺少 exec 能力时优雅报错（不抛异常）', async () => {
  const temp = makeTempWorkspace()
  try {
    const execCall = toolCall('call_exec_5', 'exec_command', { cmd: 'python train.py' })
    const execCtx = makeToolContext(temp, execCall)
    const execOutcome = await execCommandTool.handler(execCall.arguments, execCtx)
    assert.equal(execOutcome.ok, false)
    assert.equal(execOutcome.error_kind, 'handler_error')
    assert.match(execOutcome.content, /未提供容器执行能力/)

    const readCall = toolCall('call_read_5', 'read_command_output', { task_id: 'task_x' })
    const readOutcome = await readCommandOutputTool.handler(readCall.arguments, makeToolContext(temp, readCall))
    assert.equal(readOutcome.ok, false)

    const stopCall = toolCall('call_stop_5', 'stop_command', { task_id: 'task_x' })
    const stopOutcome = await stopCommandTool.handler(stopCall.arguments, makeToolContext(temp, stopCall))
    assert.equal(stopOutcome.ok, false)
  } finally {
    temp.cleanup()
  }
})
