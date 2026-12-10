/**
 * 统一 fetch 封装。
 *
 * 约定：
 * - 全部请求同源（dev 走 Vite `/api` 代理，prod 由 FastAPI 单端口托管），
 *   因此永远带 `credentials: 'include'`，鉴权完全依赖服务端签发的 HttpOnly Cookie；
 * - 401 → 触发一次全局「会话失效」回调（App 会切回登录页）；
 * - 403 → 若命中 IP 白名单拦截（`forbidden: source address not allowed`）则单独标记，
 *   页面需要明确提示「来源 IP 不在白名单内」，而不是笼统的网络错误。
 */

export type ApiErrorKind = 'unauthorized' | 'ip-blocked' | 'http' | 'network'

export class ApiError extends Error {
  readonly status: number
  readonly detail: unknown
  readonly kind: ApiErrorKind

  constructor(status: number, message: string, detail: unknown, kind: ApiErrorKind) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
    this.kind = kind
  }

  get isUnauthorized(): boolean {
    return this.kind === 'unauthorized'
  }

  get isIpBlocked(): boolean {
    return this.kind === 'ip-blocked'
  }

  /** 取后端 422 的 detail 对象（如挂载白名单 violations） */
  get detailObject(): Record<string, unknown> | null {
    return this.detail && typeof this.detail === 'object' ? (this.detail as Record<string, unknown>) : null
  }
}

const IP_BLOCKED_HINT = 'source address not allowed'
const unauthorizedListeners = new Set<() => void>()

/** 注册 401 全局回调（返回取消订阅函数）。 */
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener)
  return () => unauthorizedListeners.delete(listener)
}

function notifyUnauthorized(): void {
  unauthorizedListeners.forEach((listener) => {
    try {
      listener()
    } catch {
      /* 监听器异常不影响请求流程 */
    }
  })
}

function detailMessage(status: number, detail: unknown): string {
  if (typeof detail === 'string' && detail.trim()) return detail
  if (detail && typeof detail === 'object') {
    const record = detail as Record<string, unknown>
    const message = record.message ?? record.detail ?? record.reason
    if (typeof message === 'string' && message.trim()) return message
  }
  return `请求失败（HTTP ${status}）`
}

export interface RequestOptions {
  method?: string
  json?: unknown
  query?: Record<string, string | number | boolean | null | undefined>
  signal?: AbortSignal
}

function buildQuery(query?: RequestOptions['query']): string {
  if (!query) return ''
  const params = new URLSearchParams()
  Object.entries(query).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return
    params.set(key, String(value))
  })
  const text = params.toString()
  return text ? `?${text}` : ''
}

/** 发起一次同源 JSON 请求；非 2xx 一律抛 {@link ApiError}。 */
export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', json, query, signal } = options
  const headers: Record<string, string> = { Accept: 'application/json' }
  const init: RequestInit = { method, credentials: 'include', headers, signal }
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(json)
  }

  let response: Response
  try {
    response = await fetch(`${path}${buildQuery(query)}`, init)
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw error
    throw new ApiError(0, `网络不可达：${(error as Error)?.message ?? '未知错误'}`, null, 'network')
  }

  const text = await response.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text
    }
  }

  if (response.ok) {
    return parsed as T
  }

  const detail =
    parsed && typeof parsed === 'object' && 'detail' in (parsed as Record<string, unknown>)
      ? (parsed as Record<string, unknown>).detail
      : parsed

  if (response.status === 401) {
    notifyUnauthorized()
    throw new ApiError(401, detailMessage(401, detail), detail, 'unauthorized')
  }
  if (response.status === 403) {
    const message = detailMessage(403, detail)
    const blocked = message.includes(IP_BLOCKED_HINT)
    throw new ApiError(403, message, detail, blocked ? 'ip-blocked' : 'http')
  }
  throw new ApiError(response.status, detailMessage(response.status, detail), detail, 'http')
}

/** 把任意异常转成可展示文案。 */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.isIpBlocked) return `来源 IP 不在白名单内：${error.message}`
    return error.message
  }
  if (error instanceof Error) return error.message
  return String(error)
}
