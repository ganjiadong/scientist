/**
 * R2B · 运行形态档位（规格 §4.1）—— 对齐 Codex 的两个正交维度：
 *
 * - `ApprovalPolicy` ← `codex-rs/protocol/src/protocol.rs` 的 `AskForApproval`
 * - `SandboxMode`    ← `codex-rs/protocol/src/config_types.rs` 的 `SandboxMode`
 *
 * **yolo = AskForApproval::Never + SandboxMode::DangerFullAccess**（`cli/src/doctor.rs:669-680`）。
 *
 * `never` 档的语义（最容易被误读的一条，`protocol.rs:1185-1187`）：
 *
 * > Never ask the user to approve commands. Failures are immediately returned to the model.
 *
 * 也就是「不打断」≠「不设限」：策略照样生效，被拒时把失败原因 + justification 作为工具错误
 * 回灌给模型，由模型自己改道；**不产生 `awaiting_approval` 挂起**。
 *
 * 铁律（README §5 红线）：所有工具调用仍必须先过 `policy.check`——yolo 只是「拒绝即回灌」。
 */
import type { PolicyDecision, ToolCallRequest, ToolPolicy } from '../types'

// ---------------------------------------------------------------------------
// 两个正交枚举
// ---------------------------------------------------------------------------

/** 审批档（对齐 `AskForApproval`；`on_request` 对应 `OnRequest`/`on-failure`） */
export type ApprovalPolicy = 'never' | 'granular' | 'untrusted' | 'on_request'

/** 沙箱档（对齐 `SandboxMode`） */
export type SandboxMode = 'danger_full_access' | 'workspace_write' | 'read_only'

export interface GranularApprovalConfig {
  /** execpolicy 规则命中时是否保留人审（false → 自动拒绝，不弹给用户） */
  rules: boolean
  /** 沙箱越界是否保留人审 */
  sandbox_approval: boolean
  /** 模型主动 request_permissions 是否保留人审 */
  request_permissions: boolean
}

/** 档位解析来源：`legacy` 是回滚开关（回到 R2 的强制 submit_result + 固定队列 + chatWithStep 旁路） */
export type RuntimeProfileName = 'yolo' | 'strict' | 'legacy' | 'readonly'

export interface RuntimeProfile {
  approval_policy: ApprovalPolicy
  sandbox_mode: SandboxMode
  granular?: GranularApprovalConfig
  /** 只增字段：解析来源，便于日志/审计 */
  name?: RuntimeProfileName
  /** 只增字段：'env' | 'role_override' | 'default' */
  source?: string
}

// ---------------------------------------------------------------------------
// 预设档位
// ---------------------------------------------------------------------------

/** yolo（默认）：不打断 + 全权限，失败回灌模型 */
export const YOLO: RuntimeProfile = {
  approval_policy: 'never',
  sandbox_mode: 'danger_full_access',
  name: 'yolo',
}

/** 严格人工（非默认，R6 原设计的 HITL，降级为可选档） */
export const STRICT_HUMAN: RuntimeProfile = {
  approval_policy: 'on_request',
  sandbox_mode: 'workspace_write',
  name: 'strict',
}

/** 保守部署：命中规则自动拒绝并回灌（不弹窗） */
export const CONSERVATIVE_GRANULAR: RuntimeProfile = {
  approval_policy: 'granular',
  sandbox_mode: 'workspace_write',
  granular: { rules: false, sandbox_approval: false, request_permissions: false },
  name: 'strict',
}

/** 只读巡检：仅白名单规则放行 */
export const READONLY_UNTRUSTED: RuntimeProfile = {
  approval_policy: 'untrusted',
  sandbox_mode: 'read_only',
  name: 'readonly',
}

/** 回滚档：档位本身是 yolo，但宿主会关掉 goal/steer/自停收敛（见 `isLegacyRuntime`） */
export const LEGACY: RuntimeProfile = {
  approval_policy: 'never',
  sandbox_mode: 'danger_full_access',
  name: 'legacy',
}

/** `PAPER_FACTORY_RUNTIME_PROFILE` 的取值 → 预设档 */
export const RUNTIME_PROFILE_PRESETS: Record<string, RuntimeProfile> = {
  yolo: YOLO,
  strict: CONSERVATIVE_GRANULAR,
  legacy: LEGACY,
  readonly: READONLY_UNTRUSTED,
  granular: CONSERVATIVE_GRANULAR,
  untrusted: READONLY_UNTRUSTED,
  on_request: STRICT_HUMAN,
}

/** 环境变量名（部署侧一键切换，见规格 §7） */
export const RUNTIME_PROFILE_ENV = 'PAPER_FACTORY_RUNTIME_PROFILE'

const APPROVAL_STRICTNESS: Record<ApprovalPolicy, number> = {
  never: 0,
  granular: 1,
  untrusted: 2,
  on_request: 3,
}

const SANDBOX_OPENNESS: Record<SandboxMode, number> = {
  read_only: 0,
  workspace_write: 1,
  danger_full_access: 2,
}

/**
 * 角色级覆盖（只允许**收紧**，不允许提升；对齐 R8「子 Agent 不得自行提升档位」）。
 * 评审类角色天然是只读的，与 yolo 不冲突（yolo 指不打断，不是指可写）。
 */
export const ROLE_RUNTIME_OVERRIDES: Record<
  string,
  { approval_policy?: ApprovalPolicy; sandbox_mode?: SandboxMode }
> = {
  peer_reviewer: { sandbox_mode: 'read_only' },
  meta_reviewer: { sandbox_mode: 'read_only' },
  ref_verifier: { sandbox_mode: 'read_only' },
  method_code_auditor: { sandbox_mode: 'read_only' },
  spec_auditor: { sandbox_mode: 'read_only' },
  novelty_checker: { sandbox_mode: 'read_only' },
}

export interface RuntimeProfileOverride {
  approval_policy?: ApprovalPolicy
  sandbox_mode?: SandboxMode
  granular?: GranularApprovalConfig
  /** 角色 id：命中 `ROLE_RUNTIME_OVERRIDES` 时按「只能收紧」合并 */
  role_id?: string
}

/**
 * 解析运行档位。
 *
 * @param env 默认 `process.env`
 * @param override run 级显式覆盖 + 角色级覆盖（角色覆盖只能收紧）
 */
export function resolveRuntimeProfile(
  env: Record<string, string | undefined> = process.env,
  override: RuntimeProfileOverride = {},
): RuntimeProfile {
  const raw = String(env[RUNTIME_PROFILE_ENV] ?? '')
    .trim()
    .toLowerCase()
  const preset = raw ? RUNTIME_PROFILE_PRESETS[raw] : undefined
  let profile: RuntimeProfile = preset
    ? { ...preset, ...(preset.granular ? { granular: { ...preset.granular } } : {}) }
    : { ...YOLO }
  if (!profile.source) profile.source = preset ? 'env' : 'default'

  if (override.approval_policy) {
    profile.approval_policy = override.approval_policy
    profile.source = 'run_override'
  }
  if (override.sandbox_mode) {
    profile.sandbox_mode = override.sandbox_mode
    profile.source = 'run_override'
  }
  if (override.granular) {
    profile.granular = { ...override.granular }
    profile.source = 'run_override'
  }

  if (override.role_id) {
    profile = runtimeProfileForRole(profile, override.role_id)
  }
  return profile
}

/** 角色级收紧（不提升）：沙箱只能更小、审批只能更严 */
export function runtimeProfileForRole(profile: RuntimeProfile, roleId: string): RuntimeProfile {
  const roleOverride = ROLE_RUNTIME_OVERRIDES[roleId]
  if (!roleOverride) return { ...profile }
  const next: RuntimeProfile = { ...profile, source: 'role_override' }
  if (
    roleOverride.sandbox_mode &&
    SANDBOX_OPENNESS[roleOverride.sandbox_mode] < SANDBOX_OPENNESS[profile.sandbox_mode]
  ) {
    next.sandbox_mode = roleOverride.sandbox_mode
  }
  if (
    roleOverride.approval_policy &&
    APPROVAL_STRICTNESS[roleOverride.approval_policy] > APPROVAL_STRICTNESS[profile.approval_policy]
  ) {
    next.approval_policy = roleOverride.approval_policy
  }
  return next
}

/** 回滚开关：`PAPER_FACTORY_RUNTIME_PROFILE=legacy` */
export function isLegacyRuntime(profile: RuntimeProfile): boolean {
  return profile.name === 'legacy'
}

export function describeRuntimeProfile(profile: RuntimeProfile): string {
  const granular = profile.granular
    ? ` · granular(rules=${profile.granular.rules},sandbox_approval=${profile.granular.sandbox_approval},request_permissions=${profile.granular.request_permissions})`
    : ''
  return `approval=${profile.approval_policy} · sandbox=${profile.sandbox_mode}${granular} · source=${profile.source ?? 'default'}`
}

// ---------------------------------------------------------------------------
// 命令规则（R6 策略引擎的最小实现；R6 只需替换 `rules`，不动本文件契约）
// ---------------------------------------------------------------------------

export interface CommandRule {
  id: string
  /** 作用于 `exec_command` 的 cmd；`tools` 显式给定时改为按工具名匹配 */
  pattern: RegExp
  decision: 'allow' | 'prompt' | 'forbidden'
  justification: string
  tools?: string[]
}

/** 默认规则表（宁缺毋滥：只放「确定性高危」与「确定性安全」两类） */
export const DEFAULT_POLICY_RULES: CommandRule[] = [
  {
    id: 'rm_root',
    pattern: /(^|[;&|]\s*)rm\s+(-[^\s]+\s+)*(\/|\/\*|~|~\/|\$HOME)(\s|$)/,
    decision: 'forbidden',
    justification: '禁止递归删除根目录或家目录（不可恢复）',
  },
  {
    id: 'rm_recursive_force',
    pattern: /(^|[;&|]\s*)rm\s+-[^\s]*[rf][^\s]*\s+(-[^\s]+\s+)*(?!--no-preserve-root)(\/(?!workspace)[^\s]*)/,
    decision: 'prompt',
    justification: '对容器绝对路径执行 rm -rf，需要人工确认影响范围',
  },
  {
    id: 'mkfs_or_dd',
    pattern: /\b(mkfs(\.\w+)?|fdisk|parted|dd\s+of=\/dev\/)/,
    decision: 'forbidden',
    justification: '禁止操作块设备（会破坏容器文件系统）',
  },
  {
    id: 'fork_bomb',
    pattern: /:\(\)\s*\{[^}]*:\s*\|\s*:/,
    decision: 'forbidden',
    justification: '禁止 fork 炸弹',
  },
  {
    id: 'host_power',
    pattern: /\b(shutdown|reboot|halt|poweroff|init\s+0)\b/,
    decision: 'forbidden',
    justification: '禁止关闭宿主机/容器',
  },
  {
    id: 'nested_docker',
    pattern: /\bdocker\s+(exec|run|create|rm|kill|compose)\b/,
    decision: 'forbidden',
    justification: '容器的 /workspace 内禁止嵌套调用 docker（越权访问宿主 Docker socket）',
  },
  {
    id: 'sudo',
    pattern: /(^|[;&|]\s*)sudo\b/,
    decision: 'prompt',
    justification: '提权命令需要人工确认',
  },
  {
    id: 'chmod_world_writable_root',
    pattern: /chmod\s+(-R\s+)?[0-7]{3,4}\s+\/(\s|$)/,
    decision: 'forbidden',
    justification: '禁止修改根目录权限',
  },
  {
    id: 'pip_install',
    pattern: /\b(pip3?|uv\s+pip)\s+install\b/,
    decision: 'allow',
    justification: '安装依赖是受允许的常规操作（容器内）',
  },
]

/** 只读档下禁止的写工具 */
export const WRITE_TOOLS = new Set(['apply_patch', 'write_file'])

/** 只读档下禁止的破坏性命令 */
export const MUTATING_COMMAND_PATTERN =
  /\b(rm|mv|cp|tee|truncate|dd|chmod|chown|mkdir|rmdir|touch|ln|pip3?\s+install|uv\s+pip\s+install|apt-get\s+(install|remove)|git\s+(commit|checkout|reset|push|merge|rebase))\b/

// ---------------------------------------------------------------------------
// 审计事件
// ---------------------------------------------------------------------------

export interface PolicyAuditEvent {
  type: 'policy_unmatched' | 'policy_denied' | 'policy_escalated' | 'policy_allowed'
  call_id: string
  tool: string
  rule_id: string | null
  decision: PolicyDecision['decision']
  justification: string
  approval_policy: ApprovalPolicy
  sandbox_mode: SandboxMode
}

export interface RuntimeToolPolicyOptions {
  onAudit?: (event: PolicyAuditEvent) => void
  /** 覆盖默认规则（R6 接缝 / 测试用） */
  rules?: CommandRule[]
}

export interface RuntimePolicyEvaluation {
  decision: PolicyDecision
  audit: PolicyAuditEvent | null
  rule_id: string | null
}

function allow(): PolicyDecision {
  return { decision: 'allow' }
}

function deny(justification: string): PolicyDecision {
  return { decision: 'forbidden', justification }
}

function escalate(justification: string): PolicyDecision {
  return { decision: 'prompt', justification }
}

function matchRule(
  call: ToolCallRequest,
  rules: CommandRule[],
): { rule: CommandRule; target: string } | null {
  const cmd = typeof call.arguments?.cmd === 'string' ? call.arguments.cmd : ''
  for (const rule of rules) {
    const appliesTo =
      rule.tools && rule.tools.length > 0
        ? rule.tools.includes(call.name)
        : call.name === 'exec_command'
    if (!appliesTo) continue
    const target = rule.tools && rule.tools.length > 0 ? call.name : cmd
    if (!target) continue
    if (rule.pattern.test(target)) return { rule, target }
  }
  return null
}

/**
 * 纯函数判定（单测直接调）：把「原始策略判定」按档位转换成最终决策。
 *
 * | 原始判定 | never | granular(all false) | untrusted | on_request |
 * | --- | --- | --- | --- | --- |
 * | allow | allow | allow | allow | allow |
 * | prompt | **forbidden（回灌）** | **forbidden（自动拒绝）** | forbidden（回灌） | prompt（人审） |
 * | forbidden | forbidden | forbidden | forbidden | forbidden |
 * | 未命中规则 | allow + policy_unmatched 审计 | allow + 审计 | prompt→forbidden | allow |
 */
export function evaluateRuntimePolicy(
  profile: RuntimeProfile,
  call: ToolCallRequest,
  options: RuntimeToolPolicyOptions = {},
): RuntimePolicyEvaluation {
  const rules = options.rules ?? DEFAULT_POLICY_RULES
  const base = (decision: PolicyDecision, ruleId: string | null): RuntimePolicyEvaluation => {
    const final = convertForProfile(profile, decision)
    const auditType: PolicyAuditEvent['type'] =
      ruleId === null && decision.decision === 'allow'
        ? 'policy_unmatched'
        : final.decision === 'forbidden' && decision.decision === 'prompt'
          ? 'policy_denied'
          : decision.decision === 'prompt'
            ? 'policy_escalated'
            : final.decision === 'allow'
              ? 'policy_allowed'
              : 'policy_denied'
    return {
      decision: final,
      rule_id: ruleId,
      audit: {
        type: auditType,
        call_id: call.id,
        tool: call.name,
        rule_id: ruleId,
        decision: final.decision,
        justification:
          final.decision === 'allow' ? '' : (final as { justification: string }).justification,
        approval_policy: profile.approval_policy,
        sandbox_mode: profile.sandbox_mode,
      },
    }
  }

  // ---- 沙箱档优先：只读档不允许任何写入
  if (profile.sandbox_mode === 'read_only') {
    if (WRITE_TOOLS.has(call.name)) {
      return base(deny(`沙箱档 read_only 禁止写工作区（工具 ${call.name}）`), 'sandbox_read_only')
    }
    const cmd = typeof call.arguments?.cmd === 'string' ? call.arguments.cmd : ''
    if (cmd && MUTATING_COMMAND_PATTERN.test(cmd)) {
      return base(deny('沙箱档 read_only 禁止会修改工作区的命令'), 'sandbox_read_only')
    }
  }

  const matched = matchRule(call, rules)
  if (!matched) {
    if (profile.approval_policy === 'untrusted') {
      // untrusted：除非显式规则放行，一律需批准；本轮无人工通道 → 回灌
      return base(escalate('未命中白名单规则（untrusted 档只放行显式规则）'), null)
    }
    return base(allow(), null)
  }

  const justification = matched.rule.justification
  if (matched.rule.decision === 'allow') return base(allow(), matched.rule.id)
  if (matched.rule.decision === 'forbidden') return base(deny(justification), matched.rule.id)
  return base(escalate(justification), matched.rule.id)
}

/** 档位转换（对齐 §4.1 表 + §8.2 修订） */
function convertForProfile(
  profile: RuntimeProfile,
  decision: PolicyDecision,
): PolicyDecision {
  if (decision.decision === 'allow') return decision
  const justification = decision.justification
  switch (profile.approval_policy) {
    case 'never':
      return deny(`${justification}（yolo/never 档：不打断用户，直接把失败原因回灌模型）`)
    case 'granular': {
      const granular =
        profile.granular ?? { rules: false, sandbox_approval: false, request_permissions: false }
      if (decision.decision === 'prompt' && !granular.rules) {
        return deny(`${justification}（granular 档 rules=false：自动拒绝，不弹给用户）`)
      }
      return decision
    }
    case 'untrusted':
      return decision.decision === 'prompt'
        ? deny(`${justification}（untrusted 档：仅放行显式白名单规则，未获批准即拒绝）`)
        : decision
    case 'on_request':
    default:
      return decision
  }
}

/** 把档位接到 R2 的 `ToolPolicy.check` 接缝上（R6 只替换 `rules`） */
export function createRuntimeToolPolicy(
  profile: RuntimeProfile,
  options: RuntimeToolPolicyOptions = {},
): ToolPolicy {
  return {
    check: (call) => {
      const evaluation = evaluateRuntimePolicy(profile, call, options)
      if (evaluation.audit && evaluation.audit.type !== 'policy_allowed') {
        try {
          options.onAudit?.(evaluation.audit)
        } catch {
          // 审计失败不能影响执行
        }
      }
      return evaluation.decision
    },
  }
}

/** 给模型看的拒绝文案（与 R2 `forbiddenMessage` 同构，额外带 yolo 说明） */
export function runtimeDeniedMessage(call: ToolCallRequest, decision: PolicyDecision): string {
  const justification =
    decision.decision === 'allow' ? '' : decision.justification
  return `工具 ${call.name} 被策略拒绝执行：${justification}`
}
