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

export const ROLE_PROMPT_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'prompts',
)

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
]

export interface RolePromptFrontMatter {
  role_id: string
  display_name: string
  stage: number
  group: AgentGroupKey
  workspace_scope: 'research' | 'experiment' | 'both'
  description: string
  allowed_tools: string[]
  max_turns: number
  max_wall_clock_ms: number
  temperature: number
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

/** 扫描目录并校验全部角色 prompt（启动时调用一次） */
export function loadRolePrompts(dir: string = ROLE_PROMPT_DIR): Map<string, RolePrompt> {
  if (!fs.existsSync(dir)) {
    throw new RolePromptError(dir, 'prompt 目录不存在')
  }
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .sort()
  const prompts = new Map<string, RolePrompt>()
  for (const name of files) {
    const file = path.join(dir, name)
    const role = parseRolePrompt(fs.readFileSync(file, 'utf-8'), file)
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