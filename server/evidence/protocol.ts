/**
 * R3 · 协议一致性与可比较性（§3.5）
 *
 * protocol_hash 的每个输入都必须由宿主测量：split / seed 来自真实输出标记，
 * eval_script_sha 来自工作区文件内容，dataset_id 来自 config，metric_def 来自指标定义。
 * **不给 LLM 任何参与计算的入口。**
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ProtocolContext } from './types'

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

export function newEvidenceId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`
}

/** 按键排序后的稳定 JSON（config_hash / protocol_hash 的可复现序列化） */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null)
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, v]) => `${JSON.stringify(key)}:${stableJson(v)}`)
  return `{${entries.join(',')}}`
}

/**
 * protocol_hash = sha256(JSON.stringify({split, seed, eval_script_sha, dataset_id, metric_def}))
 * 字段顺序固定（规范要求），不要改成任意顺序。
 */
export function computeProtocolHash(ctx: ProtocolContext): string {
  const payload = {
    split: ctx.split,
    seed: ctx.seed,
    eval_script_sha: ctx.eval_script_sha,
    dataset_id: ctx.dataset_id,
    metric_def: { name: ctx.metric_name, higher_is_better: ctx.higher_is_better },
  }
  return sha256Hex(JSON.stringify(payload))
}

/** 评测入口候选（§3.8 的固定入口在 R6 之后变成 /opt/pf/eval_entry.py；本轮做工作区探测） */
export const EVAL_SCRIPT_CANDIDATES = [
  'eval.py',
  'evaluate.py',
  'eval/main.py',
  'scripts/eval.py',
  'workspace/eval.py',
  'workspace/evaluate.py',
]

/** 配置候选（通道 B 的 metrics.json 会带 config 字段，优先用它的值） */
export const CONFIG_CANDIDATES = [
  'config.yaml',
  'config.yml',
  'configs/base.yaml',
  'configs/base.yml',
  'configs/base.json',
  'workspace/config.yaml',
]

/** 安全读文件（只读、限制大小；读不到返回 null） */
export function readWorkspaceText(rootDir: string, relPath: string): string | null {
  if (!relPath) return null
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!cleaned || cleaned.includes('\0') || cleaned.split('/').includes('..')) return null
  const abs = path.resolve(rootDir, cleaned)
  const root = path.resolve(rootDir)
  if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) return null
  try {
    const stat = fs.statSync(abs)
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null
    return fs.readFileSync(abs, 'utf-8')
  } catch {
    return null
  }
}

/** 探测评测入口文件的内容 sha；探测不到返回空串（不编造） */
export function detectEvalScriptSha(rootDir: string): string {
  for (const rel of EVAL_SCRIPT_CANDIDATES) {
    const text = readWorkspaceText(rootDir, rel)
    if (text !== null) return sha256Hex(text)
  }
  return ''
}

/** 从 config 文本里读数据集标识（缺省 'unknown'） */
export function extractDatasetId(configText: string | null): string {
  if (!configText) return 'unknown'
  const match = /(?:^|\n)\s*(?:dataset|dataset_id|dataset_name|data)\s*[:=]\s*["']?([\w./@-]+)/i.exec(
    configText,
  )
  return match ? match[1] : 'unknown'
}

export interface ConfigSnapshot {
  config_hash: string
  dataset_id: string
  /** 参与 hash 的相对路径（排序后） */
  paths: string[]
}

/**
 * config_hash：把参与实验的配置文件按「路径 → 内容 sha256」排序后 JSON 化再取 sha256。
 * 一份配置都探测不到时返回 sha256('{}') 并在证据里记 config_missing（不伪造哈希）。
 */
export function computeConfigSnapshot(rootDir: string, extraPaths: string[] = []): ConfigSnapshot {
  const candidates = [...new Set([...extraPaths, ...CONFIG_CANDIDATES])]
  const map: Record<string, string> = {}
  let datasetId = 'unknown'
  for (const rel of candidates) {
    if (!rel) continue
    const text = readWorkspaceText(rootDir, rel)
    if (text === null) continue
    map[rel.replace(/\\/g, '/')] = sha256Hex(text)
    if (datasetId === 'unknown') datasetId = extractDatasetId(text)
  }
  const paths = Object.keys(map).sort()
  return {
    config_hash: sha256Hex(stableJson(map)),
    dataset_id: datasetId,
    paths,
  }
}
