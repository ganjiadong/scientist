/** 纯函数工具：时间格式化、行号剥离、.env 解析等。 */

/** ISO8601 → 本地 `MM-DD HH:mm:ss`（解析失败时原样返回）。 */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
    date.getMinutes(),
  )}:${pad(date.getSeconds())}`
}

export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = size
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(value >= 100 || index === 0 ? 0 : 1)} ${units[index]}`
}

export function shortSha(sha: string | null | undefined, length = 10): string {
  if (!sha) return '—'
  return sha.length > length ? sha.slice(0, length) : sha
}

/**
 * 把 `view_file` 返回的「行号 + TAB」内容还原成纯文本（编辑与 patch 都基于纯文本）。
 * 只剥离形如 `   123\t` 的前缀，正文里的数字与 TAB 不受影响。
 */
export function stripLineNumbers(content: string): string {
  return content
    .split('\n')
    .map((line) => {
      const tab = line.indexOf('\t')
      if (tab <= 0) return line
      const head = line.slice(0, tab)
      if (!/^\s*\d+$/.test(head)) return line
      return line.slice(tab + 1)
    })
    .join('\n')
}

/** 解析 `.env` 文本块（忽略空行与 `#` 注释，支持 `export KEY=VALUE` 与引号）。 */
export function parseEnvText(text: string): Record<string, string> {
  const result: Record<string, string> = {}
  text.split(/\r?\n/).forEach((raw) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = withoutExport.indexOf('=')
    if (eq <= 0) return
    const key = withoutExport.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return
    let value = withoutExport.slice(eq + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    result[key] = value
  })
  return result
}

export function envToText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
}

/** unified diff 行分类（用于红绿渲染）。 */
export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'context'

export function classifyDiffLine(line: string): DiffLineKind {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ')) return 'meta'
  if (line.startsWith('@@')) return 'hunk'
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'del'
  return 'context'
}

/** 从事件 payload 里安全取字符串字段。 */
export function payloadString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

export function payloadNumber(payload: Record<string, unknown>, key: string): number | null {
  const value = payload[key]
  if (typeof value === 'number') return value
  if (typeof value === 'string' && value.trim() && !Number.isNaN(Number(value))) return Number(value)
  return null
}

export function payloadStringArray(payload: Record<string, unknown>, key: string): string[] {
  const value = payload[key]
  if (Array.isArray(value)) return value.map((item) => String(item))
  return []
}

/** 简易 className 合并。 */
export function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ')
}
