/**
 * 外部 CLI 的「任务包 / 结构化交付」契约
 *
 * 外部 CLI 不认识自研工具（`apply_patch` / `submit_result` / `get_context_remaining`），
 * 所以这里把 `AgentStepInput` 渲染成**自包含**的任务 Prompt，并把结构化结果落到一个
 * 约定文件里（`result.json`），宿主再用**同一套** `validateRolePayload` 校验 ——
 * 这样「CLI 结果」与「builtin 结果」走同一条验收标准，不会出现两套真相。
 *
 * 目录约定（工作区相对）：
 *   .pf/runs/<run_id>/steps/<step_key>/prompt.md
 *   .pf/runs/<run_id>/steps/<step_key>/result.json
 */
import fs from 'node:fs'
import path from 'node:path'
import type { AgentStepInput, ChatMessageInput, RoleManifest } from '../types'
import { validateRolePayload } from '../schemaValidate'

export const PF_RUNS_DIR = '.pf/runs'

/** 自研工具名 → 外部 CLI 能理解的等价表述（Prompt 里不再出现自研工具名） */
const BUILTIN_TOOL_REWRITES: Array<[RegExp, string]> = [
  [/\bsubmit_result\b/g, '把结构化结果写入 result.json'],
  [/\bapply_patch\b/g, '直接编辑目标文件'],
  [/\bwrite_file\b/g, '直接写目标文件'],
  [/\bread_file\b/g, '读取文件'],
  [/\blist_files\b/g, '列目录'],
  [/\bexec_command\b/g, '在 shell 里执行命令'],
  [/\bread_command_output\b/g, '查看命令输出'],
  [/\bstop_command\b/g, '终止命令'],
  [/\bget_context_remaining\b/g, '（无需查询上下文余量）'],
  [/\bupdate_plan\b/g, '维护执行计划'],
  [/\breport_blocked\b/g, '说明阻塞原因'],
  [/\bshare_pull\b/g, '从共享目录读取'],
  [/\bspawn_subagent\b/g, '派生一个子任务'],
]

/** 把自研工具名换成通用表述（保留语义，避免外部 CLI 去找不存在的工具） */
export function neutralizeBuiltinToolMentions(text: string): string {
  let out = text ?? ''
  for (const [pattern, replacement] of BUILTIN_TOOL_REWRITES) {
    out = out.replace(pattern, replacement)
  }
  return out
}

/** 文件系统安全的分段名（run_id / step_key 里可能有 `:` `/` 空格） */
export function safeSegment(value: string, fallback = 'unknown'): string {
  const cleaned = String(value ?? '')
    .trim()
    .replace(/[^\w.-]+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 80)
  return cleaned.length > 0 ? cleaned : fallback
}

/** `step_key`：角色 + stage + attempt + scope（足够区分同一步的多次尝试） */
export function stepKeyFor(args: {
  roleId: string
  stage?: number | null
  attemptNo?: number | null
  scopeKey?: string | null
}): string {
  const parts = [
    safeSegment(args.roleId, 'role'),
    `s${Number.isFinite(Number(args.stage)) ? Number(args.stage) : 0}`,
    `a${Number.isFinite(Number(args.attemptNo)) ? Number(args.attemptNo) : 1}`,
    safeSegment(args.scopeKey ?? 'run', 'run'),
  ]
  return parts.join('__')
}

export interface StepArtifactPaths {
  /** 绝对目录（含 prompt.md / result.json） */
  dir: string
  promptPath: string
  resultPath: string
  /** 相对工作区根目录的路径（写进 Prompt 给 CLI 看） */
  relativeDir: string
  relativePromptPath: string
  relativeResultPath: string
}

export function stepArtifactPaths(
  workspaceRoot: string,
  runId: string,
  stepKey: string,
): StepArtifactPaths {
  const relativeDir = path.posix.join(
    PF_RUNS_DIR,
    safeSegment(runId, 'run'),
    'steps',
    safeSegment(stepKey, 'step'),
  )
  const dir = path.join(workspaceRoot, ...relativeDir.split('/'))
  return {
    dir,
    promptPath: path.join(dir, 'prompt.md'),
    resultPath: path.join(dir, 'result.json'),
    relativeDir,
    relativePromptPath: path.posix.join(relativeDir, 'prompt.md'),
    relativeResultPath: path.posix.join(relativeDir, 'result.json'),
  }
}

function renderLayerSections(input: AgentStepInput): string[] {
  const blocks: string[] = []
  const context = input.context ?? { digest: '' }
  if (context.goal_context && context.goal_context.trim()) {
    blocks.push('### 目标（goal）', context.goal_context.trim(), '')
  }
  const layers = Array.isArray(context.layers) ? context.layers : []
  // `instruction` 层由「本次任务」一节承载，避免重复
  for (const layer of layers) {
    if (!layer || layer.id === 'instruction') continue
    const content = String(layer.content ?? '').trim()
    if (!content) continue
    blocks.push(`### 上下文层 ${layer.id}（约 ${layer.tokens} tokens）`, content, '')
  }
  if (blocks.length === 0) {
    if (context.digest && context.digest.trim()) blocks.push(context.digest.trim(), '')
    for (const section of context.sections ?? []) {
      if (!section) continue
      blocks.push(`### ${neutralizeBuiltinToolMentions(section.title)}`, String(section.body ?? '').trim(), '')
    }
  }
  return blocks
}

/** 会话历史（前序 transcript）：只带尾巴，避免把上下文窗口一次性灌满 */
export function renderHistorySeed(
  seed: ChatMessageInput[] | undefined,
  options: { maxChars?: number; maxMessages?: number } = {},
): string {
  const list = Array.isArray(seed) ? seed.filter((message) => message && message.role !== 'system') : []
  if (list.length === 0) return ''
  const maxChars = options.maxChars ?? 16000
  const maxMessages = options.maxMessages ?? 30
  const tail = list.slice(-maxMessages)
  const lines: string[] = []
  let used = 0
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const message = tail[index]
    const text = neutralizeBuiltinToolMentions(String(message.content ?? ''))
    const entry = `[${message.role}] ${text}`
    if (used + entry.length > maxChars) break
    lines.unshift(entry)
    used += entry.length
  }
  return lines.join('\n\n')
}

export interface RenderCliPromptOptions {
  /** CLI 名（codex / claude_code / deepseek_harness / antigravity / custom_cli），只用于标题与日志 */
  runnerKind?: string
  model?: string
  baseUrl?: string
  /** 工作区根目录（写给 CLI 看的路径基准） */
  cwd?: string
  /** 跨任务共享目录（容器视图为 `/share`；host_workspace 不传：路径随部署而异） */
  shareRoot?: string
  includeSchema?: boolean
  includeHistory?: boolean
  /**
   * 只读角色：禁止写文件（包括 `result.json`），结构化结果改为在回复末尾输出 ```json 代码块。
   * 由各 Runner 按 `resolveSandboxModeForRole()` 传入。
   */
  readOnly?: boolean
  /**
   * 独立调试会话（`standalone:<session_id>`）：不强制写 `result.json`、不要求 JSON Schema，
   * 改为自由协作指引。`writeCliPrompt` 会依据 `isStandaloneRun()` 自动打开。
   */
  standalone?: boolean
  /**
   * Phase 4：平台 MCP 工具是否可用（网关在跑且没被 `PAPER_FACTORY_MCP_ENABLED=0` 关掉）。
   * 可用时交付契约**优先**引导调 `pf_submit_result`（宿主直接收对象、当场回字段级错误），
   * 写 `result.json` / 末尾 JSON 代码块退化为兜底 —— 老 CLI 与离线路径行为不变。
   */
  mcpEnabled?: boolean
}

/**
 * 独立调试会话（Agent 控制台）的判定：`buildStandaloneStepInput` 用 `standalone:<session_id>`
 * 作为 run_id，所以前缀是可靠的标识（流水线的 run_id 是 `run_...`）。
 */
export function isStandaloneRun(input: Pick<AgentStepInput, 'run'> | null | undefined): boolean {
  return String(input?.run?.run_id ?? '').startsWith('standalone:')
}


/** 渲染面向外部 CLI 的自包含任务包 */
export function renderCliPrompt(
  input: AgentStepInput,
  paths: StepArtifactPaths,
  options: RenderCliPromptOptions = {},
): string {
  const role = input.role
  // 独立调试会话（`standalone:<session_id>`）自动切到自由协作契约；显式 options 仍可强制
  const standalone = options.standalone === true || isStandaloneRun(input)
  const includeSchema = options.includeSchema !== false
  const includeHistory = options.includeHistory !== false
  const lines: string[] = []

  lines.push('# Paper Factory · 外部 Agent 任务包')
  lines.push('')
  lines.push(
    standalone
      ? `你正在以 **${role.display_name ?? role.role_id}**（role_id=${role.role_id} · group=${role.group}）的身份` +
          `参与一次**交互式调试会话**：用户在控制台直接提需求，你直接动手完成并用清晰文本汇报。`
      : `你正在以 **${role.display_name ?? role.role_id}**（role_id=${role.role_id} · group=${role.group}）的身份` +
          `完成科研流水线的一个节点。跑批由宿主编排，你只需要完成本次任务并交付结构化结果。`,
  )
  if (options.cwd) {
    lines.push('')
    lines.push(`工作区根目录：\`${options.cwd}\`（下文所有相对路径都相对它；请在当前目录内工作）。`)
  }
  if (options.shareRoot) {
    lines.push(
      `跨任务共享目录：\`${options.shareRoot}\`（默认只读；模型 / 数据集缓存与复用规则见「角色准则」中的全局 I/O 协议）。`,
    )
  }
  if (options.runnerKind) {
    lines.push(
      `执行通道：${options.runnerKind}` +
        (options.model ? ` · model=${options.model}` : '') +
        (options.baseUrl ? ` · endpoint=${options.baseUrl}` : ''),
    )
  }
  lines.push('')

  lines.push('## 角色准则')
  lines.push(neutralizeBuiltinToolMentions(role.system_prompt ?? '').trim())
  lines.push('')

  lines.push('## 本次任务')
  lines.push(neutralizeBuiltinToolMentions(input.instruction ?? '').trim())
  lines.push('')

  const contextBlocks = renderLayerSections(input)
  if (contextBlocks.length > 0) {
    lines.push('## 上下文')
    lines.push('')
    lines.push(...contextBlocks)
  }

  if (includeHistory) {
    const history = renderHistorySeed(input.historySeed)
    if (history) {
      lines.push('## 会话历史（前序消息，供参考）')
      lines.push('')
      lines.push(history)
      lines.push('')
    }
  }

  if (standalone) {
    // 独立调试会话：用户要的是"办事 + 汇报"，不是流水线 JSON 交付物。
    // 这里提前收口，**不**输出 result.json 强制要求，也不贴 JSON Schema。
    lines.push('## 调试会话契约（自由协作）')
    lines.push('')
    lines.push(
      '1. 这是一次**交互式调试会话**（不属于科研流水线节点）：直接完成用户指令即可 —— ' +
        '**不需要**写结果文件、**不需要**遵守任何 JSON Schema、也不要求输出 JSON。',
    )
    lines.push(
      '2. 该动手就动手：读文件、跑命令、改代码都在当前工作区内进行（任务明确要求只读时只读）。',
    )
    lines.push(
      '3. 结束时用清晰的中文文本汇报：做了什么 · 改了哪些文件（相对路径）· 验证方式与结论' +
        '（命令 + 关键输出）· 遗留风险或下一步建议。',
    )
    lines.push('4. 无法完成时：说明卡点、已尝试的方案、需要用户补充的信息（不要编造结果）。')
    lines.push('')
    lines.push('---')
    lines.push(`任务包文件：\`${paths.relativePromptPath}\``)
    lines.push('')
    return lines.join('\n')
  }

  const readOnly = options.readOnly === true
  lines.push(
    readOnly ? '## 交付契约（只读角色 · 必须严格遵守）' : '## 交付契约（必须严格遵守）',
  )
  lines.push('')
  // Phase 4：MCP 可用时把 `pf_submit_result` 放在交付契约第一条（写文件 / 末尾 JSON 仍是兜底）
  if (options.mcpEnabled === true) {
    lines.push(
      '0. **首选交付方式：调用平台工具 `pf_submit_result`**（已通过 MCP 挂到本次 CLI 会话）。' +
        '把满足下面 JSON Schema 的对象作为 `payload` 参数提交即可；校验不通过会当场返回逐字段的错误列表，' +
        '按提示改正后**重新调用**（不要因此放弃，也不要编造字段）。',
    )
    lines.push(
      readOnly
        ? '   （本角色只读：`pf_submit_result` 只做校验与内存确认，不会写工作区文件。）'
        : `   （等价兜底仍然有效：把同一份 JSON 写进 \`${paths.relativeResultPath}\`；两条路宿主验收标准相同。）`,
    )
    lines.push('')
  }
  if (readOnly) {
    lines.push(
      '1. **当前为只读角色**：禁止创建或修改任何文件（包括 `' +
        paths.relativeResultPath +
        '`），也不要尝试写 `.pf/` 目录。',
    )
    lines.push(
      '2. 结构化结果请**直接输出在回复末尾**：用一个 ```json 代码块包裹满足下面 JSON Schema 的 JSON 对象，' +
        '这是宿主唯一读取的交付物（代码块必须是回复的最后一部分）。',
    )
    lines.push(
      '3. 代码块之前请用一两句话总结你的判断依据（这段文字只用于日志）；不要编造数据或引用不存在的证据。',
    )
    lines.push('4. 无法完成时：仍按 Schema 给出最有信息量的结果，并说明缺口与原因。')
  } else {
    lines.push(
      `1. 最终结构化结果**必须写入文件**：\`${paths.relativeResultPath}\`（绝对路径 \`${paths.resultPath}\`）；` +
        '文件内容是一个 JSON 对象，必须满足下面的 JSON Schema。',
    )
    lines.push(
      '2. 只写 JSON 文件是不够的：结束前请用一两句话总结你做了什么、卡在哪里（这段文字只用于日志）。',
    )
    lines.push(
      '3. 所有文件与命令都在当前工作区内完成；不要修改结果文件以外的宿主元数据（`.pf/` 目录只用于交付）。',
    )
    lines.push(
      '4. 无法完成时：仍按 Schema 给出**最有信息量**的结果，并在总结里明确写出缺口与原因（不要编造数据）。',
    )
  }
  lines.push('')

  if (includeSchema) {
    lines.push('### 结果 JSON Schema')
    lines.push('')
    lines.push('```json')
    lines.push(JSON.stringify(role.output_schema, null, 2))
    lines.push('```')
    lines.push('')
    if (role.output_schema_hint && role.output_schema_hint.trim()) {
      lines.push('### 字段提示')
      lines.push('')
      lines.push(neutralizeBuiltinToolMentions(role.output_schema_hint.trim()))
      lines.push('')
    }
  }

  lines.push('---')
  lines.push(`任务包文件：\`${paths.relativePromptPath}\` · 交付文件：\`${paths.relativeResultPath}\``)
  lines.push('')
  return lines.join('\n')
}

export interface WriteCliPromptArgs {
  workspaceRoot: string
  runId: string
  stepKey: string
  options?: RenderCliPromptOptions
  /**
   * 路径视图：`host`（缺省）= 宿主绝对路径；`container` = 容器内 `/workspace/...`。
   * `in_container` 执行时必须用 `container`，否则 CLI 会拿到宿主路径而找不到文件。
   */
  view?: 'host' | 'container'
}

export interface WriteCliPromptResult {
  /** 宿主侧路径（提取结果 / 清理都读这个） */
  paths: StepArtifactPaths
  /** 写进 Prompt 给 CLI 看的路径（`view` 决定的视图） */
  viewPaths: StepArtifactPaths
  prompt: string
}

/** 工作区在容器内的挂载点（`dockerRuntime` 的固定约定） */
export const CONTAINER_WORKSPACE_ROOT = '/workspace'

/**
 * 宿主绝对路径 → 容器内路径（`<workspaceRoot>` 前缀映射为 `/workspace`）。
 * 不在工作区内的路径原样返回（由调用方决定是否算错误）。
 */
export function toContainerPath(workspaceRoot: string, absolutePath: string): string {
  const root = String(workspaceRoot ?? '').replace(/[\\/]+$/, '')
  const target = String(absolutePath ?? '')
  if (!root) return target
  const normalizedRoot = root.replace(/\\/g, '/')
  const normalizedTarget = target.replace(/\\/g, '/')
  if (normalizedTarget === normalizedRoot) return CONTAINER_WORKSPACE_ROOT
  if (normalizedTarget.startsWith(normalizedRoot + '/')) {
    return CONTAINER_WORKSPACE_ROOT + normalizedTarget.slice(normalizedRoot.length)
  }
  return target
}

/** 同一份任务包的容器视图（`/workspace/...`，相对路径不变） */
export function containerViewOf(paths: StepArtifactPaths, workspaceRoot: string): StepArtifactPaths {
  return {
    dir: toContainerPath(workspaceRoot, paths.dir),
    promptPath: toContainerPath(workspaceRoot, paths.promptPath),
    resultPath: toContainerPath(workspaceRoot, paths.resultPath),
    relativeDir: paths.relativeDir,
    relativePromptPath: paths.relativePromptPath,
    relativeResultPath: paths.relativeResultPath,
  }
}

/** 渲染并落盘 `prompt.md`（目录自动创建；`view` 决定 Prompt 里出现的路径形态） */
export function writeCliPrompt(input: AgentStepInput, args: WriteCliPromptArgs): WriteCliPromptResult {
  const paths = stepArtifactPaths(args.workspaceRoot, args.runId, args.stepKey)
  const viewPaths =
    args.view === 'container' ? containerViewOf(paths, args.workspaceRoot) : paths
  const prompt = renderCliPrompt(input, viewPaths, {
    cwd: args.view === 'container' ? CONTAINER_WORKSPACE_ROOT : args.workspaceRoot,
    shareRoot: args.view === 'container' ? '/share' : undefined,
    // `standalone` 由 `renderCliPrompt` 按 run_id 前缀自动判定（调试会话不强制 JSON 交付）
    ...args.options,
  })
  fs.mkdirSync(paths.dir, { recursive: true })
  fs.writeFileSync(paths.promptPath, prompt, 'utf8')
  return { paths, viewPaths, prompt }
}

/** 清理一次运行产生的任务包目录（调用方在 finally 里用；失败不抛） */
export function removeStepArtifacts(paths: StepArtifactPaths): void {
  try {
    fs.rmSync(paths.dir, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响主流程 */
  }
}

// ---------------------------------------------------------------------------
// 结构化结果提取与校验
// ---------------------------------------------------------------------------

export type CliResultSource = 'mcp_memory' | 'result_file' | 'stdout_json' | 'none'

export interface CliResultExtraction {
  ok: boolean
  payload: Record<string, unknown> | null
  source: CliResultSource
  /** `result.json` 是否存在（即使解析失败） */
  file_present: boolean
  /** schema / JSON 解析失败的原因（回灌日志用） */
  issues?: string
  /** 人类可读的一行错误（日志用） */
  error?: string
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim().replace(/^\uFEFF/, '')
  const fence = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i)
  if (fence && fence[1] !== undefined) return fence[1].trim()
  return trimmed
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null
  try {
    const parsed = JSON.parse(stripCodeFence(text))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* 不是合法 JSON */
  }
  return null
}

/**
 * 从自由文本里提取**最后一个**合法 JSON 对象。
 * 代码块与裸对象一起按出现位置排序，整体从后往前试 —— 「最后一个」是字面意义上的最后，
 * 而不是「代码块优先级高于裸对象」（模型常常先给一个示例块，最后再给真正结果）。
 */
export function extractLastJsonObject(raw: string): Record<string, unknown> | null {
  const text = String(raw ?? '')
  if (!text.trim()) return null

  const candidates: Array<{ index: number; body: string }> = []

  // 1) 代码块（```json ... ``` / ``` ... ```）
  const fencePattern = /```(?:json|jsonc)?\s*\n([\s\S]*?)```/gi
  let match = fencePattern.exec(text)
  while (match) {
    if (match[1]) candidates.push({ index: match.index, body: match[1] })
    match = fencePattern.exec(text)
  }

  // 2) 裸对象：扫描花括号配平（字符串里的花括号不算）
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') {
      if (depth === 0) start = index
      depth += 1
      continue
    }
    if (char === '}') {
      if (depth === 0) continue
      depth -= 1
      if (depth === 0 && start >= 0) {
        candidates.push({ index: start, body: text.slice(start, index + 1) })
        start = -1
      }
    }
  }

  candidates.sort((a, b) => a.index - b.index)
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const parsed = tryParseJsonObject(candidates[index].body)
    if (parsed) return parsed
  }
  return null
}

export interface ExtractCliResultArgs {
  /** 约定交付文件绝对路径（`.pf/runs/.../result.json`） */
  resultFilePath: string
  /** CLI 最后一段文本输出（stdout / final message） */
  rawFinalText?: string | null
  role: Pick<RoleManifest, 'role_id' | 'output_schema'>
}

/**
 * 提取 + 校验结构化结果（顺序固定）：
 * 1. `result.json` 存在 → 用它；
 * 2. 否则从 `rawFinalText` 里找最后一个合法 JSON 对象；
 * 3. 两者都不成立 / schema 不过 → 返回可读错误（调用方记日志或做单次纠错）。
 */
export function extractAndValidateCliResult(args: ExtractCliResultArgs): CliResultExtraction {
  const schema = args.role?.output_schema ?? {}
  let filePresent = false
  let fileError: string | undefined
  let filePayload: Record<string, unknown> | null = null

  try {
    filePresent = fs.existsSync(args.resultFilePath)
  } catch {
    filePresent = false
  }
  if (filePresent) {
    try {
      const raw = fs.readFileSync(args.resultFilePath, 'utf8')
      filePayload = tryParseJsonObject(raw)
      if (!filePayload) fileError = 'result.json 不是合法的 JSON 对象'
    } catch (err) {
      fileError = `读取 result.json 失败：${(err as Error)?.message ?? String(err)}`
    }
  }

  if (filePayload) {
    const validation = validateRolePayload(filePayload, schema)
    if (validation.ok) {
      return { ok: true, payload: validation.payload ?? filePayload, source: 'result_file', file_present: true }
    }
    return {
      ok: false,
      payload: null,
      source: 'result_file',
      file_present: true,
      issues: validation.issues,
      error: `result.json 未通过 schema 校验：${validation.issues ?? ''}`,
    }
  }

  const fromText = extractLastJsonObject(args.rawFinalText ?? '')
  if (fromText) {
    const validation = validateRolePayload(fromText, schema)
    if (validation.ok) {
      return { ok: true, payload: validation.payload ?? fromText, source: 'stdout_json', file_present: filePresent }
    }
    return {
      ok: false,
      payload: null,
      source: 'stdout_json',
      file_present: filePresent,
      issues: validation.issues,
      error: `标准输出里的 JSON 未通过 schema 校验：${validation.issues ?? ''}`,
    }
  }

  const reason = filePresent
    ? (fileError ?? 'result.json 解析失败')
    : '既没有 result.json，也没有可解析的 JSON 输出'
  return {
    ok: false,
    payload: null,
    source: 'none',
    file_present: filePresent,
    ...(fileError ? { issues: fileError } : {}),
    error: reason,
  }
}

export default extractAndValidateCliResult
