/**
 * R6b · `/share` 只读下的显式搬运通道（规格 §3.5）
 *
 * 容器里 `/share` 是 `:ro`，跨任务复用权重/数据集必须走宿主侧：
 * - pull：`<share>/<remote_path>` → 任务工作区 `<local_path>`
 * - push：任务工作区 `<local_path>` → `<share>/<remote_path>`
 *
 * 两个方向都必须防穿越：`../`、绝对路径、NUL、软链逃逸。
 * 这里只做纯文件操作（不碰 docker/policy），便于单测与 R8 复用。
 */
import fs from 'node:fs'
import path from 'node:path'

export class SharePathError extends Error {
  readonly status = 400
  constructor(message: string) {
    super(message)
    this.name = 'SharePathError'
  }
}

export interface ShareTransferResult {
  ok: true
  /** 复制的字节数（软链跳过） */
  bytes: number
  /** 复制的文件数 */
  files: number
  /** 宿主侧源/目标绝对路径（便于日志；已做越界校验） */
  from: string
  to: string
  /** 规范化后的相对路径 */
  remote_path?: string
  local_path?: string
}

/**
 * 语义明确的相对路径规范化：
 * - 允许 `/share/x`、`./x` 这种「带前缀」的写法（自动剥一层）
 * - 拒绝绝对路径（剥掉 `/share/` 后仍以 `/` 开头）、`..`、NUL、空路径
 */
export function normalizeRelativePath(input: string, label = 'path'): string {
  if (typeof input !== 'string') throw new SharePathError(`${label} 必须是字符串`)
  let value = input.trim().replace(/\\/g, '/')
  if (!value) throw new SharePathError(`${label} 不能为空`)
  if (value.includes('\0')) throw new SharePathError(`${label} 含非法字符`)
  if (value.startsWith('./')) value = value.slice(2)
  if (value === '/share' || value.startsWith('/share/')) {
    value = value.replace(/^\/share\/?/, '')
  }
  if (value.startsWith('/')) throw new SharePathError(`${label} 不允许绝对路径: ${input}`)
  const parts: string[] = []
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') throw new SharePathError(`${label} 不允许包含 ..: ${input}`)
    parts.push(segment)
  }
  if (parts.length === 0) throw new SharePathError(`${label} 不能是根目录`)
  return parts.join('/')
}

/** 把相对路径解析到根目录下，并再次确认没有越界（含软链祖先检查） */
export function resolveInsideRoot(root: string, relative: string, label = 'path'): string {
  const base = fs.realpathSync(path.resolve(root))
  const rel = normalizeRelativePath(relative, label)
  const target = path.resolve(base, rel)
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new SharePathError(`${label} 越界: ${relative}`)
  }
  // 已存在的最近祖先必须仍在根内（防软链逃逸）
  let probe = target
  while (!fs.existsSync(probe) && probe !== path.dirname(probe)) probe = path.dirname(probe)
  if (fs.existsSync(probe)) {
    const real = fs.realpathSync(probe)
    if (real !== base && !real.startsWith(`${base}${path.sep}`)) {
      throw new SharePathError(`${label} 软链逃逸: ${relative}`)
    }
  }
  return target
}

/** 递归复制（跳过软链，避免把容器外的东西带进来） */
export function copyPath(from: string, to: string): { bytes: number; files: number } {
  let bytes = 0
  let files = 0
  const stat = fs.lstatSync(from)
  if (stat.isSymbolicLink()) return { bytes, files }
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true })
    for (const entry of fs.readdirSync(from)) {
      const nested = copyPath(path.join(from, entry), path.join(to, entry))
      bytes += nested.bytes
      files += nested.files
    }
    return { bytes, files }
  }
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(from, to)
  return { bytes: stat.size, files: 1 }
}

export interface ShareRoots {
  /** 宿主侧 `<storage>/share`（容器内 `/share`） */
  sharedRoot: string
  /** 任务工作区根（容器内 `/workspace`） */
  workspaceRoot: string
}

export function pullFromShare(
  roots: ShareRoots,
  remotePath: string,
  localPath: string,
): ShareTransferResult {
  const from = resolveInsideRoot(roots.sharedRoot, remotePath, 'remote_path')
  if (!fs.existsSync(from)) throw new SharePathError(`共享目录里不存在: ${remotePath}`)
  const to = resolveInsideRoot(roots.workspaceRoot, localPath, 'local_path')
  const copied = copyPath(from, to)
  return {
    ok: true,
    bytes: copied.bytes,
    files: copied.files,
    from,
    to,
    remote_path: normalizeRelativePath(remotePath, 'remote_path'),
    local_path: normalizeRelativePath(localPath, 'local_path'),
  }
}

export function pushToShare(
  roots: ShareRoots,
  localPath: string,
  remotePath: string,
): ShareTransferResult {
  const from = resolveInsideRoot(roots.workspaceRoot, localPath, 'local_path')
  if (!fs.existsSync(from)) throw new SharePathError(`工作区里不存在: ${localPath}`)
  const to = resolveInsideRoot(roots.sharedRoot, remotePath, 'remote_path')
  const copied = copyPath(from, to)
  return {
    ok: true,
    bytes: copied.bytes,
    files: copied.files,
    from,
    to,
    remote_path: normalizeRelativePath(remotePath, 'remote_path'),
    local_path: normalizeRelativePath(localPath, 'local_path'),
  }
}
