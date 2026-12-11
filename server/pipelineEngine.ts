import crypto from 'node:crypto'
import type {
  AgentChatMessage,
  AgentRoleBindingView,
  AgentRoleParamConfig,
  CoeAuditReport,
  CoeCitationCheck,
  CoeMethodCodeAlignment,
  PipelineBudgetConfig,
  PipelineDetailResponse,
  PipelineEventView,
  PipelineExecutionMode,
  PipelineLogEntry,
  PipelineProgressView,
  PipelineStageProgressView,
  PipelineStateSnapshot,
  PipelineStatus,
  PipelineStepArtifact,
  PipelineView,
  SessionDetailResponse,
} from '../frontend/src/api/types'
import { callLlmChat, extractJsonObject, type LlmCallConfig } from './llmClient'
import {
  getRoleOutputHint,
  getRoleOutputSchema,
  isAbortError,
  isStructuredOutputError,
} from './llm'
import { AGENT_ROLES, ALL_STAGES, ROLE_MAP, STAGE_LABELS } from './roles'
import { runAgentStep } from './agent/agentLoop'
import { allowAllPolicy } from './agent/policy'
import { budgetForRole } from './agent/types'
import type {
  AgentEvent,
  AgentExecCapability,
  AgentLlmCall,
  AgentStepInput,
  AgentStepResult,
  AgentWorkspaceLike,
  LlmUsage,
  RoleManifest,
  ToolCallRecord,
  ToolPolicy,
} from './agent/types'
import { DiskFileWorkspace } from './fileStore'

export const DEFAULT_BUDGET: PipelineBudgetConfig = {
  max_limitation_rounds: 3,
  n_seed: 3,
  n_eng: 2,
  n_0: 2,
  max_evolve_rounds: 2,
  n_k: 2,
  n_e: 2,
  target_good_ideas: 2,
  h_best: 1,
  n_abl: 2,
  review_accept_threshold: 8,
  n_peer: 2,
  n_meta: 1,
  max_total_agent_calls: 400,
}

export const TERMINAL_STATUSES = new Set<PipelineStatus>([
  'completed',
  'failed',
  'cancelled',
  'no_improvement',
])

export interface ResolvedRoleExecution {
  binding: AgentRoleBindingView
  llmConfig: LlmCallConfig | null
  /** 端点故障转移候选（同 provider 优先，其次任意启用端点）；默认不启用 */
  fallbacks: LlmCallConfig[]
}

export interface ContainerHookAction {
  type: 'patch' | 'exec'
  role_id: string
  rel_path?: string
  content?: string
  create_if_missing?: boolean
  cmd?: string
  cwd?: string
}

export interface ContainerActionExecResult {
  type: 'patch' | 'exec'
  ok: boolean
  path?: string
  commit_sha?: string | null
  cmd?: string
  task_id?: string
  exit_code?: number | null
  status?: string
  tail?: string
  error?: string
}

export interface PipelineEngineHooks {
  resolveRoleExecution: (
    roleId: string,
    overrides: Record<string, string | null>,
    promptOverrides: Record<string, Partial<AgentRoleParamConfig>>,
  ) => ResolvedRoleExecution
  onContainerAction?: (
    sessionId: string,
    action: ContainerHookAction,
  ) => Promise<ContainerActionExecResult>
  ensureProjectContainerReady?: (projectId: string) => Promise<string | null>
  getSessionDetail?: (sessionId: string) => SessionDetailResponse | null
  getTaskSummary?: (projectId: string) => string
  getWorkspaceFiles?: (sessionId: string) => string[]
  resolveTaskWorkspacePath?: (projectId: string, runId?: string) => string
  getTaskSharedFiles?: (run: PipelineRecord) => string[]
  onTaskStepSaved?: (run: PipelineRecord, step: PipelineStepArtifact) => void
  onTaskCoeSaved?: (run: PipelineRecord, report: CoeAuditReport) => void
  onTaskResetWorkspace?: (run: PipelineRecord, cleanCodeWorkspace?: boolean) => void
  onLogAppended?: (runId: string, entry: PipelineLogEntry) => void
  onDirty?: (runId?: string) => void
  /** R2 B 波：agent 文件工具/exec 能力（store 提供；缺省时 exec 类工具优雅报错） */
  getAgentWorkspace?: (run: PipelineRecord) => AgentWorkspaceLike
  getAgentExec?: (sessionId: string) => AgentExecCapability | null
  killBackgroundTask?: (
    taskId: string,
  ) => Promise<{ status: string; exit_code: number | null; terminated: boolean }>
  /** 扩展/测试接缝：覆盖 agent 循环底层的 LLM 调用（缺省 R1 `callLlm`） */
  agentLlmCall?: AgentLlmCall
}

export interface PipelineRecord {
  id: string
  project_id: string
  title: string
  problem_statement: string
  status: PipelineStatus
  execution_mode: PipelineExecutionMode
  current_stage: number
  current_role: string | null
  failed_role_id: string | null
  awaiting_step_id: string | null
  linked_session_id: string | null
  workspace_path: string
  step_mode: boolean
  error_message: string | null
  created_at: string
  updated_at: string
  budget: PipelineBudgetConfig
  stub_script: Record<string, unknown>
  overrides: Record<string, string | null>
  prompt_overrides: Record<string, Partial<AgentRoleParamConfig>>
  state: PipelineStateSnapshot
  stageEntered: Record<number, number>
  events: PipelineEventView[]
  steps: PipelineStepArtifact[]
  logEntries: PipelineLogEntry[]
  pendingQueue: string[]
  generation: number
  isExecuting: boolean
  timer: ReturnType<typeof setTimeout> | null
  /** 运行时取消句柄：不参与序列化（与 timer / isExecuting 同级） */
  abort: AbortController | null
  logListeners: Set<() => void>
}

export type SerializedPipelineRecord = Omit<
  PipelineRecord,
  'isExecuting' | 'timer' | 'abort' | 'logListeners' | 'generation'
> & { generation?: number }

function nowIso(): string {
  return new Date().toISOString()
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`
}

const INITIAL_QUEUE: string[] = [
  // Stage 1
  'limitation_extractor',
  'limitation_verifier',
  'idea_generator',
  'novelty_checker',
  // Stage 2
  'baseline_coder',
  'subset_coder',
  'subset_critic',
  'fullset_coder',
  'fullset_critic',
  'spec_auditor',
  // Stage 3
  'idea_evolver',
  'idea_selector',
  // Stage 4
  'ablation_planner',
  'ablation_coder',
  'ablation_critic',
  'result_comparator',
  // Stage 5
  'initial_drafter',
  'peer_reviewer',
  // Stage 6
  'meta_reviewer',
  'ref_verifier',
  'method_code_auditor',
]

const ROLE_OUTPUT_TYPE: Record<string, string> = {
  limitation_extractor: 'LimitationSet',
  limitation_verifier: 'LimitationVerification',
  idea_generator: 'IdeaCandidateList',
  novelty_checker: 'NoveltyCheck',
  baseline_coder: 'CoderResult',
  subset_coder: 'CoderResult',
  subset_critic: 'CriticVerdict',
  subset_engineer: 'CoderResult',
  fullset_coder: 'CoderResult',
  fullset_critic: 'CriticVerdict',
  fullset_engineer: 'CoderResult',
  spec_auditor: 'SpecAuditReport',
  idea_evolver: 'EvolutionBatch',
  idea_selector: 'IdeaSelection',
  ablation_planner: 'AblationPlan',
  ablation_coder: 'CoderResult',
  ablation_critic: 'AblationVerdict',
  result_comparator: 'ComparisonResult',
  initial_drafter: 'DraftArtifact',
  peer_reviewer: 'PeerReviewReport',
  rebuttal_planner: 'RebuttalPlan',
  rebuttal_coder: 'RebuttalDraft',
  paper_enhancer: 'EnhancedDraft',
  meta_reviewer: 'MetaReviewDecision',
  ref_verifier: 'RefIntegrityReport',
  method_code_auditor: 'IntegrityAuditReport',
}

const CODING_ROLES = new Set([
  'baseline_coder',
  'subset_coder',
  'subset_engineer',
  'fullset_coder',
  'fullset_engineer',
  'ablation_coder',
])

/** 角色结构化输出提示（单一真相：server/llm/schemas/roleOutputs.ts） */
function roleJsonSchemaHint(roleId: string): string {
  return getRoleOutputHint(roleId)
}

/**
 * R2 B 波：`AgentRoleBindingView` → `RoleManifest`（B 波的 `buildRoleManifest`）。
 * 只读绑定字段，schema 仍以 `server/llm/schemas/roleOutputs.ts` 为单一真相。
 */
function buildRoleManifest(roleId: string, binding: AgentRoleBindingView): RoleManifest {
  return {
    role_id: roleId,
    display_name: binding.display_name,
    group: binding.group,
    system_prompt: binding.system_prompt,
    output_schema: getRoleOutputSchema(roleId),
    output_schema_hint: roleJsonSchemaHint(roleId),
    temperature: binding.temperature,
    max_tokens: binding.max_tokens,
  }
}

/** 把本地取消信号转成与 LLM 层一致的 aborted 错误（不走 pauseOnFailure） */
function abortErrorOf(signal: AbortSignal): Error {
  const reason = signal.reason
  const message =
    reason instanceof Error && reason.message ? `已取消：${reason.message}` : '流水线已取消'
  return Object.assign(new Error(message), {
    name: 'AbortError',
    kind: 'aborted',
    retryable: false,
  })
}
export class PipelineEngine {
  private runs = new Map<string, PipelineRecord>()
  private hooks: PipelineEngineHooks
  /** R2 B 波：工具策略接缝（R6 注入实现；本轮 allowAll） */
  private toolPolicy: ToolPolicy = allowAllPolicy

  constructor(hooks: PipelineEngineHooks) {
    this.hooks = hooks
  }

  loadSerialized(records: SerializedPipelineRecord[]): void {
    this.runs.clear()
    for (const raw of records) {
      const recoveredStatus: PipelineStatus = raw.status === 'running' ? 'paused' : raw.status
      const workspacePath =
        raw.workspace_path ||
        (this.hooks.resolveTaskWorkspacePath ? this.hooks.resolveTaskWorkspacePath(raw.project_id, raw.id) : '')
      const record: PipelineRecord = {
        ...raw,
        status: recoveredStatus,
        execution_mode: raw.execution_mode ?? 'auto',
        failed_role_id: raw.failed_role_id ?? null,
        awaiting_step_id: raw.awaiting_step_id ?? null,
        linked_session_id: raw.linked_session_id ?? null,
        workspace_path: workspacePath,
        prompt_overrides: raw.prompt_overrides ?? {},
        steps: Array.isArray(raw.steps) ? raw.steps : [],
        logEntries: Array.isArray(raw.logEntries) ? raw.logEntries : [],
        pendingQueue: Array.isArray(raw.pendingQueue) ? raw.pendingQueue : [...INITIAL_QUEUE],
        state: {
          ...raw.state,
          status: recoveredStatus,
          execution_mode: raw.execution_mode ?? raw.state?.execution_mode ?? 'auto',
          failed_role_id: raw.failed_role_id ?? raw.state?.failed_role_id ?? null,
          coe_audit: raw.state?.coe_audit ?? null,
        },
        generation: raw.generation ?? 0,
        isExecuting: false,
        timer: null,
        abort: null,
        logListeners: new Set(),
      }
      this.runs.set(record.id, record)
    }
  }

  serializeOne(runId: string): SerializedPipelineRecord | null {
    const r = this.runs.get(runId)
    if (!r) return null
    const { isExecuting: _e, timer: _t, abort: _a, logListeners: _l, ...rest } = r
    return {
      ...rest,
      logEntries: rest.logEntries.slice(-2000),
      events: rest.events.slice(-600),
    }
  }

  serializeAll(): SerializedPipelineRecord[] {
    return Array.from(this.runs.values()).map((r) => {
      const { isExecuting: _e, timer: _t, abort: _a, logListeners: _l, ...rest } = r
      return {
        ...rest,
        logEntries: rest.logEntries.slice(-2000),
        events: rest.events.slice(-600),
      }
    })
  }

  private buildInitialState(
    executionMode: PipelineExecutionMode,
    stepMode: boolean,
  ): PipelineStateSnapshot {
    const stageStatus: Record<string, string> = {}
    for (const s of ALL_STAGES) stageStatus[String(s)] = 'pending'
    return {
      status: 'pending',
      execution_mode: executionMode,
      current_stage: 1,
      current_role: null,
      step_mode: stepMode,
      limitations: null,
      seed_ideas: [],
      good_ideas: [],
      tested_ideas: [],
      eliminated_ideas: [],
      h_best: null,
      best_artifact: null,
      comparison: null,
      peer_reviews: [],
      meta_reviews: [],
      integrity: null,
      coe_audit: null,
      loops: {},
      total_agent_calls: 0,
      stage_status: stageStatus,
      finished_reason: null,
      failed_role_id: null,
      error_message: null,
    }
  }

  create(params: {
    project_id: string
    title: string
    problem_statement?: string
    execution_mode?: PipelineExecutionMode
    step_mode?: boolean
    linked_session_id?: string | null
    workspace_path?: string
    budget_config?: Partial<PipelineBudgetConfig> | null
    agent_model_overrides?: Record<string, string | null> | null
    prompt_overrides?: Record<string, Partial<AgentRoleParamConfig>> | null
    stub_script?: Record<string, unknown> | null
  }): PipelineRecord {
    const id = newId('pipe')
    const now = nowIso()
    const budget: PipelineBudgetConfig = {
      ...DEFAULT_BUDGET,
      ...(params.budget_config ?? {}),
    }
    const overrides: Record<string, string | null> = {}
    if (params.agent_model_overrides) {
      for (const [k, v] of Object.entries(params.agent_model_overrides)) {
        if (v) overrides[k] = v
      }
    }
    const promptOverrides: Record<string, Partial<AgentRoleParamConfig>> = {}
    if (params.prompt_overrides) {
      for (const [k, v] of Object.entries(params.prompt_overrides)) {
        if (v) promptOverrides[k] = { ...v }
      }
    }
    const executionMode: PipelineExecutionMode =
      params.execution_mode === 'manual' ? 'manual' : 'auto'
    const workspacePath =
      params.workspace_path ||
      (this.hooks.resolveTaskWorkspacePath
        ? this.hooks.resolveTaskWorkspacePath(params.project_id, id)
        : '')

    const record: PipelineRecord = {
      id,
      project_id: params.project_id,
      title: params.title,
      problem_statement: params.problem_statement ?? '',
      status: 'pending',
      execution_mode: executionMode,
      current_stage: 1,
      current_role: null,
      failed_role_id: null,
      awaiting_step_id: null,
      linked_session_id: params.linked_session_id ?? null,
      workspace_path: workspacePath,
      step_mode: Boolean(params.step_mode),
      error_message: null,
      created_at: now,
      updated_at: now,
      budget,
      stub_script: params.stub_script ?? {},
      overrides,
      prompt_overrides: promptOverrides,
      stageEntered: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 },
      events: [],
      steps: [],
      logEntries: [],
      pendingQueue: [...INITIAL_QUEUE],
      generation: 0,
      isExecuting: false,
      timer: null,
      abort: null,
      logListeners: new Set(),
      state: this.buildInitialState(executionMode, Boolean(params.step_mode)),
    }
    this.runs.set(id, record)
    this.pushLog(
      record,
      1,
      null,
      'info',
      `流水线任务已创建 (${executionMode === 'manual' ? '手动审阅模式' : '全自动模式'} · 容器隔离 docker exec 执行)${record.linked_session_id ? ` · 绑定项目容器 ${record.linked_session_id}` : ''}`,
    )
    this.hooks.onDirty?.(id)
    return record
  }

  update(
    runId: string,
    patch: {
      title?: string
      problem_statement?: string
      execution_mode?: PipelineExecutionMode
      step_mode?: boolean
      budget_config?: Partial<PipelineBudgetConfig> | null
    },
  ): PipelineRecord {
    const run = this.runs.get(runId)
    if (!run) {
      throw Object.assign(new Error(`流水线任务不存在: ${runId}`), { status: 404 })
    }
    if (patch.title !== undefined) {
      const cleanTitle = patch.title.trim()
      if (!cleanTitle) {
        throw Object.assign(new Error('任务标题不能为空'), { status: 422 })
      }
      run.title = cleanTitle
    }
    if (patch.problem_statement !== undefined) {
      run.problem_statement = patch.problem_statement
    }
    if (patch.step_mode !== undefined) {
      run.step_mode = Boolean(patch.step_mode)
      run.state.step_mode = run.step_mode
    }
    if (patch.budget_config) {
      run.budget = { ...run.budget, ...patch.budget_config }
    }
    if (patch.execution_mode === 'auto' || patch.execution_mode === 'manual') {
      this.setExecutionMode(runId, patch.execution_mode)
    }
    run.updated_at = nowIso()
    this.pushEvent(run, 'pipeline_updated', { title: run.title })
    this.pushLog(run, run.current_stage, null, 'info', `任务配置已更新：${run.title}`)
    this.hooks.onDirty?.()
    return run
  }

  restart(
    runId: string,
    autoStart = false,
    options?: { keepLinkedSessionId?: string | null; cleanCodeWorkspace?: boolean },
  ): PipelineRecord {
    const run = this.runs.get(runId)
    if (!run) {
      throw Object.assign(new Error(`流水线任务不存在: ${runId}`), { status: 404 })
    }
    this.clearTimer(run)
    // 先中断上一代次仍在飞行的 LLM 请求，避免旧输出回写到已重置的状态
    run.abort?.abort()
    run.abort = null
    run.generation += 1
    run.isExecuting = false
    run.status = 'pending'
    run.current_stage = 1
    run.current_role = null
    run.failed_role_id = null
    run.awaiting_step_id = null
    if (options && 'keepLinkedSessionId' in options) {
      run.linked_session_id = options.keepLinkedSessionId ?? null
    }
    run.error_message = null
    run.stageEntered = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 }
    run.events = []
    run.steps = []
    run.logEntries = []
    run.pendingQueue = [...INITIAL_QUEUE]
    run.state = this.buildInitialState(run.execution_mode, run.step_mode)
    run.updated_at = nowIso()

    this.hooks.onTaskResetWorkspace?.(run, Boolean(options?.cleanCodeWorkspace))
    this.pushLog(
      run,
      1,
      null,
      'info',
      '任务已重启重置：已清空历史步骤、对话记录与阶段产物（/share 共享缓存保留，项目容器就绪）。',
    )
    this.pushEvent(run, 'pipeline_restarted', { auto_start: autoStart })
    this.hooks.onDirty?.(runId)
    if (autoStart) {
      return this.control(runId, 'start')
    }
    return run
  }

  delete(runId: string): PipelineRecord {
    const run = this.runs.get(runId)
    if (!run) {
      throw Object.assign(new Error(`流水线任务不存在: ${runId}`), { status: 404 })
    }
    this.clearTimer(run)
    run.abort?.abort()
    run.abort = null
    run.generation += 1
    run.isExecuting = false
    this.runs.delete(runId)
    this.hooks.onDirty?.()
    return run
  }

  get(runId: string): PipelineRecord | undefined {
    return this.runs.get(runId)
  }

  listAll(): PipelineRecord[] {
    return Array.from(this.runs.values())
  }

  listByProject(
    projectId: string,
    limit = 50,
    offset = 0,
  ): { items: PipelineView[]; total: number } {
    const all = Array.from(this.runs.values())
      .filter((r) => r.project_id === projectId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
    const slice = all.slice(offset, offset + limit).map((r) => this.toView(r))
    return { items: slice, total: all.length }
  }

  toView(run: PipelineRecord): PipelineView {
    return {
      id: run.id,
      project_id: run.project_id,
      title: run.title,
      problem_statement: run.problem_statement,
      status: run.status,
      execution_mode: run.execution_mode,
      current_stage: run.current_stage,
      current_role: run.current_role,
      failed_role_id: run.failed_role_id,
      awaiting_step_id: run.awaiting_step_id,
      linked_session_id: run.linked_session_id,
      workspace_path: run.workspace_path,
      step_mode: run.step_mode,
      error_message: run.error_message,
      created_at: run.created_at,
      updated_at: run.updated_at,
    }
  }

  toDetail(
    run: PipelineRecord,
    globalBindings: Record<string, string | null>,
    eventsLimit = 400,
  ): PipelineDetailResponse {
    const agentModels = AGENT_ROLES.map(
      (role) => this.hooks.resolveRoleExecution(role.role_id, run.overrides, run.prompt_overrides).binding,
    )

    const stages: PipelineStageProgressView[] = ALL_STAGES.map((stage) => {
      const status = run.state.stage_status[String(stage)] ?? 'pending'
      const active =
        (run.status === 'running' || run.status === 'paused' || run.status === 'awaiting_review') &&
        run.current_stage === stage
      let detail = '等待进入'
      if (stage === 1) {
        detail = `局限 ${run.state.limitations?.limitations?.length ?? 0} · 种子 ${run.state.seed_ideas.length}`
      } else if (stage === 2) {
        detail = `Good ${run.state.good_ideas.length} · 淘汰 ${run.state.eliminated_ideas.length}`
      } else if (stage === 3) {
        detail = run.state.h_best ? `h_best: ${run.state.h_best.idea_id ?? run.state.h_best.title}` : '待选择最优想法'
      } else if (stage === 4) {
        detail = run.state.comparison
          ? `Δ=${run.state.comparison.delta?.toFixed(3) ?? '0'}`
          : '待消融比较'
      } else if (stage === 5) {
        const bestScore = run.state.peer_reviews.reduce(
          (acc, item) => Math.max(acc, item.score ?? 0),
          0,
        )
        detail = bestScore > 0 ? `最高审稿分 ${bestScore.toFixed(1)}` : '待初稿与评审'
      } else if (stage === 6) {
        detail = run.state.integrity?.passed ? '完整性审计通过' : '待终审'
      }
      return {
        stage,
        label: STAGE_LABELS[stage],
        status,
        active,
        entered: run.stageEntered[stage] ?? 0,
        active_role: active ? run.current_role : null,
        detail,
      }
    })

    const scores = run.state.peer_reviews
      .map((r) => r.score)
      .filter((v): v is number => typeof v === 'number')
    const progress: PipelineProgressView = {
      stages,
      current_stage: run.current_stage,
      limitations: run.state.limitations?.limitations?.length ?? 0,
      seed_ideas: run.state.seed_ideas.length,
      good_ideas: run.state.good_ideas.length,
      eliminated_ideas: run.state.eliminated_ideas.length,
      best_review_score: scores.length > 0 ? Math.max(...scores) : null,
      agent_calls: run.state.total_agent_calls,
      total_agent_budget: run.budget.max_total_agent_calls,
      loop_counters: { ...run.state.loops },
      h_best_id: run.state.h_best?.idea_id ?? null,
      h_best_title: run.state.h_best?.title ?? null,
      finished_reason: run.state.finished_reason,
    }

    const linkedSession =
      run.linked_session_id && this.hooks.getSessionDetail
        ? this.hooks.getSessionDetail(run.linked_session_id)
        : null

    return {
      ...this.toView(run),
      budget: { ...run.budget },
      stub_script: { ...run.stub_script },
      overrides: { ...run.overrides },
      prompt_overrides: { ...run.prompt_overrides },
      global_bindings: { ...globalBindings },
      agent_models: agentModels,
      linked_session: linkedSession,
      steps: run.steps.map((s) => ({
        ...s,
        conversation: [...s.conversation],
      })),
      logs_count: run.logEntries.length,
      state: { ...run.state },
      progress,
      events: run.events.slice(-eventsLimit),
    }
  }

  getLogs(runId: string, fromSeq = 0): { items: PipelineLogEntry[]; next_seq: number } {
    const run = this.runs.get(runId)
    if (!run) {
      throw Object.assign(new Error(`流水线会话不存在: ${runId}`), { status: 404 })
    }
    const items = run.logEntries.filter((entry) => entry.seq > fromSeq)
    const nextSeq =
      run.logEntries.length > 0 ? run.logEntries[run.logEntries.length - 1].seq : fromSeq
    return { items, next_seq: nextSeq }
  }

  private pushEvent(
    run: PipelineRecord,
    eventType: string,
    payload: Record<string, unknown>,
  ): void {
    run.events.push({
      id: newId('ev'),
      event_type: eventType,
      payload,
      created_at: nowIso(),
    })
    run.updated_at = nowIso()
  }

  pushLog(
    run: PipelineRecord,
    stage: number,
    roleId: string | null,
    level: PipelineLogEntry['level'],
    message: string,
  ): PipelineLogEntry {
    const prevSeq = run.logEntries.length > 0 ? run.logEntries[run.logEntries.length - 1].seq : 0
    const entry: PipelineLogEntry = {
      seq: prevSeq + 1,
      timestamp: nowIso(),
      stage,
      role_id: roleId,
      level,
      message,
    }
    run.logEntries.push(entry)
    if (run.logEntries.length > 2500) {
      run.logEntries.splice(0, run.logEntries.length - 2500)
    }
    this.hooks.onLogAppended?.(run.id, entry)
    run.logListeners.forEach((fn) => fn())
    return entry
  }

  recordModelSwitch(
    run: PipelineRecord,
    affectedRoles: string[],
    switchedBy = 'local-operator',
  ): void {
    this.pushEvent(run, 'model_switched', {
      affected_roles: affectedRoles,
      switched_by: switchedBy,
    })
    this.pushLog(
      run,
      run.current_stage,
      run.current_role,
      'info',
      `热切换配置完成（影响角色: ${affectedRoles.join(', ')}）`,
    )
    this.hooks.onDirty?.()
  }

  private clearTimer(run: PipelineRecord): void {
    if (run.timer) {
      clearTimeout(run.timer)
      run.timer = null
    }
  }

  private pauseOnFailure(
    run: PipelineRecord,
    stage: number,
    roleId: string,
    message: string,
  ): void {
    this.clearTimer(run)
    // Put failed role back at front of queue so "retry" re-runs it cleanly
    if (run.pendingQueue[0] !== roleId) {
      run.pendingQueue.unshift(roleId)
    }
    run.status = 'paused'
    run.state.status = 'paused'
    run.current_role = roleId
    run.state.current_role = roleId
    run.failed_role_id = roleId
    run.state.failed_role_id = roleId
    run.error_message = message
    run.state.error_message = message
    run.updated_at = nowIso()

    this.pushLog(run, stage, roleId, 'error', `[实机异常已暂停] ${message}`)
    this.pushEvent(run, 'step_failed', {
      stage,
      role_id: roleId,
      error: message,
    })
    this.hooks.onDirty?.()
  }

  private applyLiveOutputToState(
    run: PipelineRecord,
    roleId: string,
    parsed: Record<string, unknown> | null,
    execResults: ContainerActionExecResult[],
  ): { verdict: string; branchQueueInsert?: string[] } {
    const loops = run.state.loops
    const rawVerdict =
      typeof parsed?.verdict === 'string' && parsed.verdict.trim() ? parsed.verdict.trim() : ''
    let branchQueueInsert: string[] | undefined

    switch (roleId) {
      case 'limitation_extractor': {
        loops.limitation = (loops.limitation ?? 0) + 1
        const items = Array.isArray(parsed?.limitations) ? parsed.limitations : []
        run.state.limitations = {
          verified: false,
          limitations: items,
        }
        break
      }
      case 'limitation_verifier': {
        const verdict = rawVerdict || (parsed?.verified === false ? 'NeedsRevision' : 'Verified')
        if (
          verdict === 'NeedsRevision' &&
          (loops.limitation ?? 1) < run.budget.max_limitation_rounds
        ) {
          branchQueueInsert = ['limitation_extractor', 'limitation_verifier']
        } else if (run.state.limitations) {
          run.state.limitations.verified = true
        }
        return { verdict, branchQueueInsert }
      }
      case 'idea_generator': {
        const ideas = Array.isArray(parsed?.ideas) ? parsed.ideas : []
        if (ideas.length > 0) run.state.seed_ideas = ideas
        break
      }
      case 'novelty_checker': {
        if (Array.isArray(parsed?.ideas) && parsed.ideas.length > 0) {
          run.state.seed_ideas = parsed.ideas
        }
        return { verdict: rawVerdict || 'Passed' }
      }
      case 'baseline_coder':
      case 'subset_coder':
      case 'subset_engineer':
      case 'fullset_coder':
      case 'fullset_engineer':
      case 'ablation_coder': {
        const val = Number(parsed?.primary_metric_value)
        if (Number.isFinite(val)) {
          run.state.best_artifact = {
            artifact_id: `art_${roleId}`,
            primary_metric_value: val,
            scope: roleId.replace('_coder', '').replace('_engineer', ''),
          }
          if (roleId === 'baseline_coder') {
            run.state.comparison = {
              ...(run.state.comparison ?? {}),
              baseline_metric_value: val,
            }
          }
        }
        const allOk = execResults.every((r) => r.ok)
        return { verdict: rawVerdict || (allOk ? 'Completed' : 'Failed') }
      }
      case 'subset_critic': {
        const verdict = rawVerdict || 'Good'
        const engRounds = loops.subset_eng ?? 0
        if (verdict === 'Engineer' && engRounds < run.budget.n_eng) {
          loops.subset_eng = engRounds + 1
          branchQueueInsert = ['subset_engineer', 'subset_critic']
        } else if (verdict === 'Bad' && run.state.seed_ideas.length > 0) {
          const dropped = run.state.seed_ideas[0]
          run.state.eliminated_ideas = [...run.state.eliminated_ideas, dropped]
        }
        return { verdict, branchQueueInsert }
      }
      case 'fullset_critic': {
        const verdict = rawVerdict || 'Good'
        const engRounds = loops.fullset_eng ?? 0
        if (verdict === 'Engineer' && engRounds < run.budget.n_eng) {
          loops.fullset_eng = engRounds + 1
          branchQueueInsert = ['fullset_engineer', 'fullset_critic']
        } else {
          run.state.tested_ideas = [...run.state.seed_ideas]
          if (verdict === 'Good' && run.state.seed_ideas.length > 0) {
            run.state.good_ideas = [run.state.seed_ideas[0]]
            if (run.state.seed_ideas.length > 1) {
              run.state.eliminated_ideas = run.state.seed_ideas.slice(1)
            }
          }
        }
        return { verdict, branchQueueInsert }
      }
      case 'spec_auditor': {
        return { verdict: rawVerdict || (parsed?.passed === false ? 'Failed' : 'Passed') }
      }
      case 'idea_evolver': {
        loops.evolve = (loops.evolve ?? 0) + 1
        const evolved = Array.isArray(parsed?.ideas) ? parsed.ideas : []
        if (evolved.length > 0) {
          run.state.good_ideas = [...run.state.good_ideas, ...evolved]
        }
        break
      }
      case 'idea_selector': {
        const selected =
          parsed?.selected && typeof parsed.selected === 'object'
            ? (parsed.selected as { idea_id?: string; title?: string; novelty_score?: number })
            : ((run.state.good_ideas[0] ?? run.state.seed_ideas[0]) as
                | { idea_id?: string; title?: string; novelty_score?: number }
                | undefined)
        if (selected) {
          run.state.h_best = selected
        }
        return { verdict: rawVerdict || 'Good' }
      }
      case 'ablation_planner': {
        loops.ablation = (loops.ablation ?? 0) + 1
        break
      }
      case 'ablation_critic': {
        const verdict = rawVerdict || 'Good'
        if (verdict === 'Refine' && !(loops.ablation_refined ?? 0)) {
          loops.ablation_refined = 1
          branchQueueInsert = ['fullset_engineer']
        }
        return { verdict, branchQueueInsert }
      }
      case 'result_comparator': {
        const base =
          Number.isFinite(Number(parsed?.baseline_metric_value))
            ? Number(parsed?.baseline_metric_value)
            : (run.state.comparison?.baseline_metric_value ?? 0)
        const cand =
          Number.isFinite(Number(parsed?.candidate_metric_value))
            ? Number(parsed?.candidate_metric_value)
            : (run.state.best_artifact?.primary_metric_value ?? 0)
        const delta = Number((cand - base).toFixed(4))
        const strictlyBetter =
          typeof parsed?.strictly_better === 'boolean' ? parsed.strictly_better : cand > base
        run.state.comparison = {
          strictly_better: strictlyBetter,
          baseline_metric_value: base,
          candidate_metric_value: cand,
          delta,
        }
        return { verdict: rawVerdict || (strictlyBetter ? 'StrictlyBetter' : 'NotBetter') }
      }
      case 'peer_reviewer': {
        const round = (loops.peer_review ?? 0) + 1
        loops.peer_review = round
        const score = Number.isFinite(Number(parsed?.score)) ? Number(parsed?.score) : 8.0
        const needRebuttal =
          (rawVerdict === 'Rebuttal' || score < run.budget.review_accept_threshold) &&
          round < run.budget.n_peer
        const decision =
          typeof parsed?.decision === 'string'
            ? parsed.decision
            : needRebuttal
              ? 'WeakAccept'
              : 'Accept'
        const weaknesses = Array.isArray(parsed?.weaknesses)
          ? parsed.weaknesses.map(String)
          : []
        run.state.peer_reviews.push({ score, decision, weaknesses })
        if (needRebuttal) {
          branchQueueInsert = [
            'rebuttal_planner',
            'rebuttal_coder',
            'paper_enhancer',
            'peer_reviewer',
          ]
        }
        return { verdict: rawVerdict || (needRebuttal ? 'Rebuttal' : 'Accept'), branchQueueInsert }
      }
      case 'meta_reviewer': {
        loops.meta_review = (loops.meta_review ?? 0) + 1
        const decision = typeof parsed?.decision === 'string' ? parsed.decision : rawVerdict || 'Accept'
        const score = Number.isFinite(Number(parsed?.score)) ? Number(parsed?.score) : 8.5
        const rationale = typeof parsed?.rationale === 'string' ? parsed.rationale : ''
        run.state.meta_reviews.push({ decision, score, rationale })
        return { verdict: rawVerdict || decision }
      }
      case 'ref_verifier': {
        return { verdict: rawVerdict || (parsed?.passed === false ? 'Failed' : 'Passed') }
      }
      case 'method_code_auditor': {
        const report = this.buildLiveCoeReport(run, parsed)
        run.state.integrity = { passed: report.integrity_passed, issues: report.issues }
        run.state.coe_audit = report
        return { verdict: rawVerdict || (report.integrity_passed ? 'Passed' : 'Failed') }
      }
      default:
        break
    }

    return { verdict: rawVerdict, branchQueueInsert }
  }

  private buildLiveCoeReport(
    run: PipelineRecord,
    parsed: Record<string, unknown> | null,
  ): CoeAuditReport {
    const draftStep = [...run.steps]
      .reverse()
      .find((s) => ['paper_enhancer', 'rebuttal_coder', 'initial_drafter'].includes(s.role_id))
    const refStep = [...run.steps].reverse().find((s) => s.role_id === 'ref_verifier')
    const draftOut = (draftStep?.output ?? {}) as Record<string, unknown>

    const sectionsRaw =
      draftOut.sections && typeof draftOut.sections === 'object'
        ? (draftOut.sections as Record<string, unknown>)
        : {}
    const draftSections: Record<string, string> = {}
    for (const [k, v] of Object.entries(sectionsRaw)) {
      draftSections[k] = typeof v === 'string' ? v : JSON.stringify(v)
    }
    if (Object.keys(draftSections).length === 0 && typeof draftOut.llm_response === 'string') {
      draftSections.draft = draftOut.llm_response
    }

    const draftTitle =
      (typeof parsed?.draft_title === 'string' && parsed.draft_title) ||
      (typeof draftOut.draft_title === 'string' && draftOut.draft_title) ||
      run.state.h_best?.title ||
      run.title

    const wordCount = Object.values(draftSections).reduce((acc, text) => acc + text.length, 0)

    const rawAblation =
      parsed?.ablation_metrics && typeof parsed.ablation_metrics === 'object'
        ? (parsed.ablation_metrics as Record<string, unknown>)
        : {}
    const ablationMetrics: Record<string, number> = {}
    for (const [k, v] of Object.entries(rawAblation)) {
      if (Number.isFinite(Number(v))) ablationMetrics[k] = Number(v)
    }
    if (Object.keys(ablationMetrics).length === 0 && run.state.comparison) {
      if (run.state.comparison.baseline_metric_value !== undefined) {
        ablationMetrics.baseline = run.state.comparison.baseline_metric_value
      }
      if (run.state.comparison.candidate_metric_value !== undefined) {
        ablationMetrics.candidate = run.state.comparison.candidate_metric_value
      }
    }

    const rawRefs = Array.isArray(refStep?.output?.citation_checks)
      ? refStep.output.citation_checks
      : Array.isArray(parsed?.citation_checks)
        ? parsed.citation_checks
        : []
    const citationChecks: CoeCitationCheck[] = rawRefs
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
      .map((r, i) => ({
        ref_id: String(r.ref_id ?? `ref_${i + 1}`),
        title: String(r.title ?? ''),
        venue: String(r.venue ?? ''),
        verified: r.verified !== false,
        note: String(r.note ?? ''),
      }))

    const rawAlignments = Array.isArray(parsed?.method_code_alignments)
      ? parsed.method_code_alignments
      : []
    const alignments: CoeMethodCodeAlignment[] = rawAlignments
      .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === 'object'))
      .map((a, i) => ({
        component: String(a.component ?? `Component ${i + 1}`),
        paper_claim: String(a.paper_claim ?? ''),
        code_symbol: String(a.code_symbol ?? ''),
        aligned: a.aligned !== false,
        note: String(a.note ?? ''),
      }))

    const issues = Array.isArray(parsed?.issues) ? parsed.issues.map(String) : []
    const integrityPassed =
      typeof parsed?.integrity_passed === 'boolean' ? parsed.integrity_passed : issues.length === 0

    return {
      generated_at: nowIso(),
      draft_title: draftTitle,
      draft_word_count: wordCount,
      draft_sections: draftSections,
      ablation_metrics: ablationMetrics,
      citation_checks: citationChecks,
      method_code_alignments: alignments,
      integrity_passed: integrityPassed,
      issues,
    }
  }

  /**
   * R2 B 波适配层（§3.9）：本步交给 `runAgentStep` 跑工具循环，再把结果投影回老的 step 落库结构
   * （`output` / `container_exec_results` / `output_summary`），`applyLiveOutputToState` 语义不变。
   */
  private async runLiveStep(
    run: PipelineRecord,
    roleId: string,
    stage: number,
  ): Promise<{
    binding: AgentRoleBindingView
    verdict: string
    summaryText: string
    reply: string
    output: Record<string, unknown>
    outputSummary: Record<string, unknown>
    branchQueueInsert?: string[]
    durationMs: number
    toolCalls: ToolCallRecord[]
    usage: LlmUsage
    turns: number
  }> {
    const start = Date.now()
    const { binding, llmConfig, fallbacks } = this.hooks.resolveRoleExecution(
      roleId,
      run.overrides,
      run.prompt_overrides,
    )

    if (!llmConfig || !llmConfig.base_url.trim() || !llmConfig.model.trim()) {
      throw new Error(
        '角色「' + binding.display_name + ' (' + roleId + ')」未绑定有效的 LLM 端点，请检查配置中心 Base URL 与 Model ID。',
      )
    }

    this.pushLog(
      run,
      stage,
      roleId,
      'info',
      '[真实模型·Agent 循环] ' +
        llmConfig.model +
        ' (' +
        llmConfig.base_url +
        ') · temp=' +
        binding.temperature +
        ' · max_tokens=' +
        binding.max_tokens +
        ' · group=' +
        binding.group,
    )

    let tokenBuf = ''
    const flushTokenBuf = (force = false) => {
      if (!tokenBuf) return
      if (force || tokenBuf.includes('\n') || tokenBuf.length >= 120) {
        this.pushLog(run, stage, roleId, 'stream', tokenBuf.trimEnd())
        tokenBuf = ''
      }
    }

    const prevStepsSummary = run.steps
      .slice(-4)
      .map((s) => {
        const execTail = Array.isArray(s.output?.container_exec_results)
          ? ' | 容器执行: ' + JSON.stringify(s.output.container_exec_results).slice(0, 600)
          : ''
        return '- [' + s.role_display_name + '] ' + JSON.stringify(s.output_summary) + execTail
      })
      .join('\n')

    // Ensure 1:1 project container is bound and running before executing any agent step
    if (this.hooks.ensureProjectContainerReady) {
      const readySessionId = await this.hooks.ensureProjectContainerReady(run.project_id)
      if (readySessionId && run.linked_session_id !== readySessionId) {
        run.linked_session_id = readySessionId
      }
    }

    const taskSummary = this.hooks.getTaskSummary?.(run.project_id) ?? ''
    const taskSharedFiles = this.hooks.getTaskSharedFiles?.(run) ?? []
    const workspaceFiles =
      run.linked_session_id && this.hooks.getWorkspaceFiles
        ? this.hooks.getWorkspaceFiles(run.linked_session_id)
        : []

    const isCodingRole = CODING_ROLES.has(roleId)
    const role = buildRoleManifest(roleId, binding)
    const budget = budgetForRole(role)

    // §3.9：instruction 只拼「任务」，不再拼全部历史；历史/工作区信息走 context 分节
    const instruction = [
      '研究课题：' + run.title,
      '问题描述：' + (run.problem_statement || '自动科研与实验验证'),
      '当前阶段：Stage ' + stage + ' (' + STAGE_LABELS[stage] + ')',
      '当前角色：' + binding.display_name + ' (' + roleId + ')',
      '',
      '执行约束：所有文件与命令操作都限定在项目容器的 /workspace 目录下；' +
        '文件工具的路径就是容器内相对 /workspace 的路径（例如 workspace/train.py），' +
        'exec_command 的默认 cwd 也是 /workspace。',
      isCodingRole
        ? '你处于编程与实验阶段：先用工具读代码、跑命令确认现状，再用 apply_patch 定点修改并重跑验证；不要整文件重写。'
        : '如需运行调研脚本或分析工具命令（curl、python、bibtex、pdflatex 等），用 exec_command 在容器内执行。',
      '完成本步后必须给出符合角色 schema 的结构化结果（' +
        (ROLE_OUTPUT_TYPE[roleId] ?? 'AgentOutput') +
        '），用 submit_result 提交最稳妥。',
    ].join('\n')

    const contextSections: Array<{ title: string; body: string }> = []
    if (taskSummary) {
      contextSections.push({ title: '项目任务目录摘要 (/workspace/research 等)', body: taskSummary })
    }
    contextSections.push({
      title: '任务内共享工作目录文件（/workspace 下所有 Agent 共享）',
      body: taskSharedFiles.slice(0, 40).join(', ') || '（空）',
    })
    contextSections.push({
      title: run.linked_session_id
        ? '1:1 隔离实验容器已绑定（容器内工作区 /workspace，跨任务共享 HuggingFace/数据集缓存 /share rw）'
        : '未检测到运行的项目实验容器',
      body: workspaceFiles.slice(0, 40).join(', ') || '（空）',
    })
    contextSections.push({
      title: '最近上游产出与实测结果',
      body: prevStepsSummary || '（初始步骤）',
    })

    // 取消接线（D07）：本步骤 LLM 请求与工具执行共用同一 AbortSignal
    const controller = new AbortController()
    run.abort?.abort()
    run.abort = controller

    const workspace = this.agentWorkspaceFor(run)
    const baseExec =
      run.linked_session_id && this.hooks.getAgentExec
        ? this.hooks.getAgentExec(run.linked_session_id)
        : null
    const stepTaskIds: string[] = []
    const exec: AgentExecCapability | undefined = baseExec
      ? {
          run: async (request) => {
            const snapshot = await baseExec.run(request)
            const running = snapshot.status === 'running' || snapshot.status === 'pending'
            if (running && snapshot.task_id && !stepTaskIds.includes(snapshot.task_id)) {
              stepTaskIds.push(snapshot.task_id)
              this.pushLog(
                run,
                stage,
                roleId,
                'tool',
                '[exec 后台] $ ' + request.cmd + ' → task=' + snapshot.task_id + '（超过 yield 仍在运行）',
              )
            }
            return snapshot
          },
          readOutput: (request) => baseExec.readOutput(request),
          stop: (request) => baseExec.stop(request),
        }
      : undefined

    let cleanupDone = false
    const cleanup = async (payload: Record<string, unknown> | null): Promise<void> => {
      if (cleanupDone) return
      cleanupDone = true
      await this.cleanupStepBackgroundTasks(run, stage, roleId, role.group, [...stepTaskIds], payload)
    }

    const agentInput: AgentStepInput = {
      run: {
        run_id: run.id,
        project_id: run.project_id,
        session_id: run.linked_session_id,
        stage,
      },
      role,
      instruction,
      context: { digest: '', sections: contextSections },
      budget,
      signal: controller.signal,
      policy: this.toolPolicy,
      cfg: { ...llmConfig, fallbacks },
      workspace,
      ...(exec ? { exec } : {}),
      temperature: binding.temperature,
      maxTokens: binding.max_tokens,
      onToken: (piece) => {
        tokenBuf += piece
        flushTokenBuf(false)
      },
      ...(this.hooks.agentLlmCall ? { llmCall: this.hooks.agentLlmCall } : {}),
      onEvent: (event) => this.pushAgentEvent(run, stage, roleId, event),
      // §3.6 第 4 点：收尾时清理本步创建的后台任务（coding 组允许 keep_running_tasks）
      onFinish: (payload) => cleanup(payload),
    }

    let agentResult: AgentStepResult
    try {
      agentResult = await runAgentStep(agentInput)
    } finally {
      flushTokenBuf(true)
      // 异常 / 中止路径的兜底清理（onFinish 已清理时由 cleanupDone 短路）
      await cleanup(null)
    }

    if (agentResult.error) {
      if (agentResult.error.kind === 'aborted' || controller.signal.aborted) {
        throw abortErrorOf(controller.signal)
      }
      throw new Error('[Agent 循环 ' + agentResult.error.kind + '] ' + agentResult.error.message)
    }

    const parsedJson: Record<string, unknown> | null = agentResult.finalPayload
    const execResults = this.projectExecResults(agentResult.toolCalls)

    const { verdict, branchQueueInsert } = this.applyLiveOutputToState(
      run,
      roleId,
      parsedJson,
      execResults,
    )

    const replyText = (agentResult.last_text ?? '').trim()
    const reply =
      replyText || (parsedJson ? JSON.stringify(parsedJson, null, 2) : '')
    if (!reply) {
      throw new Error('LLM (' + llmConfig.model + ') 本步没有产出任何文本或结构化结果，无法继续推进。')
    }

    const summaryText =
      typeof parsedJson?.summary === 'string' && parsedJson.summary.trim()
        ? parsedJson.summary.trim()
        : reply.replace(/\s+/g, ' ').slice(0, 160)

    const output: Record<string, unknown> = {
      ...(parsedJson ?? {}),
      llm_response: reply,
      ...(execResults.length > 0 ? { container_exec_results: execResults } : {}),
    }

    if (roleId === 'method_code_auditor' && run.state.coe_audit) {
      output.coe_audit = run.state.coe_audit
    }

    return {
      binding,
      verdict,
      summaryText,
      reply,
      output,
      outputSummary: {
        text: summaryText,
        ...(verdict ? { verdict } : {}),
        ...(execResults.length > 0 ? { exec_count: execResults.length } : {}),
        ...(agentResult.toolCalls.length > 0 ? { tool_calls: agentResult.toolCalls.length } : {}),
        ...(agentResult.turns > 0 ? { turns: agentResult.turns } : {}),
      },
      branchQueueInsert,
      durationMs: Math.max(10, Date.now() - start),
      toolCalls: agentResult.toolCalls,
      usage: agentResult.usage,
      turns: agentResult.turns,
    }
  }

  /** agent 文件工具的工作区（hooks 提供；缺省退回 run.workspace_path） */
  private agentWorkspaceFor(run: PipelineRecord): AgentWorkspaceLike {
    if (this.hooks.getAgentWorkspace) return this.hooks.getAgentWorkspace(run)
    if (run.workspace_path) return new DiskFileWorkspace(run.workspace_path, {})
    throw new Error('未配置 Agent 工作区：缺少 getAgentWorkspace hook 且 run.workspace_path 为空')
  }

  /**
   * §3.9 向后兼容：`container_exec_results` 由 `tool_calls` 里的 `exec_command` 结果投影。
   * 旧前端沿用这份结构渲染容器执行记录。
   */
  private projectExecResults(toolCalls: ToolCallRecord[]): ContainerActionExecResult[] {
    const results: ContainerActionExecResult[] = []
    for (const record of toolCalls) {
      if (record.name !== 'exec_command') continue
      const data = (record.data ?? {}) as Record<string, unknown>
      const cmd = typeof record.arguments?.cmd === 'string' ? record.arguments.cmd : ''
      const exitCode = typeof record.exit_code === 'number' ? record.exit_code : null
      const status =
        typeof data.status === 'string' ? data.status : record.ok ? 'succeeded' : 'failed'
      const tailRaw =
        typeof data.tail === 'string' && data.tail.trim() ? data.tail : (record.error ?? '')
      results.push({
        type: 'exec',
        ok: record.ok,
        cmd,
        ...(typeof data.task_id === 'string' && data.task_id ? { task_id: data.task_id } : {}),
        exit_code: exitCode,
        status,
        ...(tailRaw ? { tail: String(tailRaw).slice(-1200) } : {}),
        ...(record.ok
          ? {}
          : { error: record.error ?? 'exit=' + (exitCode ?? 'n/a') + ' status=' + status }),
      })
    }
    return results
  }

  /** §3.10：`AgentEvent` → `pushEvent` / `pushLog`（只新增事件类型，不改既有类型） */
  private pushAgentEvent(
    run: PipelineRecord,
    stage: number,
    roleId: string,
    event: AgentEvent,
  ): void {
    switch (event.type) {
      case 'agent_turn_started':
        this.pushEvent(run, 'agent_turn_started', {
          stage,
          role_id: roleId,
          turn: event.turn,
          history_bytes: event.history_bytes,
        })
        break
      case 'tool_call_started':
        this.pushEvent(run, 'tool_call_started', {
          stage,
          role_id: roleId,
          call_id: event.call_id,
          name: event.name,
          args_preview: event.args_preview,
          ...(event.task_id ? { task_id: event.task_id } : {}),
        })
        this.pushLog(run, stage, roleId, 'tool', '[tool] ' + event.name + ' ' + event.args_preview)
        break
      case 'tool_call_finished':
        this.pushEvent(run, 'tool_call_finished', {
          stage,
          role_id: roleId,
          call_id: event.call_id,
          name: event.name,
          ok: event.ok,
          exit_code: event.exit_code,
          duration_ms: event.duration_ms,
          truncated: event.truncated,
          ...(event.spill_path ? { spill_path: event.spill_path } : {}),
        })
        this.pushLog(
          run,
          stage,
          roleId,
          'tool',
          '[tool] ' +
            event.name +
            (event.ok ? ' ok' : ' failed') +
            (event.exit_code !== null ? ' exit=' + event.exit_code : '') +
            ' (' +
            event.duration_ms +
            'ms)' +
            (event.truncated ? ' · 已截断' : '') +
            (event.spill_path ? ' · spill=' + event.spill_path : ''),
        )
        break
      case 'agent_turn_compacted':
        this.pushEvent(run, 'agent_turn_compacted', {
          stage,
          role_id: roleId,
          dropped_messages: event.dropped_messages,
          summary_chars: event.summary_chars,
        })
        this.pushLog(
          run,
          stage,
          roleId,
          'warn',
          '[上下文压缩] 丢弃 ' + event.dropped_messages + ' 条早期消息（摘要 ' + event.summary_chars + ' 字符）',
        )
        break
      case 'agent_budget_warning':
        this.pushEvent(run, 'agent_budget_warning', {
          stage,
          role_id: roleId,
          kind: event.kind,
          remaining: event.remaining,
        })
        this.pushLog(
          run,
          stage,
          roleId,
          'warn',
          '[预算告警] ' + event.kind + ' 剩余 ' + event.remaining,
        )
        break
      case 'agent_step_finished':
        this.pushEvent(run, 'agent_step_finished', {
          stage,
          role_id: roleId,
          finish_reason: event.finish_reason,
          turns: event.turns,
          tool_calls: event.tool_calls,
        })
        break
      case 'policy_pending':
        this.pushEvent(run, 'policy_pending', {
          stage,
          role_id: roleId,
          call_id: event.call_id,
          name: event.name,
          justification: event.justification,
        })
        break
      case 'policy_forbidden':
        this.pushEvent(run, 'policy_forbidden', {
          stage,
          role_id: roleId,
          call_id: event.call_id,
          name: event.name,
          justification: event.justification,
        })
        this.pushLog(
          run,
          stage,
          roleId,
          'warn',
          '[策略禁止] ' + event.name + '：' + event.justification,
        )
        break
      case 'plan_updated':
        this.pushEvent(run, 'plan_updated', {
          stage,
          role_id: roleId,
          ...(event.explanation ? { explanation: event.explanation } : {}),
          plan: event.plan,
        })
        break
      default:
        break
    }
  }

  /**
   * §3.6 第 4 点：步骤结束时的后台任务清理。
   * - `coding` 组：`submit_result` 里用 `keep_running_tasks` 声明的 task 保留（训练场景）；
   * - 其余组与所有未声明的 task：`killTask` 并记日志（僵尸任务会持续占用显存）。
   */
  private async cleanupStepBackgroundTasks(
    run: PipelineRecord,
    stage: number,
    roleId: string,
    group: RoleManifest['group'],
    taskIds: string[],
    payload: Record<string, unknown> | null,
  ): Promise<void> {
    if (taskIds.length === 0) return
    const keepList =
      group === 'coding' && Array.isArray(payload?.keep_running_tasks)
        ? (payload?.keep_running_tasks as unknown[]).map((item) => String(item))
        : []
    const keep = new Set(keepList)
    const kept = taskIds.filter((id) => keep.has(id))
    const toKill = taskIds.filter((id) => !keep.has(id))
    if (kept.length > 0) {
      this.pushLog(run, stage, roleId, 'info', '[后台任务保留] keep_running_tasks: ' + kept.join(', '))
    }
    if (toKill.length === 0) return
    const killer = this.hooks.killBackgroundTask
    if (!killer) {
      this.pushLog(
        run,
        stage,
        roleId,
        'warn',
        '[后台任务] 缺少 killBackgroundTask hook，未终止: ' + toKill.join(', '),
      )
      return
    }
    await Promise.all(
      toKill.map(async (taskId) => {
        try {
          const res = await killer(taskId)
          this.pushLog(
            run,
            stage,
            roleId,
            res.terminated ? 'tool' : 'info',
            res.terminated
              ? '[后台任务已终止] task=' + taskId + ' status=' + res.status + ' exit=' + (res.exit_code ?? 'n/a')
              : '[后台任务] task=' + taskId + ' 已处于终态 status=' + res.status,
          )
        } catch (err) {
          this.pushLog(
            run,
            stage,
            roleId,
            'warn',
            '[后台任务终止失败] task=' + taskId + ': ' + ((err as Error)?.message ?? String(err)),
          )
        }
      }),
    )
  }

  private async runOneStep(run: PipelineRecord): Promise<boolean> {
    if (run.isExecuting) return false
    if (TERMINAL_STATUSES.has(run.status)) return false
    if (run.pendingQueue.length === 0) {
      this.finish(run, 'completed', '六阶段流水线全部完成（CoE 完整性审计通过）')
      return false
    }

    run.isExecuting = true
    const runGeneration = run.generation
    let currentStage = run.current_stage
    let currentRole = ''
    try {
      const roleId = run.pendingQueue.shift()!
      currentRole = roleId
      const roleMeta = ROLE_MAP.get(roleId)
      const stage = roleMeta?.stage ?? run.current_stage
      currentStage = stage
      const prevStage = run.steps.length === 0 ? 0 : run.steps[run.steps.length - 1].stage

      if (stage !== prevStage) {
        if (prevStage > 0 && run.state.stage_status[String(prevStage)] === 'running') {
          run.state.stage_status[String(prevStage)] = 'completed'
        }
        run.current_stage = stage
        run.state.current_stage = stage
        run.state.stage_status[String(stage)] = 'running'
        run.stageEntered[stage] = (run.stageEntered[stage] ?? 0) + 1
        this.pushEvent(run, 'stage_entered', { stage })
        this.pushLog(run, stage, null, 'info', `进入 ${STAGE_LABELS[stage]}`)
      }

      run.current_role = roleId
      run.state.current_role = roleId
      run.failed_role_id = null
      run.state.failed_role_id = null
      run.error_message = null
      run.state.error_message = null

      this.pushLog(
        run,
        stage,
        roleId,
        'info',
        `启动子 Agent：${roleMeta?.display_name ?? roleId} (${roleId})`,
      )

      const stepRes = await this.runLiveStep(run, roleId, stage)

      // Abort silently if task was restarted or deleted while LLM call was in flight
      if (run.generation !== runGeneration || !this.runs.has(run.id)) {
        return false
      }

      if (stepRes.branchQueueInsert && stepRes.branchQueueInsert.length > 0) {
        run.pendingQueue = [...stepRes.branchQueueInsert, ...run.pendingQueue]
      }

      const stepId = newId('step')
      const now = nowIso()
      const outputType = ROLE_OUTPUT_TYPE[roleId] ?? 'AgentOutput'
      const stepArtifact: PipelineStepArtifact = {
        step_id: stepId,
        step_index: run.steps.length,
        stage,
        role_id: roleId,
        role_display_name: roleMeta?.display_name ?? roleId,
        llm_profile_name: stepRes.binding.llm_profile_name ?? '',
        model: stepRes.binding.model,
        model_source: stepRes.binding.source,
        execution_kind: 'live',
        verdict: stepRes.verdict,
        output_type: outputType,
        output_summary: stepRes.outputSummary,
        output: stepRes.output,
        duration_ms: Number(stepRes.durationMs.toFixed(1)),
        created_at: now,
        updated_at: now,
        conversation: [
          {
            id: newId('msg'),
            role: 'assistant',
            content: stepRes.reply,
            created_at: now,
            model: stepRes.binding.model,
            execution_kind: 'live',
          },
        ],
        // R2 B 波：只增字段（工具调用记录 / usage / 轮数），旧字段语义不变
        ...(stepRes.toolCalls.length > 0 ? { tool_calls: stepRes.toolCalls } : {}),
        usage: stepRes.usage,
        turns: stepRes.turns,
      }

      run.steps.push(stepArtifact)
      run.state.total_agent_calls += 1
      run.updated_at = nowIso()

      this.hooks.onTaskStepSaved?.(run, stepArtifact)
      if (roleId === 'method_code_auditor' && run.state.coe_audit) {
        this.hooks.onTaskCoeSaved?.(run, run.state.coe_audit)
      }

      this.pushLog(
        run,
        stage,
        roleId,
        stepRes.verdict ? 'verdict' : 'info',
        `${stepArtifact.role_display_name} 完成${stepRes.verdict ? ` [判决: ${stepRes.verdict}]` : ''} · ${stepRes.summaryText}`,
      )

      this.pushEvent(run, 'agent_completed', {
        step_id: stepId,
        stage,
        role_id: roleId,
        role_display_name: stepArtifact.role_display_name,
        llm_profile_name: stepArtifact.llm_profile_name,
        model: stepArtifact.model,
        model_source: stepArtifact.model_source,
        execution_kind: 'live',
        verdict: stepArtifact.verdict,
        duration_ms: stepArtifact.duration_ms,
        output_type: outputType,
        output_summary: stepRes.outputSummary,
        output: stepRes.output,
      })

      if (run.pendingQueue.length === 0) {
        run.state.stage_status[String(stage)] = 'completed'
        this.finish(run, 'completed', '六阶段流水线全部完成（CoE 完整性审计通过）')
        this.hooks.onDirty?.()
        return false
      }

      if (run.state.total_agent_calls >= run.budget.max_total_agent_calls) {
        this.finish(run, 'failed', '已达到 max_total_agent_calls 调用上限')
        this.hooks.onDirty?.()
        return false
      }

      if (run.execution_mode === 'manual') {
        run.status = 'awaiting_review'
        run.state.status = 'awaiting_review'
        run.awaiting_step_id = stepId
        this.pushEvent(run, 'awaiting_review', {
          step_id: stepId,
          stage,
          role_id: roleId,
        })
        this.pushLog(
          run,
          stage,
          roleId,
          'info',
          `[手动模式] 等待审阅「${stepArtifact.role_display_name}」产出，可继续对话精修或点击放行下一 Agent`,
        )
        this.hooks.onDirty?.()
        return false
      }

      if (run.step_mode) {
        run.status = 'paused'
        run.state.status = 'paused'
        this.pushEvent(run, 'pipeline_paused', {
          stage: run.current_stage,
          current_role: run.current_role,
        })
        this.hooks.onDirty?.()
        return false
      }

      this.hooks.onDirty?.()
      return true
    } catch (err) {
      if (run.generation !== runGeneration || !this.runs.has(run.id)) {
        return false
      }
      // 取消 / 重启用不走 pauseOnFailure：此时状态已是 cancelled / restarting（D07）
      if (isAbortError(err)) {
        this.pushLog(
          run,
          currentStage,
          currentRole || null,
          'warn',
          `[已取消] ${(err as Error).message || 'LLM 请求被中断，不再重试'}`,
        )
        return false
      }
      const msg = (err as Error).message || '步骤执行异常'
      if (currentRole) {
        if (isStructuredOutputError(err)) {
          // 结构化输出 fail-closed（D30）：日志必须带具体校验路径
          const detail =
            err.issues.length > 0
              ? err.issues.map((i) => `${i.path}: ${i.message}`).join('; ')
              : msg
          this.pushLog(
            run,
            currentStage,
            currentRole,
            'error',
            `[结构化输出失败] reason=${err.reason} · ${detail}${
              err.attempts.length > 0 ? ` · 已尝试: ${err.attempts.join(' | ')}` : ''
            }`,
          )
          if (err.reason === 'truncated') {
            this.pushLog(
              run,
              currentStage,
              currentRole,
              'error',
              '[修复指引] 该角色 max_tokens 不足导致输出被截断，请调高 max_tokens 后重试该步骤',
            )
          }
        }
        this.pauseOnFailure(run, currentStage, currentRole, msg)
      }
      return false
    } finally {
      run.isExecuting = false
      run.abort = null
    }
  }

  private finish(run: PipelineRecord, status: PipelineStatus, reason: string): void {
    this.clearTimer(run)
    run.status = status
    run.state.status = status
    run.awaiting_step_id = null
    run.current_role = null
    run.state.current_role = null
    run.failed_role_id = null
    run.state.failed_role_id = null
    run.state.finished_reason = reason
    if (status === 'failed') {
      run.error_message = reason
      run.state.error_message = reason
    }
    this.pushLog(
      run,
      run.current_stage,
      null,
      status === 'failed' ? 'error' : 'verdict',
      `流水线结束 (${status})：${reason}`,
    )
    this.pushEvent(run, 'pipeline_finished', {
      status,
      finished_reason: reason,
      total_agent_calls: run.state.total_agent_calls,
    })
    this.hooks.onDirty?.()
  }

  private scheduleLoop(run: PipelineRecord): void {
    this.clearTimer(run)
    run.timer = setTimeout(() => {
      run.timer = null
      if (run.status !== 'running') return
      void this.runOneStep(run).then((more) => {
        if (more && run.status === 'running') {
          this.scheduleLoop(run)
        }
      })
    }, 220)
  }

  control(
    runId: string,
    action: 'start' | 'pause' | 'resume' | 'step' | 'advance' | 'cancel' | 'retry',
  ): PipelineRecord {
    const run = this.runs.get(runId)
    if (!run) {
      throw Object.assign(new Error(`流水线会话不存在: ${runId}`), { status: 404 })
    }

    if (action === 'cancel') {
      // 先中断在飞请求（不再重试、不再新增 docker exec），再落终态
      run.abort?.abort(new Error('用户手动取消流水线'))
      run.abort = null
      if (!TERMINAL_STATUSES.has(run.status)) {
        this.finish(run, 'cancelled', '用户手动取消流水线')
      }
      return run
    }

    if (TERMINAL_STATUSES.has(run.status)) {
      throw Object.assign(new Error(`会话已结束（${run.status}），请新建流水线会话`), {
        status: 409,
      })
    }

    if (action === 'retry') {
      if (run.status === 'running') {
        throw Object.assign(new Error('流水线正在运行中，无需重试'), { status: 409 })
      }
      const targetRole = run.failed_role_id || run.pendingQueue[0] || null
      if (targetRole && run.pendingQueue[0] !== targetRole) {
        run.pendingQueue.unshift(targetRole)
      }
      run.error_message = null
      run.state.error_message = null
      run.failed_role_id = null
      run.state.failed_role_id = null
      run.awaiting_step_id = null
      run.status = 'running'
      run.state.status = 'running'
      this.pushLog(
        run,
        run.current_stage,
        targetRole,
        'info',
        `手动重试当前步骤：${targetRole ?? '队列首步'}`,
      )
      this.pushEvent(run, 'step_retried', { role_id: targetRole })
      this.scheduleLoop(run)
      this.hooks.onDirty?.()
      return run
    }

    if (action === 'start') {
      if (run.status === 'running') {
        throw Object.assign(new Error('流水线正在运行中'), { status: 409 })
      }
      run.error_message = null
      run.state.error_message = null
      run.failed_role_id = null
      run.state.failed_role_id = null
      run.status = 'running'
      run.state.status = 'running'
      run.awaiting_step_id = null
      this.pushEvent(run, 'pipeline_started', {
        execution_mode: run.execution_mode,
        step_mode: run.step_mode,
        problem_statement: run.problem_statement,
      })
      this.scheduleLoop(run)
      this.hooks.onDirty?.()
      return run
    }

    if (action === 'pause') {
      this.clearTimer(run)
      if (run.status === 'running' || run.status === 'awaiting_review') {
        run.status = 'paused'
        run.state.status = 'paused'
        this.pushEvent(run, 'pipeline_paused', {
          stage: run.current_stage,
          current_role: run.current_role,
        })
        this.pushLog(run, run.current_stage, run.current_role, 'info', '流水线已暂停')
        this.hooks.onDirty?.()
      }
      return run
    }

    if (action === 'advance') {
      if (run.status !== 'awaiting_review' && run.status !== 'paused') {
        throw Object.assign(new Error(`当前状态为 ${run.status}，无需手动放行`), { status: 409 })
      }
      const approvedStepId = run.awaiting_step_id
      run.awaiting_step_id = null
      run.error_message = null
      run.state.error_message = null
      run.failed_role_id = null
      run.state.failed_role_id = null
      run.status = 'running'
      run.state.status = 'running'
      this.pushEvent(run, 'step_approved', {
        step_id: approvedStepId,
        stage: run.current_stage,
        role_id: run.current_role,
      })
      this.pushLog(run, run.current_stage, run.current_role, 'info', '用户确认当前成果，放行下一 Agent')
      this.scheduleLoop(run)
      this.hooks.onDirty?.()
      return run
    }

    if (action === 'resume') {
      run.step_mode = false
      run.state.step_mode = false
      run.awaiting_step_id = null
      run.error_message = null
      run.state.error_message = null
      run.failed_role_id = null
      run.state.failed_role_id = null
      run.status = 'running'
      run.state.status = 'running'
      this.pushLog(run, run.current_stage, run.current_role, 'info', '恢复流水线推进')
      this.scheduleLoop(run)
      this.hooks.onDirty?.()
      return run
    }

    if (action === 'step') {
      this.clearTimer(run)
      run.step_mode = true
      run.state.step_mode = true
      run.awaiting_step_id = null
      run.error_message = null
      run.state.error_message = null
      run.failed_role_id = null
      run.state.failed_role_id = null
      if (run.status === 'pending') {
        this.pushEvent(run, 'pipeline_started', {
          execution_mode: run.execution_mode,
          step_mode: true,
          problem_statement: run.problem_statement,
        })
      }
      run.status = 'running'
      run.state.status = 'running'
      this.scheduleLoop(run)
      this.hooks.onDirty?.()
      return run
    }

    return run
  }

  setExecutionMode(runId: string, mode: PipelineExecutionMode): PipelineRecord {
    const run = this.runs.get(runId)
    if (!run) {
      throw Object.assign(new Error(`流水线会话不存在: ${runId}`), { status: 404 })
    }
    const prev = run.execution_mode
    run.execution_mode = mode
    run.state.execution_mode = mode
    run.updated_at = nowIso()

    if (prev !== mode) {
      this.pushEvent(run, 'execution_mode_changed', { from: prev, to: mode })
      this.pushLog(
        run,
        run.current_stage,
        run.current_role,
        'info',
        `执行模式切换为：${mode === 'manual' ? '手动审阅对话模式' : '全自动模式'}`,
      )
    }

    if (mode === 'auto' && run.status === 'awaiting_review') {
      run.awaiting_step_id = null
      run.step_mode = false
      run.state.step_mode = false
      run.status = 'running'
      run.state.status = 'running'
      this.scheduleLoop(run)
    }

    this.hooks.onDirty?.()
    return run
  }

  async chatWithStep(
    runId: string,
    stepId: string,
    message: string,
    reviseOutput = false,
  ): Promise<{ step: PipelineStepArtifact; reply: AgentChatMessage }> {
    const run = this.runs.get(runId)
    if (!run) {
      throw Object.assign(new Error(`流水线会话不存在: ${runId}`), { status: 404 })
    }
    const step = run.steps.find((s) => s.step_id === stepId)
    if (!step) {
      throw Object.assign(new Error(`步骤产出不存在: ${stepId}`), { status: 404 })
    }
    const cleanMsg = message.trim()
    if (!cleanMsg) {
      throw Object.assign(new Error('对话内容不能为空'), { status: 422 })
    }

    const { binding, llmConfig } = this.hooks.resolveRoleExecution(
      step.role_id,
      run.overrides,
      run.prompt_overrides,
    )
    if (!llmConfig || !llmConfig.base_url.trim() || !llmConfig.model.trim()) {
      throw Object.assign(
        new Error(`角色「${step.role_display_name}」未配置有效的 LLM Base URL 与 Model ID`),
        { status: 422 },
      )
    }

    const userMsg: AgentChatMessage = {
      id: newId('msg'),
      role: 'user',
      content: cleanMsg,
      created_at: nowIso(),
    }
    step.conversation.push(userMsg)
    this.pushLog(
      run,
      step.stage,
      step.role_id,
      'info',
      `[用户追问 · ${step.role_display_name}] ${cleanMsg.slice(0, 160)}`,
    )

    let tokenBuf = ''
    const historyMessages = step.conversation.slice(-10).map((m) => ({
      role: m.role,
      content: m.content,
    }))
    const systemContent =
      `${binding.system_prompt}\n\n` +
      `当前任务「${run.title}」的本步已有结构化产出如下：\n${JSON.stringify(step.output, null, 2).slice(0, 3500)}\n` +
      (reviseOutput
        ? '用户要求根据本次讨论同时修订本步产出，请在回答末尾附带更新后的 ```json { "summary": "...", ... } ```。'
        : '请结合已有实验与推理成果直接、严谨地回应用户追问。')

    const replyText = await callLlmChat(
      llmConfig,
      [{ role: 'system', content: systemContent }, ...historyMessages],
      {
        temperature: binding.temperature,
        maxTokens: binding.max_tokens,
        onToken: (piece) => {
          tokenBuf += piece
          if (tokenBuf.includes('\n') || tokenBuf.length >= 120) {
            this.pushLog(run, step.stage, step.role_id, 'stream', tokenBuf.trimEnd())
            tokenBuf = ''
          }
        },
      },
    )
    if (tokenBuf) {
      this.pushLog(run, step.stage, step.role_id, 'stream', tokenBuf.trimEnd())
    }
    const parsedJson = extractJsonObject(replyText)

    if (reviseOutput) {
      step.output = {
        ...step.output,
        ...(parsedJson ?? {}),
        user_revision_note: cleanMsg,
        revised_at: nowIso(),
      }
      const nextSummary =
        typeof parsedJson?.summary === 'string' && parsedJson.summary.trim()
          ? parsedJson.summary.trim()
          : `${String(step.output_summary.text ?? '')}（已按反馈修订：${cleanMsg.slice(0, 32)}）`
      step.output_summary = {
        ...step.output_summary,
        text: nextSummary,
        revised: true,
      }
      step.updated_at = nowIso()

      if (step.role_id === 'method_code_auditor' && run.state.coe_audit) {
        run.state.coe_audit = this.buildLiveCoeReport(run, step.output)
      }
      this.pushEvent(run, 'step_revised', {
        step_id: step.step_id,
        role_id: step.role_id,
        note: cleanMsg.slice(0, 120),
      })
    }

    const assistantMsg: AgentChatMessage = {
      id: newId('msg'),
      role: 'assistant',
      content: replyText,
      created_at: nowIso(),
      model: binding.model,
      execution_kind: 'live',
      revised: reviseOutput,
    }
    step.conversation.push(assistantMsg)
    step.updated_at = nowIso()
    run.updated_at = nowIso()

    this.pushLog(
      run,
      step.stage,
      step.role_id,
      'info',
      `[${step.role_display_name} 回复] ${replyText.replace(/\s+/g, ' ').slice(0, 140)}`,
    )
    this.hooks.onDirty?.()
    return { step: { ...step, conversation: [...step.conversation] }, reply: assistantMsg }
  }
}
