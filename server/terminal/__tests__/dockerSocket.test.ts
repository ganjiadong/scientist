/**
 * R2 · `server/terminal/dockerSocket.ts` 单测（不依赖真实 docker）。
 *
 * 用 `net.createServer({ path })` 起一个假 UDS（Windows 上退化为命名管道），
 * 断言请求行 / 头 / JSON body、`resize` 的 query 顺序，以及 `upgrade` 之后的裸字节透传。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DockerSocketClient, DockerSocketError } from '../dockerSocket'

interface CapturedRequest {
  method: string
  path: string
  headers: Record<string, string>
  body: string
}

interface FakeReply {
  status: number
  body?: string
  /** 回 `101 Switching Protocols` 并进入裸字节回显模式 */
  upgrade?: boolean
}

interface FakeDocker {
  socketPath: string
  requests: CapturedRequest[]
  close: () => Promise<void>
}

/** Linux/macOS 用真实 UDS 路径；Windows 的 libuv 只支持命名管道 */
function socketPathFor(name: string): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\pf-term-${process.pid}-${name}`
  }
  return path.join(os.tmpdir(), `pf-term-${process.pid}-${name}.sock`)
}

function startFakeDockerSocket(
  name: string,
  respond: (request: CapturedRequest) => FakeReply,
): Promise<FakeDocker> {
  const socketPath = socketPathFor(name)
  const requests: CapturedRequest[] = []
  const connections = new Set<net.Socket>()

  const parseHead = (head: string) => {
    const lines = head.split('\r\n')
    const [method, target] = (lines[0] ?? '').split(' ')
    const headers: Record<string, string> = {}
    for (const line of lines.slice(1)) {
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
    }
    return { method: method ?? '', target: target ?? '', headers }
  }

  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    let handled = false
    let upgraded = false
    socket.on('error', () => undefined)
    socket.on('data', (chunk: Buffer) => {
      if (upgraded) {
        // 升级之后：裸字节原样回显（模拟 Tty:true 的 exec 双向流）
        socket.write(chunk)
        return
      }
      buffer = Buffer.concat([buffer, chunk])
      const headEnd = buffer.indexOf('\r\n\r\n')
      if (headEnd < 0 || handled) return
      const { method, target, headers } = parseHead(buffer.subarray(0, headEnd).toString('utf-8'))
      const contentLength = Number(headers['content-length'] ?? 0)
      const bodyBuf = buffer.subarray(headEnd + 4)
      if (bodyBuf.length < contentLength) return
      handled = true

      const request: CapturedRequest = {
        method,
        path: target,
        headers,
        body: bodyBuf.subarray(0, contentLength).toString('utf-8'),
      }
      requests.push(request)
      const reply = respond(request)

      if (reply.upgrade) {
        socket.write(
          `HTTP/1.1 ${reply.status} UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n${
            reply.body ?? ''
          }`,
        )
        upgraded = true
        return
      }
      const body = reply.body ?? ''
      const reason = reply.status === 200 ? 'OK' : reply.status === 201 ? 'Created' : 'Not Found'
      socket.write(
        `HTTP/1.1 ${reply.status} ${reason}\r\n` +
          'Content-Type: application/json\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' +
          body,
      )
      socket.end()
    })
  })
  server.on('connection', (socket) => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
  })

  return new Promise<FakeDocker>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      resolve({
        socketPath,
        requests,
        close: () =>
          new Promise<void>((done) => {
            for (const socket of connections) socket.destroy()
            server.close(() => {
              if (process.platform !== 'win32') {
                try {
                  fs.rmSync(socketPath, { force: true })
                } catch {
                  /* ignore */
                }
              }
              done()
            })
          }),
      })
    })
  })
}

test('createExec：POST /containers/{id}/exec，body 带 Tty/Cmd/Env', async () => {
  const fake = await startFakeDockerSocket('create', () => ({
    status: 201,
    body: JSON.stringify({ Id: 'exec-1' }),
  }))
  try {
    const client = new DockerSocketClient({ socketPath: fake.socketPath })
    const execId = await client.createExec('container-1', {
      cmd: ['/bin/bash', '-l'],
      cols: 120,
      rows: 40,
    })
    assert.equal(execId, 'exec-1')

    assert.equal(fake.requests.length, 1)
    const req = fake.requests[0]!
    assert.equal(req.method, 'POST')
    assert.equal(req.path, '/containers/container-1/exec')
    assert.equal(req.headers['content-type'], 'application/json')
    const body = JSON.parse(req.body) as Record<string, unknown>
    assert.equal(body.AttachStdin, true)
    assert.equal(body.AttachStdout, true)
    assert.equal(body.AttachStderr, true)
    assert.equal(body.Tty, true)
    assert.deepEqual(body.Cmd, ['/bin/bash', '-l'])
    assert.deepEqual(body.Env, ['COLUMNS=120', 'LINES=40'])
  } finally {
    await fake.close()
  }
})

test('createExec：缺少 Id 时归一成 BAD_RESPONSE', async () => {
  const fake = await startFakeDockerSocket('create-bad', () => ({ status: 201, body: '{}' }))
  try {
    const client = new DockerSocketClient({ socketPath: fake.socketPath })
    await assert.rejects(client.createExec('c1', { cmd: ['/bin/sh'] }), (err: unknown) => {
      assert.ok(err instanceof DockerSocketError)
      assert.equal((err as DockerSocketError).code, 'BAD_RESPONSE')
      return true
    })
  } finally {
    await fake.close()
  }
})

test('resizeExec：POST /exec/{id}/resize?w=<cols>&h=<rows>（query 顺序固定）', async () => {
  const fake = await startFakeDockerSocket('resize', () => ({ status: 200, body: '' }))
  try {
    const client = new DockerSocketClient({ socketPath: fake.socketPath })
    await client.resizeExec('exec-9', 132, 43)
    const req = fake.requests[0]!
    assert.equal(req.method, 'POST')
    assert.equal(req.path, '/exec/exec-9/resize?w=132&h=43')
  } finally {
    await fake.close()
  }
})

test('inspectExec：GET /exec/{id}/json 取 ExitCode', async () => {
  const fake = await startFakeDockerSocket('inspect', () => ({
    status: 200,
    body: JSON.stringify({ Running: false, ExitCode: 3 }),
  }))
  try {
    const client = new DockerSocketClient({ socketPath: fake.socketPath })
    const info = await client.inspectExec('exec-5')
    assert.equal(info.ExitCode, 3)
    assert.equal(info.Running, false)
    const req = fake.requests[0]!
    assert.equal(req.method, 'GET')
    assert.equal(req.path, '/exec/exec-5/json')
  } finally {
    await fake.close()
  }
})

test('Docker 404 归一成 DockerSocketError(code=EXEC_NOT_FOUND)', async () => {
  const fake = await startFakeDockerSocket('notfound', () => ({
    status: 404,
    body: JSON.stringify({ message: 'No such exec' }),
  }))
  try {
    const client = new DockerSocketClient({ socketPath: fake.socketPath })
    await assert.rejects(client.startExec('missing-exec'), (err: unknown) => {
      assert.ok(err instanceof DockerSocketError)
      assert.equal((err as DockerSocketError).code, 'EXEC_NOT_FOUND')
      assert.equal((err as DockerSocketError).status, 404)
      return true
    })
  } finally {
    await fake.close()
  }
})

test('startExec：upgrade 握手后用裸 socket 双向透传字节', async () => {
  const fake = await startFakeDockerSocket('upgrade', () => ({ status: 101, upgrade: true }))
  const client = new DockerSocketClient({ socketPath: fake.socketPath })
  const stream = await client.startExec('exec-7')
  try {
    const req = fake.requests[0]!
    assert.equal(req.method, 'POST')
    assert.equal(req.path, '/exec/exec-7/start')
    // 头部大小写由 http 解析器决定（Node 的 rawHeaders 保留原样），这里统一小写后比对
    const lower = (v: unknown) => String(v).toLowerCase()
    assert.equal(lower(req.headers['connection'] ?? req.headers['Connection']), 'upgrade')
    assert.equal(lower(req.headers['upgrade'] ?? req.headers['Upgrade']), 'tcp')
    assert.deepEqual(JSON.parse(req.body), { Detach: false, Tty: true })

    const echoed = new Promise<string>((resolve) => {
      stream.once('data', (chunk: Buffer) => resolve(chunk.toString('utf-8')))
    })
    stream.write('echo hi\n')
    assert.equal(await echoed, 'echo hi\n')
  } finally {
    try {
      stream.destroy()
    } catch {
      /* ignore */
    }
    await fake.close()
  }
})

test('socket 不存在时归一成 DOCKER_SOCKET_UNAVAILABLE', async () => {
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\pf-term-missing-${process.pid}`
      : path.join(os.tmpdir(), `pf-term-missing-${process.pid}.sock`)
  const client = new DockerSocketClient({ socketPath, timeoutMs: 2000 })
  await assert.rejects(client.inspectExec('exec-1'), (err: unknown) => {
    assert.ok(err instanceof DockerSocketError)
    assert.equal((err as DockerSocketError).code, 'DOCKER_SOCKET_UNAVAILABLE')
    return true
  })
})
