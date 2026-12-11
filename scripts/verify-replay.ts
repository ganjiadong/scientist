/**
 * R7（§3.7）· 回放一致性校验
 *
 * 对最近 N 个 run（默认 20）断言：`replay(全部事件)` === 当前投影（`state_json` 的 R4 字段）。
 * 不一致时打印**首个分歧字段**，并按 seq 二分定位「从哪一条事件开始漂移」。
 *
 * 用法：`node --import tsx scripts/verify-replay.ts [--limit=20] [--verbose]`
 * 退出码：0 = 全部一致；1 = 有分歧（CI/部署可拦）。
 */
import fs from 'node:fs'
import { PaperFactoryDb } from '../server/db'
import { ensureStorageLayout } from '../server/persistence'
import type { PipelineEventEnvelope } from '../server/telemetry/events'
import { diffRecords, projectRunState } from '../server/telemetry/projections'

interface Options {
  limit: number
  verbose: boolean
}

function parseArgs(argv: string[]): Options {
  const options: Options = { limit: 20, verbose: false }
  for (const arg of argv) {
    if (arg === '--verbose') options.verbose = true
    else if (arg.startsWith('--limit=')) options.limit = Math.max(1, Number(arg.slice(8)) || 20)
  }
  return options
}

interface StateJsonShape {
  node_status?: Record<string, string>
  loops?: Record<string, number>
  idea_scopes?: unknown[]
  current_scope_key?: string
  deferred_goto?: unknown
}

function r4FieldsOf(state: StateJsonShape): Record<string, unknown> {
  return {
    node_status: state.node_status ?? {},
    loops: state.loops ?? {},
    idea_scopes: state.idea_scopes ?? [],
    current_scope_key: state.current_scope_key ?? '__run__',
    deferred_goto: state.deferred_goto ?? null,
  }
}

function projectEventFields(events: PipelineEventEnvelope[]): Record<string, unknown> {
  const projected = projectRunState(events)
  return {
    node_status: projected.node_status,
    loops: projected.loops,
    idea_scopes: projected.idea_scopes,
    current_scope_key: projected.current_scope_key,
    deferred_goto: projected.deferred_goto,
  }
}

/** 二分定位首个漂移事件（返回该事件的 seq 与类型） */
function firstDivergence(
  events: PipelineEventEnvelope[],
  expected: Record<string, unknown>,
): { seq: number; type: string } | null {
  let low = 1
  let high = events.length
  let found: { seq: number; type: string } | null = null
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const prefix = events.slice(0, mid)
    const changes = diffRecords(projectEventFields(prefix), expected)
    if (changes.length === 0) {
      low = mid + 1
    } else {
      found = { seq: events[mid - 1]?.seq ?? mid, type: String(events[mid - 1]?.type) }
      high = mid - 1
    }
  }
  return found
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const layout = ensureStorageLayout()
  const dbPath = layout.db_path
  if (!fs.existsSync(dbPath)) {
    console.error(`[verify-replay] 数据库不存在: ${dbPath}`)
    process.exit(1)
  }
  const db = new PaperFactoryDb(dbPath)
  let failures = 0
  let checked = 0
  let legacy = 0
  try {
    const rows = db.db
      .prepare(
        'SELECT id, state_json, created_at FROM pipelines ORDER BY created_at DESC LIMIT ?',
      )
      .all(options.limit) as Array<{ id?: string; state_json?: string; created_at?: string }>
    for (const row of rows) {
      const pipelineId = String(row.id ?? '')
      if (!pipelineId) continue
      const events = db
        .listPipelineEvents(pipelineId, 0, 20000)
        .map((item) => ({
          event_id: item.id,
          pipeline_id: item.pipeline_id,
          seq: item.seq,
          type: item.event_type as PipelineEventEnvelope['type'],
          schema_version: 1 as const,
          attempt_id: item.attempt_id,
          node_id: item.node_id,
          scope_key: item.scope_key,
          payload: JSON.parse(item.payload_json || '{}') as unknown,
          created_at: item.created_at,
        }))
      if (events.length === 0) {
        legacy += 1
        if (options.verbose) console.log(`- ${pipelineId}: 无事件流（legacy，走 synthetic）`)
        continue
      }
      let state: StateJsonShape = {}
      try {
        state = JSON.parse(String(row.state_json ?? '{}')) as StateJsonShape
      } catch {
        state = {}
      }
      const expected = r4FieldsOf(state)
      const actual = projectEventFields(events)
      const changes = diffRecords(actual, expected)
      checked += 1
      if (changes.length === 0) {
        if (options.verbose) console.log(`✔ ${pipelineId}: ${events.length} 条事件一致`)
        continue
      }
      failures += 1
      console.error(`✖ ${pipelineId}: 回放与当前投影不一致（${changes.length} 个字段）`)
      for (const change of changes.slice(0, 5)) {
        console.error(`    · ${change.path}: replay=${JSON.stringify(change.from)} state_json=${JSON.stringify(change.to)}`)
      }
      const divergence = firstDivergence(events, expected)
      if (divergence) {
        console.error(`    首个分歧事件: seq=${divergence.seq} type=${divergence.type}`)
      }
    }
  } finally {
    db.close()
  }
  console.log(
    `[verify-replay] checked=${checked} legacy=${legacy} failures=${failures} (limit=${options.limit})`,
  )
  if (failures > 0) process.exit(1)
}

main()