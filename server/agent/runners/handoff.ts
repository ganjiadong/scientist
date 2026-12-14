/**
 * 跨 CLI 热切换的 **Handoff Digest**（上下文交接摘要）
 *
 * 场景：同一个会话从 `codex` 切到 `claude_code` / `dsh`。新 CLI 没有旧 CLI 的原生会话文件
 * （`codex` 的 thread / claude 的 session 互不通用），所以必须把「这段对话走到哪了」
 * 用**纯文本**交接过去，否则新 CLI 会从零开始、把已经做过的活重做一遍。
 *
 * 摘要固定三段（稳定、可读、可测试）：
 * 1. **目标**：会话首条 user 消息（用户真正想要什么）；
 * 2. **最近对话摘要**：最近 N 条消息的压缩（保留 assistant 的结论与 user 的追加约束）；
 * 3. **工作区现状**：`git status --short` 与 `git diff --stat`（新 CLI 一上手就知道改了什么）。
 *
 * 纯函数 + 只读 git 命令，不写任何文件、不调模型。
 */
import { spawnSync } from 'node:child_process'
import type { ChatMessageInput } from '../types'

export interface HandoffMessage {
  role: string
  content: string
}

export interface HandoffDigestInput {
  sessionId: string
  fromKind: string
  toKind: string
  /** 会话记录里的角色（写进摘要头，方便新 CLI 认领身份） */
  roleId?: string | null
  /** 显式目标；缺省从消息里取第一条 user 消息 */
  goal?: string | null
  messages?: readonly HandoffMessage[]
  /** 工作区根目录；给了才跑 git（拿不到就跳过该段） */
  workspaceRoot?: string | null
  /** 最近多少条消息进摘要（默认 12） */
  maxMessages?: number
  /** 单条消息截断长度（默认 600 字符） */
  maxMessageChars?: number
  now?: () => string
}

export interface HandoffDigest {
  digest: string
  goal: string
  recent_count: number
  git_status: string
  git_diff_stat: string
}

/** 只读 `git status --short`（非 git 工作区 / 没有 git → 空串） */
export function gitStatusShort(workspaceRoot: string | null | undefined): string {
  if (!workspaceRoot) return ''
  try {
    const result = spawnSync('git', ['status', '--short'], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    })
    if (result.error || result.status !== 0) return ''
    return String(result.stdout ?? '').trim().slice(0, 4000)
  } catch {
    return ''
  }
}

/** 只读 `git diff --stat`（含已暂存：`git diff HEAD --stat`） */
export function gitDiffStat(workspaceRoot: string | null | undefined): string {
  if (!workspaceRoot) return ''
  try {
    const result = spawnSync('git', ['diff', 'HEAD', '--stat'], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
    })
    if (result.error || result.status !== 0) return ''
    return String(result.stdout ?? '').trim().slice(0, 4000)
  } catch {
    return ''
  }
}

function clip(text: string, limit: number): string {
  const raw = String(text ?? '').trim()
  if (raw.length <= limit) return raw
  return `${raw.slice(0, limit)}…（已截断 ${raw.length - limit} 字符）`
}

/** 首条 user 消息 = 会话初始目标 */
export function handoffGoalOf(messages: readonly HandoffMessage[], fallback?: string | null): string {
  const explicit = String(fallback ?? '').trim()
  if (explicit) return explicit
  for (const message of messages) {
    if (message.role !== 'user') continue
    const text = String(message.content ?? '').trim()
    if (text) return clip(text, 800)
  }
  return '（无显式目标：按当前工作区现状继续推进）'
}

/**
 * 生成 Handoff Digest（Markdown 文本，直接作为新 CLI 首轮上下文的一部分）。
 *
 * 注意：只写**摘要**，不搬运完整 transcript —— 新 CLI 的上下文窗口要留给真正的工作。
 */
export function buildHandoffDigest(input: HandoffDigestInput): HandoffDigest {
  const maxMessages = Math.max(2, input.maxMessages ?? 12)
  const maxChars = Math.max(80, input.maxMessageChars ?? 600)
  const messages = [...(input.messages ?? [])]
  const goal = handoffGoalOf(messages, input.goal)
  const recent = messages.slice(-maxMessages)

  const lines: string[] = []
  const at = (input.now ?? (() => new Date().toISOString()))()
  lines.push('# 上下文交接（Handoff Digest）')
  lines.push('')
  lines.push(
    `引擎已从 \`${input.fromKind}\` 切换到 \`${input.toKind}\`：旧引擎的原生会话无法复用，` +
      '下面这段是本会话此前的**结构化摘要**。请把它当作已有上下文，**不要重做已经完成的工作**。',
  )
  lines.push('')
  if (input.roleId) lines.push(`- 角色：\`${input.roleId}\``)
  lines.push(`- 会话：\`${input.sessionId}\``)
  lines.push(`- 生成时间：${at}`)
  lines.push('')
  lines.push('## 1. 会话目标')
  lines.push('')
  lines.push(goal)
  lines.push('')
  lines.push('## 2. 最近对话摘要')
  lines.push('')
  if (recent.length === 0) {
    lines.push('（本会话还没有对话记录）')
  } else {
    for (const message of recent) {
      const role = message.role === 'assistant' ? '助手' : message.role === 'user' ? '用户' : message.role
      const text = clip(String(message.content ?? '').replace(/\s+\n/g, '\n'), maxChars)
      lines.push(`- **${role}**：${text || '（空）'}`)
    }
  }
  lines.push('')
  lines.push('## 3. 工作区现状')
  lines.push('')
  const status = gitStatusShort(input.workspaceRoot)
  const diffStat = gitDiffStat(input.workspaceRoot)
  if (!status && !diffStat) {
    lines.push('（不是 git 工作区，或工作区没有未提交改动）')
  } else {
    lines.push('```text')
    if (status) lines.push(status)
    if (diffStat) {
      if (status) lines.push('')
      lines.push(diffStat)
    }
    lines.push('```')
  }
  lines.push('')
  lines.push('## 4. 继续要求')
  lines.push('')
  lines.push('- 先读一遍上面的工作区现状，再决定下一步；不要重复已完成的重活（训练 / 下载 / 已通过的实验）。')
  lines.push('- 需要结构化交付物时按当前角色的 schema 提交；否则用清晰文本汇报结论。')

  return {
    digest: lines.join('\n'),
    goal,
    recent_count: recent.length,
    git_status: status,
    git_diff_stat: diffStat,
  }
}

/** 把摘要注入到下一轮指令前面（`launchTurn` / `buildStep` 共用） */
export function prependHandoff(digest: string | null | undefined, instruction: string): string {
  const handoff = String(digest ?? '').trim()
  const body = String(instruction ?? '').trim()
  if (!handoff) return body
  if (!body) return handoff
  return `${handoff}\n\n---\n\n## 本轮任务\n\n${body}`
}

/** 摘要里的消息来源类型（`ChatMessageInput` 有 system，摘要只要 user/assistant） */
export function handoffMessagesOf(messages: readonly ChatMessageInput[]): HandoffMessage[] {
  return messages
    .filter((message) => message.role === 'user' || message.role === 'assistant')
    .map((message) => ({ role: message.role, content: String(message.content ?? '') }))
}
