/**
 * R5（§3）· 审批归属到会话（`approvals.agent_session_id`）
 *
 * 只做一件事：把「审批行」按 `agent_session_id` 归到某个会话，并给出会话级 REST 需要的形状。
 * 真正的读写仍在 `server/db.ts`（`listApprovalsBySession`）与 `server/store.ts`
 * （`listSessionApprovals` / `decideSessionApproval`，内部复用 run 级决策逻辑）。
 *
 * 这里的 `SessionApprovalPort` 是**窄接口**：`AgentSessionManager` 只依赖它，
 * 因此会话层单测不需要拉起整个 store。
 */

/** 会话级审批视图（字段与 run 级 `ApprovalView` 对齐，额外带 `agent_session_id`） */
export interface SessionApprovalItem {
  approval_id: string
  pipeline_id: string
  /** R5：归属会话；旧数据为 null（只能在 run 级端点看到） */
  agent_session_id: string | null
  node_id: string
  step_id: string | null
  tool_call_id: string
  kind: string
  payload: {
    cmd?: string
    domain?: string
    path?: string
    estimated_duration_ms?: number
  }
  justification: string
  matched_rule: string | null
  signature: string | null
  created_at: string
  expires_at: string
  status: 'pending' | 'allowed' | 'denied' | 'timeout'
  decision: string | null
  scope: string | null
  decided_by: string | null
  decided_at: string | null
}

/** REST 允许的四种人工结论（与 `server/policy/approvals.ts` 的 `ApprovalChoice` 同源） */
export const SESSION_APPROVAL_CHOICES = ['allow_once', 'allow_for_run', 'allow_rule', 'deny'] as const

export type SessionApprovalChoice = (typeof SESSION_APPROVAL_CHOICES)[number]

export function isSessionApprovalChoice(value: unknown): value is SessionApprovalChoice {
  return typeof value === 'string' && (SESSION_APPROVAL_CHOICES as readonly string[]).includes(value)
}

export interface SessionApprovalList {
  items: SessionApprovalItem[]
  pending: number
}

export interface SessionApprovalDecision {
  ok: true
  approval: SessionApprovalItem
  /**
   * 决策走的是哪条路：
   * - `session` = 命中了本会话的审批行（`agent_session_id` 匹配）；
   * - `run`     = 旧数据（`agent_session_id IS NULL`）或进程内等待者，复用 run 级决策逻辑。
   */
  routed_to: 'session' | 'run'
}

/** `AgentSessionManager` 依赖的审批能力（`store` 注入；缺省 → 空列表 + 404） */
export interface SessionApprovalPort {
  list(sessionId: string): SessionApprovalList
  decide(input: {
    sessionId: string
    approvalId: string
    choice: SessionApprovalChoice
    note?: string
  }): SessionApprovalDecision
}
