import fs from 'node:fs'
import path from 'node:path'

export function getDataDir(): string {
  const raw = process.env.SCIENTIST_DATA_DIR || './data'
  return path.resolve(process.cwd(), raw)
}

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true })
  }
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath))
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(data, null, 2)
  fs.writeFileSync(tmpPath, payload, 'utf-8')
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
