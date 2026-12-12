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

// ---------------------------------------------------------------------------
// R5（§4）· 按会话解析档位：`session.runtime_profile` → 角色覆盖 → run 级
// ---------------------------------------------------------------------------

/** 档位生效来源（会话视图回显用；与 `RuntimeProfile.source` 的自由字符串分开） */
export type RuntimeProfileSource = 'session' | 'role' | 'run'

/** 放宽被拒时的告警码（响应体原样回给前端，便于 UI 提示） */
export const PROFILE_CANNOT_BE_LOOSENED = 'profile_cannot_be_loosened' as const

export interface SessionRuntimeResolution {
  /** 生效档位（**保证不比 `base` 更宽松**） */
  profile: RuntimeProfile
  /** 生效值的来源：会话覆盖 / 角色收紧 / run 级 */
  source: RuntimeProfileSource
  /** 请求想放宽档位时为 `profile_cannot_be_loosened`（此时生效值仍是 base 的那一维） */
  warning?: typeof PROFILE_CANNOT_BE_LOOSENED
  /** 原样回显请求的覆盖名（未设 / 非法时为 null） */
  requested: string | null
  /** 被拒绝的具体维度（审计 / 测试断言用） */
  loosened: string[]
}

/** 会话覆盖值域（与 `PAPER_FACTORY_RUNTIME_PROFILE` 同名字面量） */
export const RUNTIME_PROFILE_NAMES: readonly RuntimeProfileName[] = [
  'yolo',
  'strict',
  'legacy',
  'readonly',
]

/** 会话覆盖值合法吗（路由层 422 判定与解析共用一份值域） */
export function isRuntimeProfileName(value: unknown): value is RuntimeProfileName {
  return typeof value === 'string' && (RUNTIME_PROFILE_NAMES as readonly string[]).includes(value)
}

/** 覆盖名 → 预设档（大小写不敏感；未知返回 null，绝不回退到 yolo） */
export function runtimeProfilePreset(name: string | null | undefined): RuntimeProfile | null {
  if (!name) return null
  const key = String(name).trim().toLowerCase()
  if (!key) return null
  const preset = RUNTIME_PROFILE_PRESETS[key]
  if (!preset) return null
  return { ...preset, ...(preset.granular ? { granular: { ...preset.granular } } : {}) }
}

function cloneProfile(profile: RuntimeProfile): RuntimeProfile {
  return { ...profile, ...(profile.granular ? { granular: { ...profile.granular } } : {}) }
}

/**
 * 覆盖 → 候选档位。
 *
 * 两种形态：预设名（`strict` / `readonly` / …）与显式维度覆盖（`{approval_policy}`）。
 * 显式覆盖是**相对 base 的增量**（没给的维度沿用 base），所以「放宽」只能由给出的维度表达。
 */
function candidateOf(
  base: RuntimeProfile,
  override: string | RuntimeProfileOverride | null | undefined,
): RuntimeProfile | null {
  if (override === null || override === undefined) return null
  if (typeof override === 'string') return runtimeProfilePreset(override)
  const candidate = cloneProfile(base)
  if (override.approval_policy) candidate.approval_policy = override.approval_policy
  if (override.sandbox_mode) candidate.sandbox_mode = override.sandbox_mode
  if (override.granular) candidate.granular = { ...override.granular }
  return candidate
}

/** 候选维度是否比 base 更宽松（沙箱更开放 / 审批更松） */
function sandboxLoosens(base: SandboxMode, candidate: SandboxMode): boolean {
  return SANDBOX_OPENNESS[candidate] > SANDBOX_OPENNESS[base]
}

function approvalLoosens(base: ApprovalPolicy, candidate: ApprovalPolicy): boolean {
  return APPROVAL_STRICTNESS[candidate] < APPROVAL_STRICTNESS[base]
}

/**
 * R5（§4）· 按会话解析档位。**只允许收紧，不允许放宽**。
 *
 * 解析顺序（后一步只能在前一步基础上更严）：
 * 1. `base` = run 级档位（`pipelineEngine.runtime`：进程 env + run 级覆盖的结果）；
 * 2. `override` = `agent_sessions.runtime_profile`（会话级；逐维收紧，放宽的那一维被丢弃并记 warning）；
 * 3. `ROLE_RUNTIME_OVERRIDES[roleId]`（保留 R2B 现状：评审类角色只读）。
 *
 * 返回的 `profile` 恒满足「不比 base 宽松」：即使将来加了新的覆盖来源，最后一道守卫也会回退到 base。
 */
export function resolveSessionRuntimeProfile(
  base: RuntimeProfile,
  roleId: string,
  override?: string | RuntimeProfileOverride | null,
): SessionRuntimeResolution {
  const requested = typeof override === 'string' && override.trim() ? String(override).trim() : null
  const loosened: string[] = []
  let profile = cloneProfile(base)
  let source: RuntimeProfileSource = 'run'

  const candidate = candidateOf(base, override)
  if (candidate) {
    let applied = false
    if (sandboxLoosens(profile.sandbox_mode, candidate.sandbox_mode)) {
      loosened.push('sandbox_mode')
    } else if (SANDBOX_OPENNESS[candidate.sandbox_mode] < SANDBOX_OPENNESS[profile.sandbox_mode]) {
      profile.sandbox_mode = candidate.sandbox_mode
      applied = true
    }
    if (approvalLoosens(profile.approval_policy, candidate.approval_policy)) {
      loosened.push('approval_policy')
    } else if (
      APPROVAL_STRICTNESS[candidate.approval_policy] > APPROVAL_STRICTNESS[profile.approval_policy]
    ) {
      profile.approval_policy = candidate.approval_policy
      // granular 只对 granular 档有意义：换到 granular 才带上它的配置，离开就丢掉
      if (candidate.approval_policy === 'granular' && candidate.granular) {
        profile.granular = { ...candidate.granular }
      } else {
        delete profile.granular
      }
      applied = true
    } else if (
      candidate.granular &&
      profile.approval_policy === 'granular' &&
      candidate.approval_policy === 'granular'
    ) {
      // 同档位：granular 的每一维 true = 保留人审，只有 true → false 才算收紧
      const next = {
        ...(profile.granular ?? { rules: false, sandbox_approval: false, request_permissions: false }),
      }
      for (const key of ['rules', 'sandbox_approval', 'request_permissions'] as const) {
        const wanted = candidate.granular[key]
        if (wanted === undefined) continue
        if (wanted === false && next[key] === true) {
          next[key] = false
          applied = true
        } else if (wanted === true && next[key] === false) {
          loosened.push(`granular.${key}`)
        }
      }
      profile.granular = next
    }
    if (applied) source = 'session'
  }

  // 角色级收紧（R2B 现状：`runtimeProfileForRole` 只会更严）
  const roleProfile = runtimeProfileForRole(profile, roleId)
  const roleChanged =
    roleProfile.sandbox_mode !== profile.sandbox_mode ||
    roleProfile.approval_policy !== profile.approval_policy
  profile = roleProfile
  if (source !== 'session' && roleChanged) source = 'role'

  // 最后一道守卫：任何来源都不许把生效档位放到 base 之外
  if (
    sandboxLoosens(base.sandbox_mode, profile.sandbox_mode) ||
    approvalLoosens(base.approval_policy, profile.approval_policy)
  ) {
    profile = cloneProfile(base)
    source = 'run'
    if (!loosened.includes('profile')) loosened.push('profile')
  }

  // 档位名要跟着生效来源走：只改维度不改 name，会让 UI 显示 base 的档位名
  // （真机验收发现：会话覆盖 strict 后 approval/sandbox 已收紧，name 仍是 yolo）
  // 只允许会话显式指定这三个名字（`legacy` 是 env 级的"退回旧行为"，不该按 agent 设）
  if (source === 'session' && requested && ['yolo', 'strict', 'readonly'].includes(requested)) {
    profile.name = requested as RuntimeProfileName
  } else if (source === 'role') {
    // 会话与角色叠加收紧后已不对应任何单一预设名
    profile.name = undefined
  }

  profile.source =
    source === 'session' ? 'session_override' : source === 'role' ? 'role_override' : base.source ?? 'run'

  return {
    profile,
    source,
    ...(loosened.length > 0 ? { warning: PROFILE_CANNOT_BE_LOOSENED } : {}),
    requested,
    loosened,
  }
}

/** 会话视图回显用的紧凑描述（档位名 + 来源） */
export function describeSessionProfile(resolution: SessionRuntimeResolution): string {
  const name = resolution.profile.name ?? resolution.profile.approval_policy
  return `${name} · source=${resolution.source}`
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
// 命令行决策：**规则表只有一份**
//
// R2B 时代这里有一张简易正则规则表。R6 起规则统一收敛到 `server/policy/`：
//   - 解析：`server/policy/parse.ts`（shlex + 元字符 + 嵌套执行 + 路径规范化）
//   - 规则与引擎：`server/policy/execPolicy.ts`（前缀匹配 + basename 回退 + 加载自检）
//   - 载体：`server/policy/rules/default.rules.json`（允许/需确认/禁止三张清单）
//   - 完整接线：`server/policy/index.ts::createToolPolicy`（档位 + 写域 + 审批）
//
// 本文件只保留 R2B 的两件事：
//   1. 档位解析（`ApprovalPolicy` / `SandboxMode`，角色只收紧不提档）
//   2. 把引擎结论按档位转成 `ToolPolicy` 决策（`never` 档 = 拒绝即回灌，绝不挂人审）
// ---------------------------------------------------------------------------
import {
  DEFAULT_RULES as POLICY_EXEC_RULES,
  evaluateParsedCommand,
  type ExecRule,
} from '../../policy/execPolicy'
import { parseCommand } from '../../policy/parse'

/**
 * 兼容 R2B 的**正则覆盖**接缝（`options.rules`）。
 * 它不是默认规则表的来源：默认规则在 `server/policy/rules/default.rules.json`。
 * 只为「测试/单次部署临时覆盖」而存在，R6 起正常路径应使用 `server/policy/index.ts`。
 */
export interface CommandRule {
  id: string
  /** 作用于 `exec_command` 的 cmd；`tools` 显式给定时改为按工具名匹配 */
  pattern: RegExp
  decision: 'allow' | 'prompt' | 'forbidden'
  justification: string
  tools?: string[]
}

/** 默认规则表（唯一真相：`server/policy/rules/default.rules.json`；这里只是转发） */
export const DEFAULT_POLICY_RULES: ExecRule[] = POLICY_EXEC_RULES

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
  /** 覆盖默认规则（R2B 兼容接缝：正则规则；R6 正常路径不传） */
  rules?: CommandRule[]
  /** 覆盖引擎规则（R6 接缝：token 前缀规则） */
  execRules?: ExecRule[]
  /** exec 的工作目录（写域判定用） */
  cwd?: string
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

function matchLegacyRule(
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
    rule.pattern.lastIndex = 0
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

  // ---- 沙箱档优先：只读档不允许任何写入（与规则引擎正交，先拦）
  if (profile.sandbox_mode === 'read_only') {
    if (WRITE_TOOLS.has(call.name)) {
      return base(deny(`沙箱档 read_only 禁止写工作区（工具 ${call.name}）`), 'sandbox_read_only')
    }
    const cmd = typeof call.arguments?.cmd === 'string' ? call.arguments.cmd : ''
    if (cmd && MUTATING_COMMAND_PATTERN.test(cmd)) {
      return base(deny('沙箱档 read_only 禁止会修改工作区的命令'), 'sandbox_read_only')
    }
  }

  // ---- R2B 兼容接缝：显式正则覆盖（正常路径不传）
  if (options.rules && call.name === 'exec_command') {
    const legacy = matchLegacyRule(call, options.rules)
    if (legacy) {
      const justification = legacy.rule.justification
      if (legacy.rule.decision === 'allow') return base(allow(), legacy.rule.id)
      if (legacy.rule.decision === 'forbidden') return base(deny(justification), legacy.rule.id)
      return base(escalate(justification), legacy.rule.id)
    }
    if (profile.approval_policy === 'untrusted') {
      return base(escalate('未命中白名单规则（untrusted 档只放行显式规则）'), null)
    }
    return base(allow(), null)
  }

  // ---- 非 exec 工具：没有命令可解析（写域由 `server/policy/index.ts` 负责）
  if (call.name !== 'exec_command') {
    return base(allow(), null)
  }

  const cmd = typeof call.arguments?.cmd === 'string' ? call.arguments.cmd : ''
  if (!cmd.trim()) return base(allow(), null)

  const parsed = parseCommand(cmd)
  const result = evaluateParsedCommand(parsed, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.execRules ? { rules: options.execRules } : {}),
  })
  const ruleId = result.matched_rule_id ?? null
  const justification = result.justification ?? result.reason

  if (result.decision === 'forbidden') return base(deny(justification), ruleId)
  if (result.decision === 'prompt') return base(escalate(justification), ruleId)

  if (ruleId === null && profile.approval_policy === 'untrusted') {
    // untrusted：未命中显式规则 → 需批准（本轮无人工通道 → 回灌）
    return base(escalate('未命中白名单规则（untrusted 档只放行显式规则）'), null)
  }
  return base(allow(), ruleId)
}

/** 档位转换（对齐 §4.1 表 + §8.2 修订） */
export function convertForProfile(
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

/** 把档位接到 R2 的 `ToolPolicy.check` 接缝上（档位转换 + 委托引擎） */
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
