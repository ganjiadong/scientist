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

export function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
  ensureDir(path.dirname(filePath))
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(data, null, 2)
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf-8', mode })
  fs.renameSync(tmpPath, filePath)
}

const pendingWrites = new Map<string, Promise<void>>()

export function atomicWriteJsonAsync(
  filePath: string,
  data: unknown,
  mode = 0o600,
): Promise<void> {
  const prev = pendingWrites.get(filePath) ?? Promise.resolve()
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true })
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`
      const payload = JSON.stringify(data, null, 2)
      await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf-8', mode })
      await fs.promises.rename(tmpPath, filePath)
    })
  pendingWrites.set(filePath, next)
  return next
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
