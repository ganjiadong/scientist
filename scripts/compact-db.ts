/**
 * R7（§3.10）· 数据保留 / 归档
 *
 * 策略（默认 30 天窗口）：
 * 1. `pipeline_events`：永久保留（真相），但超过 30 天的 `payload` 里 **>4KB 的字段**
 *    替换为 `{omitted: true, bytes}`（保留骨架）。
 * 2. `pipeline_logs`：保留最近 30 天 / 每 run 最近 5 万行，超出部分归档到
 *    `<storage>/.meta/archive/<pipeline_id>.jsonl.gz` 后删除。
 * 3. `tool_calls.args_json`：超过 8KB → 归档到 spill 文件并替换为骨架（存 spill 路径）。
 *
 * 用法：`node --import tsx scripts/compact-db.ts [--dry-run] [--days=30] [--keep-logs=50000]`
 * 部署：`./deploy.sh compact`
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { PaperFactoryDb } from '../server/db'
import { ensureStorageLayout } from '../server/persistence'

interface Options {
  dryRun: boolean
  days: number
  keepLogs: number
}

function parseArgs(argv: string[]): Options {
  const options: Options = { dryRun: false, days: 30, keepLogs: 50000 }
  for (const arg of argv) {
    if (arg === '--dry-run') options.dryRun = true
    else if (arg.startsWith('--days=')) options.days = Math.max(1, Number(arg.slice(7)) || 30)
    else if (arg.startsWith('--keep-logs=')) {
      options.keepLogs = Math.max(100, Number(arg.slice(12)) || 50000)
    }
  }
  return options
}

const PAYLOAD_BUDGET = 4096
const ARGS_BUDGET = 8 * 1024

function compactValue(value: unknown, threshold: number, budget: { hit: number }): unknown {
  if (typeof value === 'string') {
    const bytes = Buffer.byteLength(value, 'utf-8')
    if (bytes <= threshold) return value
    budget.hit += 1
    return { omitted: true, bytes }
  }
  if (Array.isArray(value)) return value.map((item) => compactValue(item, threshold, budget))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = compactValue(child, threshold, budget)
    }
    return out
  }
  return value
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const layout = ensureStorageLayout()
  const dbPath = layout.db_path
  if (!fs.existsSync(dbPath)) {
    console.error(`[compact] 数据库不存在: ${dbPath}`)
    process.exit(1)
  }
  const archiveDir = path.join(path.dirname(dbPath), 'archive')
  const argsDir = path.join(archiveDir, 'toolargs')
  const db = new PaperFactoryDb(dbPath)
  const cutoff = new Date(Date.now() - options.days * 24 * 3600 * 1000).toISOString()
  const report = {
    events_scanned: 0,
    events_compacted: 0,
    logs_archived: 0,
    logs_deleted: 0,
    tool_args_archived: 0,
    dry_run: options.dryRun,
  }
  try {
    // 1) 事件 payload 压缩
    const eventRows = db.db
      .prepare('SELECT id, payload_json FROM pipeline_events WHERE created_at < ?')
      .all(cutoff) as Array<{ id?: string; payload_json?: string }>
    report.events_scanned = eventRows.length
    const updateEvent = db.db.prepare('UPDATE pipeline_events SET payload_json = ? WHERE id = ?')
    for (const row of eventRows) {
      let payload: unknown
      try {
        payload = JSON.parse(String(row.payload_json ?? '{}'))
      } catch {
        continue
      }
      const budget = { hit: 0 }
      const compacted = compactValue(payload, PAYLOAD_BUDGET, budget)
      if (budget.hit === 0) continue
      report.events_compacted += 1
      if (!options.dryRun) {
        updateEvent.run(JSON.stringify(compacted), String(row.id))
      }
    }

    // 2) 日志归档（超 30 天或超每 run 保留行数）
    const pipelines = db.db.prepare('SELECT id FROM pipelines').all() as Array<{ id?: string }>
    for (const pipe of pipelines) {
      const pipelineId = String(pipe.id ?? '')
      if (!pipelineId) continue
      const rows = db.db
        .prepare(
          'SELECT seq, timestamp, stage, role_id, level, message FROM pipeline_logs WHERE pipeline_id = ? ORDER BY seq ASC',
        )
        .all(pipelineId) as Array<Record<string, unknown>>
      if (rows.length === 0) continue
      const keepFrom = Math.max(0, rows.length - options.keepLogs)
      const archived = rows.filter((row, index) => {
        if (index < keepFrom) return true
        return String(row.timestamp ?? '') < cutoff
      })
      if (archived.length === 0) continue
      report.logs_archived += archived.length
      if (options.dryRun) continue
      fs.mkdirSync(archiveDir, { recursive: true })
      const target = path.join(archiveDir, `${pipelineId}.jsonl.gz`)
      const body = archived.map((row) => JSON.stringify(row)).join('\n') + '\n'
      fs.appendFileSync(target, zlib.gzipSync(Buffer.from(body, 'utf-8')))
      const del = db.db.prepare('DELETE FROM pipeline_logs WHERE pipeline_id = ? AND seq = ?')
      db.runTransaction(() => {
        for (const row of archived) {
          del.run(pipelineId, Number(row.seq ?? 0))
          report.logs_deleted += 1
        }
      })
    }

    // 3) tool_calls.args_json 归档
    const callRows = db.db
      .prepare('SELECT tool_call_id, args_json FROM tool_calls WHERE length(args_json) > ?')
      .all(ARGS_BUDGET) as Array<{ tool_call_id?: string; args_json?: string }>
    const updateArgs = db.db.prepare('UPDATE tool_calls SET args_json = ? WHERE tool_call_id = ?')
    for (const row of callRows) {
      const toolCallId = String(row.tool_call_id ?? '')
      if (!toolCallId) continue
      const raw = String(row.args_json ?? '')
      report.tool_args_archived += 1
      if (options.dryRun) continue
      fs.mkdirSync(argsDir, { recursive: true })
      const spillPath = path.join(argsDir, `${toolCallId.replace(/[^a-zA-Z0-9_.:-]/g, '_')}.json`)
      fs.writeFileSync(spillPath, raw, 'utf-8')
      updateArgs.run(
        JSON.stringify({
          omitted: true,
          bytes: Buffer.byteLength(raw, 'utf-8'),
          spill_path: spillPath,
        }),
        toolCallId,
      )
    }

    console.log('[compact] 完成', JSON.stringify(report))
  } finally {
    db.close()
  }
}

main()