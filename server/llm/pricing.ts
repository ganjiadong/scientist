/**
 * R5 · 计价表（规格 §3.8 / D28）
 *
 * 价格配置在 `server/llm/pricing.json`（可编辑，**不硬编码**）：
 * `{ model_pattern: { input_per_1m, output_per_1m, cached_input_per_1m? } }`。
 * 未知模型按 `default` 计价并在 UI 标「估算」（`estimated: true`）。
 * 表标注 `updated_at`；超过 90 天由 UI 提示「价格可能过期」。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LlmUsage } from './types'

export interface ModelPrice {
  input_per_1m: number
  output_per_1m: number
  cached_input_per_1m?: number
}

export interface PricingTable {
  updated_at: string
  currency: 'USD'
  unit: 'per_1m_tokens'
  default: ModelPrice & { estimated?: boolean }
  models: Record<string, ModelPrice>
}

export interface PriceResolution {
  price: ModelPrice
  /** 命中的键名（未命中 = null） */
  matched: string | null
  /** true = 走 default，价格是估算 */
  estimated: boolean
  updated_at: string
  /** 表是否超过 90 天（UI 提示「价格可能过期」） */
  stale: boolean
}

const PRICE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const PRICING_FILE = path.join(PRICE_DIR, 'pricing.json')
/** 超过这个天数提示「价格可能过期」 */
export const PRICING_STALE_DAYS = 90

const FALLBACK_PRICE: ModelPrice = { input_per_1m: 3, output_per_1m: 15, cached_input_per_1m: 0.3 }

let cached: PricingTable | null = null

function normalizeRow(row: Record<string, unknown>): ModelPrice | null {
  const input = Number(row.input_per_1m)
  const output = Number(row.output_per_1m)
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null
  const price: ModelPrice = { input_per_1m: input, output_per_1m: output }
  const cachedInput = Number(row.cached_input_per_1m)
  if (Number.isFinite(cachedInput) && cachedInput >= 0) price.cached_input_per_1m = cachedInput
  return price
}

/** 读表（进程内缓存；`reload=true` 强制重读，便于运维改表不重启） */
export function loadPricingTable(reload = false): PricingTable {
  if (cached && !reload) return cached
  try {
    const raw = JSON.parse(fs.readFileSync(PRICING_FILE, 'utf-8')) as Record<string, unknown>
    const models: Record<string, ModelPrice> = {}
    const source = (raw.models ?? {}) as Record<string, Record<string, unknown>>
    for (const [key, row] of Object.entries(source)) {
      const price = normalizeRow(row ?? {})
      if (price) models[key] = price
    }
    const defaultRow = normalizeRow((raw.default ?? {}) as Record<string, unknown>) ?? FALLBACK_PRICE
    cached = {
      updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : '',
      currency: 'USD',
      unit: 'per_1m_tokens',
      default: defaultRow,
      models,
    }
    return cached
  } catch {
    cached = {
      updated_at: '',
      currency: 'USD',
      unit: 'per_1m_tokens',
      default: FALLBACK_PRICE,
      models: {},
    }
    return cached
  }
}

export function isPricingStale(updatedAt: string, now = Date.now()): boolean {
  if (!updatedAt) return true
  const at = Date.parse(updatedAt)
  if (!Number.isFinite(at)) return true
  return now - at > PRICING_STALE_DAYS * 24 * 60 * 60 * 1000
}

/**
 * 解析模型价格：最长前缀匹配（大小写不敏感）→ 命中即用；未命中走 `default` 并标估算。
 * 最长匹配保证 `gpt-4o-mini` 不会误命中 `gpt-4o`。
 */
export function resolvePrice(
  model: string,
  table: PricingTable = loadPricingTable(),
): PriceResolution {
  const id = (model ?? '').trim().toLowerCase()
  let matchedKey: string | null = null
  if (id) {
    for (const key of Object.keys(table.models)) {
      const lower = key.toLowerCase()
      const hit = id === lower || id.startsWith(lower) || id.includes(lower)
      if (!hit) continue
      if (!matchedKey || key.length > matchedKey.length) matchedKey = key
    }
  }
  const price = matchedKey ? table.models[matchedKey] : table.default
  return {
    price,
    matched: matchedKey,
    estimated: !matchedKey,
    updated_at: table.updated_at,
    stale: isPricingStale(table.updated_at),
  }
}

/**
 * 一次调用的美元成本：
 * - 未命中缓存的输入 token 按 `input_per_1m`；
 * - 命中缓存的输入 token 按 `cached_input_per_1m`（缺省 = input 单价，保守不低估）；
 * - 输出 token 按 `output_per_1m`。
 */
export function usageCostUsd(usage: LlmUsage, price: ModelPrice): number {
  const cached = Math.max(0, usage.cached_input_tokens ?? 0)
  const inputTotal = Math.max(0, usage.input_tokens ?? 0)
  const uncached = Math.max(0, inputTotal - cached)
  const cachedRate = price.cached_input_per_1m ?? price.input_per_1m
  const cost =
    (uncached / 1_000_000) * price.input_per_1m +
    (cached / 1_000_000) * cachedRate +
    (Math.max(0, usage.output_tokens ?? 0) / 1_000_000) * price.output_per_1m
  // 保留 6 位（$0.000001 精度），避免浮点尾巴进事件流
  return Math.round(cost * 1_000_000) / 1_000_000
}

export interface StepCost {
  prompt_tokens: number
  completion_tokens: number
  cached_tokens: number
  cost_usd: number
  estimated: boolean
  model: string
  price_updated_at: string
  price_stale: boolean
}

/** 步骤成本（`pipeline_steps` 的四列来源） */
export function stepCost(
  model: string,
  usage: LlmUsage,
  table: PricingTable = loadPricingTable(),
): StepCost {
  const resolution = resolvePrice(model, table)
  return {
    prompt_tokens: Math.max(0, usage.input_tokens ?? 0),
    completion_tokens: Math.max(0, usage.output_tokens ?? 0),
    cached_tokens: Math.max(0, usage.cached_input_tokens ?? 0),
    cost_usd: usageCostUsd(usage, resolution.price),
    estimated: resolution.estimated,
    model,
    price_updated_at: resolution.updated_at,
    price_stale: resolution.stale,
  }
}