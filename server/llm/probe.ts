/**
 * LLM 端点能力探测（保存端点时自动回填 `context_window`）。
 *
 * 为什么在这里：OpenAI 兼容端点的 `/v1/models` 普遍会带上「这个模型能吃多大上下文」，
 * 各家的字段名还不一样（vLLM `max_model_len`、LM Studio `max_context_length`、
 * 部分网关 `context_length`）。让用户手填 262144 / 1048576 极易手滑，探测一次就够。
 *
 * 口径（按优先级）：
 * 1. `max_model_len`（vLLM：`GET /v1/models` → `data[].max_model_len`）
 * 2. `max_context_length`（LM Studio）
 * 3. `context_length`（部分自建网关）
 * 取第一个**有效正整数**；每个模型各自独立取值，**绝不跨模型借用**。
 *
 * 缓存：成功结果按 `base_url` 缓存 10 分钟（`PROBE_CACHE_TTL_MS`），失败不缓存
 * ——端点刚起来时探测失败是常态，缓存失败值会把用户锁死 10 分钟。时钟可注入
 * （`now`），测试用它验证「10 分钟内第二次不重复请求」。
 *
 * 失败语义：任何异常都收敛成 `{ ok: false, error }`，不抛；调用方（`store.saveProfile`）
 * 只把它当「这次没探到」，保存本身照常成功。
 */

/** 缓存有效期：10 分钟 */
export const PROBE_CACHE_TTL_MS = 10 * 60 * 1000

/** 默认探测超时（端点没起来时不要拖住保存） */
export const DEFAULT_PROBE_TIMEOUT_MS = 8000

/** 上下文窗口候选字段（顺序即优先级） */
export const CONTEXT_WINDOW_FIELDS = [
  'max_model_len',
  'max_context_length',
  'context_length',
] as const

export type ContextWindowField = (typeof CONTEXT_WINDOW_FIELDS)[number]

/** 单个模型探测到的窗口 */
export interface ProbeModelWindow {
  context_window: number
  /** 命中的字段名（`max_model_len` / `max_context_length` / `context_length`） */
  source_field: ContextWindowField
}

/** 探测到的窗口（`detectContextWindowForModel` 的返回值） */
export interface ProbeDetectedWindow {
  context_window: number
  source_field: ContextWindowField
  /** 命中的模型 id（调用方给了 model 时才有） */
  model_id?: string
}

export interface ProbeEndpointInput {
  base_url: string
  api_key?: string | null
  /** 默认 8000ms */
  timeout_ms?: number
  /** 期望回填的模型 id（决定 `detected` 取哪个模型；不给则取第一个带窗口的模型） */
  model?: string | null
  /** 测试注入时钟（默认 `Date.now`） */
  now?: () => number
  /** 测试注入 fetch（默认全局 fetch） */
  fetchImpl?: typeof fetch
}

export interface ProbeEndpointResult {
  ok: boolean
  /** `data[].id`，探到几个给几个（失败时为空数组） */
  models: string[]
  /** 期望模型（或第一个带窗口的模型）的窗口 */
  detected?: ProbeDetectedWindow
  /** 每个模型的窗口（id → 窗口）；只有成功时才有 */
  windows?: Record<string, ProbeModelWindow>
  /** 失败原因（HTTP 非 2xx / 网络错误 / 超时 / 响应体不是 `{data:[]}`） */
  error?: string
}

interface ProbeCacheEntry {
  at: number
  models: string[]
  windows: Record<string, ProbeModelWindow>
}

/** base_url → 探测结果（只存成功） */
const probeCache = new Map<string, ProbeCacheEntry>()

/** 测试用：清空缓存（生产代码不要调） */
export function resetProbeCache(): void {
  probeCache.clear()
}

/** 测试/观测用：当前缓存条数 */
export function probeCacheSize(): number {
  return probeCache.size
}

/** 去掉结尾斜杠（`http://h/v1/` → `http://h/v1`）；空串原样返回 */
export function normalizeProbeBaseUrl(base_url: string | null | undefined): string {
  return String(base_url ?? '')
    .trim()
    .replace(/\/+$/, '')
}

function asWindowValue(raw: unknown): number | null {
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : Number.NaN
  if (!Number.isFinite(n)) return null
  const floored = Math.floor(n)
  return floored >= 1 ? floored : null
}

/** 按字段优先级从一个模型条目里取窗口 */
function pickModelWindow(entry: Record<string, unknown>): ProbeModelWindow | null {
  for (const field of CONTEXT_WINDOW_FIELDS) {
    const value = asWindowValue(entry[field])
    if (value !== null) return { context_window: value, source_field: field }
  }
  return null
}

/**
 * 在探测结果里找**指定模型**自己的窗口。
 *
 * 先精确匹配 `id === model`，再忽略大小写匹配；都没有 → `null`
 * （拿别的模型的窗口回填比不回填更坏：会让 clamp 算出超出真实窗口的请求）。
 */
export function detectContextWindowForModel(
  probe: ProbeEndpointResult | null | undefined,
  model: string | null | undefined,
): ProbeDetectedWindow | null {
  const wanted = String(model ?? '').trim()
  const windows = probe?.windows ?? {}
  const ids = Object.keys(windows)
  if (ids.length === 0) return null
  if (!wanted) return null
  let hit = ids.find((id) => id === wanted)
  if (!hit) {
    const lower = wanted.toLowerCase()
    hit = ids.find((id) => id.toLowerCase() === lower)
  }
  if (!hit) return null
  const window = windows[hit]
  if (!window) return null
  return { ...window, model_id: hit }
}

async function fetchModels(input: {
  url: string
  api_key?: string | null
  timeout_ms: number
  fetchImpl: typeof fetch
}): Promise<{ ok: true; body: unknown } | { ok: false; error: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeout_ms)
  // Node 的 timers 默认不阻止事件循环退出；测试里显式 clearTimeout
  const headers: Record<string, string> = { accept: 'application/json' }
  const key = String(input.api_key ?? '').trim()
  if (key) headers.authorization = `Bearer ${key}`
  try {
    const response = await input.fetchImpl(input.url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    })
    if (!response.ok) {
      return { ok: false, error: `GET ${input.url} → HTTP ${response.status}` }
    }
    let body: unknown
    try {
      body = await response.json()
    } catch {
      return { ok: false, error: `GET ${input.url} → 响应不是合法 JSON` }
    }
    return { ok: true, body }
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, error: `探测超时（>${input.timeout_ms}ms）` }
    }
    const message = (err as Error)?.message ?? String(err)
    return { ok: false, error: `GET ${input.url} 失败：${message}` }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 探测 `{base_url}/models`，给出模型列表与各模型的上下文窗口。
 *
 * 永不抛（网络/JSON/结构错误都进 `error`）；成功结果按 `base_url` 缓存 10 分钟。
 */
export async function probeEndpointModels(
  input: ProbeEndpointInput,
): Promise<ProbeEndpointResult> {
  const base = normalizeProbeBaseUrl(input.base_url)
  if (!base) return { ok: false, models: [], error: 'base_url 不能为空' }
  const now = input.now ?? Date.now
  const clock = now()

  const cached = probeCache.get(base)
  if (cached && clock - cached.at < PROBE_CACHE_TTL_MS) {
    return toResult(cached.models, cached.windows, input.model)
  }

  const url = `${base}/models`
  const timeout_ms =
    typeof input.timeout_ms === 'number' && Number.isFinite(input.timeout_ms) && input.timeout_ms > 0
      ? Math.floor(input.timeout_ms)
      : DEFAULT_PROBE_TIMEOUT_MS
  const fetchImpl = input.fetchImpl ?? fetch
  const fetched = await fetchModels({
    url,
    api_key: input.api_key,
    timeout_ms,
    fetchImpl,
  })
  if (!fetched.ok) return { ok: false, models: [], error: fetched.error }

  const body = fetched.body
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) {
    return { ok: false, models: [], error: `GET ${url} → 响应缺少 data[] 数组` }
  }

  const models: string[] = []
  const windows: Record<string, ProbeModelWindow> = {}
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue
    const entry = raw as Record<string, unknown>
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id) continue
    if (!models.includes(id)) models.push(id)
    const window = pickModelWindow(entry)
    if (window && !windows[id]) windows[id] = window
  }

  // 失败（探到模型但都没有窗口字段）也算成功响应，照样缓存：端点能力不会 10 分钟内变
  probeCache.set(base, { at: clock, models, windows })
  return toResult(models, windows, input.model)
}

function toResult(
  models: string[],
  windows: Record<string, ProbeModelWindow>,
  model: string | null | undefined,
): ProbeEndpointResult {
  const base: ProbeEndpointResult = {
    ok: true,
    models,
    windows: { ...windows },
  }
  const forModel = detectContextWindowForModel(base, model)
  if (forModel) {
    base.detected = forModel
    return base
  }
  // 指定了模型但端点没报它的窗口 → 不猜（拿别的模型的窗口回填比不回填更坏）
  if (String(model ?? '').trim()) return base
  // 没指定模型 → 取第一个带窗口的模型，仅供 UI 提示
  const firstId = Object.keys(windows)[0]
  if (firstId) {
    const first = windows[firstId]
    if (first) base.detected = { ...first, model_id: firstId }
  }
  return base
}
