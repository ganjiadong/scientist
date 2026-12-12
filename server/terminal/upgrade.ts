/**
 * R2 · 终端 WS upgrade 分流（纯函数，`server.ts` 只负责接线）。
 *
 * 路由：`GET /api/v1/sessions/:sessionId/terminal/ws?cols=&rows=`
 * 开关：`PAPER_FACTORY_TERMINAL_ENABLED`（默认 `0`）——关闭时对匹配到该路径的请求
 * 直接回 `404 Not Found` + destroy，不泄露端点存在（见 01-target-architecture.md §5.2）。
 *
 * 这里不 import `express`/`ws`，因此可以在单测里用一个记录写入的假 socket 验证全部拒绝分支。
 */

export const TERMINAL_ENABLED_ENV = 'PAPER_FACTORY_TERMINAL_ENABLED'
export const TERMINAL_WS_PATH_PATTERN = /^\/api\/v1\/sessions\/([^/]+)\/terminal\/ws$/

/** `1 / true / yes / on` 视为开启，其余（含未设置）一律关闭。 */
export function isTerminalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env[TERMINAL_ENABLED_ENV] ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/** 匹配则返回解码后的 sessionId，否则 null。 */
export function matchTerminalPath(pathname: string): string | null {
  const matched = TERMINAL_WS_PATH_PATTERN.exec(pathname)
  if (!matched) return null
  try {
    return decodeURIComponent(matched[1] ?? '')
  } catch {
    return null
  }
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  403: 'Forbidden',
  404: 'Not Found',
}

export interface UpgradeSocketLike {
  write(chunk: string): unknown
  destroy(): unknown
}

/** 直接写最小 HTTP 响应并销毁 socket（upgrade 阶段没有 express 可用）。 */
export function rejectUpgrade(socket: UpgradeSocketLike, status: number): void {
  const text = STATUS_TEXT[status] ?? 'Error'
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  } catch {
    /* ignore write on closed socket */
  }
  try {
    socket.destroy()
  } catch {
    /* ignore */
  }
}

export type TerminalUpgradeDecision =
  | { kind: 'not_terminal' }
  | { kind: 'accepted'; sessionId: string; containerId: string }
  | { kind: 'rejected'; status: number; reason: string }

/**
 * 纯判定：不写 socket、不握手。
 * - 路径不匹配 → `not_terminal`（交给后续路由）
 * - 开关关闭 / session 未知 / session 无容器 → `rejected`
 */
export function decideTerminalUpgrade(input: {
  pathname: string
  enabled: boolean
  resolveContainerId: (sessionId: string) => string | null
}): TerminalUpgradeDecision {
  const sessionId = matchTerminalPath(input.pathname)
  if (sessionId === null) return { kind: 'not_terminal' }
  if (!input.enabled) return { kind: 'rejected', status: 404, reason: 'terminal_disabled' }
  if (!sessionId) return { kind: 'rejected', status: 404, reason: 'session_not_found' }
  const containerId = input.resolveContainerId(sessionId)
  if (!containerId) return { kind: 'rejected', status: 404, reason: 'session_container_missing' }
  return { kind: 'accepted', sessionId, containerId }
}

/**
 * upgrade 分支入口：返回 `true` 表示「这条路径归终端管」（无论接受还是拒绝），
 * 调用方应立即 `return`，不再往下匹配其他 WS 路由。
 */
export function handleTerminalUpgrade(params: {
  pathname: string
  enabled: boolean
  socket: UpgradeSocketLike
  resolveContainerId: (sessionId: string) => string | null
  accept: (sessionId: string, containerId: string) => void
  log?: (message: string) => void
}): boolean {
  const decision = decideTerminalUpgrade({
    pathname: params.pathname,
    enabled: params.enabled,
    resolveContainerId: params.resolveContainerId,
  })
  if (decision.kind === 'not_terminal') return false
  if (decision.kind === 'rejected') {
    params.log?.(`[terminal] 拒绝 upgrade（${decision.status} ${decision.reason}）：${params.pathname}`)
    rejectUpgrade(params.socket, decision.status)
    return true
  }
  params.accept(decision.sessionId, decision.containerId)
  return true
}
