/**
 * R6 · 策略入口（规格 §3.4 三层强制 / §3.9 接线）
 *
 * 这是**唯一**接进 R2B `ToolPolicy` 接缝的实现（`pipelineEngine` 只换工厂函数）：
 *
 *   ① 工具层：角色档位（`server/policy/profiles.ts`）没给的工具 → 直接 forbidden
 *   ② 策略层：写入路径必须落在档位 `writable_paths` 内；exec 走命令策略引擎
 *   ③ 档位转换：`never`/`granular` 一律「拒绝 + justification 回灌」；只有
 *      `untrusted`/`on_request` 才会挂人工审批（`server/policy/approvals.ts`）
 *
 * 规则表不在这里：`server/policy/rules/default.rules.json`（唯一真相）。
 */
import type { PolicyDecision, ToolCallRequest, ToolPolicy } from '../agent/types'
import { convertForProfile, type PolicyAuditEvent, type RuntimeProfile } from '../agent/runtime/policy'
import { ApprovalStore, requiresHumanApproval, type ApprovalRequest } from './approvals'
import { evaluateParsedCommand, readonlyCommandAllowed } from './execPolicy'
import { parseCommand } from './parse'
import {
  checkWritePath,
  permissionProfileForRole,
  profileAllowsTool,
  WRITE_TOOL_NAMES,
  type PermissionProfile,
} from './profiles'

/** `policy_decisions` 表的一行（§3.8） */
export interface PolicyDecisionRecord {
  pipeline_id: string
  step_id?: string | null
  tool_call_id?: string | null
  /** exec | network | write | approval */
  kind: 'exec' | 'network' | 'write' | 'approval'
  /** 命令 / 域名 / 路径 */
  subject: string
  /** allow | prompt | forbidden | approved | denied */
  decision: 'allow' | 'prompt' | 'forbidden' | 'approved' | 'denied'
  matched_rule?: string | null
  justification?: string | null
  scope?: 'once' | 'run' | 'rule' | null
  decided_by: 'policy' | 'user' | 'timeout'
  created_at: string
}

/** 审计落库接缝（`store` 写 `policy_decisions` 表；测试用内存） */
export interface PolicyAuditSink {
  record(entry: PolicyDecisionRecord): void
}

export interface CreateToolPolicyOptions {
  /** 运行时档位（`resolveRuntimeProfile` 的结果，含角色收紧） */
  runtime: RuntimeProfile
  role_id?: string
  group?: string
  /** run / pipeline id（审计与审批归属） */
  run_id?: string
  pipeline_id?: string
  step_id?: string | null
  node_id?: string
  cwd?: string
  audit?: PolicyAuditSink | null
  approvals?: ApprovalStore | null
  /** 兼容 R2B 的 `onAudit`（事件层） */
  onAudit?: (event: PolicyAuditEvent) => void
  /** 审批挂起 / 恢复（宿主置 `awaiting_approval`、出横幅） */
  onApprovalRequested?: (request: ApprovalRequest) => void
  onApprovalResolved?: (
    request: ApprovalRequest,
    decision: 'allow' | 'deny',
    decidedBy: 'user' | 'timeout',
  ) => void
  now?: () => Date
}

function extractWritePath(call: ToolCallRequest): string | null {
  const args = call.arguments ?? {}
  for (const key of ['path', 'rel_path', 'file_path', 'target']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  const patch = args.patch
  if (typeof patch === 'string') {
    const match = patch.match(/\*\*\* (?:Add|Update|Delete) File: (.+)/)
    if (match) return match[1].trim()
  }
  return null
}

function subjectOf(call: ToolCallRequest): string {
  const cmd = call.arguments?.cmd
  if (typeof cmd === 'string' && cmd.trim()) return cmd.trim()
  return extractWritePath(call) ?? call.name
}

/**
 * 创建 run/step 级策略对象。
 *
 * `check()` 是 async 的：`untrusted` / `on_request` 档下会真的 await 人工审批；
 * 默认 `yolo` 档永远不会 await（`requiresHumanApproval` 为 false）。
 */
export function createToolPolicy(options: CreateToolPolicyOptions): ToolPolicy {
  const nowIso = (): string => (options.now?.() ?? new Date()).toISOString()
  const pipelineId = options.pipeline_id ?? options.run_id ?? ''

  const record = (entry: Omit<PolicyDecisionRecord, 'pipeline_id' | 'created_at'>): void => {
    try {
      options.audit?.record({ pipeline_id: pipelineId, created_at: nowIso(), ...entry })
    } catch {
      // 审计失败不能影响执行
    }
  }

  const deny = (
    justification: string,
    ruleId: string | null,
    kind: PolicyDecisionRecord['kind'],
    subject: string,
  ): PolicyDecision => {
    record({ kind, subject, decision: 'forbidden', matched_rule: ruleId, justification, decided_by: 'policy' })
    return { decision: 'forbidden', justification }
  }

  return {
    async check(call: ToolCallRequest, ctx): Promise<PolicyDecision> {
      const roleId = ctx?.role?.role_id ?? options.role_id ?? ''
      const group = (ctx?.role as { group?: string } | undefined)?.group ?? options.group
      const profile: PermissionProfile = permissionProfileForRole(roleId, group)
      const cwd = ctx?.cwd ?? options.cwd ?? '.'

      // ① 工具层：档位没给的工具，模型根本不该看到（存储层还会再查一次写域）
      if (!profileAllowsTool(profile, call.name)) {
        return deny(
          `角色 ${roleId || '(未知)'} 的能力档位 ${profile.name} 不允许使用工具 ${call.name}。可用工具：${profile.tools.join('、')}。`,
          'profile_tool_denied',
          WRITE_TOOL_NAMES.includes(call.name as (typeof WRITE_TOOL_NAMES)[number]) ? 'write' : 'exec',
          call.name,
        )
      }

      // ② 策略层：写工具必须落在档位可写路径内
      if ((WRITE_TOOL_NAMES as readonly string[]).includes(call.name)) {
        const target = extractWritePath(call)
        if (target) {
          const verdict = checkWritePath(profile, target)
          if (!verdict.allowed) {
            return deny(
              `写入被拒绝（档位 ${profile.name}）：${verdict.reason ?? '路径不可写'}。要改被判产物请用 apply_patch 改回，或换用有权写该目录的角色。`,
              verdict.code ?? 'write_denied',
              'write',
              target,
            )
          }
        }
        record({ kind: 'write', subject: target ?? call.name, decision: 'allow', decided_by: 'policy' })
        return { decision: 'allow' }
      }

      // ③ 非 exec 工具：档位已放行，直接 allow
      if (call.name !== 'exec_command') {
        record({ kind: 'exec', subject: call.name, decision: 'allow', decided_by: 'policy' })
        return { decision: 'allow' }
      }

      // ④ exec：先看档位的只读白名单，再过命令策略引擎
      const cmd = typeof call.arguments?.cmd === 'string' ? call.arguments.cmd : ''
      if (!cmd.trim()) return { decision: 'allow' }
      const parsed = parseCommand(cmd)
      if (profile.exec_readonly && profile.exec_readonly.length > 0) {
        const head = parsed.commands[0]?.tokens ?? []
        if (!readonlyCommandAllowed(head, roleId)) {
          return deny(
            `档位 ${profile.name} 的 exec_command 只允许查看类命令（${profile.exec_readonly.slice(0, 12).join('、')} 等）。需要跑训练/评测请由编码类角色执行，或改用 read_file/grep 读结果。`,
            'readonly_exec_denied',
            'exec',
            cmd,
          )
        }
      }

      const raw = evaluateParsedCommand(parsed, { cwd, profile: profile.name })
      let rawDecision = raw.decision
      let justification = raw.justification ?? raw.reason
      let ruleId = raw.matched_rule_id ?? null

      // 长任务：预计超过档位上限 → 按「需确认」处理（§3.3 最后一条）
      const timeoutMs = Number(call.arguments?.timeout_ms ?? 0)
      if (rawDecision === 'allow' && Number.isFinite(timeoutMs) && timeoutMs > profile.exec_timeout_max_ms) {
        rawDecision = 'prompt'
        justification = `预计执行时间 ${Math.round(timeoutMs / 60000)} 分钟，超过档位 ${profile.name} 的单命令上限 ${Math.round(profile.exec_timeout_max_ms / 60000)} 分钟，需要确认或拆成小任务。`
        ruleId = 'long_running'
      }

      // ⑤ 档位转换：never/granular → 拒绝回灌；untreated/on_request → 保留 prompt
      const converted =
        rawDecision === 'allow'
          ? ({ decision: 'allow' } as PolicyDecision)
          : convertForProfile(options.runtime, { decision: rawDecision, justification })

      if (converted.decision === 'allow') {
        record({
          kind: 'exec',
          subject: cmd,
          decision: 'allow',
          matched_rule: ruleId,
          decided_by: 'policy',
        })
        return converted
      }

      if (converted.decision === 'forbidden') {
        return deny(converted.justification, ruleId, 'exec', cmd)
      }

      // ⑥ 只剩 prompt：只有 untrusted / on_request 才会真的挂起
      if (!requiresHumanApproval(options.runtime.approval_policy) || !options.approvals) {
        return deny(`${justification}（当前档位不产生人工审批，直接拒绝并回灌）`, ruleId, 'exec', cmd)
      }

      const preApproved = options.approvals.lookup({
        run_id: pipelineId,
        signature: parsed.signature,
        rule: ruleId,
      })
      if (preApproved) {
        record({
          kind: 'approval',
          subject: cmd,
          decision: 'approved',
          matched_rule: ruleId,
          justification: `沿用已批准的 ${preApproved}`,
          scope: preApproved === 'allow_rule' ? 'rule' : 'run',
          decided_by: 'user',
        })
        return { decision: 'allow' }
      }

      record({
        kind: 'approval',
        subject: cmd,
        decision: 'prompt',
        matched_rule: ruleId,
        justification,
        decided_by: 'policy',
      })
      const resolution = await options.approvals.request(
        {
          run_id: pipelineId,
          pipeline_id: pipelineId,
          node_id: options.node_id ?? '',
          step_id: options.step_id ?? null,
          tool_call_id: call.id,
          kind: 'exec',
          payload: { cmd, ...(timeoutMs > 0 ? { estimated_duration_ms: timeoutMs } : {}) },
          justification,
          signature: parsed.signature,
          matched_rule: ruleId,
        },
        {
          onPending: (request) => {
            try {
              options.onApprovalRequested?.(request)
            } catch {
              /* 事件失败不影响审批 */
            }
          },
        },
      )
      try {
        options.onApprovalResolved?.(resolution.request, resolution.decision, resolution.decided_by)
      } catch {
        /* 同上 */
      }
      if (resolution.decision === 'allow') {
        record({
          kind: 'approval',
          subject: cmd,
          decision: 'approved',
          matched_rule: ruleId,
          justification,
          scope: resolution.scope === 'allow_rule' ? 'rule' : resolution.scope === 'allow_for_run' ? 'run' : 'once',
          decided_by: resolution.decided_by,
        })
        return { decision: 'allow' }
      }
      return deny(
        `${justification}（${resolution.decided_by === 'timeout' ? '审批超时 30 分钟自动拒绝' : '用户拒绝'}：请换一条不需要审批的做法）`,
        ruleId,
        'exec',
        cmd,
      )
    },
  }
}

/** 给提示/日志用的一句话档位说明 */
export function describePolicyForRole(roleId: string, group?: string): string {
  const profile = permissionProfileForRole(roleId, group)
  return `profile=${profile.name} · 可写=${profile.writable_paths.join(',') || '只读'} · 网络=${profile.network} · exec上限=${Math.round(profile.exec_timeout_max_ms / 60000)}min`
}

export type { ApprovalRequest, PermissionProfile }
export { ApprovalStore, requiresHumanApproval }
export { subjectOf }
