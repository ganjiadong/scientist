/**
 * R7（§3.6）· 启动 reconcile（六步）
 *
 * 时序（`ScientistStore` 构造 → `loadFromDb`）：
 *   1. 打开 DB（WAL）+ 幂等迁移          —— `PaperFactoryDb` 构造
 *   2. `reconcileInterruptedAttempts()`  —— running → interrupted + `attempt_interrupted` 事件
 *   3. `reconcileContainers()`           —— 已有逻辑（store 里，本文件不碰 Docker）
 *   4. `reconcileOrphanTasks()`          —— running exec_task → `orphaned` + kill 残留进程组
 *   5. `reconcileRunningPipelines()`     —— running → paused（reason=服务重启中断）+ `pipeline_paused`
 *   6. `reconcileExpiredApprovals()`     —— 过期审批 → denied
 *
 * **禁止自动续跑**：重启后一切暂停，等用户 `resume` / `retry` 决定。
 */
import type { PaperFactoryDb } from '../db'
import type { PipelineEventStore } from './events'

export interface ReconcileDeps {
  db: PaperFactoryDb
  events?: PipelineEventStore | null
  /** kill 残留进程组（复用 dockerRuntime / store.killTask；缺省只标记状态） */
  killOrphanTask?: (task: { id: string; session_id: string; pgid: number | null }) =>
    | Promise<unknown>
    | unknown
  now?: () => string
  log?: (message: string) => void
}

export interface ReconcileReport {
  interrupted_attempts: number
  interrupted_events: number
  orphaned_tasks: number
  paused_runs: number
  expired_approvals: number
}

export const RESTART_PAUSE_REASON = '服务重启中断'

function nowOf(deps: ReconcileDeps): string {
  return (deps.now ?? (() => new Date().toISOString()))()
}

/** 第 2 步：running attempt → interrupted（并为每条写 `attempt_interrupted`） */
export function reconcileInterruptedAttempts(deps: ReconcileDeps): {
  count: number
  events: number
} {
  const running = deps.db.listRunningAttempts()
  const count = deps.db.reconcileRunningAttempts()
  let events = 0
  if (deps.events) {
    for (const attempt of running) {
      try {
        deps.events.append({
          pipeline_id: attempt.pipeline_id,
          type: 'attempt_interrupted',
          attempt_id: attempt.attempt_id,
          node_id: attempt.node_id,
          scope_key: attempt.scope_key,
          created_at: nowOf(deps),
          payload: {
            attempt_id: attempt.attempt_id,
            node_id: attempt.node_id,
            scope_key: attempt.scope_key,
            reason: RESTART_PAUSE_REASON,
            synthetic: false,
          },
        })
        events += 1
      } catch (err) {
        deps.log?.(`[reconcile] 写 attempt_interrupted 事件失败: ${String(err)}`)
      }
    }
  }
  return { count, events }
}

/** 第 4 步：running exec_task → orphaned，并尝试 kill 残留进程组 */
export async function reconcileOrphanTasks(deps: ReconcileDeps): Promise<number> {
  const orphans = deps.db.reconcileOrphanExecTasks()
  for (const task of orphans) {
    if (!deps.killOrphanTask) continue
    try {
      await deps.killOrphanTask({ id: task.id, session_id: task.session_id, pgid: task.pgid })
    } catch (err) {
      deps.log?.(`[reconcile] kill 孤儿任务失败 ${task.id}: ${String(err)}`)
    }
  }
  return orphans.length
}

/** 第 5 步：`running` 的 run → `paused`（reason=服务重启中断），写 `pipeline_paused` */
export function reconcileRunningPipelines(deps: ReconcileDeps): number {
  const rows = deps.db.db
    .prepare("SELECT id FROM pipelines WHERE status = 'running' ORDER BY created_at ASC")
    .all() as Array<{ id?: string }>
  const ids = rows.map((row) => String(row.id ?? '')).filter(Boolean)
  if (ids.length === 0) return 0
  const now = nowOf(deps)
  const stmt = deps.db.db.prepare("UPDATE pipelines SET status = 'paused', updated_at = ? WHERE id = ?")
  for (const id of ids) stmt.run(now, id)
  if (deps.events) {
    for (const id of ids) {
      try {
        deps.events.append({
          pipeline_id: id,
          type: 'pipeline_paused',
          created_at: now,
          payload: { status: 'paused', reason: RESTART_PAUSE_REASON, by: 'startup_reconcile' },
        })
      } catch (err) {
        deps.log?.(`[reconcile] 写 pipeline_paused 事件失败 ${id}: ${String(err)}`)
      }
    }
  }
  return ids.length
}

/** 第 6 步：过期审批 → denied（`decided_by='timeout'`） */
export function reconcileExpiredApprovals(deps: ReconcileDeps): number {
  return deps.db.expireApprovals(nowOf(deps))
}

/** 第 2/4/5/6 步（第 3 步容器对账由 store 的 `reconcileContainers()` 负责） */
export async function runStartupReconcile(deps: ReconcileDeps): Promise<ReconcileReport> {
  const report: ReconcileReport = {
    interrupted_attempts: 0,
    interrupted_events: 0,
    orphaned_tasks: 0,
    paused_runs: 0,
    expired_approvals: 0,
  }
  const log = deps.log ?? (() => {})
  try {
    const interrupted = reconcileInterruptedAttempts(deps)
    report.interrupted_attempts = interrupted.count
    report.interrupted_events = interrupted.events
  } catch (err) {
    log(`[reconcile] reconcileInterruptedAttempts 失败: ${String(err)}`)
  }
  try {
    report.orphaned_tasks = await reconcileOrphanTasks(deps)
  } catch (err) {
    log(`[reconcile] reconcileOrphanTasks 失败: ${String(err)}`)
  }
  try {
    report.paused_runs = reconcileRunningPipelines(deps)
  } catch (err) {
    log(`[reconcile] reconcileRunningPipelines 失败: ${String(err)}`)
  }
  try {
    report.expired_approvals = reconcileExpiredApprovals(deps)
  } catch (err) {
    log(`[reconcile] reconcileExpiredApprovals 失败: ${String(err)}`)
  }
  return report
}