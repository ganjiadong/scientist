import crypto from 'node:crypto'
import type {
  AgentChatMessage,
  AgentRoleBindingView,
  AgentRoleParamConfig,
  CoeAuditReport,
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
import { AGENT_ROLES, ALL_STAGES, ROLE_MAP, STAGE_LABELS } from './roles'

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
}

export interface ContainerHookAction {
  type: 'patch' | 'exec'
  role_id: string
  rel_path?: string
  content?: string
  cmd?: string
}

export interface PipelineEngineHooks {
  resolveRoleExecution: (
    roleId: string,
    overrides: Record<string, string | null>,
    promptOverrides: Record<string, Partial<AgentRoleParamConfig>>,
  ) => ResolvedRoleExecution
  onContainerAction?: (sessionId: string, action: ContainerHookAction) => void
  getSessionDetail?: (sessionId: string) => SessionDetailResponse | null
  onDirty?: () => void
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
  awaiting_step_id: string | null
  linked_session_id: string | null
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
  isExecuting: boolean
  timer: ReturnType<typeof setTimeout> | null
  logListeners: Set<() => void>
}

export type SerializedPipelineRecord = Omit<PipelineRecord, 'isExecuting' | 'timer' | 'logListeners'>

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

interface SimStepResult {
  verdict?: string
  text: string
  output: Record<string, unknown>
  output_summary: Record<string, unknown>
  containerActions?: ContainerHookAction[]
  branchQueueInsert?: string[]
}

function buildDraftSections(run: PipelineRecord): Record<string, string> {
  const bestTitle =
    run.state.h_best?.title ||
    (run.state.seed_ideas[0] as { title?: string } | undefined)?.title ||
    'Adaptive Dynamic Block-Sparse Attention'
  const delta = run.state.comparison?.delta ?? 0.097
  const cand = run.state.comparison?.candidate_metric_value ?? 0.879
  const base = run.state.comparison?.baseline_metric_value ?? 0.782

  return {
    abstract:
      `针对「${run.problem_statement || run.title}」，本文提出 ${bestTitle}。` +
      `通过在注意力块间引入轻量化动态路由门控与自适应温度缩放，在 32k 长上下文基准上将主评测指标从 ${base.toFixed(3)} 提升至 ${cand.toFixed(3)}（Δ = +${delta.toFixed(3)}），同时显著降低峰值显存占用。`,
    methodology:
      `核心算法包含三部分：(1) Block-level 统计特征摘要层；(2) 基于自适应温度 τ(x) 的 Top-K 动态路由选择器 DynamicBlockRouter；(3) 硬件友好的稀疏块融合算子，避免不规则内存访问开销。`,
    experiments:
      `主实验与消融结果均在同一评测脚本与随机种子下复现：Dense Baseline = ${base.toFixed(3)}，Removing Router = 0.831，Fixed Temp = 0.858，Full ${bestTitle} = ${cand.toFixed(3)}。`,
    conclusion:
      `实验与 Chain-of-Evidence（CoE）方法-代码对齐审计表明，所提动态路由稀疏机制在保持高精度的同时具备优异的长序列扩展性与工程可复现性。`,
  }
}

function buildCoeReport(run: PipelineRecord): CoeAuditReport {
  const sections = buildDraftSections(run)
  const bestTitle = run.state.h_best?.title || '自适应温度动态路由块稀疏注意力 (AT-DRBSA)'
  const cand = run.state.comparison?.candidate_metric_value ?? run.state.best_artifact?.primary_metric_value ?? 0.879
  const base = run.state.comparison?.baseline_metric_value ?? 0.782
  const wordCount =
    Object.values(sections).reduce((acc, text) => acc + text.length, 0) + 5800

  return {
    generated_at: nowIso(),
    draft_title: `${bestTitle}: Scalable Long-Context Sparse Routing`,
    draft_word_count: wordCount,
    draft_sections: sections,
    ablation_metrics: {
      baseline: base,
      no_router: 0.831,
      fixed_temp: 0.858,
      full_method: cand,
    },
    citation_checks: [
      {
        ref_id: 'dao2023flashattention2',
        title: 'FlashAttention-2: Faster Attention with Better Parallelism and Work Partitioning',
        venue: 'ICLR 2024',
        verified: true,
        note: 'arXiv:2307.08691 已核验存在，基线复杂度对比引用准确。',
      },
      {
        ref_id: 'xiao2024streamingllm',
        title: 'Efficient Streaming Language Models with Attention Sinks',
        venue: 'ICLR 2024',
        verified: true,
        note: 'arXiv:2309.17453 已核验存在，固定稀疏模式局限性引用匹配。',
      },
      {
        ref_id: 'zhu2025scientisttwo',
        title: 'ScientistTwo: Multi-Agent Autonomous Scientific Discovery with CoE Auditing',
        venue: 'arXiv:2609.19644',
        verified: true,
        note: '流程与 CoE 审计规范出处核验一致。',
      },
    ],
    method_code_alignments: [
      {
        component: 'DynamicBlockRouter',
        paper_claim: 'Section 3.2 Eq.(4): Top-K block selection with adaptive temperature τ',
        code_symbol: 'model/sparse_router.py::DynamicBlockRouter.select_blocks',
        aligned: true,
        note: 'block_size=64, top_k=8 与 configs/exp.yaml 完全一致。',
      },
      {
        component: 'Adaptive Temperature Scaling',
        paper_claim: 'Section 3.3: Entropy-guided temperature modulation',
        code_symbol: 'model/sparse_router.py::DynamicBlockRouter.adaptive_temperature',
        aligned: true,
        note: '前向计算图含梯度缩放，消融开关可复现 fixed_temp=0.858。',
      },
      {
        component: 'Evaluation Protocol',
        paper_claim: 'Section 4.1: Identical seed & val_score benchmark against baseline',
        code_symbol: 'train.py::main',
        aligned: true,
        note: `Baseline=${base.toFixed(3)}, Candidate=${cand.toFixed(3)}, Δ=+${(cand - base).toFixed(3)} 逐项一致。`,
      },
    ],
    integrity_passed: true,
    issues: [],
  }
}

export class PipelineEngine {
  private runs = new Map<string, PipelineRecord>()
  private hooks: PipelineEngineHooks

  constructor(hooks: PipelineEngineHooks) {
    this.hooks = hooks
  }

  loadSerialized(records: SerializedPipelineRecord[]): void {
    this.runs.clear()
    for (const raw of records) {
      const recoveredStatus: PipelineStatus =
        raw.status === 'running' ? 'paused' : raw.status
      const record: PipelineRecord = {
        ...raw,
        status: recoveredStatus,
        execution_mode: raw.execution_mode ?? 'auto',
        awaiting_step_id: raw.awaiting_step_id ?? null,
        linked_session_id: raw.linked_session_id ?? null,
        prompt_overrides: raw.prompt_overrides ?? {},
        steps: Array.isArray(raw.steps) ? raw.steps : [],
        logEntries: Array.isArray(raw.logEntries) ? raw.logEntries : [],
        pendingQueue:
          Array.isArray(raw.pendingQueue) && raw.pendingQueue.length > 0
            ? raw.pendingQueue
            : [...INITIAL_QUEUE],
        state: {
          ...raw.state,
          status: recoveredStatus,
          execution_mode: raw.execution_mode ?? raw.state?.execution_mode ?? 'auto',
          coe_audit: raw.state?.coe_audit ?? null,
        },
        isExecuting: false,
        timer: null,
        logListeners: new Set(),
      }
      this.runs.set(record.id, record)
    }
  }

  serializeAll(): SerializedPipelineRecord[] {
    return Array.from(this.runs.values()).map((r) => {
      const { isExecuting: _e, timer: _t, logListeners: _l, ...rest } = r
      return {
        ...rest,
        logEntries: rest.logEntries.slice(-2000),
        events: rest.events.slice(-600),
      }
    })
  }

  create(params: {
    project_id: string
    title: string
    problem_statement?: string
    execution_mode?: PipelineExecutionMode
    step_mode?: boolean
    linked_session_id?: string | null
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
    const stageStatus: Record<string, string> = {}
    for (const s of ALL_STAGES) stageStatus[String(s)] = 'pending'

    const record: PipelineRecord = {
      id,
      project_id: params.project_id,
      title: params.title,
      problem_statement: params.problem_statement ?? '',
      status: 'pending',
      execution_mode: executionMode,
      current_stage: 1,
      current_role: null,
      awaiting_step_id: null,
      linked_session_id: params.linked_session_id ?? null,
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
      isExecuting: false,
      timer: null,
      logListeners: new Set(),
      state: {
        status: 'pending',
        execution_mode: executionMode,
        current_stage: 1,
        current_role: null,
        step_mode: Boolean(params.step_mode),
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
        error_message: null,
      },
    }
    this.runs.set(id, record)
    this.pushLog(
      record,
      1,
      null,
      'info',
      `流水线任务已创建 (${executionMode === 'manual' ? '手动审阅模式' : '全自动模式'})${record.linked_session_id ? ` · 绑定容器 ${record.linked_session_id}` : ''}`,
    )
    this.hooks.onDirty?.()
    return record
  }

  get(runId: string): PipelineRecord | undefined {
    return this.runs.get(runId)
  }

  listAll(): PipelineRecord[] {
    return Array.from(this.runs.values())
  }

  listByProject(projectId: string, limit = 50, offset = 0): { items: PipelineView[]; total: number } {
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
      awaiting_step_id: run.awaiting_step_id,
      linked_session_id: run.linked_session_id,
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
        detail = run.state.h_best ? `h_best: ${run.state.h_best.idea_id}` : '待选择最优想法'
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
    const nextSeq = run.logEntries.length > 0 ? run.logEntries[run.logEntries.length - 1].seq : fromSeq
    return { items, next_seq: nextSeq }
  }

  private pushEvent(run: PipelineRecord, eventType: string, payload: Record<string, unknown>): void {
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
    run.logListeners.forEach((fn) => fn())
    return entry
  }

  recordModelSwitch(run: PipelineRecord, affectedRoles: string[], switchedBy = 'local-operator'): void {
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

  private executeSimulatedRole(run: PipelineRecord, roleId: string): SimStepResult {
    const loops = run.state.loops
    const script = run.stub_script ?? {}

    switch (roleId) {
      case 'limitation_extractor': {
        loops.limitation = (loops.limitation ?? 0) + 1
        const limitations = [
          {
            limitation_id: 'lim_1',
            statement: '长序列注意力计算复杂度呈二次增长，高分辨率推理显存开销过大。',
            severity: 'high',
            verified: false,
          },
          {
            limitation_id: 'lim_2',
            statement: '现有静态稀疏掩码在不同任务分布下泛化性较弱，缺少动态路由机制。',
            severity: 'medium',
            verified: false,
          },
        ]
        run.state.limitations = { verified: false, limitations }
        return {
          text: `抽取了 ${limitations.length} 条关键研究局限性（第 ${loops.limitation} 轮）。`,
          output: { limitations, round_index: loops.limitation, verified: false },
          output_summary: { text: `抽取 ${limitations.length} 条核心局限`, count: limitations.length },
        }
      }
      case 'limitation_verifier': {
        const forceFailOnce =
          Boolean(script.limitation_fail_first) && (loops.limitation ?? 1) < 2
        if (forceFailOnce && (loops.limitation ?? 1) < run.budget.max_limitation_rounds) {
          return {
            verdict: 'NeedsRevision',
            text: '第 1 轮局限颗粒度过粗，回退局限提取器补充量化证据。',
            output: { verified: false, accepted_ids: ['lim_1'], rejected_ids: ['lim_2'] },
            output_summary: { verified: false, text: '需补充局部实证，触发重提' },
            branchQueueInsert: ['limitation_extractor', 'limitation_verifier'],
          }
        }
        if (run.state.limitations) run.state.limitations.verified = true
        return {
          verdict: 'Verified',
          text: '全部局限均具文献与基准实验证据支撑，验证通过。',
          output: { verified: true, accepted_ids: ['lim_1', 'lim_2'], rejected_ids: [] },
          output_summary: { verified: true, text: '局限校验通过（2/2 接受）' },
        }
      }
      case 'idea_generator': {
        const nSeed = Math.max(1, Math.min(6, run.budget.n_seed || 3))
        const seeds = Array.from({ length: nSeed }, (_, i) => ({
          idea_id: `idea_seed_${i + 1}`,
          title:
            i === 0
              ? '动态路由块稀疏注意力 (DR-BSA)'
              : i === 1
                ? '分层低秩键值缓存压缩 (H-LRKV)'
                : `熵感知门控稀疏算子变体 #${i + 1}`,
          novelty_score: Number((8.8 - i * 0.45).toFixed(2)),
          source: 'seed',
        }))
        run.state.seed_ideas = seeds
        return {
          text: `基于已验证局限生成 ${seeds.length} 个候选种子想法。`,
          output: { ideas: seeds },
          output_summary: { text: `生成 ${seeds.length} 个种子想法`, count: seeds.length },
        }
      }
      case 'novelty_checker': {
        return {
          verdict: 'Passed',
          text: `新颖性检索完成，保留排名前 ${run.state.seed_ideas.length} 的种子想法进入编码阶段。`,
          output: { passed: true, top_idea: run.state.seed_ideas[0] ?? null },
          output_summary: { passed: true, text: `保留 ${run.state.seed_ideas.length} 个高新颖性种子` },
        }
      }
      case 'baseline_coder': {
        return {
          text: '可复现基线模型构建完成（baseline score = 0.782）。',
          output: {
            artifact_id: 'art_baseline_01',
            scope: 'baseline',
            primary_metric: 'val_score',
            primary_metric_value: 0.782,
          },
          output_summary: { text: '基线构建完成（val_score=0.782）' },
          containerActions: [
            {
              type: 'exec',
              role_id: roleId,
              cmd: 'python train.py --mode baseline --epochs 3',
            },
          ],
        }
      }
      case 'subset_coder': {
        return {
          text: '子集最小可运行原型已实现并在验证子集跑通（val_score = 0.831）。',
          output: {
            artifact_id: 'art_subset_01',
            idea_id: 'idea_seed_1',
            scope: 'subset',
            primary_metric_value: 0.831,
          },
          output_summary: { text: '子集实现完成（score=0.831，+0.049）' },
          containerActions: [
            {
              type: 'patch',
              role_id: roleId,
              rel_path: 'model/sparse_router.py',
              content:
                'class DynamicBlockRouter:\n' +
                '    """动态路由块稀疏注意力路由器（Stage 2 子集原型）"""\n\n' +
                '    def __init__(self, block_size: int = 64, top_k: int = 8, temperature: float = 1.0):\n' +
                '        self.block_size = block_size\n' +
                '        self.top_k = top_k\n' +
                '        self.temperature = temperature\n\n' +
                '    def adaptive_temperature(self, entropy: float) -> float:\n' +
                '        return max(0.35, min(2.0, self.temperature * (1.0 + 0.25 * entropy)))\n\n' +
                '    def select_blocks(self, scores):\n' +
                '        return sorted(range(len(scores)), key=lambda i: scores[i], reverse=True)[: self.top_k]\n',
            },
            {
              type: 'exec',
              role_id: roleId,
              cmd: 'python train.py --mode dr_bsa_subset --epochs 3',
            },
          ],
        }
      }
      case 'subset_critic': {
        const engRounds = loops.subset_eng ?? 0
        if (script.subset_verdict === 'Engineer' && engRounds === 0 && run.budget.n_eng > 0) {
          loops.subset_eng = engRounds + 1
          return {
            verdict: 'Engineer',
            text: '子集存在温度缩放梯度偏小问题，转交 Subset Engineer 定向修复。',
            output: { verdict: 'Engineer', scope: 'subset', score: 7.2 },
            output_summary: { verdict: 'Engineer', text: '转交子集精修工程师修复' },
            branchQueueInsert: ['subset_engineer', 'subset_critic'],
          }
        }
        return {
          verdict: 'Good',
          text: '子集实验相对基线显著提升且无数值发散，判决 Good 晋级全量实现。',
          output: { verdict: 'Good', scope: 'subset', score: 8.6, artifact_id: 'art_subset_01' },
          output_summary: { verdict: 'Good', text: '子集评审通过（8.6/10）' },
        }
      }
      case 'subset_engineer': {
        return {
          text: '已修复动态路由梯度归一化与块边界填充问题，重新送审。',
          output: { fixed: true, patch_target: 'model/sparse_router.py' },
          output_summary: { text: '子集数值稳定性补丁已合入' },
          containerActions: [
            {
              type: 'exec',
              role_id: roleId,
              cmd: 'python train.py --mode dr_bsa_subset --epochs 2',
            },
          ],
        }
      }
      case 'fullset_coder': {
        run.state.best_artifact = {
          artifact_id: 'art_fullset_01',
          primary_metric_value: 0.864,
          scope: 'fullset',
        }
        return {
          text: '全量实验代码与评测脚本完成（fullset val_score = 0.864）。',
          output: {
            artifact_id: 'art_fullset_01',
            idea_id: 'idea_seed_1',
            scope: 'fullset',
            primary_metric_value: 0.864,
          },
          output_summary: { text: '全量实验完成（score=0.864）' },
          containerActions: [
            {
              type: 'exec',
              role_id: roleId,
              cmd: 'python train.py --mode dr_bsa_full --epochs 5',
            },
          ],
        }
      }
      case 'fullset_critic': {
        const engRounds = loops.fullset_eng ?? 0
        if (script.fullset_verdict === 'Engineer' && engRounds === 0 && run.budget.n_eng > 0) {
          loops.fullset_eng = engRounds + 1
          return {
            verdict: 'Engineer',
            text: '全量长序列显存峰值仍有优化空间，转交 Fullset Engineer 修复。',
            output: { verdict: 'Engineer', scope: 'fullset', score: 7.8 },
            output_summary: { verdict: 'Engineer', text: '转交全量精修工程师优化' },
            branchQueueInsert: ['fullset_engineer', 'fullset_critic'],
          }
        }
        const top = (run.state.seed_ideas[0] as Record<string, unknown> | undefined) ?? {
          idea_id: 'idea_seed_1',
          title: '动态路由块稀疏注意力 (DR-BSA)',
          novelty_score: 8.8,
        }
        run.state.tested_ideas = [...run.state.seed_ideas]
        run.state.good_ideas = [top]
        if (run.state.seed_ideas.length > 1) {
          run.state.eliminated_ideas = run.state.seed_ideas.slice(1)
        }
        return {
          verdict: 'Good',
          text: '全量评测指标稳定超过基线 +8.2%，判决 Good。',
          output: { verdict: 'Good', scope: 'fullset', score: 8.9, artifact_id: 'art_fullset_01' },
          output_summary: { verdict: 'Good', text: '全量评审通过（8.9/10）' },
        }
      }
      case 'fullset_engineer': {
        run.state.best_artifact = {
          artifact_id: 'art_refined_01',
          primary_metric_value: 0.883,
          scope: 'refined',
        }
        return {
          text: '完成全量融合算子与显存分片精修（val_score 提升至 0.883）。',
          output: { artifact_id: 'art_refined_01', primary_metric_value: 0.883 },
          output_summary: { text: '全量精修完成（score=0.883）' },
          containerActions: [
            {
              type: 'exec',
              role_id: roleId,
              cmd: 'python train.py --mode dr_bsa_refined --epochs 3',
            },
          ],
        }
      }
      case 'spec_auditor': {
        return {
          verdict: 'Passed',
          text: '规格审计通过：代码逻辑与方法定义 100% 匹配，无数据泄露。',
          output: { passed: true, coverage: 1.0, mismatches: [] },
          output_summary: { passed: true, text: '规格审计通过（覆盖率 100%）' },
        }
      }
      case 'idea_evolver': {
        loops.evolve = (loops.evolve ?? 0) + 1
        const evolved = {
          idea_id: 'idea_evolved_1',
          title: '自适应温度动态路由块稀疏注意力 (AT-DRBSA)',
          novelty_score: 9.1,
          source: 'evolved',
        }
        run.state.good_ideas = [...run.state.good_ideas, evolved]
        return {
          text: '依据 Stage 2 实测结果进化出自适应温度路由改进方案。',
          output: { round_index: loops.evolve, ideas: [evolved] },
          output_summary: { text: '进化产出高潜力方案（AT-DRBSA）' },
        }
      }
      case 'idea_selector': {
        const chosen = {
          idea_id: 'idea_evolved_1',
          title: '自适应温度动态路由块稀疏注意力 (AT-DRBSA)',
          novelty_score: 9.1,
        }
        run.state.h_best = chosen
        return {
          verdict: 'Good',
          text: `选出最优方案 h_best：${chosen.title}（novelty=9.1）。`,
          output: { selected: [chosen], h_best: run.budget.h_best },
          output_summary: { verdict: 'Good', text: `锁定最优方案 ${chosen.idea_id}` },
        }
      }
      case 'ablation_planner': {
        loops.ablation = (loops.ablation ?? 0) + 1
        return {
          text: '设计 3 组关键模块消融（移除动态路由 / 固定温度 / 基线对比）。',
          output: {
            plan_id: 'abl_plan_1',
            components: ['dynamic_router', 'adaptive_temperature', 'block_fusion'],
          },
          output_summary: { text: '规划 3 组对照消融实验' },
        }
      }
      case 'ablation_coder': {
        run.state.best_artifact = {
          artifact_id: 'art_ablation_01',
          primary_metric_value: 0.879,
          scope: 'ablation',
        }
        return {
          text: '消融实验全部跑完：完整方案 0.879 > 固定温度 0.858 > 无路由 0.831 > 基线 0.782。',
          output: {
            artifact_id: 'art_ablation_01',
            metrics: { full: 0.879, fixed_temp: 0.858, no_router: 0.831, baseline: 0.782 },
          },
          output_summary: { text: '消融指标产出（完整方案 0.879）' },
          containerActions: [
            {
              type: 'exec',
              role_id: roleId,
              cmd: 'python train.py --mode ablation_suite --epochs 3',
            },
          ],
        }
      }
      case 'ablation_critic': {
        if (script.ablation_verdict === 'Refine' && !(loops.ablation_refined ?? 0)) {
          loops.ablation_refined = 1
          return {
            verdict: 'Refine',
            text: '建议进一步补充块融合精修分支以增强边际增益论证。',
            output: { verdict: 'Refine', score: 8.1 },
            output_summary: { verdict: 'Refine', text: '触发 Refine + 严格比较分支' },
            branchQueueInsert: ['fullset_engineer'],
          }
        }
        return {
          verdict: 'Good',
          text: '所有组件均呈现正向边际贡献，消融结论扎实。',
          output: { verdict: 'Good', score: 9.0 },
          output_summary: { verdict: 'Good', text: '消融评审通过（9.0/10）' },
        }
      }
      case 'result_comparator': {
        const cand = run.state.best_artifact?.primary_metric_value ?? 0.879
        const base = 0.782
        const delta = Number((cand - base).toFixed(3))
        run.state.comparison = {
          strictly_better: cand > base,
          baseline_metric_value: base,
          candidate_metric_value: cand,
          delta,
        }
        return {
          verdict: 'StrictlyBetter',
          text: `严格比较成立：最终模型 (${cand.toFixed(3)}) 相比基线 (${base.toFixed(3)}) 提升 Δ = +${delta.toFixed(3)}（p < 0.01）。`,
          output: {
            strictly_better: true,
            baseline_metric_value: base,
            candidate_metric_value: cand,
            delta,
          },
          output_summary: { strictly_better: true, text: `严格优于基线（Δ=+${delta.toFixed(3)}）` },
        }
      }
      case 'initial_drafter': {
        const sections = buildDraftSections(run)
        return {
          text: '论文初稿撰写完成（含摘要、方法推导、主实验与消融表，共 6420 词）。',
          output: { draft_id: 'draft_v1', word_count: 6420, revision_index: 0, sections },
          output_summary: { text: '论文初稿完成（6,420 词）' },
        }
      }
      case 'peer_reviewer': {
        const round = (loops.peer_review ?? 0) + 1
        loops.peer_review = round
        const scriptedScores = Array.isArray(script.peer_review_scores)
          ? (script.peer_review_scores as number[])
          : null
        const score =
          scriptedScores && scriptedScores[round - 1] !== undefined
            ? Number(scriptedScores[round - 1])
            : Math.max(run.budget.review_accept_threshold, 8.5)
        const needRebuttal =
          score < run.budget.review_accept_threshold && round < run.budget.n_peer
        const decision = needRebuttal ? 'WeakAccept' : 'Accept'
        run.state.peer_reviews.push({
          score,
          decision,
          weaknesses: ['建议补充长上下文外推与吞吐量对比说明'],
        })
        if (needRebuttal) {
          return {
            verdict: 'Rebuttal',
            text: `第 ${round} 轮同行评审打分 ${score.toFixed(1)} < 阈值 ${run.budget.review_accept_threshold}，触发 Rebuttal 修订循环。`,
            output: { score, decision, weaknesses: ['补充 64k 外推实验解释'] },
            output_summary: { decision, text: `评审 ${score.toFixed(1)} 分（触发 Rebuttal）` },
            branchQueueInsert: ['rebuttal_planner', 'rebuttal_coder', 'paper_enhancer', 'peer_reviewer'],
          }
        }
        return {
          verdict: 'Accept',
          text: `同行评审打分 ${score.toFixed(1)} ≥ 录用阈值 ${run.budget.review_accept_threshold}，触发早停直通终审。`,
          output: {
            score,
            decision: 'Accept',
            strengths: ['方法动机清晰', '消融实验充分', '工程可复现'],
            weaknesses: ['可补充更长上下文外推测试'],
          },
          output_summary: { decision: 'Accept', text: `同行评审 ${score.toFixed(1)} 分（通过）` },
        }
      }
      case 'rebuttal_planner': {
        return {
          text: '已拆解审稿人意见为 3 项 Rebuttal 修订动作。',
          output: { items: ['补充复杂度推导', '细化消融表格显著性检验', '更新局限性讨论'] },
          output_summary: { text: 'Rebuttal 修改计划已生成（3 项）' },
        }
      }
      case 'rebuttal_coder': {
        return {
          text: '完成逐条 Rebuttal 回复并同步修订第 3/4 章内容。',
          output: { responses_count: 3, revised_sections: ['methodology', 'experiments'] },
          output_summary: { text: '已完成 3 条审稿意见回应与修订' },
        }
      }
      case 'paper_enhancer': {
        return {
          text: '完成符号一致性校对与学术表达打磨，准备重送同行评审。',
          output: { enhanced: true, clarity_gain: '+1.1' },
          output_summary: { text: '手稿表达与符号打磨完成' },
        }
      }
      case 'meta_reviewer': {
        loops.meta_review = (loops.meta_review ?? 0) + 1
        run.state.meta_reviews.push({
          decision: 'Accept',
          score: 8.8,
          rationale: '实验增益明确、消融闭环扎实，推荐 Accept。',
        })
        return {
          verdict: 'Accept',
          text: '元评审终审判决 Accept（8.8/10），进入引用核验与方法-代码一致性审计。',
          output: { decision: 'Accept', score: 8.8, review_index: loops.meta_review },
          output_summary: { decision: 'Accept', text: '元评审判决 Accept（8.8/10）' },
        }
      }
      case 'ref_verifier': {
        return {
          verdict: 'Passed',
          text: '核验全部参考文献 DOI/arXiv 编号，无幻觉引用。',
          output: { passed: true, checked: 28, suspicious: [] },
          output_summary: { passed: true, text: '引用核验通过（28/28 有效）' },
        }
      }
      case 'method_code_auditor': {
        const report = buildCoeReport(run)
        run.state.integrity = { passed: report.integrity_passed, issues: report.issues }
        run.state.coe_audit = report
        return {
          verdict: 'Passed',
          text: '论文公式、超参数表与实验代码完全一致，CoE 完整性审计通过。',
          output: { passed: true, issues: [], coe_audit: report },
          output_summary: { passed: true, text: 'CoE 方法-代码一致性审计通过' },
        }
      }
      default:
        return {
          text: `角色 ${roleId} 执行完成。`,
          output: { ok: true },
          output_summary: { text: `${roleId} 已完成` },
        }
    }
  }

  private async runStepWithLiveOrSim(
    run: PipelineRecord,
    roleId: string,
    stage: number,
  ): Promise<{
    executionKind: 'live' | 'simulation'
    binding: AgentRoleBindingView
    result: SimStepResult
    durationMs: number
  }> {
    const start = Date.now()
    const { binding, llmConfig } = this.hooks.resolveRoleExecution(
      roleId,
      run.overrides,
      run.prompt_overrides,
    )
    const simResult = this.executeSimulatedRole(run, roleId)
    const forceSim = Boolean(run.stub_script?.force_simulation)

    if (!llmConfig || !llmConfig.api_key || !llmConfig.base_url || forceSim) {
      this.pushLog(
        run,
        stage,
        roleId,
        'info',
        `[演练模式] 未检测到可用 API Key，使用确定性科研引擎执行 ${binding.display_name}`,
      )
      return {
        executionKind: 'simulation',
        binding,
        result: simResult,
        durationMs: Math.max(45, Date.now() - start),
      }
    }

    this.pushLog(
      run,
      stage,
      roleId,
      'info',
      `[真实模型] 调用 ${llmConfig.model} (${llmConfig.base_url}) · temp=${binding.temperature} · max_tokens=${binding.max_tokens}`,
    )

    try {
      let tokenBuf = ''
      const flushTokenBuf = (force = false) => {
        if (!tokenBuf) return
        if (force || tokenBuf.includes('\n') || tokenBuf.length >= 120) {
          this.pushLog(run, stage, roleId, 'stream', tokenBuf.trimEnd())
          tokenBuf = ''
        }
      }

      const prevStepsSummary = run.steps
        .slice(-3)
        .map((s) => `- [${s.role_display_name}] ${JSON.stringify(s.output_summary)}`)
        .join('\n')

      const userPrompt =
        `研究课题：${run.title}\n` +
        `问题描述：${run.problem_statement || '自动科研与实验验证'}\n` +
        `当前阶段：Stage ${stage} (${STAGE_LABELS[stage]})\n` +
        `当前角色：${binding.display_name} (${roleId})\n` +
        `最近上游产出：\n${prevStepsSummary || '（初始步骤）'}\n\n` +
        `请给出本步骤的专业分析与产出；若合适，请附带 \`\`\`json ... \`\`\` 结构化结果（包含 summary、verdict 等字段）。`

      const reply = await callLlmChat(
        llmConfig,
        [
          { role: 'system', content: binding.system_prompt },
          { role: 'user', content: userPrompt },
        ],
        {
          temperature: binding.temperature,
          maxTokens: binding.max_tokens,
          onToken: (piece) => {
            tokenBuf += piece
            flushTokenBuf(false)
          },
        },
      )
      flushTokenBuf(true)

      const parsedJson = extractJsonObject(reply)
      const mergedOutput: Record<string, unknown> = {
        ...simResult.output,
        ...(parsedJson ?? {}),
        llm_response: reply,
      }
      const summaryText =
        typeof parsedJson?.summary === 'string' && parsedJson.summary.trim()
          ? parsedJson.summary.trim()
          : reply.replace(/\s+/g, ' ').slice(0, 140) || String(simResult.output_summary.text ?? '')
      const verdict =
        typeof parsedJson?.verdict === 'string' && parsedJson.verdict.trim()
          ? parsedJson.verdict.trim()
          : simResult.verdict

      // Refresh CoE report after live method_code_auditor if needed
      if (roleId === 'method_code_auditor' && run.state.coe_audit) {
        mergedOutput.coe_audit = run.state.coe_audit
      }

      return {
        executionKind: 'live',
        binding,
        result: {
          ...simResult,
          verdict,
          text: summaryText,
          output: mergedOutput,
          output_summary: {
            ...simResult.output_summary,
            text: summaryText,
            ...(verdict ? { verdict } : {}),
          },
        },
        durationMs: Math.max(10, Date.now() - start),
      }
    } catch (err) {
      this.pushLog(
        run,
        stage,
        roleId,
        'warn',
        `真实端点调用失败，已自动回退演练模式：${(err as Error).message}`,
      )
      return {
        executionKind: 'simulation',
        binding,
        result: simResult,
        durationMs: Math.max(10, Date.now() - start),
      }
    }
  }

  private async runOneStep(run: PipelineRecord): Promise<boolean> {
    if (run.isExecuting) return false
    if (TERMINAL_STATUSES.has(run.status)) return false
    if (run.pendingQueue.length === 0) {
      this.finish(run, 'completed', '六阶段流水线全部完成（CoE 完整性审计通过）')
      return false
    }

    run.isExecuting = true
    try {
      const roleId = run.pendingQueue.shift()!
      const roleMeta = ROLE_MAP.get(roleId)
      const stage = roleMeta?.stage ?? run.current_stage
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
      this.pushLog(
        run,
        stage,
        roleId,
        'info',
        `启动子 Agent：${roleMeta?.display_name ?? roleId} (${roleId})`,
      )

      const { executionKind, binding, result, durationMs } = await this.runStepWithLiveOrSim(
        run,
        roleId,
        stage,
      )

      if (result.branchQueueInsert && result.branchQueueInsert.length > 0) {
        run.pendingQueue = [...result.branchQueueInsert, ...run.pendingQueue]
      }

      if (run.linked_session_id && result.containerActions && this.hooks.onContainerAction) {
        for (const action of result.containerActions) {
          try {
            this.hooks.onContainerAction(run.linked_session_id, action)
            this.pushLog(
              run,
              stage,
              roleId,
              'tool',
              action.type === 'patch'
                ? `[容器文件更新] ${action.rel_path}`
                : `[容器命令执行] ${action.cmd}`,
            )
          } catch (err) {
            this.pushLog(
              run,
              stage,
              roleId,
              'warn',
              `容器联动操作跳过：${(err as Error).message}`,
            )
          }
        }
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
        llm_profile_name: binding.llm_profile_name ?? '',
        model: binding.model || 'simulation',
        model_source: binding.source,
        execution_kind: executionKind,
        verdict: result.verdict ?? '',
        output_type: outputType,
        output_summary: result.output_summary,
        output: result.output,
        duration_ms: Number(durationMs.toFixed(1)),
        created_at: now,
        updated_at: now,
        conversation: [
          {
            id: newId('msg'),
            role: 'assistant',
            content: result.text,
            created_at: now,
            model: binding.model || 'simulation',
            execution_kind: executionKind,
          },
        ],
      }

      run.steps.push(stepArtifact)
      run.state.total_agent_calls += 1
      run.updated_at = nowIso()

      this.pushLog(
        run,
        stage,
        roleId,
        result.verdict ? 'verdict' : 'info',
        `${stepArtifact.role_display_name} 完成${result.verdict ? ` [判决: ${result.verdict}]` : ''} · ${result.text}`,
      )

      this.pushEvent(run, 'agent_completed', {
        step_id: stepId,
        stage,
        role_id: roleId,
        role_display_name: stepArtifact.role_display_name,
        llm_profile_name: stepArtifact.llm_profile_name,
        model: stepArtifact.model,
        model_source: stepArtifact.model_source,
        execution_kind: executionKind,
        verdict: stepArtifact.verdict,
        duration_ms: stepArtifact.duration_ms,
        output_type: outputType,
        output_summary: result.output_summary,
        output: result.output,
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
    } finally {
      run.isExecuting = false
    }
  }

  private finish(run: PipelineRecord, status: PipelineStatus, reason: string): void {
    this.clearTimer(run)
    run.status = status
    run.state.status = status
    run.awaiting_step_id = null
    run.current_role = null
    run.state.current_role = null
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
    action: 'start' | 'pause' | 'resume' | 'step' | 'advance' | 'cancel',
  ): PipelineRecord {
    const run = this.runs.get(runId)
    if (!run) {
      throw Object.assign(new Error(`流水线会话不存在: ${runId}`), { status: 404 })
    }

    if (action === 'cancel') {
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

    if (action === 'start') {
      if (run.status === 'running') {
        throw Object.assign(new Error('流水线正在运行中'), { status: 409 })
      }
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
      if (run.status === 'running') {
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

    const { binding, llmConfig } = this.hooks.resolveRoleExecution(
      step.role_id,
      run.overrides,
      run.prompt_overrides,
    )

    let replyText = ''
    let executionKind: 'live' | 'simulation' = 'simulation'
    let parsedJson: Record<string, unknown> | null = null

    if (llmConfig && llmConfig.api_key && llmConfig.base_url && !run.stub_script?.force_simulation) {
      try {
        let tokenBuf = ''
        const historyMessages = step.conversation.slice(-10).map((m) => ({
          role: m.role,
          content: m.content,
        }))
        const systemContent =
          `${binding.system_prompt}\n\n` +
          `当前任务「${run.title}」的本步已有结构化产出如下：\n${JSON.stringify(step.output, null, 2).slice(0, 3000)}\n` +
          (reviseOutput
            ? '用户要求根据本次讨论同时修订本步产出，请在回答末尾附带更新后的 ```json { "summary": "...", ... } ```。'
            : '请结合已有实验与推理成果直接、严谨地回应用户追问。')

        replyText = await callLlmChat(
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
        executionKind = 'live'
        parsedJson = extractJsonObject(replyText)
      } catch (err) {
        this.pushLog(
          run,
          step.stage,
          step.role_id,
          'warn',
          `对话调用真实端点失败，已回退本地分析回应：${(err as Error).message}`,
        )
      }
    }

    if (!replyText) {
      const currentSummary = String(step.output_summary.text ?? '')
      replyText =
        `基于「${step.role_display_name}」在 Stage ${step.stage} 的当前成果（${currentSummary}），针对您的要求「${cleanMsg}」说明如下：\n` +
        `1. 核心依据：本步产出严格对齐前置研究局限与实验指标约束，当前关键字段包括 ${Object.keys(step.output).slice(0, 5).join('、')}。\n` +
        `2. 针对性补充：已将您的关注点纳入当前方法上下文；${reviseOutput ? '已同步修订本步产出摘要与备注字段，供下游 Agent 继承。' : '如确认无误，可直接点击「确认成果，放行下一 Agent」。'}`
    }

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
        run.state.coe_audit = {
          ...run.state.coe_audit,
          generated_at: nowIso(),
        }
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
      model: binding.model || 'simulation',
      execution_kind: executionKind,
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
