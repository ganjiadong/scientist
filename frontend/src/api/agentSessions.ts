/**
 * R6 · `/api/v1/agent-sessions` 控制面前端封装（会话列表 / 详情 / transcript / 生命周期 /
 * 输入 / 审批 + 事件流 WS 地址）。
 *
 * 边界：按本轮约定**不改** `api/index.ts`（另一个子代理正在改它），因此这里自带一份
 * 端点表与 ws/wss 地址拼装，写法对齐 `api/terminal.ts`。
 *
 * 字段名一律用后端的 snake_case（`server/routes/agentSessions.ts` 为准），不在前端做二次映射。
 */
import { request } from './client'
import type {
  AgentSessionActionResponse,
  AgentSessionApprovalsResponse,
  AgentSessionApproveResponse,
  AgentSessionCreatePayload,
  AgentSessionCreateResponse,
  AgentSessionInputKind,
  AgentSessionInputResponse,
  AgentSessionListResponse,
  AgentSessionMessagesResponse,
  AgentSessionInterruptResponse,
  AgentSessionRunnerSwitchResponse,
  AgentSessionRejectResponse,
  AgentSessionRestartResponse,
  AgentSessionStopResponse,
  AgentSessionView,
  ApprovalDecisionChoice,
  ApprovalView,
} from './types'

export const AGENT_SESSIONS_BASE = '/api/v1/agent-sessions'

/**
 * R5 的 `PATCH /:id/mode` 与 `PATCH /:id/profile` 已在 `server/routes/agentSessions.ts` 落地，
 * 因此这里置为 `true`，`SessionToolbar` 的「模式 / 档位」下拉会随之出现（组件侧只做
 * `AGENT_SESSION_MODE_ENDPOINTS_READY && ...` 判断，无需其它改动）。
 */
export const AGENT_SESSION_MODE_ENDPOINTS_READY = true

export interface AgentSessionListParams {
  pipelineId?: string | null
  projectId?: string | null
  status?: string | null
  limit?: number
}

/** `GET /api/v1/agent-sessions`（摘要，不含 transcript） */
export function listAgentSessions(
  params: AgentSessionListParams = {},
): Promise<AgentSessionListResponse> {
  return request<AgentSessionListResponse>(AGENT_SESSIONS_BASE, {
    query: {
      pipeline_id: params.pipelineId ?? undefined,
      project_id: params.projectId ?? undefined,
      status: params.status ?? undefined,
      limit: params.limit ?? undefined,
    },
  })
}

/** `GET /api/v1/agent-sessions/:id`（含 usage / 状态 / `allowed_actions`） */
export function getAgentSession(sessionId: string): Promise<AgentSessionView> {
  return request<AgentSessionView>(`${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}`)
}

/** `GET /api/v1/agent-sessions/:id/messages?before_seq=&limit=`（默认 100，上限 500） */
export function fetchAgentSessionMessages(
  sessionId: string,
  options: { beforeSeq?: number | null; limit?: number } = {},
): Promise<AgentSessionMessagesResponse> {
  return request<AgentSessionMessagesResponse>(
    `${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}/messages`,
    {
      query: {
        before_seq: options.beforeSeq ?? undefined,
        limit: options.limit ?? 100,
      },
    },
  )
}

/** `POST /api/v1/agent-sessions`（`mode:'standalone'` = 脱离编排） */
export function createAgentSession(
  payload: AgentSessionCreatePayload,
): Promise<AgentSessionCreateResponse> {
  return request<AgentSessionCreateResponse>(AGENT_SESSIONS_BASE, {
    method: 'POST',
    json: payload,
  })
}

function postAction<T>(sessionId: string, action: string, body?: unknown): Promise<T> {
  return request<T>(`${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}/${action}`, {
    method: 'POST',
    ...(body === undefined ? {} : { json: body }),
  })
}

/** `POST /:id/start`（`{resume:true}` = 用现有 transcript 续跑） */
export function startAgentSession(
  sessionId: string,
  options: { resume?: boolean } = {},
): Promise<AgentSessionActionResponse> {
  return postAction<AgentSessionActionResponse>(sessionId, 'start', {
    resume: options.resume ?? false,
  })
}

/** `POST /:id/pause`（当前 turn 结束后才真的 `paused`，不硬杀） */
export function pauseAgentSession(sessionId: string): Promise<AgentSessionActionResponse> {
  return postAction<AgentSessionActionResponse>(sessionId, 'pause')
}

/** `POST /:id/resume` */
export function resumeAgentSession(sessionId: string): Promise<AgentSessionActionResponse> {
  return postAction<AgentSessionActionResponse>(sessionId, 'resume')
}

/** `POST /:id/stop`（`kill_container_procs` 会 abort 当前 turn 并清理容器内进程组） */
export function stopAgentSession(
  sessionId: string,
  options: { killContainerProcs?: boolean } = {},
): Promise<AgentSessionStopResponse> {
  return postAction<AgentSessionStopResponse>(sessionId, 'stop', {
    kill_container_procs: options.killContainerProcs ?? false,
  })
}

/** `POST /:id/restart`（派生新会话；`keep_transcript` 复制历史消息） */
export function restartAgentSession(
  sessionId: string,
  options: { keepTranscript?: boolean; cleanWorkspace?: boolean } = {},
): Promise<AgentSessionRestartResponse> {
  return postAction<AgentSessionRestartResponse>(sessionId, 'restart', {
    keep_transcript: options.keepTranscript ?? false,
    clean_workspace: options.cleanWorkspace ?? false,
  })
}

/**
 * `POST /:id/approve`（body `{}`）——「通过并继续」：放行当前节点，推进 pipeline。
 *
 * 返回里 `next_session` 非空表示下一节点会话已就绪（前端可直接切过去）。
 * 409 = `not_attached` / `not_awaiting_input`，404 = 会话不存在。
 */
export function approveAgentSession(sessionId: string): Promise<AgentSessionApproveResponse> {
  return postAction<AgentSessionApproveResponse>(sessionId, 'approve', {})
}

/**
 * `POST /:id/reject`（body `{note?}`）——「退回重做」：退回当前节点并附上不满意的地方。
 *
 * 返回里的 `session.session_id` 是重做会话，可直接切过去；错误码同 {@link approveAgentSession}。
 */
export function rejectAgentSession(
  sessionId: string,
  note?: string,
): Promise<AgentSessionRejectResponse> {
  const trimmed = note?.trim()
  return postAction<AgentSessionRejectResponse>(
    sessionId,
    'reject',
    trimmed ? { note: trimmed } : {},
  )
}

/** `POST /:id/input`（多轮 / 运行中插话，`kind` 缺省 `user_message`） */
export function sendAgentSessionInput(
  sessionId: string,
  payload: { text: string; kind?: AgentSessionInputKind; inputId?: string },
): Promise<AgentSessionInputResponse> {
  return postAction<AgentSessionInputResponse>(sessionId, 'input', {
    text: payload.text,
    ...(payload.kind ? { kind: payload.kind } : {}),
    ...(payload.inputId ? { input_id: payload.inputId } : {}),
  })
}

/**
 * R5 端点（未就绪，见 {@link AGENT_SESSION_MODE_ENDPOINTS_READY}）：`PATCH /:id/mode`。
 * 现在就写好封装，端点落地后只需把开关改成 `true`。
 */
export function patchAgentSessionMode(
  sessionId: string,
  executionMode: string,
): Promise<{ session: AgentSessionView }> {
  return request<{ session: AgentSessionView }>(
    `${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}/mode`,
    { method: 'PATCH', json: { execution_mode: executionMode } },
  )
}

/** R5 端点（未就绪）：`PATCH /:id/profile` */
export function patchAgentSessionProfile(
  sessionId: string,
  runtimeProfile: string | null,
): Promise<{ session: AgentSessionView }> {
  return request<{ session: AgentSessionView }>(
    `${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}/profile`,
    { method: 'PATCH', json: { runtime_profile: runtimeProfile } },
  )
}

/** `GET /:id/approvals`（服务端 R4 固定返回空数组；R5 按 `approval.session_id` 过滤） */
export function fetchAgentSessionApprovals(
  sessionId: string,
): Promise<AgentSessionApprovalsResponse> {
  return request<AgentSessionApprovalsResponse>(
    `${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}/approvals`,
  )
}

/**
 * `ws(s)://<host>/api/v1/agent-sessions/:id/events/ws?from_seq=N`
 *
 * `fromSeq` = 客户端已收到的最后一条 `seq`，服务端只回放 `seq > fromSeq` 的事件，
 * 因此断线重连时把 `lastSeq` 传进来即可补齐缺口（`wsEvents.ts:129-141`）。
 */
export function agentSessionEventsSocketUrl(
  sessionId: string,
  fromSeq = 0,
): string {
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
  const safeSeq = Number.isFinite(fromSeq) ? Math.max(0, Math.trunc(fromSeq)) : 0
  return `${protocol}://${window.location.host}${AGENT_SESSIONS_BASE}/${encodeURIComponent(
    sessionId,
  )}/events/ws?from_seq=${safeSeq}`
}

export default listAgentSessions

// ---------------------------------------------------------------------------
// Phase 3 · 原生 TUI 接管 / 引擎热切换 / 优雅中断
// ---------------------------------------------------------------------------

/**
 * `PATCH /api/v1/agent-sessions/:id/runner` —— 跨 CLI 热切换（只在会话空闲时允许）。
 *
 * 切换会清空旧 `cli_session_id` 并把 **Handoff Digest** 写进 transcript（新引擎的下一轮
 * `historySeed` 自带「前情提要」）。`running` 时会返回 409 `session_busy`。
 */
export function patchAgentSessionRunner(
  sessionId: string,
  patch: {
    runnerKind?: string | null
    executionTarget?: string | null
    sandbox?: string | null
    model?: string | null
    binary?: string | null
    /** 关掉自动交接摘要（默认生成） */
    handoff?: boolean
  },
): Promise<AgentSessionRunnerSwitchResponse> {
  return request<AgentSessionRunnerSwitchResponse>(
    `${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}/runner`,
    {
      method: 'PATCH',
      json: {
        ...(patch.runnerKind ? { runner_kind: patch.runnerKind } : {}),
        ...(patch.executionTarget ? { execution_target: patch.executionTarget } : {}),
        ...(patch.sandbox ? { sandbox: patch.sandbox } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.binary !== undefined ? { binary: patch.binary } : {}),
        ...(patch.handoff !== undefined ? { handoff: patch.handoff } : {}),
      },
    },
  )
}

/**
 * `POST /api/v1/agent-sessions/:id/interrupt` —— 会话级优雅中断（SIGINT）。
 *
 * 与 `stop` 的区别：**不销毁会话**，当前 turn 收口回 `idle`，`cli_session_id` 保留，
 * 补一句话就能接着聊。
 */
export function interruptAgentSession(sessionId: string): Promise<AgentSessionInterruptResponse> {
  return request<AgentSessionInterruptResponse>(
    `${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}/interrupt`,
    { method: 'POST' },
  )
}

/**
 * `ws(s)://<host>/api/v1/agent-sessions/:id/tui/ws?cols=&rows=`
 *
 * 容器 PTY 里直接跑该会话的真实交互式 CLI（`codex resume` / `claude --resume` / `dsh --resume`），
 * 由后端注入 `pf_gw_` 临时令牌与持久化 CLI Home（容器内零真实密钥）。
 */
export function agentSessionTuiSocketUrl(
  sessionId: string,
  options: { cols?: number; rows?: number } = {},
): string {
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
  const cols = Math.max(1, Math.trunc(Number(options.cols ?? 100)) || 100)
  const rows = Math.max(1, Math.trunc(Number(options.rows ?? 30)) || 30)
  return `${protocol}://${window.location.host}${AGENT_SESSIONS_BASE}/${encodeURIComponent(
    sessionId,
  )}/tui/ws?cols=${cols}&rows=${rows}`
}

/**
 * `POST /api/v1/agent-sessions/:id/approvals/:approvalId/decision` —— 内联审批栏的落点
 * （`choice` ∈ `allow_once | allow_for_run | allow_rule | deny`，语义同 run 级审批）。
 */
export function decideAgentSessionApproval(
  sessionId: string,
  approvalId: string,
  payload: { choice: ApprovalDecisionChoice; note?: string },
): Promise<{ ok: boolean; approval: ApprovalView }> {
  return request<{ ok: boolean; approval: ApprovalView }>(
    `${AGENT_SESSIONS_BASE}/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(
      approvalId,
    )}/decision`,
    {
      method: 'POST',
      json: {
        choice: payload.choice,
        ...(payload.note ? { note: payload.note } : {}),
      },
    },
  )
}
