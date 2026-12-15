/**
 * Claude Code 会话级 `cli_home` 的**最小引导/信任配置**（`.claude.json`）。
 *
 * 为什么需要：非交互 Runner 与原生 TUI 接管都会把 `CLAUDE_CONFIG_DIR` 指向会话级
 * `cli_home/claude_code`。如果该目录是全新的，Claude Code 首次启动可能停在
 * onboarding / “信任此目录”确认上（非交互 `-p` 会直接失败或挂住）。
 *
 * 本模块只做**保守的幂等深合并**：
 * - 顶层只补 `hasCompletedOnboarding: true`；
 * - `projects[<cwd>]` 只补 `hasTrustDialogAccepted: true`；
 * - 其它已有字段（OAuth、会话历史、用户自定义键、其它项目）**原样保留**；
 * - 现有文件不是合法 JSON 对象时**拒绝覆盖**并抛错（调用方降级为告警，TUI 仍可打开）。
 */
import fs from 'node:fs'
import path from 'node:path'

/** Claude Code 的全局配置文件（放在 `CLAUDE_CONFIG_DIR` 下） */
export const CLAUDE_ONBOARDING_FILE = '.claude.json'
/** 容器内固定的工作区路径（TUI 的 cwd；也是 Claude 项目信任键） */
export const CLAUDE_CONTAINER_WORKSPACE = '/workspace'

export interface EnsureClaudeOnboardingOptions {
  /** 额外需要标记信任的 CLI 视角 cwd（宿主 `host_workspace` 模式会与 `/workspace` 不同） */
  projectPaths?: Array<string | null | undefined>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 幂等确保 `<cliHomeDir>/.claude.json` 含最小 onboarding / 信任字段。
 * 返回写入的绝对路径；目录不存在会自动创建。
 */
export function ensureClaudeOnboardingConfig(
  cliHomeDir: string,
  options: EnsureClaudeOnboardingOptions = {},
): string {
  const dir = String(cliHomeDir ?? '').trim()
  if (!dir) throw new Error('cliHomeDir 为空：无法预置 Claude Code 引导配置')
  fs.mkdirSync(dir, { recursive: true })
  const target = path.join(dir, CLAUDE_ONBOARDING_FILE)

  let existing: Record<string, unknown> = {}
  let raw = ''
  try {
    raw = fs.readFileSync(target, 'utf8')
  } catch {
    raw = ''
  }
  if (raw.trim()) {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      throw new Error(`现有 ${CLAUDE_ONBOARDING_FILE} 不是合法 JSON，拒绝覆盖（保留原文件）`)
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`现有 ${CLAUDE_ONBOARDING_FILE} 不是 JSON 对象，拒绝覆盖（保留原文件）`)
    }
    existing = parsed
  }

  const projects: Record<string, unknown> = isPlainObject(existing.projects)
    ? { ...existing.projects }
    : {}
  const trustPaths = new Set<string>([CLAUDE_CONTAINER_WORKSPACE])
  for (const item of options.projectPaths ?? []) {
    const projectPath = String(item ?? '').trim()
    if (projectPath) trustPaths.add(projectPath)
  }
  for (const projectPath of trustPaths) {
    const current = projects[projectPath]
    projects[projectPath] = {
      ...(isPlainObject(current) ? current : {}),
      hasTrustDialogAccepted: true,
    }
  }

  const next: Record<string, unknown> = {
    ...existing,
    hasCompletedOnboarding: true,
    projects,
  }
  fs.writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return target
}
