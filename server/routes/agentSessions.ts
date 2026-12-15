/**
 * R4（`01-target-architecture.md` §4）· `/api/v1/agent-sessions` 控制面路由
 *
 * 端点（全部薄封装，语义都在 `AgentSessionManager` 里）：
 *   GET    /                                 列表（摘要，不含 transcript）
 *   POST   /                                 新建（`mode:'standalone'` = 脱离编排）
 *   GET    /:id                              详情
 *   GET    /:id/messages?before_seq=&limit=  transcript 分页（默认 100，上限 500）
 *   POST   /:id/start                        `{resume?:bool}`
 *   POST   /:id/pause                        当前 turn 结束后进 `paused`（不硬杀）
 *   POST   /:id/resume                       恢复
 *   POST   /:id/stop                         `{kill_container_procs?:bool}`
 *   POST   /:id/restart                      `{keep_transcript?:bool, clean_workspace?:bool}`
 *   POST   /:id/input                        `{text, kind}` → `{queued, drained_at, ...}`
 *   PATCH  /:id/mode                         `{execution_mode}`（`auto|manual|null=继承 run`）        ← R5
 *   PATCH  /:id/profile                      `{runtime_profile}`（`yolo|strict|legacy|readonly|null`） ← R5
 *   GET    /:id/approvals                    该会话的审批（按 `agent_session_id` 过滤）               ← R5
 *   POST   /:id/approvals/:approvalId/decision  放行/拒绝（内部复用 run 级决策逻辑）                  ← R5
 *   POST   /:id/approve                      放行该会话的审阅 checkpoint（run 继续到下一节点）        ← R7
 *   POST   /:id/reject                       该节点重做（派生新会话 + 可选附言）                     ← R7
 *
 * 错误码约定：400 = 请求形状不对；404 = 会话/动作不存在；409 = 状态机不允许；422 = 值域非法；429 = 并发超限。
 * `approve` / `reject` 额外用 409 `not_attached`（不是 attached 会话）与 409 `not_awaiting_input`
 * （不在等人工审阅）区分「调用时机不对」；重复 approve 不会静默成功。
 * 档位只允许收紧：`PATCH /:id/profile` 想放宽时返回 200 + `warning: 'profile_cannot_be_loosened'`，
 * 生效值仍是 run 级那一份（改不动安全边界，只能改 env）。
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import { SESSION_STATUSES, SessionLifecycleError, type SessionAction } from '../agent/session/lifecycle'
import type { AgentSessionManager } from '../agent/session/manager'
import { SessionOverloadError } from '../agent/session/semaphore'
import type { SessionInputKind, SessionMode, SessionStatus } from '../agent/session/types'
import {
  AGENT_RUNNER_KINDS,
  normalizeRunnerKind,
  normalizeRunnerConfig,
  type AgentRunnerConfig,
} from '../agent/runners/types'

const MAX_MESSAGES_LIMIT = 500
const DEFAULT_MESSAGES_LIMIT = 100

/** `/:id/:action` 的动作白名单（顺序无关；未知动作 404） */
const ACTION_SET = new Set<SessionAction>(['start', 'pause', 'resume', 'stop', 'restart', 'input'])

function badRequest(detail: string): SessionLifecycleError {
  return new SessionLifecycleError(400, 'invalid_request', detail)
}

function invalidValue(detail: string): SessionLifecycleError {
  return new SessionLifecycleError(422, 'invalid_request', detail)
}

function optionalInt(raw: unknown, field: string): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const num = Number(raw)
  if (!Number.isFinite(num)) throw badRequest(`${field} 必须是数字`)
  return Math.trunc(num)
}

function optionalBool(raw: unknown, field: string): boolean | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'boolean') return raw
  if (raw === 'true' || raw === '1') return true
  if (raw === 'false' || raw === '0') return false
  throw invalidValue(`${field} 必须是布尔值`)
}

function optionalString(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  const text = String(raw).trim()
  return text.length > 0 ? text : null
}

/**
 * Runner 层：`body.runner` → `AgentRunnerConfig`。
 * 不传 / `null` → 由 manager 按全局路由解析（落空即默认引擎 `claude_code`）；
 * 传了旧名（`builtin` / `deepseek_harness`）→ 自动迁移；其它非法 kind → 422。
 */
function parseSessionRunner(raw: unknown): AgentRunnerConfig | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalidValue('runner 必须是对象（{kind, execution_target?, binary?, ...}）')
  }
  const source = raw as Record<string, unknown>
  if (!normalizeRunnerKind(source.kind)) {
    throw invalidValue(
      `未知 Runner「${String(source.kind)}」（允许：${AGENT_RUNNER_KINDS.join(', ')}）`,
    )
  }
  return normalizeRunnerConfig(source)
}

/** `note` 原样透传（`trim` / 截断在 manager 的 `sessionNote` 里做，路由不改语义） */
function rawNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  const text = String(raw)
  return text.trim().length > 0 ? text : null
}
/** 错误 → HTTP（`SessionLifecycleError` / `SessionOverloadError` 自带 status） */
function sendError(res: Response, err: unknown, next: NextFunction): void {
  if (err instanceof SessionLifecycleError) {
    res.status(err.status).json({
      detail: err.detail,
      code: err.code,
      ...err.extra,
    })
    return
  }
  if (err instanceof SessionOverloadError) {
    res.status(err.status).json({
      detail: err.detail,
      code: err.code,
      retry_after_ms: err.retry_after_ms,
    })
    return
  }
  next(err)
}

export function createAgentSessionsRouter(manager: AgentSessionManager): express.Router {
  const router = express.Router()

  // ---------------------------------------------------------------------------
  // 列表 / 详情 / transcript
  // ---------------------------------------------------------------------------

  router.get('/', (req, res, next) => {
    try {
      const statusRaw = optionalString(req.query.status)
      if (statusRaw && !(SESSION_STATUSES as readonly string[]).includes(statusRaw)) {
        throw invalidValue(
          `非法的 status: ${statusRaw}（允许 ${SESSION_STATUSES.join(' / ')}）`,
        )
      }
      const limit = optionalInt(req.query.limit, 'limit')
      const items = manager.listSessions({
        pipelineId: optionalString(req.query.pipeline_id),
        projectId: optionalString(req.query.project_id),
        status: (statusRaw as SessionStatus | null) ?? null,
        ...(limit !== null ? { limit } : {}),
      })
      res.json({
        items,
        total: items.length,
        concurrency: manager.limiterSnapshot(),
      })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  router.get('/:id', (req, res, next) => {
    try {
      res.json(manager.sessionView(manager.requireSession(req.params.id)))
    } catch (err) {
      sendError(res, err, next)
    }
  })

  router.get('/:id/messages', (req, res, next) => {
    try {
      const limit = optionalInt(req.query.limit, 'limit')
      if (limit !== null && (limit < 1 || limit > MAX_MESSAGES_LIMIT)) {
        throw invalidValue(`limit 必须在 1..${MAX_MESSAGES_LIMIT} 之间（收到 ${limit}）`)
      }
      const beforeSeq = optionalInt(req.query.before_seq, 'before_seq')
      if (beforeSeq !== null && beforeSeq < 1) {
        throw invalidValue('before_seq 必须是正整数（seq 从 1 开始）')
      }
      res.json(
        manager.messages(req.params.id, {
          beforeSeq,
          limit: limit ?? DEFAULT_MESSAGES_LIMIT,
        }),
      )
    } catch (err) {
      sendError(res, err, next)
    }
  })

  // ---------------------------------------------------------------------------
  // 新建
  // ---------------------------------------------------------------------------

  router.post('/', (req, res, next) => {
    void (async () => {
      try {
        const body = (req.body ?? {}) as Record<string, unknown>
        const projectId = optionalString(body.project_id)
        const roleId = optionalString(body.role_id)
        if (!projectId) throw badRequest('project_id 必填')
        if (!roleId) throw badRequest('role_id 必填')
        if (body.stage === undefined || body.stage === null) throw badRequest('stage 必填')
        const stage = Number(body.stage)
        if (!Number.isFinite(stage) || stage < 1 || stage > 6) {
          throw invalidValue(`stage 必须是 1..6 的整数（收到 ${String(body.stage)}）`)
        }
        const modeRaw = optionalString(body.mode)
        if (modeRaw && modeRaw !== 'attached' && modeRaw !== 'standalone') {
          throw invalidValue(`非法的 mode: ${modeRaw}（允许 attached / standalone）`)
        }
        const pipelineId = optionalString(body.pipeline_id)
        const mode: SessionMode = modeRaw === 'standalone' ? 'standalone' : 'attached'
        if (mode === 'attached' && !pipelineId) {
          throw invalidValue('attached 会话必须给 pipeline_id（脱离编排请用 mode=standalone）')
        }
        const attemptNo = optionalInt(body.attempt_no, 'attempt_no')
        // Runner 层（可选）：显式绑定本会话的执行引擎；不传 = 按全局路由解析（默认 claude_code）
        const runnerConfig = parseSessionRunner(body.runner)

        const record = await manager.createSession({
          projectId,
          roleId,
          stage,
          mode,
          pipelineId,
          nodeId: optionalString(body.node_id),
          scopeKey: optionalString(body.scope_key),
          attemptNo,
          workspacePath: optionalString(body.workspace_path),
          containerId: optionalString(body.container_id),
          executionMode: optionalString(body.execution_mode),
          runtimeProfile: optionalString(body.runtime_profile),
          runnerConfig,
        })
        res.status(201).json({ session: manager.sessionView(record) })
      } catch (err) {
        sendError(res, err, next)
      }
    })()
  })

  // ---------------------------------------------------------------------------
  // R7（Agent 逐个审批）· approve / reject
  //
  // 必须注册在 `POST /:id/:action` **之前**：否则 `/:id/approve` 会先命中动作白名单
  // 并被判成 `unknown_action` 404。
  // ---------------------------------------------------------------------------

  /**
   * `POST /:id/approve`（body 可选 `{note?}`）
   *
   * 200 `{ok, approved:true, session, run, next_session}`；
   * 404 `session_not_found` / 409 `not_attached` / 409 `not_awaiting_input`（重复 approve 走这条）。
   */
  router.post('/:id/approve', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const note = rawNote(body.note)
      const result = manager.approveSession(req.params.id, note ? { note } : {})
      res.status(200).json({
        ok: true,
        approved: true,
        session: result.session,
        run: result.run,
        next_session: result.next_session,
      })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  /**
   * `POST /:id/reject`（body `{note?}`，超长截断到 `MAX_SESSION_NOTE`）
   *
   * 200 `{ok, rejected:true, previous_session_id, session(新), run}`；
   * 404 / 409 同上；`note` 为空 → 只重做，不投消息。
   */
  router.post('/:id/reject', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const note = rawNote(body.note)
      const result = manager.rejectSession(req.params.id, note ? { note } : {})
      res.status(200).json({
        ok: true,
        rejected: true,
        previous_session_id: result.previous_session_id,
        session: result.session,
        run: result.run,
        copied_messages: result.copied_messages,
        note_queued: result.note_queued,
      })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  // ---------------------------------------------------------------------------
  // Phase 2 · 会话级优雅中断（SIGINT）与跨 CLI 热切换
  // ---------------------------------------------------------------------------

  /**
   * `POST /:id/interrupt`：向正在执行的 CLI 子进程发 `SIGINT`（宽限后 SIGTERM），
   * 当前 turn 干净收口回 `idle` 并**保留** `cli_session_id`（不是 `stop`，会话不关）。
   */
  router.post('/:id/interrupt', (req, res, next) => {
    try {
      const result = manager.interruptSession(req.params.id)
      res.status(202).json({
        session: result.session,
        interrupted: result.interrupted,
        action: 'interrupt',
      })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  /**
   * `PATCH /:id/runner`：热切换执行引擎（只在空闲时允许）。
   * 体：`{runner_kind?, execution_target?, sandbox?, model?, binary?, handoff?}`；
   * 返回切后的会话视图 + 交接摘要（`handoff.digest`，已写入 transcript）。
   */
  router.patch('/:id/runner', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const result = manager.switchRunner(req.params.id, {
        ...(optionalString(body.runner_kind) ? { runnerKind: optionalString(body.runner_kind) } : {}),
        ...(optionalString(body.execution_target)
          ? { executionTarget: optionalString(body.execution_target) }
          : {}),
        ...(optionalString(body.sandbox) ? { sandbox: optionalString(body.sandbox) } : {}),
        ...('model' in body ? { model: body.model === null ? null : String(body.model).trim() } : {}),
        ...('binary' in body ? { binary: body.binary === null ? null : String(body.binary).trim() } : {}),
        ...(typeof body.handoff === 'boolean' ? { handoff: body.handoff } : {}),
      })
      res.status(200).json({
        session: result.session,
        previous_runner_kind: result.previous_runner_kind,
        handoff: result.handoff
          ? {
              digest: result.handoff.digest,
              goal: result.handoff.goal,
              recent_count: result.handoff.recent_count,
              git_status: result.handoff.git_status,
              git_diff_stat: result.handoff.git_diff_stat,
            }
          : null,
      })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  // ---------------------------------------------------------------------------
  // 控制面动作
  // ---------------------------------------------------------------------------

  router.post('/:id/:action', (req, res, next) => {
    void (async () => {
      try {
        const action = req.params.action as SessionAction
        if (!ACTION_SET.has(action)) {
          res.status(404).json({
            detail: `未知的会话动作: ${req.params.action}（允许 ${[...ACTION_SET].join(' / ')}）`,
            code: 'unknown_action',
          })
          return
        }
        const id = req.params.id
        const body = (req.body ?? {}) as Record<string, unknown>

        if (action === 'start') {
          const resume = optionalBool(body.resume, 'resume') ?? false
          res.status(200).json({ session: manager.startSession(id, { resume }), action })
          return
        }
        if (action === 'resume') {
          res.status(200).json({ session: manager.resumeSession(id), action })
          return
        }
        if (action === 'pause') {
          const session = manager.pauseSession(id)
          res.status(200).json({
            session,
            action,
            // `true` = 当前 turn 还在跑，跑完才真的 paused（§1：不硬杀）
            pause_requested: session.pause_requested,
          })
          return
        }
        if (action === 'stop') {
          const killContainerProcs = optionalBool(body.kill_container_procs, 'kill_container_procs') ?? false
          const result = await manager.stopSession(id, { killContainerProcs })
          res.status(200).json({ ...result, action })
          return
        }
        if (action === 'restart') {
          const keepTranscript = optionalBool(body.keep_transcript, 'keep_transcript') ?? false
          const cleanWorkspace = optionalBool(body.clean_workspace, 'clean_workspace') ?? false
          const result = manager.restartSession(id, { keepTranscript, cleanWorkspace })
          res.status(200).json({ ...result, action })
          return
        }

        // input
        const text = typeof body.text === 'string' ? body.text : ''
        const kindRaw = optionalString(body.kind)
        if (kindRaw && kindRaw !== 'user_message' && kindRaw !== 'system_note' && kindRaw !== 'goal_update') {
          throw invalidValue(
            `非法的 kind: ${kindRaw}（允许 user_message / system_note / goal_update）`,
          )
        }
        const result = manager.sendInput(id, {
          text,
          ...(kindRaw ? { kind: kindRaw as SessionInputKind } : {}),
        })
        res.status(202).json({ ...result, action })
      } catch (err) {
        sendError(res, err, next)
      }
    })()
  })

  // ---------------------------------------------------------------------------
  // R5（§1 / §4）· 会话级执行模式与档位
  // ---------------------------------------------------------------------------

  /** `PATCH /:id/mode`：`{execution_mode: 'auto'|'manual'|null}`（null = 继承 run） */
  router.patch('/:id/mode', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      if (!('execution_mode' in body)) {
        throw badRequest('execution_mode 必填（null = 继承 run 的 execution_mode）')
      }
      const raw = body.execution_mode
      const mode = raw === null || raw === undefined ? null : String(raw).trim()
      const session = manager.setExecutionMode(req.params.id, mode)
      res.status(200).json({ session })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  /** `PATCH /:id/profile`：`{runtime_profile: 'yolo'|'strict'|'legacy'|'readonly'|null}` */
  router.patch('/:id/profile', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      if (!('runtime_profile' in body)) {
        throw badRequest('runtime_profile 必填（null = 继承 run 的档位）')
      }
      const raw = body.runtime_profile
      const name = raw === null || raw === undefined ? null : String(raw).trim()
      const result = manager.setRuntimeProfile(req.params.id, name)
      res.status(200).json({
        session: result.session,
        // R5（§4）：放宽被拒时明确回一条告警码（生效值恒不宽于 run 级）
        ...(result.warning ? { warning: result.warning } : {}),
      })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  // ---------------------------------------------------------------------------
  // R5（§3）· 审批归属到会话
  // ---------------------------------------------------------------------------

  /**
   * `GET /:id/approvals?status=pending|all`
   *
   * 只返回**归属到该会话**的审批（`approvals.agent_session_id = :id`）。
   * 旧数据（`agent_session_id IS NULL`）仍能在 run 级端点（`GET /pipelines/:runId/approvals`）查到。
   */
  router.get('/:id/approvals', (req, res, next) => {
    try {
      const statusRaw = optionalString(req.query.status)
      if (statusRaw && statusRaw !== 'pending' && statusRaw !== 'all') {
        throw invalidValue(`非法的 status: ${statusRaw}（允许 pending / all）`)
      }
      const listed = manager.listApprovals(req.params.id, {
        ...(statusRaw ? { status: statusRaw as 'pending' | 'all' } : {}),
      })
      res.json({ ...listed, status: statusRaw ?? 'all' })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  /** `POST /:id/approvals/:approvalId/decision`：`{choice, note?}`（choice ∈ 四种，语义同 run 级） */
  router.post('/:id/approvals/:approvalId/decision', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const choice = body.choice
      if (choice === undefined || choice === null || String(choice).trim() === '') {
        throw badRequest(
          'choice 必填（allow_once / allow_for_run / allow_rule / deny）',
        )
      }
      const note = optionalString(body.note)
      const decided = manager.decideApproval(
        req.params.id,
        req.params.approvalId,
        String(choice).trim(),
        note ?? undefined,
      )
      res.status(200).json({ ...decided })
    } catch (err) {
      sendError(res, err, next)
    }
  })

  return router
}

/** 供 `server.ts` 挂载（一行）用的默认导出形态 */
export const AGENT_SESSIONS_MOUNT_PATH = '/api/v1/agent-sessions'

export type { Request as AgentSessionsRequest, Response as AgentSessionsResponse }
