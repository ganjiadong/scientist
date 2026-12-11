/**
 * R5 · 一次性迁移脚本（规格 §3.6 / §6 风险表）
 *
 * 把 **git HEAD 里** `server/roles.ts` 的 26 段 prompt 原样搬到 `server/roles/prompts/<role_id>.md`，
 * 同时生成 `server/roles/__tests__/prompts.snapshot.json` 作为「逐字一致」测试的冻结基准。
 *
 * 用法：`node --import tsx scripts/migrate-roles-prompts.ts [git-rev]`（默认 HEAD）
 * **只做搬家**：正文逐字复制，不重排、不换行、不改标点，避免内容漂移。
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const REV = process.argv[2] ?? 'HEAD'
const ROLES_FILE = 'server/roles.ts'
const repoRoot = process.cwd()
const outDir = path.join(repoRoot, 'server', 'roles', 'prompts')
const snapshotPath = path.join(repoRoot, 'server', 'roles', '__tests__', 'prompts.snapshot.json')

interface RawRole {
  role_id: string
  display_name: string
  stage: number
  group: string
  workspace_scope: string
  description: string
  default_system_prompt: string
  default_temperature: number
  default_max_tokens: number
}

/** 角色组 → 工具（与 `server/agent/tools/registry.ts::ROLE_GROUP_TOOL_NAMES` 对齐） */
const GROUP_TOOLS: Record<string, string[]> = {
  ideation: [
    'read_file',
    'list_files',
    'grep',
    'exec_command',
    'get_context_remaining',
    'update_plan',
    'finish',
    'report_blocked',
    'submit_result',
  ],
  coding: [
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
  ],
  review: [
    'read_file',
    'list_files',
    'grep',
    'exec_command',
    'get_context_remaining',
    'update_plan',
    'finish',
    'report_blocked',
    'submit_result',
  ],
  writing: [
    'read_file',
    'list_files',
    'grep',
    'apply_patch',
    'get_context_remaining',
    'update_plan',
    'finish',
    'report_blocked',
    'submit_result',
  ],
}

/** 角色组 → 预算（与 `server/agent/types.ts::DEFAULT_AGENT_BUDGETS` 对齐） */
const GROUP_TURNS: Record<string, number> = { ideation: 12, coding: 40, review: 12, writing: 12 }
const GROUP_WALL_CLOCK_MS: Record<string, number> = {
  ideation: 600000,
  coding: 1200000,
  review: 360000,
  writing: 600000,
}

/** 输出 schema 名（JSON schema 本体仍由 `server/llm/schemas/roleOutputs.ts` 按 role_id 提供） */
const OUTPUT_SCHEMA: Record<string, string> = {
  limitation_extractor: 'LimitationSet',
  limitation_verifier: 'LimitationVerdict',
  idea_generator: 'IdeaCandidate',
  novelty_checker: 'NoveltyScore',
  baseline_coder: 'CoderResult',
  subset_coder: 'CoderResult',
  subset_critic: 'CriticResult',
  subset_engineer: 'CoderResult',
  fullset_coder: 'CoderResult',
  fullset_critic: 'CriticResult',
  fullset_engineer: 'CoderResult',
  spec_auditor: 'SpecAuditReport',
  idea_evolver: 'IdeaEvolverResult',
  idea_selector: 'IdeaSelectorResult',
  ablation_planner: 'AblationPlan',
  ablation_coder: 'CoderResult',
  ablation_critic: 'CriticResult',
  result_comparator: 'ComparisonResult',
  initial_drafter: 'DraftResult',
  peer_reviewer: 'PeerReview',
  rebuttal_planner: 'RebuttalPlan',
  rebuttal_coder: 'DraftResult',
  paper_enhancer: 'DraftResult',
  meta_reviewer: 'MetaReview',
  ref_verifier: 'RefVerification',
  method_code_auditor: 'CoEAuditReport',
}

/** 编码类角色的角色级补充指令（§3.5 第 4 层；只写工程约定，不写研究内容） */
const CODER_INSTRUCTIONS = [
  '先用 list_files / read_file 了解现有代码结构，不要凭印象改文件。',
  '修改必须用 apply_patch，禁止整文件重写。',
  '每轮改动后必须 exec_command 跑一次最小验证。',
  '评测必须打印 [PF_METRIC] 标记行（或写 artifacts/<run>/metrics.json）。',
].join('\n')

const CODER_ROLES = new Set([
  'baseline_coder',
  'subset_coder',
  'subset_engineer',
  'fullset_coder',
  'fullset_engineer',
  'ablation_coder',
])

function readHeadSource(): string {
  return execFileSync('git', ['show', `${REV}:${ROLES_FILE}`], {
    cwd: repoRoot,
    encoding: 'utf-8',
    maxBuffer: 32 * 1024 * 1024,
  })
}

/** 逐字段抓取 RAW_ROLES（只处理本文件的实际写法：单引号、无转义换行） */
function parseRawRoles(source: string): RawRole[] {
  const roles: RawRole[] = []
  const idRe = /role_id: '([a-z0-9_]+)'/g
  const idMatches = [...source.matchAll(idRe)]
  for (let index = 0; index < idMatches.length; index += 1) {
    const match = idMatches[index]
    const start = match.index ?? 0
    const end = index + 1 < idMatches.length ? (idMatches[index + 1].index ?? source.length) : source.length
    const block = source.slice(start, end)
    const pick = (re: RegExp): string => {
      const hit = block.match(re)
      if (!hit) throw new Error(`解析失败：${match[1]} 缺少 ${re}`)
      return hit[1]
    }
    roles.push({
      role_id: match[1],
      display_name: pick(/display_name: '([^']*)'/),
      stage: Number(pick(/stage: (\d+)/)),
      group: pick(/group: '([a-z]+)'/),
      workspace_scope: pick(/workspace_scope: '([a-z]+)'/),
      description: pick(/description: '([^']*)'/),
      default_system_prompt: pick(/default_system_prompt:\s*'([^']*)'/),
      default_temperature: Number(pick(/default_temperature: ([\d.]+)/)),
      default_max_tokens: Number(pick(/default_max_tokens: (\d+)/)),
    })
  }
  return roles
}

function frontMatter(role: RawRole): string {
  const tools = GROUP_TOOLS[role.group]
  if (!tools) throw new Error(`未知角色组：${role.group}（${role.role_id}）`)
  const lines = [
    '---',
    `role_id: ${role.role_id}`,
    `display_name: ${role.display_name}`,
    `stage: ${role.stage}`,
    `group: ${role.group}`,
    `workspace_scope: ${role.workspace_scope}`,
    `description: ${role.description}`,
    `allowed_tools: [${tools.join(', ')}]`,
    `max_turns: ${GROUP_TURNS[role.group]}`,
    `max_wall_clock_ms: ${GROUP_WALL_CLOCK_MS[role.group]}`,
    `temperature: ${role.default_temperature}`,
    `max_tokens: ${role.default_max_tokens}`,
    `output_schema: ${OUTPUT_SCHEMA[role.role_id] ?? 'AgentOutput'}`,
  ]
  if (CODER_ROLES.has(role.role_id)) {
    lines.push('instructions: |')
    for (const line of CODER_INSTRUCTIONS.split('\n')) lines.push(`  ${line}`)
  }
  lines.push('---')
  return lines.join('\n')
}

function main(): void {
  const source = readHeadSource()
  const roles = parseRawRoles(source)
  if (roles.length !== 26) {
    throw new Error(`预期 26 个角色，解析到 ${roles.length} 个（git ${REV}:${ROLES_FILE}）`)
  }
  fs.mkdirSync(outDir, { recursive: true })
  const snapshot: Record<string, string> = {}
  for (const role of roles) {
    const body = `${frontMatter(role)}\n\n${role.default_system_prompt}\n`
    fs.writeFileSync(path.join(outDir, `${role.role_id}.md`), body, 'utf-8')
    snapshot[role.role_id] = role.default_system_prompt
  }
  fs.mkdirSync(path.dirname(snapshotPath), { recursive: true })
  fs.writeFileSync(
    snapshotPath,
    `${JSON.stringify({ source: `${REV}:${ROLES_FILE}`, prompts: snapshot }, null, 2)}\n`,
    'utf-8',
  )
  console.log(`migrated ${roles.length} roles → ${path.relative(repoRoot, outDir)}`)
  console.log(`snapshot → ${path.relative(repoRoot, snapshotPath)}`)
}

main()