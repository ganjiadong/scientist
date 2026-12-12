/**
 * R4（`01-target-architecture.md` §2 状态机 / `round-04` §1）· 单个会话的动作闸门
 *
 * 只做一件事：**把「某状态下某个动作是否合法」变成可枚举的表**，让 router、manager、
 * 测试三处共用同一份真相（测试用 `SESSION_STATUSES × SESSION_ACTIONS` 全矩阵跑）。
 *
 * 设计要点：
 * - `start` 有两类语义，用 `{resume:true}` 区分（首轮 vs 用现有 transcript 续跑），
 *   所以表里的 key 是 `start` / `start:resume`；
 * - 非法动作一律 409（`illegal_transition`），**不是** 422：请求本身没毛病，是状态不对；
 * - `pause` / `stop` 幂等：`paused` 再 pause、`stopped` 再 stop 都放行（上层返回 200 且不改状态）。
 */
import type { SessionMode, SessionStatus } from './types'

/** 控制面动作（`POST /api/v1/agent-sessions/:id/<action>`） */
export type SessionAction = 'start' | 'resume' | 'pause' | 'stop' | 'restart' | 'input'

/**
 * 会话视图 `allowed_actions` 的动作面 = 控制面动作 + **审阅闸门裁决**。
 *
 * R7（Agent 逐个审批）新增 `approve` / `reject`：它们不是「状态机动作」（不写在 `ALLOWED` 表里，
 * 也不走 `POST /:id/:action`），而是审阅 checkpoint 的两种裁决，只有
 * `mode === 'attached' && status === 'awaiting_input'` 才允许 —— 见 `sessionAllowedActions`。
 */
export type AgentSessionAction = SessionAction | 'approve' | 'reject'

/** 审阅闸门的两个裁决动作（顺序 = UI 展示顺序） */
export const GATE_ACTIONS: readonly AgentSessionAction[] = ['approve', 'reject']

export const SESSION_ACTIONS: readonly SessionAction[] = [
  'start',
  'resume',
  'pause',
  'stop',
  'restart',
  'input',
]

export const SESSION_STATUSES: readonly SessionStatus[] = [
  'created',
  'running',
  'idle',
  'awaiting_input',
  'paused',
  'stopped',
  'failed',
]

/** 控制面统一错误（router 直接读 `status` / `code` / `extra` 组响应体） */
export class SessionLifecycleError extends Error {
  readonly status: number
  readonly code: string
  readonly detail: string
  readonly extra: Record<string, unknown>

  constructor(status: number, code: string, detail: string, extra: Record<string, unknown> = {}) {
    super(detail)
    this.name = 'SessionLifecycleError'
    this.status = status
    this.code = code
    this.detail = detail
    this.extra = extra
  }
}

/**
 * 动作 → 允许的源状态。
 *
 * 与 `01-target-architecture.md` §2 的表格逐行对齐；唯一的补充是 `start:resume`
 * 允许 `failed` 之外的「非 running 态」全部续跑（R3 已把 budget / aborted 归 `idle`，
 * 所以 `failed` 只留 `restart` 一条出口）。
 */
const ALLOWED: Record<string, readonly SessionStatus[]> = {
  start: ['created'],
  'start:resume': ['created', 'idle', 'paused', 'stopped', 'awaiting_input'],
  resume: ['paused', 'awaiting_input'],
  // `paused` → pause 是幂等边（不重复改状态）
  pause: ['created', 'running', 'idle', 'awaiting_input', 'paused'],
  // `stopped` → stop 是幂等边
  stop: ['created', 'running', 'idle', 'awaiting_input', 'paused', 'stopped'],
  // 运行中不允许 restart（规格要求先 stop，避免 attempt 记录对不上）
  restart: ['created', 'idle', 'awaiting_input', 'paused', 'stopped', 'failed'],
  // `paused` 不在表里：暂停中的会话必须先 resume 再投递（避免「暂停了却偷偷跑一轮」）
  input: ['created', 'idle', 'awaiting_input', 'running'],
}

/** `start` 的两种语义 → 表 key */
export function actionKey(action: SessionAction, options: { resume?: boolean } = {}): string {
  if (action === 'start' && options.resume) return 'start:resume'
  return action
}

/** 某状态下允许的动作（错误详情 / UI 灰色按钮用；`start` 只要有一条边合法就列出） */
export function allowedActions(status: SessionStatus): SessionAction[] {
  return SESSION_ACTIONS.filter((action) => {
    if (action === 'start') {
      const keys = [actionKey('start'), actionKey('start', { resume: true })]
      return keys.some((key) => (ALLOWED[key] ?? []).includes(status))
    }
    const statuses = ALLOWED[actionKey(action)] ?? []
    return statuses.includes(status)
  })
}

/**
 * R7（Agent 逐个审批）· 会话视图的 `allowed_actions`。
 *
 * 判定条件（对前端是唯一真相，不允许 UI 自己猜）：
 * - 其余动作仍由状态机表（`allowedActions`）决定；
 * - `approve` / `reject` **当且仅当** `mode === 'attached' && status === 'awaiting_input'`。
 *   standalone 会话永远没有（脱离编排就没有「放行 checkpoint」可言）。
 */
export function sessionAllowedActions(
  status: SessionStatus,
  mode: SessionMode,
): AgentSessionAction[] {
  const actions: AgentSessionAction[] = [...allowedActions(status)]
  if (mode === 'attached' && status === 'awaiting_input') actions.push(...GATE_ACTIONS)
  return actions
}

export function canPerform(
  status: SessionStatus,
  action: SessionAction,
  options: { resume?: boolean } = {},
): boolean {
  const statuses = ALLOWED[actionKey(action, options)] ?? []
  return statuses.includes(status)
}

/** 非法动作 → 409 `illegal_transition`（带允许动作清单，便于前端直接渲染） */
export function assertAction(
  status: SessionStatus,
  action: SessionAction,
  options: { resume?: boolean } = {},
): void {
  if (canPerform(status, action, options)) return
  const allowed = allowedActions(status)
  throw new SessionLifecycleError(
    409,
    'illegal_transition',
    `会话状态 ${status} 不允许 ${action}${options.resume ? '(resume)' : ''}（当前允许：${
      allowed.length > 0 ? allowed.join(' / ') : '无（终态请用 restart）'
    }）`,
    { from: status, action, allowed },
  )
}

/** 动作执行后会话应处的新状态（null = 由 turn 结果决定，manager 不改写） */
export function statusAfterAction(
  status: SessionStatus,
  action: SessionAction,
): SessionStatus | null {
  if (action === 'pause') return status === 'paused' ? 'paused' : 'paused'
  if (action === 'stop') return 'stopped'
  if (action === 'resume') return 'running'
  if (action === 'restart') return 'created'
  return null
}

/** 编排器视角的「该节点不该推进」状态（`round-04` §4） */
export const BLOCKING_STATUSES: readonly SessionStatus[] = ['paused', 'awaiting_input', 'stopped']

export function isBlockingStatus(status: SessionStatus): boolean {
  return BLOCKING_STATUSES.includes(status)
}
