/**
 * R5 · Prompt 库注册表（规格 §3.6 / D27）
 *
 * 26 个角色的 prompt 住在 `server/roles/prompts/<role_id>.md`（front-matter + 正文），
 * 本文件负责：极简 front-matter 解析（**不引 yaml 依赖**）→ 必填字段校验 → 与 `AgentRoleView` 合并。
 *
 * 校验不过（缺字段 / `output_schema` 不存在 / 未知工具名）→ **启动失败**并指名文件与行号。
 * 这比运行时静默降级好：prompt 是行为契约，坏了就应该在启动时炸。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AgentGroupKey } from '../../frontend/src/api/types'
import {
  PERMISSION_PROFILES,
  ROLE_PERMISSION_PROFILES,
  type PermissionProfileName,
} from '../policy/profiles'

export const ROLE_PROMPT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'prompts',
)

/**
 * 全局工作区与文件 I/O 协议（所有角色正文顶部通过占位符引用，单点维护）。
 * 角色 md 只写 `{{GLOBAL_WORKSPACE_PROTOCOL}}`，加载时替换为本文件的正文。
 */
export const SHARED_PROMPT_DIR = path.join(ROLE_PROMPT_DIR, '_shared')
export const GLOBAL_WORKSPACE_PROTOCOL_FILE = path.join(
  SHARED_PROMPT_DIR,
  'global_workspace_protocol.md',
)
export const GLOBAL_WORKSPACE_PROTOCOL_PLACEHOLDER = '{{GLOBAL_WORKSPACE_PROTOCOL}}'

/** 角色声明顺序（= R5 之前 `roles.ts` 的 RAW_ROLES 顺序；UI/分组视图依赖它保持稳定） */
export const ROLE_ORDER: string[] = [
  'limitation_extractor',
  'limitation_verifier',
  'idea_generator',
  'novelty_checker',
  'baseline_coder',
  'subset_coder',
  'subset_critic',
  'subset_engineer',
  'fullset_coder',
  'fullset_critic',
  'fullset_engineer',
  'spec_auditor',
  'idea_evolver',
  'idea_selector',
  'ablation_planner',
  'ablation_coder',
  'ablation_critic',
  'result_comparator',
  'initial_drafter',
  'peer_reviewer',
  'rebuttal_planner',
  'rebuttal_coder',
  'paper_enhancer',
  'meta_reviewer',
  'ref_verifier',
  'method_code_auditor',
]

/**
 * 允许出现在 front-matter `output_schema:` 里的名字。
 * 两种写法都接受：角色专属名（如 `SpecAuditReport`）与共享家族名（如 `CoderResult`）。
 * **JSON schema 本体只有一份** —— 仍由 `server/llm/schemas/roleOutputs.ts` 按 role_id 提供，
 * 这里只做「名字存在性」校验，避免出现第二份定义后悄悄漂移。
 */
export const OUTPUT_SCHEMA_NAMES: string[] = [
  'LimitationSet',
  'LimitationVerdict',
  'IdeaCandidate',
  'NoveltyScore',
  'CoderResult',
  'CriticResult',
  'SpecAuditReport',
  'IdeaEvolverResult',
  'IdeaSelectorResult',
  'AblationPlan',
  'ComparisonResult',
  'DraftResult',
  'PeerReview',
  'RebuttalPlan',
  'MetaReview',
  'RefVerification',
  'CoEAuditReport',
]

/** 允许出现在 `allowed_tools:` 里的工具名（含 R5 新增的 get_context_remaining） */
export const KNOWN_TOOL_NAMES: string[] = [
  'read_file',
  'list_files',
  'grep',
  'apply_patch',
  'write_file',
  'exec_command',
  'read_command_output',
  'stop_command',
  'get_context_remaining',
  'update_plan',
  'finish',
  'report_blocked',
  'submit_result',
]

export const ROLE_GROUPS: AgentGroupKey[] = ['ideation', 'coding', 'review', 'writing']
export const ROLE_STAGES = [1, 2, 3, 4, 5, 6]
const WORKSPACE_SCOPES = ['research', 'experiment', 'both']

/**
 * R8（§3.2 / §3.6）：上下文隔离模式。
 * - `none`：正常上下文（含历史 StepDigest 摘要 = 作者叙述）
 * - `evidence_only`：**只有证据**（台账 / 变更 diff / 草稿正文 / CoE 报告），
 *   不含任何 `StepDigest.summary`、不含作者与评审的对话（D47 的正解）
 * （§3.2 表里的 `fresh` 留给未来的“完全空上下文”档，本轮不实现）
 */
export const CONTEXT_ISOLATION_MODES = ['none', 'evidence_only'] as const
export type ContextIsolationMode = (typeof CONTEXT_ISOLATION_MODES)[number]

/** R8（§3.2）：`permission_profile` 允许值（= `server/policy/profiles.ts` 的三档） */
export const PERMISSION_PROFILE_NAMES: PermissionProfileName[] = [
  'read_only',
  'workspace_write',
  'danger_full_access',
]
/** front-matter 必填字段（缺一个就启动失败） */
export const REQUIRED_FIELDS = [
  'role_id',
  'display_name',
  'stage',
  'group',
  'workspace_scope',
  'description',
  'allowed_tools',
  'max_turns',
  'max_wall_clock_ms',
  'temperature',
  'max_tokens',
  'output_schema',
  // R8（§3.2）：能力契约三件套 —— 缺任何一个都不再是「只差一段 prompt」的角色
  'permission_profile',
  'can_spawn',
  'context_isolation',
]

export interface RolePromptFrontMatter {
  role_id: string
  display_name: string
  stage: number
  group: AgentGroupKey
  workspace_scope: 'research' | 'experiment' | 'both'
  description: string
  /** R8（§3.2）：R6 档位（必须与 `ROLE_PERMISSION_PROFILES` 一致） */
  permission_profile: PermissionProfileName
  /** R8（§3.2 / §3.3）：可派生的子角色（`[]` = 不可派生 → 看不到 spawn 工具） */
  can_spawn: string[]
  /** R8（§3.6）：`evidence_only` = 隔离评审器 */
  context_isolation: ContextIsolationMode
  allowed_tools: string[]
  max_turns: number
  max_wall_clock_ms: number
  temperature: number
  /**
   * @deprecated 输出上限改由 LLM 端点决定（`llm_profiles.max_tokens` → 窗口余量）。
   * 字段仍从 front-matter 解析并保留在 26 个角色 md 里（兼容旧文件），
   * 但**不再参与 max_tokens 解析链**：见 `server/llm/maxTokens.ts` 与
   * `server/agent/agentLoop.ts`。改输出上限请去配置中心改该 LLM 端点。
   */
  max_tokens: number
  output_schema: string
  /** 角色级补充指令（§3.5 第 4 层） */
  instructions: string
}

export interface RolePrompt {
  role_id: string
  /** 绝对路径 */
  file: string
  front_matter: RolePromptFrontMatter
  /** 正文 = system prompt（与迁移前 `default_system_prompt` 逐字相同） */
  system_prompt: string
}

/** 启动期校验失败：带文件名与（可选的）行号 */
export class RolePromptError extends Error {
  readonly file: string
  readonly line: number | null
  constructor(file: string, message: string, line: number | null = null) {
    super(`${file}${line === null ? '' : `:${line}`} · ${message}`)
    this.name = 'RolePromptError'
    this.file = file
    this.line = line
  }
}

type FrontMatterValue = string | string[]

export interface ParsedDoc {
  data: Record<string, FrontMatterValue>
  /** 每个 key 在文件里的行号（报错用） */
  lines: Record<string, number>
  body: string
}

/**
 * 极简 YAML 子集：
 * - `key: value`
 * - `key: [a, b, c]`
 * - `key: |` + 缩进块（多行文本）
 * 其它写法（嵌套、注释、引号转义）一律报错，避免「看起来支持其实不支持」。
 */
export function parseFrontMatter(source: string, file = '<inline>'): ParsedDoc {
  const text = source.replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  if (lines[0]?.trim() !== '---') {
    throw new RolePromptError(file, 'front-matter 缺失：首行必须是 ---', 1)
  }
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index
      break
    }
  }
  if (end < 0) throw new RolePromptError(file, 'front-matter 未闭合：缺少结尾 ---', 1)

  const data: Record<string, FrontMatterValue> = {}
  const lineNumbers: Record<string, number> = {}
  for (let index = 1; index < end; index += 1) {
    const raw = lines[index]
    if (!raw.trim()) continue
    if (raw.trim().startsWith('#')) continue
    if (/^\s/.test(raw)) {
      throw new RolePromptError(file, `非法的缩进行：${raw.trim()}`, index + 1)
    }
    const match = raw.match(/^([A-Za-z0-9_]+):\s*(.*)$/)
    if (!match) throw new RolePromptError(file, `无法解析的行（只支持 key: value）`, index + 1)
    const key = match[1]
    const value = match[2].trim()
    if (key in data) throw new RolePromptError(file, `字段重复：${key}`, index + 1)
    lineNumbers[key] = index + 1
    if (value === '|') {
      const block: string[] = []
      let cursor = index + 1
      while (cursor < end && (lines[cursor].trim() === '' || /^\s/.test(lines[cursor]))) {
        block.push(lines[cursor].replace(/^ {2}/, ''))
        cursor += 1
      }
      // 去掉块尾的空行
      while (block.length > 0 && block[block.length - 1].trim() === '') block.pop()
      data[key] = block.join('\n')
      index = cursor - 1
      continue
    }
    if (value.startsWith('[')) {
      if (!value.endsWith(']')) {
        throw new RolePromptError(file, `数组未闭合：${key}`, index + 1)
      }
      const inner = value.slice(1, -1).trim()
      data[key] = inner
        ? inner.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
        : []
      continue
    }
    data[key] = value
  }

  const body = lines
    .slice(end + 1)
    .join('\n')
    .trim()
  return { data, lines: lineNumbers, body }
}

function str(
  data: Record<string, FrontMatterValue>,
  key: string,
  file: string,
  lines: Record<string, number>,
): string {
  const value = data[key]
  if (typeof value !== 'string' || !value.trim()) {
    throw new RolePromptError(file, `缺少必填字段 ${key}（或值为空）`, lines[key] ?? null)
  }
  return value.trim()
}

function num(
  data: Record<string, FrontMatterValue>,
  key: string,
  file: string,
  lines: Record<string, number>,
): number {
  const raw = str(data, key, file, lines)
  const value = Number(raw)
  if (!Number.isFinite(value)) {
    throw new RolePromptError(file, `字段 ${key} 不是合法数字：${raw}`, lines[key] ?? null)
  }
  return value
}

/** 解析 + 校验单个 md 文件 */
export function parseRolePrompt(source: string, file: string): RolePrompt {
  const parsed = parseFrontMatter(source, file)
  const { data, lines } = parsed
  for (const field of REQUIRED_FIELDS) {
    if (!(field in data)) {
      throw new RolePromptError(file, `缺少必填字段：${field}`, null)
    }
  }
  const roleId = str(data, 'role_id', file, lines)
  const stage = num(data, 'stage', file, lines)
  if (!ROLE_STAGES.includes(stage)) {
    throw new RolePromptError(file, `stage 必须是 ${ROLE_STAGES.join('/')}：${stage}`, lines.stage ?? null)
  }
  const group = str(data, 'group', file, lines) as AgentGroupKey
  if (!ROLE_GROUPS.includes(group)) {
    throw new RolePromptError(
      file,
      `未知 group：${group}（允许：${ROLE_GROUPS.join(', ')}）`,
      lines.group ?? null,
    )
  }
  const workspaceScope = str(data, 'workspace_scope', file, lines)
  if (!WORKSPACE_SCOPES.includes(workspaceScope)) {
    throw new RolePromptError(
      file,
      `未知 workspace_scope：${workspaceScope}`,
      lines.workspace_scope ?? null,
    )
  }
  const toolsRaw = data.allowed_tools
  const allowedTools = Array.isArray(toolsRaw) ? toolsRaw : []
  if (allowedTools.length === 0) {
    throw new RolePromptError(file, 'allowed_tools 不能为空（至少要能收尾 submit_result）', lines.allowed_tools ?? null)
  }
  for (const tool of allowedTools) {
    if (!KNOWN_TOOL_NAMES.includes(tool)) {
      throw new RolePromptError(
        file,
        `未知工具名：${tool}（允许：${KNOWN_TOOL_NAMES.join(', ')}）`,
        lines.allowed_tools ?? null,
      )
    }
  }
  // ---- R8（§3.2）：能力契约三件套（档位 / 可派生 / 上下文隔离）-----------------
  const profileName = str(data, 'permission_profile', file, lines) as PermissionProfileName
  if (!PERMISSION_PROFILE_NAMES.includes(profileName)) {
    throw new RolePromptError(
      file,
      `未知 permission_profile：${profileName}（允许：${PERMISSION_PROFILE_NAMES.join(', ')}）`,
      lines.permission_profile ?? null,
    )
  }
  const profile = PERMISSION_PROFILES[profileName]
  for (const tool of allowedTools) {
    if (!profile.tools.includes(tool)) {
      throw new RolePromptError(
        file,
        `契约矛盾：allowed_tools 含 ${tool}，但档位 ${profileName} 只允许 [${profile.tools.join(', ')}]`,
        lines.allowed_tools ?? null,
      )
    }
  }
  const spawnRaw = data.can_spawn
  if (!Array.isArray(spawnRaw)) {
    throw new RolePromptError(
      file,
      'can_spawn 必须是数组写法（`can_spawn: []` 或 `can_spawn: [ablation_coder]`）',
      lines.can_spawn ?? null,
    )
  }
  const canSpawn = [...spawnRaw]
  for (const child of canSpawn) {
    if (!ROLE_ORDER.includes(child)) {
      throw new RolePromptError(
        file,
        `can_spawn 指向未知角色：${child}（允许：${ROLE_ORDER.join(', ')}）`,
        lines.can_spawn ?? null,
      )
    }
  }
  const isolationRaw = str(data, 'context_isolation', file, lines)
  if (!(CONTEXT_ISOLATION_MODES as readonly string[]).includes(isolationRaw)) {
    throw new RolePromptError(
      file,
      `未知 context_isolation：${isolationRaw}（允许：${CONTEXT_ISOLATION_MODES.join(', ')}）`,
      lines.context_isolation ?? null,
    )
  }
  const contextIsolation = isolationRaw as ContextIsolationMode
  const outputSchema = str(data, 'output_schema', file, lines)
  if (!OUTPUT_SCHEMA_NAMES.includes(outputSchema)) {
    throw new RolePromptError(
      file,
      `output_schema 不存在：${outputSchema}（允许：${OUTPUT_SCHEMA_NAMES.join(', ')}）`,
      lines.output_schema ?? null,
    )
  }
  if (!parsed.body.trim()) {
    throw new RolePromptError(file, 'system prompt 正文为空', null)
  }
  return {
    role_id: roleId,
    file,
    front_matter: {
      role_id: roleId,
      display_name: str(data, 'display_name', file, lines),
      stage,
      group,
      workspace_scope: workspaceScope as RolePromptFrontMatter['workspace_scope'],
      description: str(data, 'description', file, lines),
      permission_profile: profileName,
      can_spawn: canSpawn,
      context_isolation: contextIsolation,
      allowed_tools: [...allowedTools],
      max_turns: num(data, 'max_turns', file, lines),
      max_wall_clock_ms: num(data, 'max_wall_clock_ms', file, lines),
      temperature: num(data, 'temperature', file, lines),
      max_tokens: num(data, 'max_tokens', file, lines),
      output_schema: outputSchema,
      instructions: typeof data.instructions === 'string' ? data.instructions.trim() : '',
    },
    system_prompt: parsed.body,
  }
}

/**
 * R8（§3.2）：**契约交叉校验**（启动期一次）。除单文件校验外，还要保证两份表不漂移：
 * 1. front-matter 的 `permission_profile` 必须等于 R6 的 `ROLE_PERMISSION_PROFILES`；
 * 2. `can_spawn` 的目标必须自身存在（单文件校验只能查 `ROLE_ORDER`）；
 * 3. 只读档角色不允许派生（`read_only` 派生只会复制只读能力，没有正当性）。
 * 任一条不满足 → 抛 `RolePromptError`（= 服务启动失败）。
 */
export function validateRoleContracts(prompts: Map<string, RolePrompt>): void {
  for (const [roleId, prompt] of prompts) {
    const fm = prompt.front_matter
    const expected = ROLE_PERMISSION_PROFILES[roleId]
    if (expected && fm.permission_profile !== expected) {
      throw new RolePromptError(
        prompt.file,
        `契约矛盾：front-matter permission_profile=${fm.permission_profile}，` +
          `但 R6 档位表（ROLE_PERMISSION_PROFILES）是 ${expected}`,
        null,
      )
    }
    for (const child of fm.can_spawn) {
      if (!prompts.has(child)) {
        throw new RolePromptError(prompt.file, `can_spawn 指向未加载的角色：${child}`, null)
      }
    }
    if (fm.permission_profile === 'read_only' && fm.can_spawn.length > 0) {
      throw new RolePromptError(
        prompt.file,
        `契约矛盾：read_only 角色不允许 can_spawn（${fm.can_spawn.join(', ')}）`,
        null,
      )
    }
  }
}

/** 扫描目录并校验全部角色 prompt（启动时调用一次） */
export function loadRolePrompts(dir: string = ROLE_PROMPT_DIR): Map<string, RolePrompt> {
  if (!fs.existsSync(dir)) {
    throw new RolePromptError(dir, 'prompt 目录不存在')
  }
  const protocolPath = path.join(dir, '_shared', 'global_workspace_protocol.md')
  if (!fs.existsSync(protocolPath)) {
    throw new RolePromptError(dir, '缺少共享协议 _shared/global_workspace_protocol.md')
  }
  const globalProtocol = fs
    .readFileSync(protocolPath, 'utf-8')
    .replace(/\r\n/g, '\n')
    .trim()
  if (!globalProtocol) {
    throw new RolePromptError(protocolPath, '共享协议内容为空')
  }
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .sort()
  const prompts = new Map<string, RolePrompt>()
  for (const name of files) {
    const file = path.join(dir, name)
    const role = parseRolePrompt(fs.readFileSync(file, 'utf-8'), file)
    if (!role.system_prompt.includes(GLOBAL_WORKSPACE_PROTOCOL_PLACEHOLDER)) {
      throw new RolePromptError(
        file,
        `正文缺少全局协议占位符 ${GLOBAL_WORKSPACE_PROTOCOL_PLACEHOLDER}`,
        null,
      )
    }
    role.system_prompt = role.system_prompt
      .split(GLOBAL_WORKSPACE_PROTOCOL_PLACEHOLDER)
      .join(globalProtocol)
    const expected = `${role.role_id}.md`
    if (name !== expected) {
      throw new RolePromptError(file, `文件名必须是 <role_id>.md（期望 ${expected}）`, 1)
    }
    if (prompts.has(role.role_id)) {
      throw new RolePromptError(file, `role_id 重复：${role.role_id}`, null)
    }
    prompts.set(role.role_id, role)
  }
  const missing = ROLE_ORDER.filter((id) => !prompts.has(id))
  if (missing.length > 0) {
    throw new RolePromptError(dir, `缺少角色 prompt：${missing.join(', ')}`)
  }
  const extra = [...prompts.keys()].filter((id) => !ROLE_ORDER.includes(id))
  if (extra.length > 0) {
    throw new RolePromptError(dir, `存在未登记的角色 prompt：${extra.join(', ')}`)
  }
  validateRoleContracts(prompts)
  return prompts
}

/** 进程级注册表（启动即校验；失败 → 启动失败） */
export const ROLE_PROMPTS: Map<string, RolePrompt> = loadRolePrompts()

export function getRolePrompt(roleId: string): RolePrompt | undefined {
  return ROLE_PROMPTS.get(roleId)
}

/** 按声明顺序返回（`roles.ts` 直接用它派生 `AGENT_ROLES`） */
export function orderedRolePrompts(): RolePrompt[] {
  return ROLE_ORDER.map((id) => {
    const prompt = ROLE_PROMPTS.get(id)
    if (!prompt) throw new RolePromptError(ROLE_PROMPT_DIR, `缺少角色 prompt：${id}`)
    return prompt
  })
}