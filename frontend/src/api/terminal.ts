/**
 * R2 · 交互式终端 WS 地址与帧类型。
 *
 * 写法对齐 `frontend/src/api/index.ts` 的 `taskLogsSocketUrl:237-250`，
 * 但按本轮边界**不改** `api/index.ts`（另一个子代理正在改它），因此这里自带一份地址拼装。
 */

export interface TerminalReadyFrame {
  type: 'ready'
  term_id: string
  shell: string
  cols: number
  rows: number
  /** 路线 A（真 PTY）为 true；路线 B 降级（`docker exec -i`，无 TUI）为 false */
  tty?: boolean
}

export interface TerminalDataFrame {
  type: 'data'
  data: string
}

export interface TerminalExitFrame {
  type: 'exit'
  code: number | null
}

export interface TerminalErrorFrame {
  type: 'error'
  message: string
}

export interface TerminalHeartbeatFrame {
  type: 'heartbeat'
  ts: number
}

export type TerminalServerFrame =
  | TerminalReadyFrame
  | TerminalDataFrame
  | TerminalExitFrame
  | TerminalErrorFrame
  | TerminalHeartbeatFrame

export type TerminalClientFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ping' }

function clampDim(value: number, fallback: number): number {
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.max(1, Math.trunc(value))
}

/** `ws(s)://<host>/api/v1/sessions/:sessionId/terminal/ws?cols=&rows=` */
export function terminalSocketUrl(sessionId: string, cols: number, rows: number): string {
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
  const params = new URLSearchParams()
  params.set('cols', String(clampDim(cols, 80)))
  params.set('rows', String(clampDim(rows, 24)))
  return `${protocol}://${window.location.host}/api/v1/sessions/${encodeURIComponent(
    sessionId,
  )}/terminal/ws?${params.toString()}`
}

export default terminalSocketUrl
