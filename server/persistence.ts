import fs from 'node:fs'
import path from 'node:path'

export interface StorageLayout {
  storage_root: string
  meta_dir: string
  db_path: string
  shared_root: string
  hf_cache_dir: string
  datasets_dir: string
  models_dir: string
  tasks_root: string
  env_var_name: string
}

function sanitizeSubdir(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
    return fallback
  }
  return cleaned
}

export function getStorageRoot(): string {
  const raw =
    process.env.PAPER_FACTORY_ROOT_DIR?.trim() ||
    process.env.PAPER_FACTORY_STORAGE_ROOT?.trim() ||
    process.env.SCIENTIST_DATA_DIR?.trim() ||
    './storage'
  return path.resolve(process.cwd(), raw)
}

export function getStorageLayout(): StorageLayout {
  const storageRoot = getStorageRoot()

  let sharedSubdir = sanitizeSubdir(process.env.PAPER_FACTORY_SHARED_SUBDIR, 'share')
  // Preserve existing populated ./storage/shared if user hasn't migrated yet and ./storage/share does not exist
  if (
    !process.env.PAPER_FACTORY_SHARED_SUBDIR?.trim() &&
    !fs.existsSync(path.join(storageRoot, 'share')) &&
    fs.existsSync(path.join(storageRoot, 'shared'))
  ) {
    sharedSubdir = 'shared'
  }
  const tasksSubdir = sanitizeSubdir(process.env.PAPER_FACTORY_TASKS_SUBDIR, 'tasks')

  const metaDir = path.join(storageRoot, '.meta')
  const dbPath = path.join(metaDir, 'paper_factory.db')
  const sharedRoot = path.join(storageRoot, sharedSubdir)
  const hfCacheDir = path.join(sharedRoot, 'huggingface')
  const datasetsDir = path.join(sharedRoot, 'datasets')
  const modelsDir = path.join(sharedRoot, 'models')
  const tasksRoot = path.join(storageRoot, tasksSubdir)

  const envVarName = process.env.PAPER_FACTORY_ROOT_DIR?.trim()
    ? 'PAPER_FACTORY_ROOT_DIR'
    : process.env.PAPER_FACTORY_STORAGE_ROOT?.trim()
      ? 'PAPER_FACTORY_STORAGE_ROOT'
      : process.env.SCIENTIST_DATA_DIR?.trim()
        ? 'SCIENTIST_DATA_DIR'
        : 'PAPER_FACTORY_ROOT_DIR (默认 ./storage)'

  return {
    storage_root: storageRoot,
    meta_dir: metaDir,
    db_path: dbPath,
    shared_root: sharedRoot,
    hf_cache_dir: hfCacheDir,
    datasets_dir: datasetsDir,
    models_dir: modelsDir,
    tasks_root: tasksRoot,
    env_var_name: envVarName,
  }
}

export function ensureStorageLayout(): StorageLayout {
  const layout = getStorageLayout()
  for (const dir of [
    layout.storage_root,
    layout.meta_dir,
    layout.shared_root,
    layout.hf_cache_dir,
    path.join(layout.hf_cache_dir, 'transformers'),
    path.join(layout.hf_cache_dir, 'hub'),
    layout.datasets_dir,
    layout.models_dir,
    path.join(layout.models_dir, 'torch'),
    layout.tasks_root,
  ]) {
    ensureDir(dir)
  }

  // Smooth one-time migration for security.json if legacy ./data/security.json exists
  const legacyDataDir = path.resolve(process.cwd(), 'data')
  const legacySec = path.join(legacyDataDir, 'security.json')
  const targetSec = path.join(layout.meta_dir, 'security.json')
  if (fs.existsSync(legacySec) && !fs.existsSync(targetSec)) {
    try {
      fs.copyFileSync(legacySec, targetSec)
    } catch {
      /* ignore */
    }
  }

  return layout
}

export function getDataDir(): string {
  return getStorageLayout().meta_dir
}

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true })
  }
}

export function isPathInside(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir)
  const resolvedTarget = path.resolve(candidatePath)
  return (
    resolvedTarget !== resolvedBase &&
    resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)
  )
}

export function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
  ensureDir(path.dirname(filePath))
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(data, null, 2)
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf-8', mode })
  fs.renameSync(tmpPath, filePath)
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null
    const raw = fs.readFileSync(filePath, 'utf-8')
    if (!raw.trim()) return null
    return JSON.parse(raw) as T
  } catch (err) {
    console.warn(`[Persistence] Failed to read ${filePath}:`, err)
    return null
  }
}
