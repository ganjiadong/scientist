/**
 * R1 测试基础设施：用 node:http 造假端点（不引第三方 mock 库）
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'

export interface RecordedRequest {
  method: string
  url: string
  headers: http.IncomingHttpHeaders
  body: Record<string, unknown>
  rawBody: string
}

export interface Reply {
  status?: number
  headers?: Record<string, string>
  body?: string
  /** 按顺序分片写出（流式） */
  chunks?: string[]
  chunkDelayMs?: number
  delayMs?: number
  /** 收到请求后永不返回（测试取消） */
  hang?: boolean
}

export interface FakeServer {
  baseUrl: string
  requests: RecordedRequest[]
  close: () => Promise<void>
}

export async function startFakeServer(
  handler: (req: RecordedRequest, index: number) => Reply,
): Promise<FakeServer> {
  const requests: RecordedRequest[] = []
  const sockets = new Set<Socket>()
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c.toString()
    })
    req.on('end', () => {
      let parsed: Record<string, unknown> = {}
      try {
        parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      } catch {
        parsed = {}
      }
      const recorded: RecordedRequest = {
        method: req.method ?? 'POST',
        url: req.url ?? '/',
        headers: req.headers,
        body: parsed,
        rawBody: raw,
      }
      requests.push(recorded)
      const reply = handler(recorded, requests.length - 1)
      if (reply.hang) return
      const write = () => {
        res.writeHead(reply.status ?? 200, {
          'content-type': 'application/json',
          ...(reply.chunks ? { 'content-type': 'text/event-stream' } : {}),
          ...(reply.headers ?? {}),
        })
        if (reply.chunks) {
          let i = 0
          const next = () => {
            if (i >= reply.chunks!.length) {
              res.end()
              return
            }
            res.write(reply.chunks![i])
            i += 1
            setTimeout(next, reply.chunkDelayMs ?? 0)
          }
          next()
          return
        }
        res.end(reply.body ?? '')
      }
      if (reply.delayMs && reply.delayMs > 0) setTimeout(write, reply.delayMs)
      else write()
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export function openAiChatBody(text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 'chatcmpl_test',
    object: 'chat.completion',
    model: 'test-model',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    ...extra,
  })
}

export function sseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`
}

export const SSE_DONE = 'data: [DONE]\n\n'