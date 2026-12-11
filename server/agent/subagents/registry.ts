/**
 * R8 · 子 Agent 白名单注册表（§3.2 / §3.3）
 *
 * 规矩（照抄规格，不要放宽）：
 * - `can_spawn` 是**唯一**的派生白名单来源（front-matter 声明，启动期已校验目标存在）；
 * - 不在白名单 → `spawn_subagent` 工具**对模型不可见**，即使硬编码调用也会被拒；
 * - 嵌套深度 ≤ `MAX_SPAWN_DEPTH`（2 层：父 → 子 → 孙到此为止）；
 * - 评审团（`peer_reviewer` × 3）由控制面直接扇出，**不走 spawn**（§3.2）。
 */
import { getRolePrompt } from '../../roles/registry'

/** 派生类工具名（只由 `can_spawn` 决定可见性，不写进 `allowed_tools`） */
export const SPAWN_TOOL_NAMES = [
  'spawn_subagent',
  'wait_subagent',
  'list_subagents',
  'send_message_to_subagent',
  'stop_subagent',
] as const

export type SpawnToolName = (typeof SPAWN_TOOL_NAMES)[number]

/** §3.1 反面清单：不允许「把大任务切成 20 个小步」，深度上限也是这个意思 */
export const MAX_SPAWN_DEPTH = 2

/** 子 Agent 预算最多占父级**剩余**预算的比例（§3.3 第 1 点 / §3.9） */
export const CHILD_BUDGET_SHARE = 0.5

export function spawnableRolesOf(roleId: string): string[] {
  return getRolePrompt(roleId)?.front_matter.can_spawn ?? []
}

export function canSpawnRole(parentRoleId: string, childRoleId: string): boolean {
  return spawnableRolesOf(parentRoleId).includes(childRoleId)
}

/**
 * 本角色可见的派生工具名。
 * 空数组 = 模型**连工具都看不到**（`buildToolSetForRole` 据此追加工具）。
 */
export function spawnToolsForRole(roleId: string): string[] {
  return spawnableRolesOf(roleId).length > 0 ? [...SPAWN_TOOL_NAMES] : []
}

/** 派生链是否超深（`depth` = 子 Agent 自己的深度，父 = 1） */
export function isDepthAllowed(depth: number): boolean {
  return Number.isFinite(depth) && depth >= 1 && depth <= MAX_SPAWN_DEPTH
}
