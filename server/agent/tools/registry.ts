/**
 * R2 · 工具注册表（§3.2 / §3.4 / §3.8）
 *
 * 三件事：
 * 1. 按角色组过滤工具集（review/ideation 看不到 apply_patch / write_file）
 * 2. **每个工具调用必须先过 `policy.check`**（R6 只替换实现，不改这里）
 * 3. `parallelSafe` 分组并发（上限 4），失败一律转成 `ToolResult` 消息而不是抛异常
 */
import type {
  AgentEvent,
  AgentExecCapability,
  AgentShareCapability,
  AgentToolState,
  AgentWorkspaceLike,
  PipelineRunRef,
  PolicyDecision,
  RegisteredTool,
  RoleManifest,
  ToolCallRecord,
  ToolCallRequest,
  ToolHandlerOutcome,
  ToolPolicy,
  ToolResult,
  ToolRoleGroup,
  ToolSpec,
} from '../types'
import { forbiddenMessage, safePolicyCheck } from '../policy'
import { hintForErrorKind } from '../hints'
import { permissionProfileForRole } from '../../policy/profiles'
import { argsPreview } from './result'
import { applyPatchTool } from './applyPatch'
import { buildFinishTool, FINISH_NAME } from './finish'
import { grepTool } from './grep'
import { listFilesTool } from './listFiles'
import { readFileTool } from './readFile'
import { buildSubmitResultTool, SUBMIT_RESULT_NAME } from './submitResult'
import { updatePlanTool } from './updatePlan'
import { reportBlockedTool, REPORT_BLOCKED_NAME } from './reportBlocked'
import { writeFileTool } from './writeFile'
import { execCommandTool } from './execCommand'
import { sharePullTool, SHARE_PULL_NAME } from './sharePull'
import { readCommandOutputTool } from './readCommandOutput'
import { stopCommandTool } from './stopCommand'
import { getContextRemainingTool, GET_CONTEXT_REMAINING_NAME } from './getContextRemaining'
import { SUBAGENT_TOOLS } from './subagents'
import { spawnToolsForRole } from '../subagents/registry'
import type { SubagentControl } from '../subagents/runtime'

/** 并发上限（§4.2） */
export const MAX_PARALLEL_TOOL_CALLS = 4

/**
 * 角色组 → 工具名（§3.2 表）。
 * exec 类工具：`ideation` / `review` 只拿 `exec_command`（只读用途，无 write/patch）；
 * `coding` 拿全三件（exec_command / read_command_output / stop_command）。
 * R5：所有角色组都能查 `get_context_remaining`（§3.4：让模型主动收敛）。
 */
export const ROLE_GROUP_TOOL_NAMES: Record<ToolRoleGroup, string[]> = {
  ideation: [
    'read_file',
    'list_files',
    'grep',
    'exec_command',
    GET_CONTEXT_REMAINING_NAME,
    'update_plan',
    FINISH_NAME,
    REPORT_BLOCKED_NAME,
    SUBMIT_RESULT_NAME,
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
    GET_CONTEXT_REMAINING_NAME,
    'update_plan',
    FINISH_NAME,
    REPORT_BLOCKED_NAME,
    SUBMIT_RESULT_NAME,
  ],
  review: [
    'read_file',
    'list_files',
    'grep',
    'exec_command',
    GET_CONTEXT_REMAINING_NAME,
    'update_plan',
    FINISH_NAME,
    REPORT_BLOCKED_NAME,
    SUBMIT_RESULT_NAME,
  ],
  writing: [
    'read_file',
    'list_files',
    'grep',
    'apply_patch',
    'exec_command',
    GET_CONTEXT_REMAINING_NAME,
    'update_plan',
    FINISH_NAME,
    REPORT_BLOCKED_NAME,
    SUBMIT_RESULT_NAME,
  ],
}

/** writing 组只能改 paper/ 目录（§3.2：评审/写作不能改被判对象） */
export const WRITING_WRITE_SCOPE = ['paper/']

/** 单个工具结果的硬上限（防 handler 失控；正常工具自身已有更严的额度） */
export const HARD_TOOL_RESULT_BYTES = 128 * 1024

function registryFor(name: string, role: RoleManifest): RegisteredTool | null {
  switch (name) {
    case 'read_file':
      return readFileTool
    case 'list_files':
      return listFilesTool
    case 'grep':
      return grepTool
    case 'apply_patch':
      return applyPatchTool
    case 'write_file':
      return writeFileTool
    case 'update_plan':
      return updatePlanTool
    case GET_CONTEXT_REMAINING_NAME:
      return getContextRemainingTool
    case REPORT_BLOCKED_NAME:
      return reportBlockedTool
    case SHARE_PULL_NAME:
      return sharePullTool
    case 'exec_command':
      return execCommandTool
    case 'read_command_output':
      return readCommandOutputTool
    case 'stop_command':
      return stopCommandTool
    case FINISH_NAME:
      return buildFinishTool(role)
    case SUBMIT_RESULT_NAME:
      return buildSubmitResultTool(role)
    default:
      return null
  }
}

export function buildToolSetForRole(role: RoleManifest): RegisteredTool[] {
  const groupNames = ROLE_GROUP_TOOL_NAMES[role.group] ?? ROLE_GROUP_TOOL_NAMES.coding
  // R6b（§3.5）：`share_pull` 按档位开放（coding/ideation/review）；写作组不搬运缓存
  const names =
    role.group === 'writing' || groupNames.includes(SHARE_PULL_NAME)
      ? groupNames
      : [...groupNames, SHARE_PULL_NAME]
  // R6（§3.4 第①层）：档位没给的工具，模型连看都看不到
  const profile = permissionProfileForRole(role.role_id, role.group)
  const tools: RegisteredTool[] = []
  for (const name of names) {
    if (!profile.tools.includes(name)) continue
    const tool = registryFor(name, role)
    if (tool) tools.push(tool)
  }
  // R8（§3.2）：派生类工具不写进 `allowed_tools`，可见性只由 `can_spawn` 白名单决定
  if (spawnToolsForRole(role.role_id).length > 0) {
    for (const tool of SUBAGENT_TOOLS) {
      if (!tools.some((existing) => existing.spec.name === tool.spec.name)) tools.push(tool)
    }
  }
  return tools
}

export function toolSpecsForRole(role: RoleManifest): ToolSpec[] {
  return buildToolSetForRole(role).map((tool) => tool.spec)
}

/**
 * 步内实际可用工具：调用方传入的 `tools` 只作为**过滤器**使用，
 * 防止 B 波接线时误把 review 角色拿到 apply_patch。
 */
export function resolveStepTools(role: RoleManifest, requested?: ToolSpec[]): RegisteredTool[] {
  const allowed = buildToolSetForRole(role)
  if (!requested || requested.length === 0) return allowed
  const byName = new Map(allowed.map((tool) => [tool.spec.name, tool]))
  const filtered: RegisteredTool[] = []
  for (const spec of requested) {
    const tool = byName.get(spec.name)
    if (tool && !filtered.includes(tool)) filtered.push(tool)
  }
  return filtered.length > 0 ? filtered : allowed
}

export function writeScopeForRole(role: RoleManifest): string[] | undefined {
  return role.group === 'writing' ? WRITING_WRITE_SCOPE : undefined
}

export interface RunToolCallsOptions {
  role: RoleManifest
  run: PipelineRunRef
  workspace: AgentWorkspaceLike
  cwd: string
  signal: AbortSignal
  policy: ToolPolicy
  state: AgentToolState
  turn: number
  onEvent?: (event: AgentEvent) => void
  /** 容器执行能力（B 波注入；缺省时 exec 类工具优雅报错） */
  exec?: AgentExecCapability
  /** R6b（§3.5）：`/share` 拉取能力（缺省时 `share_pull` 返回 tool_error） */
  share?: AgentShareCapability
  /** R8（§3.3）：派生能力（缺省时 spawn 类工具返回 tool_error） */
  subagents?: SubagentControl
  writeScope?: string[]
}

export interface RunToolCallsResult {
  results: ToolResult[]
  records: ToolCallRecord[]
}

function clipHard(content: string): string {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes <= HARD_TOOL_RESULT_BYTES) return content
  const head = Buffer.from(content, 'utf8').subarray(0, HARD_TOOL_RESULT_BYTES).toString('utf8')
  return `${head}\n... [工具结果超过 ${HARD_TOOL_RESULT_BYTES} 字节硬上限，已截断] ...`
}

/** ToolHandlerOutcome → ToolResult + ToolCallRecord（registry 与 agentLoop 收尾工具共用） */
export function buildToolOutcome(
  call: ToolCallRequest,
  outcome: ToolHandlerOutcome,
  options: { durationMs: number; turn: number; policy?: PolicyDecision },
): { result: ToolResult; record: ToolCallRecord } {
  const errorKind = outcome.ok ? undefined : outcome.error_kind ?? 'handler_error'
  const hint = outcome.ok
    ? undefined
    : outcome.hint ?? hintForErrorKind(errorKind) ?? undefined
  const content = clipHard(outcome.content ?? '')
  const durationMs = Math.max(0, Math.round(options.durationMs))

  const result: ToolResult = {
    call_id: call.id,
    ok: outcome.ok,
    content,
    duration_ms: durationMs,
    ...(outcome.truncated ? { truncated: outcome.truncated } : {}),
    ...(options.policy ? { policy: options.policy } : {}),
    ...(hint ? { hint } : {}),
    ...(outcome.exit_code !== undefined ? { exit_code: outcome.exit_code } : {}),
    ...(outcome.data ? { data: outcome.data } : {}),
    ...(outcome.spill_path ? { spill_path: outcome.spill_path } : {}),
    ...(outcome.task_id ? { task_id: outcome.task_id } : {}),
    ...(errorKind ? { error_kind: errorKind } : {}),
  }

  const record: ToolCallRecord = {
    call_id: call.id,
    name: call.name,
    arguments: call.arguments ?? {},
    ok: outcome.ok,
    duration_ms: durationMs,
    turn: options.turn,
    ...(outcome.exit_code !== undefined ? { exit_code: outcome.exit_code } : {}),
    ...(outcome.truncated ? { truncated: outcome.truncated.truncated } : {}),
    ...(outcome.spill_path ? { spill_path: outcome.spill_path } : {}),
    ...(options.policy ? { policy: options.policy } : {}),
    ...(outcome.data ? { data: outcome.data } : {}),
    ...(hint ? { hint } : {}),
    ...(errorKind ? { error_kind: errorKind } : {}),
    ...(outcome.ok ? {} : { error: content.slice(0, 500) }),
  }

  return { result, record }
}

interface ExecutedCall {
  result: ToolResult
  record: ToolCallRecord
}

async function executeToolCall(
  call: ToolCallRequest,
  byName: Map<string, RegisteredTool>,
  options: RunToolCallsOptions,
): Promise<ExecutedCall> {
  const startedAt = Date.now()
  options.onEvent?.({
    type: 'tool_call_started',
    call_id: call.id,
    name: call.name,
    args_preview: argsPreview(call),
  })

  const tool = byName.get(call.name)
  const finalize = (outcome: ToolHandlerOutcome, policy?: PolicyDecision): ExecutedCall => {
    const built = buildToolOutcome(call, outcome, {
      durationMs: Date.now() - startedAt,
      turn: options.turn,
      ...(policy ? { policy } : {}),
    })
    options.onEvent?.({
      type: 'tool_call_finished',
      call_id: call.id,
      name: call.name,
      ok: built.result.ok,
      exit_code: typeof built.result.exit_code === 'number' ? built.result.exit_code : null,
      duration_ms: built.result.duration_ms,
      truncated: Boolean(built.result.truncated?.truncated),
      ...(built.result.spill_path ? { spill_path: built.result.spill_path } : {}),
    })
    return built
  }

  if (!tool) {
    return finalize({
      ok: false,
      content: `未知工具：${call.name}（可用工具：${Array.from(byName.keys()).join(', ')}）`,
      error_kind: 'invalid_arguments',
      hint: '只能调用 tools 列表里出现的工具名。',
    })
  }

  // ---- 铁律：先过 policy.check（R6 只替换实现）
  const policy = await safePolicyCheck(options.policy, call, {
    role: options.role,
    cwd: options.cwd,
  })
  if (policy.decision === 'forbidden') {
    options.onEvent?.({
      type: 'policy_forbidden',
      call_id: call.id,
      name: call.name,
      justification: policy.justification,
    })
    return finalize(
      {
        ok: false,
        content: forbiddenMessage(call, policy),
        error_kind: 'policy_forbidden',
        hint: '换一种被允许的做法达成同一目标；做不到就直接报告阻塞原因。',
      },
      policy,
    )
  }
  if (policy.decision === 'prompt') {
    options.onEvent?.({
      type: 'policy_pending',
      call_id: call.id,
      name: call.name,
      justification: policy.justification,
    })
  }

  if (options.signal.aborted) {
    return finalize(
      { ok: false, content: '调用未执行：步骤已取消（abort）', error_kind: 'handler_error' },
      policy,
    )
  }

  const writeScope = tool.write_scope ?? options.writeScope
  try {
    const outcome = await tool.handler(call.arguments ?? {}, {
      workspace: options.workspace,
      role: options.role,
      run: options.run,
      cwd: options.cwd,
      call,
      signal: options.signal,
      state: options.state,
      ...(options.exec ? { exec: options.exec } : {}),
      ...(options.share ? { share: options.share } : {}),
      ...(options.subagents ? { subagents: options.subagents } : {}),
      ...(writeScope ? { write_scope: writeScope } : {}),
      ...(options.onEvent ? { emit: options.onEvent } : {}),
    })
    return finalize(outcome, policy)
  } catch (err) {
    return finalize(
      {
        ok: false,
        content: `工具 ${call.name} 执行异常：${(err as Error)?.message ?? String(err)}`,
        error_kind: 'handler_error',
        hint: '换一种方式达成同一目标，或报告阻塞。',
      },
      policy,
    )
  }
}

function isParallelSafe(call: ToolCallRequest, byName: Map<string, RegisteredTool>): boolean {
  const tool = byName.get(call.name)
  if (!tool) return false
  if (tool.terminal) return false
  return Boolean(tool.spec.parallelSafe)
}

/**
 * 执行一轮内的全部工具调用：`parallelSafe` 连续段并发（≤4），其余串行。
 * 结果顺序与入参一致。
 */
export async function runToolCalls(
  calls: ToolCallRequest[],
  tools: RegisteredTool[],
  options: RunToolCallsOptions,
): Promise<RunToolCallsResult> {
  const byName = new Map(tools.map((tool) => [tool.spec.name, tool]))
  const executed = new Map<number, ExecutedCall>()

  let index = 0
  while (index < calls.length) {
    if (isParallelSafe(calls[index], byName)) {
      const batch: number[] = []
      while (
        index < calls.length &&
        batch.length < MAX_PARALLEL_TOOL_CALLS &&
        isParallelSafe(calls[index], byName)
      ) {
        batch.push(index)
        index += 1
      }
      const done = await Promise.all(
        batch.map((callIndex) => executeToolCall(calls[callIndex], byName, options)),
      )
      done.forEach((item, offset) => executed.set(batch[offset], item))
      continue
    }
    const current = index
    index += 1
    executed.set(current, await executeToolCall(calls[current], byName, options))
  }

  const results: ToolResult[] = []
  const records: ToolCallRecord[] = []
  for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
    const item = executed.get(callIndex)
    if (!item) continue
    results.push(item.result)
    records.push(item.record)
  }
  return { results, records }
}

/** 名称映射（渲染回灌消息用） */
export function namesOfCalls(calls: ToolCallRequest[]): Record<string, string> {
  const names: Record<string, string> = {}
  for (const call of calls) names[call.id] = call.name
  return names
}