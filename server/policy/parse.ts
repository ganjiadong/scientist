/**
 * R6 · 命令解析器（规格 §3.2「解析器要点」/ §4.1）
 *
 * 目标：把模型给的一条 `exec_command` 字符串，拆成**可静态求值**的简单命令列表。
 * 这不是完整的 shell 解析器（那是 `bash -n` 的活），但必须覆盖规格点名的每一项：
 *
 * - shlex 风格 tokenizer：单/双引号、反斜杠转义、行尾续行、`#` 注释
 * - shell 元字符：`|` `&&` `||` `;` `&` `$(` `` ` `` `>` `>>` `<` `2>&1`
 * - 嵌套执行：`bash -c` / `sh -c` / `eval` / `xargs` / `find -exec` **递归解析内层**
 * - 环境变量前缀（`FOO=bar python …`）剥离，并记录键名（审计用）
 * - 路径规范化：`./scripts/../python` → `python`；`$PWD/x` → 标记为动态路径
 * - 语法错（引号未闭合 / 重定向缺目标 / 空命令段）→ `ok=false`，引擎按 `forbidden` 处理
 *
 * 解析不了的嵌套（内层语法错、`bash -c "$CMD"` 这种运行时才确定的命令）→ `opaque=true`，
 * 引擎按 **prompt** 处理（宁可选「需确认」也不放行一个看不清楚的命令）。
 */
import path from 'node:path'

/** 单个简单命令（不含量词符） */
export interface ParsedSimpleCommand {
  /** 剥离环境变量前缀、路径规范化后的有序 token */
  tokens: string[]
  /** 环境变量前缀（`FOO=bar cmd` → { FOO: 'bar' }） */
  env: Record<string, string>
  /** 原始子命令文本（日志/审计用；嵌套的内层文本除外） */
  raw: string
  /** 嵌套执行的内层解析结果（`bash -c` / `eval` / `xargs` / `find -exec`） */
  nested: ParsedCommand | null
  /** 检测到嵌套但内层无法静态解析（动态字符串 / 内层语法错） */
  opaque: boolean
  /** 首 token 是否为路径形式（用于 basename 回退判定） */
  path_like: boolean
}

/** 重定向（`>` / `>>` / `<` / `2>&1`） */
export interface ParsedRedirect {
  op: '>' | '>>' | '<' | '2>&1' | '>&'
  /** `2>&1` 这类复制重定向没有目标 */
  target: string | null
  /** 目标路径是否含动态展开（`$OUT/log`） */
  dynamic: boolean
}

export interface ParsedCommand {
  /** false → 语法错，引擎直接 forbidden */
  ok: boolean
  error: string | null
  raw: string
  /** 扁平化的简单命令（含各嵌套内层的子命令） */
  commands: ParsedSimpleCommand[]
  redirects: ParsedRedirect[]
  /** 末尾 `&`（后台运行） */
  background: boolean
  /** 被设置的环境变量键名（审计） */
  env_vars: string[]
  /** 含动态展开（`$VAR` / `$()` / 反引号）→ 无法静态判定 */
  dynamic: boolean
  /** 命令签名（审批 allow_rule / allow_for_run 的匹配键） */
  signature: string
  /** 管道右侧命令在 `commands` 里的下标（`curl … | bash` 的检测用） */
  pipe_targets: number[]
}

type RawKind = 'word' | 'meta'

interface RawTok {
  kind: RawKind
  text: string
  dynamic: boolean
}

/** shell 元字符（多字符优先匹配） */
const META_MULTI = ['2>&1', '2>>', '2>', '&>>', '&>', '&&', '||', '>>', '>&']
const META_SINGLE = new Set(['|', ';', '&', '>', '<', '(', ')'])

const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh'])
const MAX_DEPTH = 4
const ENV_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

interface ScanOut {
  tokens: RawTok[]
  substitutions: string[]
  errors: string[]
}

function scan(source: string): ScanOut {
  const tokens: RawTok[] = []
  const substitutions: string[] = []
  const errors: string[] = []
  let current = ''
  let dynamic = false
  let inWord = false
  let index = 0

  const flush = (): void => {
    if (!inWord) return
    tokens.push({ kind: 'word', text: current, dynamic })
    current = ''
    dynamic = false
    inWord = false
  }
  const pushMeta = (text: string): void => {
    flush()
    tokens.push({ kind: 'meta', text, dynamic: false })
  }

  while (index < source.length) {
    const ch = source[index]

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      flush()
      index += 1
      continue
    }

    // 词首 # 视为注释（模型常在命令后写注释）
    if (ch === '#' && !inWord) {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }

    if (ch === '\\') {
      const next = source[index + 1]
      if (next === undefined) {
        errors.push('命令以孤立反斜杠结尾')
        index += 1
        continue
      }
      if (next === '\n') {
        index += 2
        continue
      }
      current += next
      inWord = true
      index += 2
      continue
    }

    if (ch === "'") {
      const end = source.indexOf("'", index + 1)
      if (end < 0) {
        errors.push('单引号未闭合')
        index = source.length
        break
      }
      current += source.slice(index + 1, end)
      inWord = true
      index = end + 1
      continue
    }

    if (ch === '"') {
      let cursor = index + 1
      let closed = false
      while (cursor < source.length) {
        const inner = source[cursor]
        if (inner === '\\') {
          current += source[cursor + 1] ?? ''
          cursor += 2
          continue
        }
        if (inner === '"') {
          closed = true
          cursor += 1
          break
        }
        if (inner === '$' || inner === '`') dynamic = true
        current += inner
        cursor += 1
      }
      if (!closed) {
        errors.push('双引号未闭合')
        index = source.length
        break
      }
      inWord = true
      index = cursor
      continue
    }

    if (ch === '`') {
      const end = source.indexOf('`', index + 1)
      if (end < 0) {
        errors.push('反引号未闭合')
        index = source.length
        break
      }
      substitutions.push(source.slice(index + 1, end))
      current += `\u0000SUB${substitutions.length - 1}\u0000`
      dynamic = true
      inWord = true
      index = end + 1
      continue
    }

    if (ch === '$' && source[index + 1] === '(') {
      let depth = 1
      let cursor = index + 2
      while (cursor < source.length && depth > 0) {
        if (source[cursor] === '(') depth += 1
        else if (source[cursor] === ')') depth -= 1
        cursor += 1
      }
      if (depth !== 0) {
        errors.push('$() 未闭合')
        index = source.length
        break
      }
      substitutions.push(source.slice(index + 2, cursor - 1))
      current += `\u0000SUB${substitutions.length - 1}\u0000`
      dynamic = true
      inWord = true
      index = cursor
      continue
    }

    // 普通变量展开（$VAR / ${VAR}）：标记为动态（`$PWD/x` 这类路径无法静态判定）
    if (ch === '$') {
      dynamic = true
      current += ch
      inWord = true
      index += 1
      continue
    }

    // `2>` / `2>>` / `2>&1` 只在词首才当重定向（放进数字参数里太危险）
    if (!inWord && ch === '2' && source[index + 1] === '>') {
      const three = source.slice(index, index + 3)
      const two = source.slice(index, index + 2)
      if (three === '2>&') {
        pushMeta('2>&1')
        index += 3
        if (source[index] === '1') index += 1
        continue
      }
      pushMeta(two === '2>>' ? '>>' : '>')
      index += two.length
      continue
    }

    let matched = ''
    for (const candidate of META_MULTI) {
      if (source.startsWith(candidate, index)) {
        matched = candidate
        break
      }
    }
    if (matched) {
      const op = matched === '2>>' || matched === '&>>' ? '>>' : matched === '&>' || matched === '2>' ? '>' : matched
      pushMeta(op)
      index += matched.length
      continue
    }
    if (META_SINGLE.has(ch)) {
      pushMeta(ch)
      index += 1
      continue
    }

    current += ch
    inWord = true
    index += 1
  }

  flush()
  return { tokens, substitutions, errors }
}

/** 路径规范化（`command_canonicalization` 的等价物） */
export function normalizeCommandToken(token: string): { value: string; dynamic: boolean } {
  const dynamic = token.includes('$') || token.includes('\u0000SUB')
  if (!token) return { value: token, dynamic }
  if (dynamic) return { value: token, dynamic }
  if (!token.includes('/')) return { value: token, dynamic }
  const normalized = path.posix.normalize(token)
  return { value: normalized === './' ? '.' : normalized, dynamic }
}

function isPathLike(token: string): boolean {
  return token.includes('/')
}

function shellDashC(tokens: string[]): number {
  for (let index = 1; index < tokens.length; index += 1) {
    if (/^-[A-Za-z]*c$/.test(tokens[index]) || tokens[index] === '--command') return index
  }
  return -1
}

export interface ParseOptions {
  /** 递归深度（内部用） */
  depth?: number
  /** 上层解析出的 `$()` / 反引号内容（内部用） */
  substitutions?: string[]
}

/** 解析一条 shell 命令 */
export function parseCommand(source: string, options: ParseOptions = {}): ParsedCommand {
  const raw = source ?? ''
  const depth = options.depth ?? 0
  const scanned = scan(raw)
  const errors = [...scanned.errors]
  const substitutions = scanned.substitutions
  const commands: ParsedSimpleCommand[] = []
  const redirects: ParsedRedirect[] = []
  const envVars: string[] = []
  const pipeTargets: number[] = []
  let nextIsPipeTarget = false
  let background = false
  let dynamic = false

  // ---- 按元字符切分命令段
  let segment: RawTok[] = []
  const pushSegment = (): void => {
    if (segment.length === 0) return
    if (nextIsPipeTarget) {
      pipeTargets.push(commands.length)
      nextIsPipeTarget = false
    }
    commands.push(buildSimple(segment, substitutions, depth, envVars))
    segment = []
  }

  for (let index = 0; index < scanned.tokens.length; index += 1) {
    const token = scanned.tokens[index]
    if (token.kind === 'word') {
      if (token.dynamic) dynamic = true
      segment.push(token)
      continue
    }
    const text = token.text
    if (text === '|' || text === '&&' || text === '||' || text === ';') {
      if (segment.length === 0) errors.push(`命令段为空（多余的分隔符 ${text}）`)
      pushSegment()
      if (text === '|') nextIsPipeTarget = true
      continue
    }
    if (text === '&') {
      background = true
      pushSegment()
      continue
    }
    if (text === '(' || text === ')') {
      // 子 shell 分组本身不影响求值；内外层命令都已进入 commands
      continue
    }
    if (text === '>' || text === '>>' || text === '<') {
      const target = scanned.tokens[index + 1]
      if (!target || target.kind !== 'word') {
        errors.push(`重定向 ${text} 缺少目标`)
        continue
      }
      index += 1
      if (target.dynamic) dynamic = true
      redirects.push({
        op: text,
        target: target.text,
        dynamic: target.dynamic,
      })
      continue
    }
    if (text === '2>&1' || text === '>&') {
      redirects.push({ op: text === '>&' ? '>&' : '2>&1', target: null, dynamic: false })
      continue
    }
  }
  if (segment.length === 0 && commands.length > 0 && !background) {
    const last = scanned.tokens[scanned.tokens.length - 1]
    if (last && last.kind === 'meta' && (last.text === '|' || last.text === '&&' || last.text === '||')) {
      errors.push(`命令以 ${last.text} 结尾，缺少后续命令`)
    }
  }
  pushSegment()

  // ---- `$()` / 反引号内层命令
  if (substitutions.length > 0) {
    for (const inner of substitutions) {
      const parsed = parseCommand(inner, { depth: depth + 1 })
      if (!parsed.ok) {
        errors.push(`$() 内层命令无法解析：${parsed.error ?? '未知错误'}`)
        continue
      }
      commands.push(...parsed.commands)
      redirects.push(...parsed.redirects)
      for (const key of parsed.env_vars) if (!envVars.includes(key)) envVars.push(key)
      if (parsed.background) background = true
      if (parsed.dynamic) dynamic = true
    }
  }

  const ok = errors.length === 0
  const parsed: ParsedCommand = {
    ok,
    error: ok ? null : errors.join('；'),
    raw,
    commands,
    redirects,
    background,
    env_vars: envVars,
    dynamic,
    signature: '',
    pipe_targets: pipeTargets,
  }
  parsed.signature = commandSignature(parsed)
  return parsed
}

function buildSimple(
  segment: RawTok[],
  substitutions: string[],
  depth: number,
  envVars: string[],
): ParsedSimpleCommand {
  const env: Record<string, string> = {}
  let start = 0
  while (start < segment.length) {
    const text = segment[start].text
    if (segment[start].dynamic || !ENV_PREFIX_RE.test(text)) break
    const eq = text.indexOf('=')
    const key = text.slice(0, eq)
    env[key] = text.slice(eq + 1)
    if (!envVars.includes(key)) envVars.push(key)
    start += 1
  }
  const tokens: string[] = []
  for (let index = start; index < segment.length; index += 1) {
    const normalized = normalizeCommandToken(segment[index].text)
    tokens.push(normalized.value)
  }
  const raw = segment
    .slice(start)
    .map((token) => token.text)
    .join(' ')
  const simple: ParsedSimpleCommand = {
    tokens,
    env,
    raw,
    nested: null,
    opaque: false,
    path_like: tokens.length > 0 && isPathLike(tokens[0]),
  }
  if (depth >= MAX_DEPTH) {
    if (SHELL_NAMES.has(basenameOf(tokens[0] ?? ''))) simple.opaque = true
    return simple
  }

  const name = basenameOf(tokens[0] ?? '')
  const attach = (innerText: string): void => {
    const trimmed = innerText.trim()
    if (!trimmed) {
      simple.opaque = true
      return
    }
    if (trimmed.includes('\u0000SUB') || trimmed.includes('$')) {
      // 内层只剩变量/占位符（`bash -c "$CMD"`）→ 无法静态判定
      simple.opaque = true
    }
    const parsed = parseCommand(trimmed, { depth: depth + 1, substitutions })
    if (!parsed.ok) {
      simple.opaque = true
      return
    }
    simple.nested = parsed
  }

  if (SHELL_NAMES.has(name)) {
    const flagIndex = shellDashC(tokens)
    if (flagIndex >= 0) {
      attach(tokens.slice(flagIndex + 1).join(' '))
    }
    return simple
  }
  if (name === 'eval') {
    attach(tokens.slice(1).join(' '))
    return simple
  }
  if (name === 'xargs') {
    // 只跳过 xargs 自己的选项，内层命令的选项必须保留
    let cursor = 1
    while (cursor < tokens.length && tokens[cursor].startsWith('-')) cursor += 1
    const rest = tokens.slice(cursor)
    if (rest.length === 0) simple.opaque = true
    else attach(rest.join(' '))
    return simple
  }
  if (name === 'find') {
    const execIndex = tokens.findIndex((token) => token === '-exec' || token === '-execdir')
    if (execIndex >= 0) {
      const tail: string[] = []
      for (let index = execIndex + 1; index < tokens.length; index += 1) {
        if (tokens[index] === ';' || tokens[index] === '+') break
        tail.push(tokens[index])
      }
      if (tail.length === 0) simple.opaque = true
      else attach(tail.join(' '))
    }
  }
  return simple
}

function basenameOf(token: string): string {
  if (!token) return ''
  const cleaned = token.replace(/\/+$/, '')
  const slash = cleaned.lastIndexOf('/')
  return slash >= 0 ? cleaned.slice(slash + 1) : cleaned
}

/** 首 token 的 basename（规则 basename 回退用） */
export function commandBasename(token: string): string {
  return basenameOf(token)
}

/**
 * 命令签名：各简单命令「前两个 token」+ 重定向目标，去重排序。
 * `allow_for_run` / `allow_rule` 用它判断「同一类命令」。
 */
export function commandSignature(parsed: ParsedCommand): string {
  const parts = new Set<string>()
  const visit = (command: ParsedCommand): void => {
    for (const simple of command.commands) {
      const head = simple.tokens.slice(0, 2).join(' ')
      if (head) parts.add(head)
      if (simple.nested) visit(simple.nested)
    }
    for (const redirect of command.redirects) {
      if (redirect.target) parts.add(`${redirect.op}${redirect.target}`)
    }
  }
  visit(parsed)
  return Array.from(parts).sort().join(' | ')
}

/** 展平所有简单命令（含嵌套内层） */
export function flattenCommands(parsed: ParsedCommand): ParsedSimpleCommand[] {
  const out: ParsedSimpleCommand[] = []
  const visit = (command: ParsedCommand): void => {
    for (const simple of command.commands) {
      out.push(simple)
      if (simple.nested) visit(simple.nested)
    }
  }
  visit(parsed)
  return out
}

/** 所有重定向（含嵌套内层） */
export function flattenRedirects(parsed: ParsedCommand): ParsedRedirect[] {
  const out: ParsedRedirect[] = [...parsed.redirects]
  const visit = (command: ParsedCommand): void => {
    for (const simple of command.commands) {
      if (simple.nested) visit(simple.nested)
    }
  }
  visit(parsed)
  return out
}

/** 是否存在嵌套但无法静态解析的子命令 */
export function hasOpaqueNesting(parsed: ParsedCommand): boolean {
  const visit = (command: ParsedCommand): boolean => {
    for (const simple of command.commands) {
      if (simple.opaque) return true
      if (simple.nested && visit(simple.nested)) return true
    }
    return false
  }
  return visit(parsed)
}
