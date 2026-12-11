/**
 * R6 · 命令策略引擎（规格 §3.2 / §4.2）—— 对齐 Codex `execpolicy`
 *
 * 匹配语义（故意照抄 Codex 的关键几条）：
 *
 * 1. **精确首 token 优先**：`/usr/bin/git status` 先按 `/usr/bin/git` 找规则；
 *    没命中且首 token 是路径时，才用 `git` 的规则（basename 回退）。
 * 2. `host_executable` 把 basename 回退限制在声明的绝对路径集合内
 *    （防 `PATH` 劫持把 `/tmp/evil/git` 当成 `git`）。
 * 3. 无规则命中 → **由档位决定**（见 `server/agent/runtime/policy.ts` 的转换表）：
 *    `never` 档 allow + `policy_unmatched` 审计；`untrusted`/`on_request` 才可能挂人审。
 * 4. 规则加载时跑 `match` / `not_match` 自检，任一条不符 → **启动失败**。
 *    这是最便宜的质量保证：规则写错了应该在启动时炸，而不是在 Agent 跑到一半时静默失效。
 *
 * 规则唯一真相：`server/policy/rules/default.rules.json`。本文件不含任何具体规则。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  flattenCommands,
  flattenRedirects,
  hasOpaqueNesting,
  parseCommand,
  type ParsedCommand,
  type ParsedSimpleCommand,
} from './parse'
import { isPathWritable, profileNameForRole, PERMISSION_PROFILES, type PermissionProfileName } from './profiles'

export type ExecDecision = 'allow' | 'prompt' | 'forbidden'

export interface ExecRule {
  /** 规则 id（审计 / `matched_rule` / 审批 `allow_rule` 的键） */
  id?: string
  /** 有序 token 前缀；数组元素表示「任一」 */
  pattern: Array<string | string[]>
  decision: ExecDecision
  /** 给模型看的「可执行建议」：被拒时原样回灌，所以要写成能指导改道的句子 */
  justification?: string
  /** 加载时自检：必须命中本规则的例子（字符串按 shell 命令解析，数组按 token 序列） */
  match?: Array<string | string[]>
  /** 加载时自检：必须不命中本规则的例子 */
  not_match?: Array<string | string[]>
  /** 把 basename 回退限制在给定绝对路径内（防 PATH 劫持） */
  host_executable?: { name: string; paths: string[] }
  /** 额外约束：pattern 之后的剩余参数必须匹配该正则（用于 `chmod 777` / `-exec` 这类参数级判定） */
  arg_match?: string
  /** 额外约束：pattern 之后的剩余参数**必须不**匹配该正则（`python -c` 这类即席代码排除） */
  arg_not_match?: string
}

export interface ExecPolicyResult {
  decision: ExecDecision
  /** 命中的规则在规则表里的下标 */
  matched_rule?: number
  /** 命中的规则 id（审计表 `matched_rule` 列用它） */
  matched_rule_id?: string | null
  justification?: string
  /** 给模型/日志看的解释 */
  reason: string
}

export interface PolicyEvaluationContext {
  /** 工作目录（容器内，默认 /workspace） */
  cwd?: string
  /** 能力档位（给了才校验写入路径 / 只读命令白名单） */
  profile?: PermissionProfileName | null
  /** 规则覆盖（测试/自定义部署用；缺省 = 默认规则表） */
  rules?: ExecRule[]
}

const DECISION_RANK: Record<ExecDecision, number> = { allow: 0, prompt: 1, forbidden: 2 }

export function stricterDecision(a: ExecDecision, b: ExecDecision): ExecDecision {
  return DECISION_RANK[a] >= DECISION_RANK[b] ? a : b
}

export class ExecPolicyLoadError extends Error {
  readonly issues: string[]
  readonly source: string
  constructor(source: string, issues: string[]) {
    super(`命令策略规则校验失败（${source}）：\n- ${issues.join('\n- ')}`)
    this.name = 'ExecPolicyLoadError'
    this.source = source
    this.issues = issues
  }
}

// ---------------------------------------------------------------------------
// 规则加载 + 自检
// ---------------------------------------------------------------------------

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0)
}

function validatePattern(value: unknown, at: string, issues: string[]): Array<string | string[]> {
  if (!Array.isArray(value) || value.length === 0) {
    issues.push(`${at}: pattern 必须是非空数组`)
    return []
  }
  const out: Array<string | string[]> = []
  for (const [index, item] of value.entries()) {
    if (typeof item === 'string' && item.length > 0) {
      out.push(item)
      continue
    }
    if (isStringArray(item) && item.length > 0) {
      out.push([...item])
      continue
    }
    issues.push(`${at}: pattern[${index}] 必须是字符串或非空字符串数组`)
  }
  return out
}

function validateExamples(
  value: unknown,
  at: string,
  issues: string[],
): Array<string | string[]> {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    issues.push(`${at}: 必须是数组`)
    return []
  }
  const out: Array<string | string[]> = []
  for (const [index, item] of value.entries()) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item)
      continue
    }
    if (isStringArray(item)) {
      out.push([...item])
      continue
    }
    issues.push(`${at}[${index}]: 必须是字符串命令或字符串数组`)
  }
  return out
}

/** 规则文件形状校验（不跑自检） */
export function validateRuleShapes(input: unknown, source = '<rules>'): ExecRule[] {
  const issues: string[] = []
  if (!Array.isArray(input)) {
    throw new ExecPolicyLoadError(source, ['规则文件根节点必须是数组'])
  }
  const rules: ExecRule[] = []
  const seen = new Set<string>()
  for (const [index, raw] of input.entries()) {
    const at = `rule[${index}]`
    if (!raw || typeof raw !== 'object') {
      issues.push(`${at}: 必须是对象`)
      continue
    }
    const entry = raw as Record<string, unknown>
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : undefined
    if (!id) issues.push(`${at}: 缺少 id（审计与 allow_rule 需要它）`)
    else if (seen.has(id)) issues.push(`${at}: id 重复：${id}`)
    if (id) seen.add(id)

    const decision = entry.decision
    if (decision !== 'allow' && decision !== 'prompt' && decision !== 'forbidden') {
      issues.push(`${at}: decision 必须是 allow|prompt|forbidden`)
    }
    const justification = typeof entry.justification === 'string' ? entry.justification.trim() : ''
    if (!justification) issues.push(`${at}: 缺少 justification（拒绝时要回灌给模型）`)

    const pattern = validatePattern(entry.pattern, at, issues)
    const match = validateExamples(entry.match, `${at}.match`, issues)
    const notMatch = validateExamples(entry.not_match, `${at}.not_match`, issues)

    let hostExecutable: ExecRule['host_executable']
    if (entry.host_executable !== undefined) {
      const rawHost = entry.host_executable as Record<string, unknown>
      if (
        !rawHost ||
        typeof rawHost !== 'object' ||
        typeof rawHost.name !== 'string' ||
        !isStringArray(rawHost.paths) ||
        rawHost.paths.some((item) => !item.startsWith('/'))
      ) {
        issues.push(`${at}.host_executable: 必须是 { name: string, paths: string[] }（paths 用绝对路径）`)
      } else {
        hostExecutable = { name: rawHost.name, paths: [...rawHost.paths] }
      }
    }

    let argMatch: string | undefined
    let argNotMatch: string | undefined
    for (const key of ['arg_match', 'arg_not_match'] as const) {
      const value = entry[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || !value.trim()) {
        issues.push(`${at}.${key}: 必须是非空正则字符串`)
        continue
      }
      try {
        new RegExp(value)
        if (key === 'arg_match') argMatch = value
        else argNotMatch = value
      } catch (err) {
        issues.push(`${at}.${key}: 不是合法正则（${(err as Error).message}）`)
      }
    }


    rules.push({
      ...(id ? { id } : {}),
      pattern,
      decision: (decision === 'allow' || decision === 'prompt' || decision === 'forbidden'
        ? decision
        : 'prompt') as ExecDecision,
      ...(justification ? { justification } : {}),
      ...(match.length > 0 ? { match } : {}),
      ...(notMatch.length > 0 ? { not_match: notMatch } : {}),
      ...(hostExecutable ? { host_executable: hostExecutable } : {}),
      ...(argMatch ? { arg_match: argMatch } : {}),
      ...(argNotMatch ? { arg_not_match: argNotMatch } : {}),
    })
  }
  if (issues.length > 0) throw new ExecPolicyLoadError(source, issues)
  return rules
}

// ---------------------------------------------------------------------------
// 首 token 索引（精确优先 → basename 回退）
// ---------------------------------------------------------------------------

interface IndexedRule {
  rule: ExecRule
  index: number
}

const indexCache = new WeakMap<ExecRule[], Map<string, IndexedRule[]>>()

function ruleIndex(rules: ExecRule[]): Map<string, IndexedRule[]> {
  const cached = indexCache.get(rules)
  if (cached) return cached
  const map = new Map<string, IndexedRule[]>()
  rules.forEach((rule, index) => {
    const first = rule.pattern[0]
    const keys = Array.isArray(first) ? first : typeof first === 'string' ? [first] : []
    for (const key of keys) {
      const list = map.get(key) ?? []
      list.push({ rule, index })
      map.set(key, list)
    }
  })
  indexCache.set(rules, map)
  return map
}

function basenameOf(token: string): string {
  const cleaned = token.replace(/\/+$/, '')
  const slash = cleaned.lastIndexOf('/')
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned
}

function tokenMatches(token: string, expected: string | string[]): boolean {
  if (Array.isArray(expected)) return expected.includes(token)
  return token === expected
}

function patternMatches(rule: ExecRule, tokens: string[]): boolean {
  const pattern = rule.pattern
  if (pattern.length > tokens.length) return false
  for (let index = 0; index < pattern.length; index += 1) {
    if (!tokenMatches(tokens[index], pattern[index])) return false
  }
  const argText = tokens.slice(pattern.length).join(' ')
  if (rule.arg_match) {
    if (!argText) return false
    if (!new RegExp(rule.arg_match).test(argText)) return false
  }
  if (rule.arg_not_match && new RegExp(rule.arg_not_match).test(argText)) return false
  return true
}

function matchExactFirstToken(
  tokens: string[],
  rules: ExecRule[],
): { rule: ExecRule; index: number } | null {
  const candidates = ruleIndex(rules).get(tokens[0]) ?? []
  for (const candidate of candidates) {
    if (patternMatches(candidate.rule, tokens)) return candidate
  }
  return null
}

function matchBasenameFallback(
  tokens: string[],
  rules: ExecRule[],
): { rule: ExecRule; index: number } | null {
  // 只有首 token 是路径时才需要回退（`git` 已经被精确匹配覆盖）
  if (!tokens[0] || !tokens[0].includes('/')) return null
  const base = basenameOf(tokens[0])
  if (!base) return null
  const candidates = ruleIndex(rules).get(base) ?? []
  for (const candidate of candidates) {
    const guard = candidate.rule.host_executable
    if (guard && !guard.paths.includes(tokens[0])) {
      // 声明了 host_executable 就把 basename 回退限制在该路径集合内
      continue
    }
    if (patternMatches(candidate.rule, [base, ...tokens.slice(1)])) return candidate
  }
  return null
}

// ---------------------------------------------------------------------------
// 求值
// ---------------------------------------------------------------------------

function resultOf(rule: { rule: ExecRule; index: number }, tokens: string[]): ExecPolicyResult {
  const head = tokens.slice(0, 3).join(' ')
  const decision = rule.rule.decision
  const justification = rule.rule.justification
  const label = rule.rule.id ?? `rule#${rule.index}`
  const reason =
    decision === 'allow'
      ? `命中允许规则 ${label}（${head}）`
      : `命中规则 ${label}（${head}）：${justification ?? '无说明'}`
  return {
    decision,
    matched_rule: rule.index,
    matched_rule_id: rule.rule.id ?? null,
    ...(justification ? { justification } : {}),
    reason,
  }
}

/** 单条简单命令（token 序列）求值 */
export function evaluatePolicy(tokens: string[], ctx: PolicyEvaluationContext = {}): ExecPolicyResult {
  const rules = ctx.rules ?? DEFAULT_RULES
  const clean = tokens.filter((token) => token.length > 0)
  if (clean.length === 0) return { decision: 'allow', reason: '空命令' }

  const dynamicHead = clean[0].includes('$') || clean[0].includes('\u0000SUB')
  if (dynamicHead) {
    return {
      decision: 'forbidden',
      reason: `命令名含动态展开（${clean[0]}），无法静态判定`,
      justification:
        '命令名里带 $ 变量或 $() 让策略无法判断实际执行什么。请直接写出真实命令（例如 `python train.py` 而不是 `$CMD` / `$(which python)`）。',
    }
  }

  const exact = matchExactFirstToken(clean, rules)
  if (exact) return resultOf(exact, clean)
  const fallback = matchBasenameFallback(clean, rules)
  if (fallback) return resultOf({ rule: fallback.rule, index: fallback.index }, clean)

  return {
    decision: 'allow',
    matched_rule_id: null,
    reason: `未命中任何规则（${clean[0]}），按档位缺省处理`,
  }
}

function isShellName(token: string): boolean {
  return ['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh'].includes(basenameOf(token))
}

/** 管道右侧的 shell（`curl … | bash`）：禁止 */
function isPipeIntoShell(parsed: ParsedCommand): boolean {
  const targets = parsed.pipe_targets ?? []
  for (const index of targets) {
    const command = parsed.commands[index]
    if (!command || command.tokens.length === 0) continue
    if (!isShellName(command.tokens[0])) continue
    const args = command.tokens.slice(1).filter((token) => !token.startsWith('-'))
    if (args.length === 0) return true
  }
  return false
}

/** 命令可能写入的路径（只覆盖语义明确的写命令，避免 `cp /share/x ./` 这类读取被误判） */
const WRITE_DEST_LAST = new Set(['cp', 'mv', 'install', 'ln', 'rsync'])
const WRITE_ALL_ARGS = new Set(['tee', 'mkdir', 'touch', 'rm', 'rmdir', 'truncate', 'chmod', 'chown', 'unzip'])

function writeTargetsOf(command: ParsedSimpleCommand): string[] {
  const head = basenameOf(command.tokens[0] ?? '')
  const args = command.tokens.slice(1).filter((token) => !token.startsWith('-'))
  if (WRITE_DEST_LAST.has(head)) return args.length > 0 ? [args[args.length - 1]] : []
  if (WRITE_ALL_ARGS.has(head)) return args
  if (head === 'dd') {
    return command.tokens.filter((token) => token.startsWith('of=')).map((token) => token.slice(3))
  }
  if (head === 'tar') {
    const at = command.tokens.indexOf('-C')
    return at >= 0 && command.tokens[at + 1] ? [command.tokens[at + 1]] : []
  }
  if (head === 'sed' && command.tokens.some((token) => /^-[A-Za-z]*i/.test(token))) {
    // 就地编辑：最后一个参数才是被写的文件
    return args.length > 0 ? [args[args.length - 1]] : []
  }
  return []
}

function pathDecisionForWrite(
  target: string,
  ctx: PolicyEvaluationContext,
): ExecPolicyResult | null {
  const normalized = target.replace(/^\.\//, '')
  const absolute = normalized.startsWith('/') ? normalized : `/workspace/${normalized}`
  const shareHit = /^\/share(\/|$)/.test(absolute)
  if (shareHit) {
    return {
      decision: 'forbidden',
      matched_rule_id: 'forbidden_write_share',
      reason: `写入 /share 被拒绝（${target}）`,
      justification:
        '/share 是跨项目共享缓存，本轮已改为只读（规格 §3.5）。需要写回共享目录请调用 share_push 工具（会走宿主侧校验并记时间线）；临时文件写到 /workspace 或 /workspace/.cache。',
    }
  }
  const systemHit = /^\/(etc|usr|opt|root|proc|sys|bin|sbin|lib|lib64|boot|dev|run)(\/|$)/.test(absolute)
  if (systemHit) {
    return {
      decision: 'forbidden',
      matched_rule_id: 'forbidden_write_system',
      reason: `写入系统目录被拒绝（${target}）`,
      justification:
        '系统目录（/etc、/usr、/opt、/root 等）不允许写：容器重建后会丢失，而且会破坏工具链。依赖请用 pip/conda 安装到默认位置，产物请写到 /workspace。',
    }
  }
  if (ctx.profile) {
    const profile = PERMISSION_PROFILES[ctx.profile]
    if (profile && !isPathWritable(profile, normalized)) {
      return {
        decision: 'prompt',
        matched_rule_id: 'write_outside_profile',
        reason: `写入路径不在档位白名单内（${target}）`,
        justification: `路径 ${target} 不在档位 ${profile.name} 的可写范围（${profile.writable_paths.join('、') || '无'} = 只读）。请把产物写到允许的目录，或改用对应档位的角色。`,
      }
    }
  }
  return null
}

/**
 * 一条完整命令（含管道 / 重定向 / 嵌套 / 后台）求值。
 * 复合命令的最终决策 = **各段最严格者**。
 */
export function evaluateParsedCommand(
  parsed: ParsedCommand,
  ctx: PolicyEvaluationContext = {},
): ExecPolicyResult {
  if (!parsed.ok) {
    return {
      decision: 'forbidden',
      matched_rule_id: 'parse_error',
      reason: `命令无法解析：${parsed.error ?? '未知语法错误'}`,
      justification: `命令无法静态解析（${parsed.error ?? '语法错误'}），策略拒绝执行。请改写成一条不带复杂引号/不完整管道的命令。`,
    }
  }
  const simple = flattenCommands(parsed)
  if (simple.length === 0) return { decision: 'allow', reason: '空命令' }

  const results: ExecPolicyResult[] = []
  for (const command of simple) {
    // 先按规则判定（规则 id 更有解释力），再叠加写入路径校验
    results.push(evaluatePolicy(command.tokens, ctx))
    for (const target of writeTargetsOf(command)) {
      const verdict = pathDecisionForWrite(target, ctx)
      if (verdict && verdict.decision !== 'allow') results.push(verdict)
    }
  }

  if (isPipeIntoShell(parsed)) {
    results.push({
      decision: 'forbidden',
      matched_rule_id: 'pipe_to_shell',
      reason: '检测到「管道 → shell」',
      justification:
        '把下载内容直接管道给 bash/sh 等于执行任意远端脚本（`curl … | bash`）。请先把脚本下载到 /workspace 用 read_file 检查内容，再执行。',
    })
  }

  for (const redirect of flattenRedirects(parsed)) {
    if (redirect.op !== '>' && redirect.op !== '>>') continue
    if (!redirect.target) continue
    if (redirect.dynamic) {
      results.push({
        decision: 'prompt',
        matched_rule_id: 'redirect_dynamic_path',
        reason: `重定向目标含动态路径（${redirect.target}）`,
        justification: `重定向目标 ${redirect.target} 由变量拼接，无法确认实际写入位置。请写出确定的路径（例如 /workspace/.logs/out.log）。`,
      })
      continue
    }
    const check = pathDecisionForWrite(redirect.target, ctx)
    if (check) results.push(check)
  }

  if (parsed.background) {
    results.push({
      decision: 'prompt',
      matched_rule_id: 'background_run',
      reason: '命令以后台方式运行（&）',
      justification:
        '后台进程（`&`）在策略上看不到生命周期。请用 exec_command 的 yield_ms 让工具自己转入后台并返回 task_id，再用 read_command_output 跟进。',
    })
  }

  if (hasOpaqueNesting(parsed)) {
    results.push({
      decision: 'prompt',
      matched_rule_id: 'nested_opaque',
      reason: '存在无法静态解析的嵌套执行',
      justification:
        '嵌套执行的命令是运行时拼出来的（`bash -c "$CMD"` / `xargs` 等），策略无法确认它做什么。请把真实命令直接交给 exec_command，不要套一层 shell。',
    })
  }

  return strictest(results)
}

function strictest(results: ExecPolicyResult[]): ExecPolicyResult {
  if (results.length === 0) return { decision: 'allow', reason: '空命令' }
  let best = results[0]
  let worstRank = DECISION_RANK[best.decision]
  const reasons: string[] = [best.reason]
  for (const item of results.slice(1)) {
    reasons.push(item.reason)
    if (DECISION_RANK[item.decision] > worstRank) {
      best = item
      worstRank = DECISION_RANK[item.decision]
    }
  }
  const merged: ExecPolicyResult = {
    decision: best.decision,
    ...(best.matched_rule !== undefined ? { matched_rule: best.matched_rule } : {}),
    matched_rule_id: best.matched_rule_id ?? null,
    ...(best.justification ? { justification: best.justification } : {}),
    reason: reasons.join(' / '),
  }
  return merged
}

/** 便捷入口：字符串 → 解析 → 求值 */
export function checkCommand(
  command: string,
  ctx: PolicyEvaluationContext = {},
): ExecPolicyResult & { parsed: ParsedCommand } {
  const parsed = parseCommand(command)
  return { ...evaluateParsedCommand(parsed, ctx), parsed }
}

// ---------------------------------------------------------------------------
// 自检 + 默认规则装载
// ---------------------------------------------------------------------------

function exampleTokens(example: string | string[]): string[] | null {
  if (Array.isArray(example)) return example
  const parsed = parseCommand(example)
  if (!parsed.ok) return null
  const first = parsed.commands[0]
  return first ? first.tokens : null
}

/** 跑 match / not_match 自检；不合格 → 抛 `ExecPolicyLoadError`（启动失败） */
export function selfCheckRules(rules: ExecRule[], source = '<rules>'): void {
  const issues: string[] = []
  rules.forEach((rule, index) => {
    const label = `rule[${index}]${rule.id ? ` (${rule.id})` : ''}`
    for (const example of rule.match ?? []) {
      const tokens = exampleTokens(example)
      if (!tokens) {
        issues.push(`${label}: match 例子无法解析：${String(example)}`)
        continue
      }
      const res = evaluatePolicy(tokens, { rules: [rule] })
      if (res.matched_rule_id !== (rule.id ?? null) || res.decision !== rule.decision) {
        issues.push(
          `${label}: match 例子期望命中（${rule.decision}），实际 ${res.decision}：${JSON.stringify(example)}`,
        )
      }
    }
    for (const example of rule.not_match ?? []) {
      const tokens = exampleTokens(example)
      if (!tokens) {
        issues.push(`${label}: not_match 例子无法解析：${String(example)}`)
        continue
      }
      const res = evaluatePolicy(tokens, { rules: [rule] })
      if (res.matched_rule_id === (rule.id ?? null)) {
        issues.push(`${label}: not_match 例子不应命中，实际命中：${JSON.stringify(example)}`)
      }
    }
  })
  if (issues.length > 0) throw new ExecPolicyLoadError(source, issues)
}

/** 形状校验 + 自检（对外暴露：测试里故意写错一条必须失败） */
export function loadRules(input: unknown, source = '<rules>'): ExecRule[] {
  const rules = validateRuleShapes(input, source)
  selfCheckRules(rules, source)
  return rules
}

export const RULES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rules')
export const DEFAULT_RULES_FILE = path.join(RULES_DIR, 'default.rules.json')

export function loadRulesFromFile(file: string = DEFAULT_RULES_FILE): ExecRule[] {
  const raw = fs.readFileSync(file, 'utf-8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new ExecPolicyLoadError(file, [`JSON 解析失败：${(err as Error).message}`])
  }
  return loadRules(parsed, file)
}

/**
 * 默认规则表（进程级单例）。
 * 加载即自检：任何一条 match/not_match 不符 → 模块导入失败 → **服务启动失败**。
 */
export const DEFAULT_RULES: ExecRule[] = loadRulesFromFile()

/** 按能力档位取「该档位下只看得到这些命令」的只读白名单（read_only 档用） */
export function readonlyCommandAllowed(tokens: string[], roleId?: string): boolean {
  const profile = PERMISSION_PROFILES[profileNameForRole(roleId ?? '')]
  const allow = profile?.exec_readonly
  if (!allow || allow.length === 0) return true
  if (tokens.length === 0) return false
  const head = tokens[0]
  const base = basenameOf(head)
  return allow.includes(head) || allow.includes(base)
}

export type { ParsedCommand, ParsedSimpleCommand }
