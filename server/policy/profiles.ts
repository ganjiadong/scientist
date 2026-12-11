/**
 * R6 · 角色能力档位（规格 §3.4 / §4.4）—— 对齐 Codex `PermissionProfile`
 *
 * 三档 + 26 角色映射。规矩（沿用 R2B）：**角色只能收紧，不能提档**——
 * 档位由角色决定（表驱动），运行时档位（`RuntimeProfile`）只能在此基础上再收紧。
 *
 * 档位名沿用 `SandboxMode` 的词汇（`read_only` / `workspace_write` / `danger_full_access`）；
 * §3.4 表里第三档（写作组）原名 `workspace_write_net`，本轮统一为 `danger_full_access`，
 * 但**能力面按 §3.4 第三行**（只能写 `paper/**` + `artifacts/**`，网络只开 arxiv/semantic scholar）。
 * 也就是说：名字更宽，实际权限更窄，真正起作用的约束是 `writable_paths`。
 */

export type PermissionProfileName = 'read_only' | 'workspace_write' | 'danger_full_access'
export type NetworkPolicy = 'none' | 'allowlist' | 'open'

export interface PermissionProfile {
  name: PermissionProfileName
  label: string
  /** 允许的工具名（`buildToolSetForRole` 与角色组列表取交集） */
  tools: string[]
  /** 可写路径（工作区相对 glob；`[]` = 只读） */
  writable_paths: string[]
  network: NetworkPolicy
  /** 单条 exec 的超时上限（超过 → 视为「长任务」，需按档位判定） */
  exec_timeout_max_ms: number
  /** 同时可存在的后台任务数（0 = 不允许后台） */
  max_background_tasks: number
  /** read_only 档的只读命令白名单（首 token 或 basename） */
  exec_readonly?: string[]
}

const READ_ONLY_TOOLS = [
  'read_file',
  'list_files',
  'grep',
  'exec_command',
  'read_command_output',
  'stop_command',
  'get_context_remaining',
  'update_plan',
  'finish',
  'report_blocked',
  'submit_result',
  // R6b（§3.5）：/share 只读下的拉取工具（不受档位限制：只从共享目录读，不写共享目录）
  'share_pull',
]

const FULL_TOOLS = [...READ_ONLY_TOOLS, 'apply_patch', 'write_file', 'share_pull', 'share_push']

const CITATION_NETWORK = ['arxiv.org', 'export.arxiv.org', 'api.semanticscholar.org', 'doi.org']

export const PERMISSION_PROFILES: Record<PermissionProfileName, PermissionProfile> = {
  read_only: {
    name: 'read_only',
    label: '只读巡检',
    tools: READ_ONLY_TOOLS,
    writable_paths: [],
    network: 'allowlist',
    exec_timeout_max_ms: 120_000,
    max_background_tasks: 0,
    exec_readonly: [
      'ls',
      'cat',
      'head',
      'tail',
      'wc',
      'grep',
      'find',
      'file',
      'stat',
      'du',
      'df',
      'free',
      'ps',
      'nvidia-smi',
      'nvcc',
      'jq',
      'sort',
      'uniq',
      'cut',
      'awk',
      'sed',
      'diff',
      'md5sum',
      'sha256sum',
      'pwd',
      'whoami',
      'python',
      'python3',
    ],
  },
  workspace_write: {
    name: 'workspace_write',
    label: '工作区可写',
    tools: FULL_TOOLS,
    writable_paths: ['*', '**'],
    network: 'allowlist',
    exec_timeout_max_ms: 30 * 60 * 1000,
    max_background_tasks: 8,
  },
  danger_full_access: {
    name: 'danger_full_access',
    label: '写作档（窄写域）',
    tools: FULL_TOOLS,
    writable_paths: ['paper/**', 'artifacts/**', 'logs/**', '.logs/**', '.pf/**'],
    network: 'allowlist',
    exec_timeout_max_ms: 10 * 60 * 1000,
    max_background_tasks: 2,
  },
}

/** §3.4 表：26 角色 → 档位（`ROLE_ORDER` 全覆盖，测试里逐个断言） */
export const ROLE_PERMISSION_PROFILES: Record<string, PermissionProfileName> = {
  // read_only（13）：评审/审计/对照类，只读 + 只读 exec
  limitation_extractor: 'read_only',
  limitation_verifier: 'read_only',
  novelty_checker: 'read_only',
  subset_critic: 'read_only',
  fullset_critic: 'read_only',
  spec_auditor: 'read_only',
  idea_selector: 'read_only',
  ablation_critic: 'read_only',
  result_comparator: 'read_only',
  peer_reviewer: 'read_only',
  meta_reviewer: 'read_only',
  ref_verifier: 'read_only',
  method_code_auditor: 'read_only',
  // workspace_write（9）：编码/实验/构思类
  baseline_coder: 'workspace_write',
  subset_coder: 'workspace_write',
  subset_engineer: 'workspace_write',
  fullset_coder: 'workspace_write',
  fullset_engineer: 'workspace_write',
  ablation_planner: 'workspace_write',
  ablation_coder: 'workspace_write',
  idea_evolver: 'workspace_write',
  idea_generator: 'workspace_write',
  // danger_full_access（4）：写作/改稿类，写域收窄到 paper/** + artifacts/**
  initial_drafter: 'danger_full_access',
  rebuttal_planner: 'danger_full_access',
  rebuttal_coder: 'danger_full_access',
  paper_enhancer: 'danger_full_access',
}

/** 未知角色（测试/扩展）按角色组给缺省档位 */
const GROUP_DEFAULT_PROFILE: Record<string, PermissionProfileName> = {
  ideation: 'read_only',
  review: 'read_only',
  coding: 'workspace_write',
  writing: 'danger_full_access',
}

export function profileNameForRole(roleId: string, group?: string): PermissionProfileName {
  const mapped = ROLE_PERMISSION_PROFILES[roleId]
  if (mapped) return mapped
  if (group && GROUP_DEFAULT_PROFILE[group]) return GROUP_DEFAULT_PROFILE[group]
  return 'read_only'
}

export function permissionProfileForRole(roleId: string, group?: string): PermissionProfile {
  return PERMISSION_PROFILES[profileNameForRole(roleId, group)]
}

export function profileAllowsTool(profile: PermissionProfile, tool: string): boolean {
  return profile.tools.includes(tool)
}

/** 已知的写工具（策略层与存储层都要拦） */
export const WRITE_TOOL_NAMES = ['apply_patch', 'write_file'] as const

// ---------------------------------------------------------------------------
// 路径判定（工作区相对 glob）
// ---------------------------------------------------------------------------

/** `/workspace/a/b` → `a/b`；`./a/../b` → `b`（不做真实文件系统解析） */
export function normalizeWorkspacePath(input: string): string {
  let value = (input ?? '').trim().replace(/\\/g, '/')
  if (!value) return ''
  value = value.replace(/^\/workspace\/?/, '')
  const parts: string[] = []
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (parts.length > 0) parts.pop()
      continue
    }
    parts.push(segment)
  }
  return parts.join('/')
}

/** `a/**` → ^a/.*$；`*.py` → ^[^/]*\.py$ */
export function globToRegExp(pattern: string): RegExp {
  let out = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index]
    if (ch === '*') {
      if (pattern[index + 1] === '*') {
        out += '.*'
        index += 1
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      continue
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`)
}

export function isPathWritable(profile: PermissionProfile, input: string): boolean {
  if (profile.writable_paths.length === 0) return false
  const rel = normalizeWorkspacePath(input)
  if (!rel) return false
  const regs = profile.writable_paths.map((pattern) => globToRegExp(pattern))
  if (regs.some((reg) => reg.test(rel))) return true
  // 目录本身也算可写（`mkdir configs` / `cp x workspace` 这种）
  return profile.writable_paths.some((pattern) => pattern.startsWith(`${rel}/`))
}

export interface WritePathVerdict {
  allowed: boolean
  /** glober 之外的原因（共享目录 / 系统目录 / 越界） */
  reason?: string
  code?: 'share_readonly' | 'system_path' | 'outside_profile' | 'dynamic_path'
}

/**
 * 写入路径判定（工具层 + 存储层共用，保证两处结论一致）。
 * 输入既可以是工作区相对路径，也可以是 `/workspace/...` 与 `/share/...` 绝对路径。
 */
export function checkWritePath(profile: PermissionProfile, input: string): WritePathVerdict {
  const raw = (input ?? '').trim().replace(/\\/g, '/')
  if (!raw) return { allowed: false, reason: '路径为空', code: 'outside_profile' }
  if (raw.includes('$') || raw.includes('`')) {
    return {
      allowed: false,
      reason: `路径含动态展开（${raw}），无法确认写入位置`,
      code: 'dynamic_path',
    }
  }
  const absolute = raw.startsWith('/') ? raw : `/workspace/${raw}`
  if (/^\/share(\/|$)/.test(absolute)) {
    return {
      allowed: false,
      reason: '/share 是只读共享缓存（本轮改为 :ro）；写回请用 share_push 工具',
      code: 'share_readonly',
    }
  }
  if (/^\/(etc|usr|opt|root|proc|sys|bin|sbin|lib|lib64|boot|dev|run)(\/|$)/.test(absolute)) {
    return { allowed: false, reason: '系统目录不可写', code: 'system_path' }
  }
  if (!isPathWritable(profile, raw)) {
    return {
      allowed: false,
      reason: `路径 ${raw} 不在档位 ${profile.name} 的可写范围（${profile.writable_paths.join('、') || '只读'}）`,
      code: 'outside_profile',
    }
  }
  return { allowed: true }
}

export const NETWORK_ALLOWLIST_CITATIONS = CITATION_NETWORK
