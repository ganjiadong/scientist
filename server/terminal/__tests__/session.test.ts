/**
 * R2 · `server/terminal/session.ts` 单测（不依赖真实 docker，也不真等 30 分钟）。
 *
 * 覆盖：并发上限（每容器 / 全局）、空闲超时、审计行写入与关闭原因、close 幂等、字节记账、
 * shutdownAll、bash 探测缓存与回退。
 */
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'

import type { TerminalSessionDbRow } from '../../db'
import { TerminalError, TerminalRegistry } from '../session'

const PROBE_MARKER = 'command -v bash'

/** 可注入的假计时器：`advance(ms)` 手动推进并触发到期的回调 */
class FakeTimers {
  private current = 0
  private seq = 1
  private readonly timers = new Map<number, { at: number; fn: () => void }>()

  now = (): number => this.current

  setTimer = (fn: () => void, ms: number): unknown => {
    const id = this.seq
    this.seq += 1
    this.timers.set(id, { at: this.current + ms, fn })
    return id
  }

  clearTimer = (handle: unknown): void => {
    this.timers.delete(Number(handle))
  }

  advance = (ms: number): void => {
    this.current += ms
    for (let pass = 0; pass < 4; pass += 1) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= this.current)
      if (due.length === 0) return
      for (const [id, timer] of due) {
        this.timers.delete(id)
        timer.fn()
      }
    }
  }
}

class FakeDocker {
  /** 探测 exec 的输出（默认有 bash） */
  probeOutput = '/bin/bash'
  readonly createCalls: Array<{ containerId: string; cmd: string[]; cols?: number; rows?: number }> =
    []
  readonly startCalls: string[] = []
  readonly resizeCalls: Array<{ execId: string; cols: number; rows: number }> = []
  readonly streams = new Map<string, PassThrough>()
  private readonly cmds = new Map<string, string[]>()
  private seq = 0

  async createExec(
    containerId: string,
    options: { cmd: string[]; cols?: number; rows?: number },
  ): Promise<string> {
    this.seq += 1
    const execId = `exec-${this.seq}`
    this.createCalls.push({ containerId, cmd: options.cmd, cols: options.cols, rows: options.rows })
    this.cmds.set(execId, options.cmd)
    return execId
  }

  async startExec(execId: string): Promise<PassThrough> {
    this.startCalls.push(execId)
    const stream = new PassThrough()
    this.streams.set(execId, stream)
    if ((this.cmds.get(execId) ?? []).join(' ').includes(PROBE_MARKER)) {
      setImmediate(() => {
        stream.write(`${this.probeOutput}\n`)
        stream.end()
      })
    }
    return stream
  }

  async resizeExec(execId: string, cols: number, rows: number): Promise<void> {
    this.resizeCalls.push({ execId, cols, rows })
  }

  async inspectExec(execId: string): Promise<{ Running?: boolean; ExitCode?: number | null }> {
    return { Running: false, ExitCode: execId ? 0 : null }
  }

  probeCalls(): number {
    return this.createCalls.filter((call) => call.cmd.join(' ').includes(PROBE_MARKER)).length
  }
}

interface RegistryHarness {
  registry: TerminalRegistry
  docker: FakeDocker
  timers: FakeTimers
  inserted: TerminalSessionDbRow[]
  updated: TerminalSessionDbRow[]
}

function createHarness(
  options: {
    maxPerContainer?: number
    maxGlobal?: number
    idleMs?: number
  } = {},
): RegistryHarness {
  const docker = new FakeDocker()
  const timers = new FakeTimers()
  const inserted: TerminalSessionDbRow[] = []
  const updated: TerminalSessionDbRow[] = []
  let idSeq = 0
  const registry = new TerminalRegistry({
    docker,
    insertRow: (row) => {
      inserted.push(row)
    },
    updateRow: (row) => {
      updated.push(row)
    },
    now: timers.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    log: () => undefined,
    newId: () => {
      idSeq += 1
      return `term-${idSeq}`
    },
    maxPerContainer: options.maxPerContainer,
    maxGlobal: options.maxGlobal,
    idleMs: options.idleMs,
  })
  return { registry, docker, timers, inserted, updated }
}

test('open：探测 bash 并写审计行，二次 open 命中 60s shell 缓存', async () => {
  const { registry, docker, inserted, timers } = createHarness()

  const first = await registry.open({
    sessionId: 'sess-1',
    containerId: 'ctr-1',
    cols: 100,
    rows: 30,
    clientIp: '10.0.0.2',
  })
  assert.equal(first.shell, '/bin/bash')
  assert.equal(inserted.length, 1)
  const row = inserted[0]!
  assert.equal(row.id, first.termId)
  assert.equal(row.session_id, 'sess-1')
  assert.equal(row.container_id, 'ctr-1')
  assert.equal(row.exec_id, first.execId)
  assert.equal(row.client_ip, '10.0.0.2')
  assert.equal(row.cols, 100)
  assert.equal(row.rows, 30)
  assert.equal(row.bytes_in, 0)
  assert.equal(row.bytes_out, 0)
  assert.equal(row.closed_at, null)
  assert.equal(row.close_reason, null)
  assert.ok(row.opened_at)
  assert.equal(docker.probeCalls(), 1)

  const second = await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  assert.equal(second.shell, '/bin/bash')
  assert.equal(docker.probeCalls(), 1, '60s 内应复用 shell 探测结果')
  assert.deepEqual(docker.createCalls[docker.createCalls.length - 1]?.cmd, ['/bin/bash', '-l'])

  // 缓存过期后重新探测
  timers.advance(61 * 1000)
  await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  assert.equal(docker.probeCalls(), 2)
})

test('open：容器内无 bash 时回退 /bin/sh', async () => {
  const { registry, docker } = createHarness()
  docker.probeOutput = '/bin/sh'
  const opened = await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  assert.equal(opened.shell, '/bin/sh')
  assert.deepEqual(docker.createCalls[docker.createCalls.length - 1]?.cmd, ['/bin/sh', '-l'])
})

test('上限：每容器并发（默认 5）', async () => {
  const { registry } = createHarness({ maxPerContainer: 2 })
  await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  assert.equal(registry.countForContainer('ctr-1'), 2)
  await assert.rejects(registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' }), (err: unknown) => {
    assert.ok(err instanceof TerminalError)
    assert.equal((err as TerminalError).code, 'LIMIT_CONTAINER')
    return true
  })
})

test('上限：全局并发（默认 20）', async () => {
  const { registry } = createHarness({ maxGlobal: 2, maxPerContainer: 5 })
  await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  await registry.open({ sessionId: 'sess-2', containerId: 'ctr-2' })
  assert.equal(registry.size, 2)
  await assert.rejects(registry.open({ sessionId: 'sess-3', containerId: 'ctr-3' }), (err: unknown) => {
    assert.ok(err instanceof TerminalError)
    assert.equal((err as TerminalError).code, 'LIMIT_GLOBAL')
    return true
  })
})

test('空闲超时：30 分钟无输入自动关闭并写 close_reason=idle_timeout', async () => {
  const idleMs = 30 * 60 * 1000
  const { registry, timers, updated } = createHarness({ idleMs })
  const opened = await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })

  timers.advance(29 * 60 * 1000)
  assert.equal(registry.size, 1, '29 分钟时仍应存活')

  // 输入会重置空闲计时
  registry.noteInput(opened.termId, 3)
  timers.advance(29 * 60 * 1000)
  assert.equal(registry.size, 1, '输入后应重新计时')

  timers.advance(2 * 60 * 1000)
  assert.equal(registry.size, 0)
  assert.equal(updated.length, 1)
  assert.equal(updated[0]?.close_reason, 'idle_timeout')
  assert.ok(updated[0]?.closed_at)
  assert.equal(registry.close(opened.termId, 'client_closed'), false, 'idle 关闭后 close 仍应幂等')
})

test('close：幂等，且向 shell 温和送 exit', async () => {
  const { registry, docker, updated } = createHarness()
  const opened = await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  const stream = docker.streams.get(opened.execId)
  assert.ok(stream)
  const written: string[] = []
  stream.on('data', (chunk: Buffer) => {
    written.push(chunk.toString('utf-8'))
  })

  assert.equal(registry.close(opened.termId, 'client_closed'), true)
  assert.equal(registry.close(opened.termId, 'client_closed'), false)
  assert.equal(updated.length, 1)
  assert.equal(updated[0]?.close_reason, 'client_closed')
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(written.join('').includes('exit\n'), '应先送 exit\\n 再关流')
  assert.equal(registry.detail(opened.termId), null)
})

test('resize：转发到 Docker 并更新行列；未知 termId 返回 false', async () => {
  const { registry, docker } = createHarness()
  const opened = await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  assert.equal(await registry.resize(opened.termId, 132, 44), true)
  assert.deepEqual(docker.resizeCalls[docker.resizeCalls.length - 1], {
    execId: opened.execId,
    cols: 132,
    rows: 44,
  })
  assert.equal(registry.detail(opened.termId)?.cols, 132)
  assert.equal(registry.detail(opened.termId)?.rows, 44)
  assert.equal(await registry.resize('term-missing', 10, 10), false)
})

test('字节记账：bytes_in / bytes_out 落到 close 行', async () => {
  const { registry, updated } = createHarness()
  const opened = await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  registry.noteInput(opened.termId, 5)
  registry.noteOutput(opened.termId, 1234)
  registry.close(opened.termId, 'client_closed')
  assert.equal(updated[0]?.bytes_in, 5)
  assert.equal(updated[0]?.bytes_out, 1234)
})

test('shutdownAll：关闭全部会话，之后拒绝新开', async () => {
  const { registry, updated } = createHarness({ maxGlobal: 10 })
  await registry.open({ sessionId: 'sess-1', containerId: 'ctr-1' })
  await registry.open({ sessionId: 'sess-2', containerId: 'ctr-2' })
  assert.equal(registry.shutdownAll('server_shutdown'), 2)
  assert.equal(registry.size, 0)
  assert.deepEqual(
    updated.map((row) => row.close_reason),
    ['server_shutdown', 'server_shutdown'],
  )
  await assert.rejects(registry.open({ sessionId: 'sess-3', containerId: 'ctr-3' }), (err: unknown) => {
    assert.ok(err instanceof TerminalError)
    assert.equal((err as TerminalError).code, 'TERMINAL_DISABLED')
    return true
  })
})
