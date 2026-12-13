/**
 * Runner 层前端元信息（标签 / 选项 / 生效来源判定）。
 *
 * 纯数据模块：供「配置中心 · CLI 运行时」面板与「26 角色 Runner × Model 联合视图」共用，
 * 避免把重复的枚举与中文文案散落到两个页面组件里。
 */
import type {
  AgentGroupKey,
  AgentRunnerConfigStateView,
  AgentRunnerConfigView,
  AgentRunnerKindView,
  AgentRunnerProbeFeaturesView,
  AgentRunnerSandboxView,
} from '../api/types'

export interface RunnerKindOption {
  kind: AgentRunnerKindView
  label: string
  hint: string
}

/** 6 种已实现的执行引擎（与后端 AGENT_RUNNER_KINDS 一致） */
export const RUNNER_KIND_OPTIONS: RunnerKindOption[] = [
  {
    kind: 'builtin',
    label: '内置循环（builtin）',
    hint: '平台自带 Agent 循环，直接调用 LLM 端点；无需安装任何 CLI（默认，最稳）',
  },
  {
    kind: 'codex',
    label: 'Codex CLI（codex）',
    hint: 'codex exec --json，事件流与工具调用最完整；符号链接到本地 OpenAI 兼容端点',
  },
  {
    kind: 'claude_code',
    label: 'Claude Code CLI（claude）',
    hint: 'claude -p；OpenAI 兼容本地端点会自动启用内置 OpenAI→Anthropic 协议桥接',
  },
  {
    kind: 'deepseek_harness',
    label: 'DeepSeek Harness（deepseek）',
    hint: 'deepseek CLI，读取 DEEPSEEK_* + OPENAI_* + PF_LLM_* 本地模型环境',
  },
  {
    kind: 'antigravity',
    label: 'Antigravity CLI（antigravity）',
    hint: 'antigravity CLI，读取 ANTIGRAVITY_* + OPENAI_* + PF_LLM_* 本地模型环境',
  },
  {
    kind: 'custom_cli',
    label: '自定义 CLI（custom_cli）',
    hint: '用 command_template 描述任意 CLI，必须提供 command_template',
  },
]

export const RUNNER_KIND_LABELS: Record<string, string> = Object.fromEntries(
  RUNNER_KIND_OPTIONS.map((item) => [item.kind, item.label]),
)

export const EXECUTION_TARGET_OPTIONS: Array<{ value: 'host_workspace' | 'in_container'; label: string }> = [
  { value: 'host_workspace', label: '宿主机工作区' },
  { value: 'in_container', label: '项目容器内' },
]

export const SANDBOX_OPTIONS: Array<{ value: AgentRunnerSandboxView | ''; label: string }> = [
  { value: '', label: '自动（按角色权限）' },
  { value: 'read_only', label: 'read_only（只读）' },
  { value: 'workspace_write', label: 'workspace_write（可写工作区）' },
  { value: 'danger_full_access', label: 'danger_full_access（全权限）' },
]

/** 4 个能力分组的批量 Runner 配置（典型科研组合） */
export const RUNNER_BATCH_GROUPS: Array<{ key: AgentGroupKey; label: string; hint: string }> = [
  { key: 'ideation', label: '调研与构思组', hint: '典型：claude_code / deepseek_harness + 宿主机' },
  { key: 'coding', label: '编程与实验组', hint: '典型：codex + 项目容器内' },
  { key: 'review', label: '评审组', hint: '典型：claude_code + 宿主机（多为只读角色）' },
  { key: 'writing', label: '写作与终审组', hint: '典型：claude_code / deepseek_harness + 宿主机' },
]

/** `custom_cli` 命令模板可用占位符 */
export const COMMAND_TEMPLATE_PLACEHOLDERS = [
  '{{prompt_file}}',
  '{{output_file}}',
  '{{cwd}}',
  '{{model}}',
  '{{base_url}}',
]

export function runnerKindLabel(kind: string | null | undefined): string {
  const key = String(kind ?? '').trim()
  if (!key) return '（未设置）'
  return RUNNER_KIND_LABELS[key] ?? key
}

/** 会话列表 / 详情用的**紧凑** Runner 标签（长文案会挤爆侧栏） */
export const RUNNER_SHORT_LABELS: Record<string, string> = {
  builtin: '内置',
  codex: 'Codex',
  claude_code: 'Claude',
  deepseek_harness: 'DeepSeek',
  antigravity: 'Antigravity',
  custom_cli: '自定义CLI',
}

export function runnerShortLabel(kind: string | null | undefined): string {
  const key = String(kind ?? '').trim()
  if (!key) return RUNNER_SHORT_LABELS.builtin
  return RUNNER_SHORT_LABELS[key] ?? key
}

/** `Codex · 容器内`（builtin 只显示引擎名，避免"内置 · 宿主机"这类废话） */
export function runnerBadgeText(
  kind: string | null | undefined,
  target: string | null | undefined,
): string {
  const label = runnerShortLabel(kind)
  const key = String(kind ?? '').trim()
  if (!key || key === 'builtin') return label
  return `${label} · ${executionTargetLabel(target)}`
}

export function executionTargetLabel(target: string | null | undefined): string {
  if (target === 'in_container') return '项目容器内'
  return '宿主机工作区'
}

export function sandboxLabel(sandbox: string | null | undefined): string {
  const found = SANDBOX_OPTIONS.find((item) => item.value === (sandbox ?? ''))
  return found?.label ?? '自动（按角色权限）'
}

/** 探测能力 → 中文标签（只展示为 true 的能力） */
export function featureTags(features: AgentRunnerProbeFeaturesView | null | undefined): string[] {
  if (!features) return []
  const tags: string[] = []
  if (features.host_workspace) tags.push('宿主机')
  if (features.in_container) tags.push('容器内')
  if (features.streaming_events) tags.push('流式事件')
  if (features.structured_output) tags.push('结构化输出')
  if (features.local_model_env) tags.push('本地模型')
  if (features.sandbox_control) tags.push('沙箱')
  return tags
}

/** 单条流水线 / 全局作用域里，某角色生效的 Runner 与来源 */
export interface EffectiveRunner {
  config: AgentRunnerConfigView
  source: 'role' | 'group' | 'default'
}

export function effectiveRunnerFor(
  state: AgentRunnerConfigStateView | null | undefined,
  roleId: string,
  group: string,
): EffectiveRunner {
  const fallback: AgentRunnerConfigView = { kind: 'builtin' }
  if (!state) return { config: fallback, source: 'default' }
  const roleConfig = state.roles?.[roleId]
  if (roleConfig) return { config: roleConfig, source: 'role' }
  const groupConfig = state.groups?.[group]
  if (groupConfig) return { config: groupConfig, source: 'group' }
  return { config: state.default ?? fallback, source: 'default' }
}

export const RUNNER_SOURCE_LABELS: Record<'role' | 'group' | 'default', string> = {
  role: '单角色',
  group: '分组',
  default: '默认',
}

/** `claude_code` + 非 anthropic 端点 → 后端会自动启用协议桥接 */
export function needsAnthropicBridge(
  runnerKind: string | null | undefined,
  provider: string | null | undefined,
): boolean {
  if (runnerKind !== 'claude_code') return false
  const normalized = String(provider ?? '').trim().toLowerCase()
  if (!normalized) return false
  return normalized !== 'anthropic'
}
