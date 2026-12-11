/**
 * R8 · 派生类工具（规格 §3.3 第 6 点）
 *
 * 这五个工具**不走** `allowed_tools`：可见性由角色 manifest 的 `can_spawn` 决定
 * （`subagents/registry.ts::spawnToolsForRole`），宿主再在 handler 里复查一遍。
 */
import type { RegisteredTool, ToolHandlerOutcome, ToolSpec } from '../types'
import { spawnToolsForRole } from '../subagents/registry'
import { SPAWN_TOOL_DESCRIPTION } from '../subagents/spawn'

export const SPAWN_SUBAGENT_NAME = 'spawn_subagent'
export const WAIT_SUBAGENT_NAME = 'wait_subagent'
export const LIST_SUBAGENTS_NAME = 'list_subagents'
export const SEND_MESSAGE_NAME = 'send_message_to_subagent'
export const STOP_SUBAGENT_NAME = 'stop_subagent'

function missing(): ToolHandlerOutcome {
  return {
    ok: false,
    content: '当前步没有子 Agent 运行时（未接线），无法派生。',
    error_kind: 'handler_error',
    hint: '改用 read_file / exec_command 自己做这一步。',
  }
}

function denied(roleId: string): ToolHandlerOutcome {
  return {
    ok: false,
    content: `角色 ${roleId} 不可派生子 Agent（can_spawn 为空）。`,
    error_kind: 'scope_denied',
    hint: '把任务留在本步完成；需要并行请让控制面按 idea 作用域跑。',
  }
}

const spawnSpec: ToolSpec = {
  name: SPAWN_SUBAGENT_NAME,
  description: SPAWN_TOOL_DESCRIPTION,
  parameters: {
    type: 'object',
    properties: {
      role_id: { type: 'string', description: '要派生的子角色（必须在 can_spawn 白名单内）' },
      scope_id: { type: 'string', description: '分支作用域（决定 workspace 目录与事件 scope_key）' },
      task: { type: 'string', description: '子 Agent 的唯一任务描述（子 Agent 看不到你的对话）' },
      inputs: { type: 'array', items: { type: 'string' }, description: '需要子 Agent 自己读的文件路径' },
      acceptance: {
        type: 'array',
        description: '必填：可判定的完成条件，如 [{kind:"metric_at_least",spec:{metric:"val_score",min:0.83}}]',
        items: { type: 'object' },
      },
      budget_overrides: {
        type: 'object',
        description: '预算覆盖（max_turns / max_tool_calls / max_wall_clock_ms / max_cost_usd），不得超过父级剩余 50%',
      },
    },
    required: ['role_id', 'scope_id', 'task', 'acceptance'],
    additionalProperties: false,
  },
}

export const spawnSubagentTool: RegisteredTool = {
  spec: spawnSpec,
  handler: async (args, ctx) => {
    if (spawnToolsForRole(ctx.role.role_id).length === 0) return denied(ctx.role.role_id)
    if (!ctx.subagents) return missing()
    const result = await ctx.subagents.spawn(args)
    return { ok: result.ok, content: result.content, ...(result.data ? { data: result.data } : {}) }
  },
}

const waitSpec: ToolSpec = {
  name: WAIT_SUBAGENT_NAME,
  description: '等待（同步语义下即读取）已派生子 Agent 的结构化摘要。不传 scope_ids 则取全部。',
  parameters: {
    type: 'object',
    properties: {
      scope_ids: { type: 'array', items: { type: 'string' }, description: '要等待的 scope 列表' },
      timeout_ms: { type: 'integer', description: '最长等待毫秒（同步语义下仅记录）' },
    },
    additionalProperties: false,
  },
}

export const waitSubagentTool: RegisteredTool = {
  spec: waitSpec,
  handler: async (args, ctx) => {
    if (spawnToolsForRole(ctx.role.role_id).length === 0) return denied(ctx.role.role_id)
    if (!ctx.subagents) return missing()
    const scopeIds = Array.isArray(args.scope_ids)
      ? args.scope_ids.map(String).filter(Boolean)
      : []
    const timeout = Number(args.timeout_ms)
    const result = await ctx.subagents.wait(scopeIds, Number.isFinite(timeout) ? timeout : undefined)
    return { ok: result.ok, content: result.content, ...(result.data ? { data: result.data } : {}) }
  },
}

const listSpec: ToolSpec = {
  name: LIST_SUBAGENTS_NAME,
  description: '列出本步派生过的子 Agent（role / scope / 状态 / 成本 / 摘要）。',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  parallelSafe: true,
}

export const listSubagentsTool: RegisteredTool = {
  spec: listSpec,
  handler: (_args, ctx): ToolHandlerOutcome => {
    if (spawnToolsForRole(ctx.role.role_id).length === 0) return denied(ctx.role.role_id)
    if (!ctx.subagents) return missing()
    const result = ctx.subagents.list()
    return { ok: result.ok, content: result.content, ...(result.data ? { data: result.data } : {}) }
  },
}

const sendSpec: ToolSpec = {
  name: SEND_MESSAGE_NAME,
  description: '给某个作用域的子 Agent 发一条结构化消息（只允许任务 / 纠正 / 停止，不做自由聊天）。',
  parameters: {
    type: 'object',
    properties: {
      scope_id: { type: 'string', description: '目标作用域' },
      message: { type: 'string', description: '消息正文（≤ 4000 字符）' },
    },
    required: ['scope_id', 'message'],
    additionalProperties: false,
  },
}

export const sendMessageTool: RegisteredTool = {
  spec: sendSpec,
  handler: (args, ctx): ToolHandlerOutcome => {
    if (spawnToolsForRole(ctx.role.role_id).length === 0) return denied(ctx.role.role_id)
    if (!ctx.subagents) return missing()
    const scopeId = typeof args.scope_id === 'string' ? args.scope_id.trim() : ''
    const message = typeof args.message === 'string' ? args.message.trim() : ''
    if (!scopeId || !message) {
      return { ok: false, content: 'scope_id 与 message 都必填', error_kind: 'invalid_arguments' }
    }
    const result = ctx.subagents.sendMessage(scopeId, message.slice(0, 4000))
    return { ok: result.ok, content: result.content, ...(result.data ? { data: result.data } : {}) }
  },
}

const stopSpec: ToolSpec = {
  name: STOP_SUBAGENT_NAME,
  description: '停止某个作用域的子 Agent（幂等；已结束会如实返回状态）。',
  parameters: {
    type: 'object',
    properties: { scope_id: { type: 'string', description: '目标作用域' } },
    required: ['scope_id'],
    additionalProperties: false,
  },
}

export const stopSubagentTool: RegisteredTool = {
  spec: stopSpec,
  handler: (args, ctx): ToolHandlerOutcome => {
    if (spawnToolsForRole(ctx.role.role_id).length === 0) return denied(ctx.role.role_id)
    if (!ctx.subagents) return missing()
    const scopeId = typeof args.scope_id === 'string' ? args.scope_id.trim() : ''
    if (!scopeId) return { ok: false, content: 'scope_id 必填', error_kind: 'invalid_arguments' }
    const result = ctx.subagents.stop(scopeId)
    return { ok: result.ok, content: result.content, ...(result.data ? { data: result.data } : {}) }
  },
}

export const SUBAGENT_TOOLS: RegisteredTool[] = [
  spawnSubagentTool,
  waitSubagentTool,
  listSubagentsTool,
  sendMessageTool,
  stopSubagentTool,
]
