/**
 * R5 · 指令分层（规格 §3.5）—— 等价于 Codex 的 `AGENTS.md`
 *
 * 查找顺序（后覆盖前，全部拼接；单文件 8KB、总 32KB）：
 * 1. `<storage>/share/AGENTS.md`（实验室级通用规范）
 * 2. `<task_dir>/AGENTS.md`（任务级；自任务目录向上查到 storage 根，不越过根）
 * 3. `<task_dir>/AGENTS.override.md`（本任务的人类覆盖，优先级最高）
 * 4. 角色级 `server/roles/prompts/<role_id>.md` 的 front-matter `instructions:`
 *
 * **超限报错并拒绝启动该步**（不静默截断——Codex 在这里是给 `PROJECT_DOC_BUDGET_GUIDANCE`
 * 提示后报错的）。变更检测：记文件 sha，内容变了就推 `project_instructions_changed`。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** 单文件上限（8KB） */
export const PROJECT_DOC_FILE_MAX_BYTES = 8192
/** 总上限（`PAPER_FACTORY_PROJECT_DOC_MAX_BYTES`，默认 32KB） */
export const PROJECT_DOC_MAX_BYTES = 32768
export const PROJECT_DOC_MAX_BYTES_ENV = 'PAPER_FACTORY_PROJECT_DOC_MAX_BYTES'
/** 分层文件名 */
export const AGENTS_FILE = 'AGENTS.md'
export const AGENTS_OVERRIDE_FILE = 'AGENTS.override.md'

export type ProjectInstructionSource = 'share' | 'task' | 'override' | 'role'

export interface ProjectInstructionLayer {
  source: ProjectInstructionSource
  /** 绝对路径（role 层为空串） */
  path: string
  sha: string
  bytes: number
  text: string
}

export interface ProjectInstructions {
  layers: ProjectInstructionLayer[]
  /** 拼接后的完整指令文本（层间用标题分隔） */
  text: string
  total_bytes: number
  /** 与上一次记录的 sha 相比有变化的层（空数组 = 无变化） */
  changed: Array<{ path: string; sha: string; previous_sha: string | null }>
}

/** 超限错误：带文件与预算，**不静默截断** */
export class ProjectDocBudgetError extends Error {
  readonly file: string
  readonly bytes: number
  readonly limit: number
  constructor(file: string, bytes: number, limit: number) {
    super(
      `项目指令超限：${file} 为 ${bytes} 字节 > 上限 ${limit} 字节。` +
        '请精简 AGENTS.md（把细节移到代码注释或任务描述里）后重试；宿主不会静默截断。',
    )
    this.name = 'ProjectDocBudgetError'
    this.file = file
    this.bytes = bytes
    this.limit = limit
  }
}

export function resolveProjectDocMaxBytes(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number(env[PROJECT_DOC_MAX_BYTES_ENV])
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : PROJECT_DOC_MAX_BYTES
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function readDocFile(file: string): { text: string; bytes: number; sha: string } | null {
  try {
    if (!fs.existsSync(file)) return null
    const stat = fs.statSync(file)
    if (!stat.isFile()) return null
    const text = fs.readFileSync(file, 'utf-8')
    const bytes = Buffer.byteLength(text, 'utf8')
    return { text, bytes, sha: sha256(text) }
  } catch {
    return null
  }
}

/**
 * 任务目录 → storage 根的目录链（**不越过根**）。
 * 返回由外到内（storage 根在前、任务目录在后），保证「后覆盖前」的拼接顺序。
 */
export function instructionDirs(taskDir: string | null, storageRoot: string | null): string[] {
  if (!taskDir) return storageRoot ? [storageRoot] : []
  const root = storageRoot ? path.resolve(storageRoot) : null
  const start = path.resolve(taskDir)
  const chain: string[] = []
  let current = start
  while (true) {
    chain.unshift(current)
    const parent = path.dirname(current)
    if (parent === current) break
    if (root && !isInside(root, current)) break
    if (root && current === root) break
    current = parent
    if (!root && chain.length > 6) break
  }
  // storage 根不一定是任务目录的祖先（典型布局：<storage>/share 与 <storage>/tasks/<id> 并列），
  // 但它永远是最外层：显式补在最前面，保证 share 级规范不会被漏读。
  if (root && !chain.includes(root)) chain.unshift(root)
  return chain
}

export interface LoadProjectInstructionsInput {
  /** storage 根（`<storage>`）；缺省只读任务目录 */
  storage_root?: string | null
  /** 任务目录（`<task_dir>`） */
  task_dir?: string | null
  /** 角色 front-matter 的 `instructions:` */
  role_instructions?: string | null
  /** 上一次的 sha 记录（`<path>` → sha）用于变更检测 */
  previous_sha?: Record<string, string> | null
  max_bytes?: number | null
  file_max_bytes?: number | null
  env?: Record<string, string | undefined>
}

/**
 * 加载分层指令。任一文件超 **单文件** 或 **总量** 上限 → 抛 `ProjectDocBudgetError`
 * （调用方据此拒绝启动该步）。
 */
export function loadProjectInstructions(
  input: LoadProjectInstructionsInput = {},
): ProjectInstructions {
  const env = input.env ?? process.env
  const totalLimit =
    Number.isFinite(Number(input.max_bytes)) && Number(input.max_bytes) > 0
      ? Math.floor(Number(input.max_bytes))
      : resolveProjectDocMaxBytes(env)
  const fileLimit =
    Number.isFinite(Number(input.file_max_bytes)) && Number(input.file_max_bytes) > 0
      ? Math.floor(Number(input.file_max_bytes))
      : PROJECT_DOC_FILE_MAX_BYTES

  const layers: ProjectInstructionLayer[] = []
  const dirs = instructionDirs(input.task_dir ?? null, input.storage_root ?? null)
  const taskDir = input.task_dir ? path.resolve(input.task_dir) : null

  for (const dir of dirs) {
    const file = path.join(dir, AGENTS_FILE)
    const doc = readDocFile(file)
    if (!doc) continue
    if (doc.bytes > fileLimit) throw new ProjectDocBudgetError(file, doc.bytes, fileLimit)
    layers.push({
      source: taskDir && dir === taskDir ? 'task' : 'share',
      path: file,
      sha: doc.sha,
      bytes: doc.bytes,
      text: doc.text.trim(),
    })
  }

  if (taskDir) {
    const overrideFile = path.join(taskDir, AGENTS_OVERRIDE_FILE)
    const doc = readDocFile(overrideFile)
    if (doc) {
      if (doc.bytes > fileLimit) {
        throw new ProjectDocBudgetError(overrideFile, doc.bytes, fileLimit)
      }
      layers.push({
        source: 'override',
        path: overrideFile,
        sha: doc.sha,
        bytes: doc.bytes,
        text: doc.text.trim(),
      })
    }
  }

  const roleText = (input.role_instructions ?? '').trim()
  if (roleText) {
    const bytes = Buffer.byteLength(roleText, 'utf8')
    if (bytes > fileLimit) {
      throw new ProjectDocBudgetError('<role instructions>', bytes, fileLimit)
    }
    layers.push({
      source: 'role',
      path: '',
      sha: sha256(roleText),
      bytes,
      text: roleText,
    })
  }

  const totalBytes = layers.reduce((sum, layer) => sum + layer.bytes, 0)
  if (totalBytes > totalLimit) {
    throw new ProjectDocBudgetError(
      layers.map((layer) => layer.path || 'role instructions').join(' + '),
      totalBytes,
      totalLimit,
    )
  }

  const previous = input.previous_sha ?? {}
  const changed = layers
    .filter((layer) => layer.path && previous[layer.path] !== layer.sha)
    .map((layer) => ({
      path: layer.path,
      sha: layer.sha,
      previous_sha: previous[layer.path] ?? null,
    }))

  return {
    layers,
    text: renderProjectInstructions(layers),
    total_bytes: totalBytes,
    changed,
  }
}

const SOURCE_TITLES: Record<ProjectInstructionSource, string> = {
  share: '实验室通用规范',
  task: '任务级规范',
  override: '本任务人类覆盖（优先级最高）',
  role: '角色指令',
}

/** 层 → 文本（顺序即覆盖顺序：share → task → override → role） */
export function renderProjectInstructions(layers: ProjectInstructionLayer[]): string {
  const parts: string[] = []
  for (const layer of layers) {
    if (!layer.text) continue
    const where = layer.path ? ` · ${layer.path}` : ''
    parts.push(`## ${SOURCE_TITLES[layer.source]}${where}\n${layer.text}`)
  }
  return parts.join('\n\n')
}

/** 当前各层的 sha 快照（下一次加载时作为 `previous_sha` 传回，用于变更检测） */
export function instructionShaSnapshot(
  instructions: ProjectInstructions,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const layer of instructions.layers) {
    if (layer.path) out[layer.path] = layer.sha
  }
  return out
}