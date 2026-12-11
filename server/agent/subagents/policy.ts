/**
 * R8b · 派生类工具的策略接缝
 *
 * 五个 `*_subagent*` 工具是**控制面工具**（不读写文件、不执行命令）：
 * 它们的授权判据是 manifest 的 `can_spawn` 白名单，而不是 R6 的文件/命令档位。
 * 因此这里做一次**显式、可审计的**委托：
 * - 名字在 `can_spawn` 派生的工具集里 → `allow`（真正的校验在 `validateSpawnRequest`：
 *   白名单 / 深度 ≤ 2 / acceptance 必填 / 子预算 ≤ 父级剩余 50%）；
 * - 其它工具一律**原样交给底层 `ToolPolicy`**（R6 的铁律没有被绕过）；
 * - 白名单为空 → 不放行（`spawnToolsForRole` 返回空 → 走底层策略 → forbidden）。
 */
import type { ToolPolicy } from '../types'
import { spawnToolsForRole } from './registry'

export function subagentToolPolicy(base: ToolPolicy, roleId: string): ToolPolicy {
  const allowed = new Set(spawnToolsForRole(roleId))
  if (allowed.size === 0) return base
  return {
    check(call, ctx) {
      if (allowed.has(call.name)) return { decision: 'allow' }
      return base.check(call, ctx)
    },
  }
}
