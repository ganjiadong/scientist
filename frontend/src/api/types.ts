/**
 * Paper Factory 后端 API 契约（TypeScript 前后端共用类型）。
 * 所有时间字段均为 ISO8601 UTC 字符串。
 */

export interface HealthResponse {
  status: string
  sqlite_wal_enabled: boolean
  storage_mode: string
  allowed_cidrs_count: number
  ip_whitelist_enabled: boolean
  config_loaded: boolean
  journal_mode: string | null
  database: string | null
  db_migrated_from_json?: string | null
  version: string
  client_ip: string
  docker_available: boolean
  docker_version: string | null
  docker_error: string | null
  nvidia_available: boolean
  gpu_count: number
}

export interface MeResponse {
  authenticated: boolean
  subject: string
  client_ip: string
  ip_whitelist_enabled: boolean
}

export interface GpuExternalProcess {
  pid: number
  process_name: string
  used_memory_mb: number
}

export interface GpuDeviceView {
  id: string
  uuid?: string
  name: string
  memory_gb: number
  memory_total_mb: number
  memory_used_mb: number
  utilization_pct: number | null
  temperature_c: number | null
  busy: boolean
  busy_reason: 'platform' | 'external' | null
  external_busy: boolean
  external_processes: GpuExternalProcess[]
  owner_session_id: string | null
  owner_pipeline_id: string | null
}

export interface GpuLeaseView {
  enabled: boolean
  nvidia_available: boolean
  probe_error: string | null
  driver_version: string | null
  cuda_version: string | null
  external_busy_threshold_mb: number
  owners: Record<string, string>
  leases: Record<string, string[]>
  devices: GpuDeviceView[]
  device_count: number
  checked_at: string
}

export interface StoragePathStatus {
  key: string
  label: string
  host_path: string
  container_path: string | null
  exists: boolean
  writable: boolean
  description: string
}

export interface StorageLayoutView {
  storage_root: string
  env_var_name: string
  meta_dir: string
  db_path: string
  sqlite_wal_enabled: boolean
  journal_mode: string
  migrated_from_json: string | null
  shared_root: string
  hf_cache_dir: string
  datasets_dir: string
  models_dir: string
  tasks_root: string
  record_counts: {
    projects: number
    sessions: number
    pipelines: number
    exec_tasks: number
    llm_profiles: number
  }
  paths: StoragePathStatus[]
}

// ---------------------------------------------------------------------------
// 动态 IP 白名单（热生效，无需重启）
// ---------------------------------------------------------------------------
export interface BlockedIpEvent {
  ip: string
  path: string
  method: string
  timestamp: string
}

export interface SecurityPolicyView {
  enabled: boolean
  allowed_cidrs: string[]
  trust_proxy_headers: boolean
  trusted_proxies: string[]
  client_ip: string
  config_path: string
  blocked_recent: BlockedIpEvent[]
}

export interface SecurityPolicyUpdate {
  enabled?: boolean
  allowed_cidrs?: string[]
  trust_proxy_headers?: boolean
  trusted_proxies?: string[]
  force?: boolean
}

// ---------------------------------------------------------------------------
// 配置中心：LLM Profile & 容器基线 & 模板
// ---------------------------------------------------------------------------
export interface LLMProfileView {
  name: string
  provider: string
  base_url: string
  api_key: string
  has_api_key: boolean
  model: string
  http_proxy: string
  timeout_sec: number
  extra_params: Record<string, unknown>
  enabled: boolean
  /** R5（§3.2）：该端点的上下文窗口（token）；缺省 128000，配置中心可改 */
  context_window?: number
  /** 该端点的最大输出 tokens；`null` / 缺省 = 自动（窗口余量，模型能出多少出多少） */
  max_tokens?: number | null
}

export interface LLMProfilePayload {
  name?: string
  provider?: string
  base_url?: string
  api_key?: string
  model?: string
  http_proxy?: string
  timeout_sec?: number
  extra_params?: Record<string, unknown>
  enabled?: boolean
  /** R5（§3.2）：上下文窗口（token）；留空 = 自动探测，探测不到则 128000 */
  context_window?: number
  /** 最大输出 tokens；`null` / 留空 = 自动（窗口余量），整数 ≥1 且 ≤ 4_000_000 */
  max_tokens?: number | null
}

export interface LlmTestRequest {
  name?: string
  provider: string
  base_url: string
  api_key?: string
  model: string
  http_proxy?: string
  timeout_sec?: number
}

export interface LlmTestResponse {
  ok: boolean
  status_code: number | null
  latency_ms: number
  model_echo: string | null
  message: string
}

/** 端点上下文窗口探测请求：POST /api/v1/config/llm-profiles/probe */
export interface LlmProbeRequest {
  base_url: string
  model?: string
  api_key?: string
}

/** 探测结果：`models` 为该端点返回的模型列表，`detected` 为自动识别的上下文窗口 */
export interface LlmProbeResponse {
  ok: true
  models: string[]
  detected: {
    context_window?: number
    source_field?: string
  }
}

export type MountMode = 'ro' | 'rw'
export type MountLayer = 'dataset' | 'workspace' | 'cache'

export interface MountRule {
  host_path: string
  container_path: string
  mode: MountMode
  layer: MountLayer
}

export interface ContainerProxyConfig {
  http_proxy: string
  https_proxy: string
  all_proxy: string
  no_proxy: string
}

export interface ProjectContainerSpec {
  template: string | null
  image: string
  gpu_ids: string[]
  shm_size: string
  mem_limit: string | null
  timeout_sec: number
  shell_prefix: string
  default_cwd: string
  proxy: ContainerProxyConfig
  env: Record<string, string>
}

export interface ContainerBaselineConfig {
  default_proxy: ContainerProxyConfig
  pids_limit: number
  drop_all_caps: boolean
  no_new_privileges: boolean
  add_host_gateway: boolean
  default_shm_size: string
  default_mem_limit: string | null
  auto_start_on_project_create: boolean
}

export interface ContainerTemplateView {
  name: string
  image: string
  gpu_ids: string[]
  shm_size: string
  mem_limit: string | null
  timeout_sec: number
  shell_prefix: string
  default_cwd: string
  mounts: MountRule[]
  env: Record<string, string>
  secret_env: Record<string, string>
}

export interface ListResponse<T> {
  items: T[]
  count: number
}

export interface PagedResponse<T> {
  items: T[]
  total: number
  limit: number
  offset: number
}

// ---------------------------------------------------------------------------
// 项目（1:1 任务目录 & Docker 容器） / 方案 / 会话
// ---------------------------------------------------------------------------
export interface ProjectView {
  id: string
  name: string
  description: string
  default_template: string | null
  default_llm_profile: string | null
  root_path: string
  task_dir_path: string
  container_session_id: string | null
  container_name: string
  container_id: string | null
  container_status: string
  config_dirty: boolean
  container_spec: ProjectContainerSpec
  created_at: string
  updated_at: string
}

export interface ProjectCreatePayload {
  name: string
  description?: string
  default_template?: string | null
  default_llm_profile?: string | null
  container_spec?: Partial<ProjectContainerSpec> | null
  auto_start?: boolean
}

export interface ProjectUpdatePayload {
  name?: string
  description?: string
  default_template?: string | null
  default_llm_profile?: string | null
  container_spec?: Partial<ProjectContainerSpec> | null
}

export interface ProjectWorkspaceView {
  task_dir: string
  shared_dir: string
  container_workspace: string
  container_share: string
  directories: string[]
  external_cli_cmd: string
}

export type ProjectDetailResponse = ProjectView & {
  workspace: ProjectWorkspaceView
  container_session: SessionDetailResponse | null
}

export interface ContainerActionResponse {
  project_id: string
  session_id: string
  container_id: string | null
  container_name: string
  status: string
  gpu_ids: string[]
  config_dirty: boolean
  detail: string
  error: string | null
}

export interface ProposalView {
  id: string
  project_id: string
  title: string
  doc_path: string
  status: string
  created_at: string
}

export interface SessionView {
  id: string
  project_id: string
  source_proposal_id: string | null
  parent_exp_id: string | null
  pipeline_run_id: string | null
  container_id: string | null
  status: string
  workspace_path: string | null
  created_at: string
  updated_at: string
}

export interface EffectiveConfigView {
  container_name?: string
  image?: string | null
  gpu_ids?: string[]
  shm_size?: string
  mem_limit?: string | null
  timeout_sec?: number
  shell_prefix?: string
  default_cwd?: string
  proxy?: ContainerProxyConfig
  security_flags?: string[]
  mounts?: MountRule[]
  env?: Record<string, string>
  [key: string]: unknown
}

export type SessionDetailResponse = SessionView & {
  effective_config: EffectiveConfigView
  workspace: Record<string, unknown>
  gpu_ids: string[]
  allow_shell: boolean
}

export interface SessionCreateRequest {
  template?: string | null
  source_proposal_id?: string | null
  parent_exp_id?: string | null
  pipeline_run_id?: string | null
  image?: string | null
  gpu_ids?: string[]
  shm_size?: string | null
  mem_limit?: string | null
  shell_prefix?: string | null
  proxy?: Partial<ContainerProxyConfig> | null
  env?: Record<string, string> | null
}

export interface SessionStopResponse {
  session_id: string
  status: string
  container_id: string | null
  released_gpus: string[]
  workspace_kept: boolean
}

// ---------------------------------------------------------------------------
// 时间线 / docker exec 任务
// ---------------------------------------------------------------------------
export interface TimelineEventView {
  id: string
  project_id: string
  session_id: string | null
  event_type: string
  payload: Record<string, unknown>
  created_at: string
}

export interface ExecTaskView {
  id: string
  session_id: string
  source_role?: string | null
  command: string
  cwd: string
  status: string
  exit_code: number | null
  log_path: string | null
  pgid: number | null
  started_at: string | null
  finished_at: string | null
  created_at: string
}

export interface TaskSnapshot {
  task_id: string
  session_id: string
  project_id: string | null
  source_role?: string | null
  command: string
  cwd: string
  status: string
  exit_code: number | null
  pgid: number | null
  log_path: string | null
  next_offset: number
  tail: string
  started_at: string | null
  finished_at: string | null
}

export interface TaskLogsResponse {
  task_id: string
  status: string
  exit_code: number | null
  log_path: string | null
  data: string
  offset: number
  next_offset: number
  eof: boolean
  size: number
}

export interface TaskKillResult {
  task_id: string
  status: string
  exit_code: number | null
  pgid: number | null
  terminated: boolean
  signal: string | null
  reason: string
}

// ---------------------------------------------------------------------------
// 文件工具
// ---------------------------------------------------------------------------
export interface ViewFileResult {
  path: string
  start_line: number
  end_line: number
  total_lines: number
  truncated: boolean
  size_bytes: number
  content: string
}

export interface ApplyPatchResult {
  path: string
  created: boolean
  diff: string
  lines_before: number
  lines_after: number
  commit_sha: string | null
  snapshot_skipped_reason: string | null
}

export interface FindEntry {
  path: string
  size_bytes: number
  is_dir: boolean
}

export interface FindResult {
  pattern: string
  root: string
  entries: FindEntry[]
  truncated: boolean
}

export interface GrepMatch {
  path: string
  line_number: number
  text: string
}

export interface GrepResult {
  pattern: string
  root: string
  engine: string
  matches: GrepMatch[]
  truncated: boolean
}

export interface RollbackResult {
  commit_sha: string
  head_sha: string | null
  removed_untracked: boolean
  output: string
}

// ---------------------------------------------------------------------------
// Paper Factory 流水线 / 26 子 Agent / 逐角色参数 / 手动对话模式 / CoE 审计
// ---------------------------------------------------------------------------
export type AgentGroupKey = 'ideation' | 'coding' | 'review' | 'writing'
export type AgentWorkspaceScope = 'research' | 'experiment' | 'both'
export type AgentModelSource = 'session_override' | 'global_default' | 'fallback' | 'unbound'

export interface AgentRoleParamConfig {
  system_prompt: string
  temperature: number
  max_tokens: number
}

export interface AgentRoleView {
  role_id: string
  display_name: string
  stage: number
  stage_label: string
  group: AgentGroupKey
  group_label: string
  workspace_scope: AgentWorkspaceScope
  description: string
  default_system_prompt: string
  default_temperature: number
  default_max_tokens: number
}

export interface AgentGroupView {
  key: AgentGroupKey
  label: string
  role_ids: string[]
}

export interface AgentStageView {
  stage: number
  label: string
  role_ids: string[]
}

export interface AgentRoleBindingView {
  role_id: string
  display_name: string
  stage: number
  group: AgentGroupKey
  llm_profile_name: string | null
  model: string
  provider: string
  has_api_key: boolean
  source: AgentModelSource
  configured_profile_name?: string | null
  configured_profile_disabled?: boolean
  fallback_reason?: string | null
  system_prompt: string
  temperature: number
  max_tokens: number
  prompt_overridden: boolean
}

export interface AgentRoleListResponse {
  items: AgentRoleView[]
  count: number
  groups: AgentGroupView[]
  stages: AgentStageView[]
  bindings: Record<string, string | null>
  role_params: Record<string, Partial<AgentRoleParamConfig>>
  default_binding: string | null
  profiles: string[]
  profile_items?: LLMProfileView[]
}

export interface AgentModelBindingsUpdate {
  bindings?: Record<string, string | null> | null
  group_bindings?: Record<string, string | null> | null
  role_params?: Record<string, Partial<AgentRoleParamConfig> | null> | null
  replace?: boolean
}

export interface AgentModelBindingsResponse {
  bindings: Record<string, string | null>
  role_params: Record<string, Partial<AgentRoleParamConfig>>
  default_binding: string | null
  profiles: string[]
  profile_items?: LLMProfileView[]
  items: AgentRoleBindingView[]
}

export interface PipelineBudgetConfig {
  max_limitation_rounds: number
  n_seed: number
  n_eng: number
  n_0: number
  max_evolve_rounds: number
  n_k: number
  n_e: number
  target_good_ideas: number
  h_best: number
  n_abl: number
  review_accept_threshold: number
  n_peer: number
  n_meta: number
  max_total_agent_calls: number
  /** R5（§3.8）：整个 run 的美元上限；0 = 不限（生产建议 20） */
  max_cost_usd: number
  /** R5：可选的阶段级美元上限（key = stage 号） */
  max_cost_usd_per_stage?: Record<number, number>
  /** R5：单步 token 上限；0 = 不限 */
  max_tokens_per_step: number
  /** R5：整个 run 的 token 上限（R2B `goal.token_budget` 的来源）；0 = 不限 */
  max_tokens_total: number
  /** R5：整个 run 的墙钟上限，秒（R2B `goal.time_budget_sec` 的来源）；0 = 不限 */
  max_wall_clock_sec: number
}

export type PipelineExecutionMode = 'auto' | 'manual'

export type PipelineStatus =
  | 'pending'
  | 'running'
  | 'awaiting_review'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'no_improvement'
  /** R2B：goal=blocked 的 run 级投影（需要用户干预才能继续） */
  | 'blocked'
  /** R2B：goal=usage_limited / budget_limited 的 run 级投影 */
  | 'budget_exhausted'

export interface AgentChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  created_at: string
  model?: string
  execution_kind?: 'live' | 'simulation'
  revised?: boolean
}

export interface PipelineStepArtifact {
  step_id: string
  step_index: number
  stage: number
  role_id: string
  role_display_name: string
  llm_profile_name: string
  model: string
  model_source: string
  execution_kind: 'live' | 'simulation'
  verdict: string
  output_type: string
  output_summary: Record<string, unknown>
  output: Record<string, unknown>
  duration_ms: number
  created_at: string
  updated_at: string
  conversation: AgentChatMessage[]
  /** R2 B 波：本步工具调用记录（只增字段；旧客户端忽略未知字段） */
  tool_calls?: PipelineToolCallView[]
  /** R2 B 波：本步累计 LLM usage（只增字段） */
  usage?: LlmUsageView
  /** R2 B 波：Agent 工具循环轮数（只增字段） */
  turns?: number
  /** R4：本步所属作用域（idea_id 或 `__run__`；只增字段，旧记录缺省） */
  scope_key?: string
  /** R4：本步对应的 attempt 序号（只增字段） */
  attempt_no?: number
  /** R5（§3.8）：本步 prompt/completion/cached token 与美元成本（只增字段） */
  prompt_tokens?: number
  completion_tokens?: number
  cached_tokens?: number
  cost_usd?: number
  /** R5：成本是否来自「未知模型 → default 计价」的估算 */
  cost_estimated?: boolean
  /** R5（§3.1）：本步装配后的估算 token 与压缩次数 */
  context_estimated_tokens?: number
  compactions?: number
  /** Runner 层：本步外部 CLI 诊断元数据（只增字段） */
  runner_meta?: PipelineRunnerMetaView
  /** Phase 2/3：本步外部 CLI 的原生会话 id（`codex` thread / `claude` session / `dsh` session） */
  cli_session_id?: string | null
}

/**
 * Runner 层：本步外部 CLI 执行诊断元数据（只增字段）。
 * `repro_command` 是**严格脱敏**后的等效复现命令（绝不含 api_key / 桥接 token）。
 */
export interface PipelineRunnerMetaView {
  kind: string
  /** 路由来源：`role` / `group` / `default` / `env` / `default_fallback` … */
  source: string
  execution_target: 'host_workspace' | 'in_container'
  model?: string | null
  /** `in_container` 时的真实容器名/ID（解析不到为 null） */
  container_ref?: string | null
  step_key: string
  prompt_path: string
  result_path: string
  repro_command?: string | null
  warning?: string | null
  recorded_at?: string | null
  /**
   * Phase 5 · 步骤级 Git 快照（安全模型第 4 层）。
   * `refs/pf/snapshots/<run>/<step>`：本步执行**前**的非侵入式快照，可一键回滚到这里。
   */
  pre_snapshot_ref?: string | null
  /** 本步执行后相对快照的改动规模（`git diff --stat`，排除 `.pf/`；无改动为 null） */
  post_diff_stat?: string | null
}

/** `GET /api/v1/pipelines/:runId/steps/:stepId/cli-artifacts` 的单个文件视图 */
export interface PipelineStepCliArtifactFileView {
  /** 相对工作区的路径（`.pf/runs/.../prompt.md`） */
  path: string
  content: string
  size: number
  /** 超过 200KB 上限被截断（前端提示"仅显示前 200KB"） */
  truncated: boolean
}

/** Phase 5 · `POST /api/v1/pipelines/:runId/steps/:stepId/rollback` 的返回 */
export interface PipelineStepRollbackResponse {
  ok: boolean
  step_id: string
  /** 回滚目标（`refs/pf/snapshots/<run>/<step>`） */
  snapshot_ref: string
  /** 回滚前的保险快照（当前脏状态），没有脏改动时为 null */
  safety_ref: string | null
  /** 被恢复内容 / 被删除（快照后新增）的路径 */
  restored_paths: string[]
  removed_paths: string[]
}

/** 「查看 CLI 任务包」：脱敏复现命令 + prompt.md / result.json 原文（不存在为 null） */
export interface PipelineStepCliArtifactsResponse {
  run_id: string
  step_id: string
  runner_meta: PipelineRunnerMetaView | null
  prompt: PipelineStepCliArtifactFileView | null
  result: PipelineStepCliArtifactFileView | null
}

/** R2 B 波：步骤内的单条工具调用记录（前端只读视图，只增字段） */
export interface PipelineToolCallView {
  call_id: string
  name: string
  arguments: Record<string, unknown>
  ok: boolean
  duration_ms: number
  turn?: number
  exit_code?: number | null
  truncated?: boolean
  spill_path?: string
  hint?: string
  error?: string
  error_kind?: string
  data?: Record<string, unknown>
  policy?: { decision: string; justification?: string }
}

/** R2 B 波：步骤累计 LLM usage（前端只读视图，只增字段） */
export interface LlmUsageView {
  input_tokens: number
  output_tokens: number
  cached_input_tokens?: number
  reasoning_tokens?: number
  cache_creation_input_tokens?: number
}

export interface PipelineLogEntry {
  seq: number
  timestamp: string
  stage: number
  role_id: string | null
  level: 'info' | 'stream' | 'tool' | 'verdict' | 'warn' | 'error'
  message: string
}

export interface PipelineView {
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
  /** R4：1 = 旧流程（只读推进：可继续/取消，不新建）；2 = 声明式解释器 */
  workflow_version?: number
}

export interface PipelineStageProgressView {
  stage: number
  label: string
  status: string
  active: boolean
  entered: number
  active_role: string | null
  detail: string
}

export interface PipelineProgressView {
  stages: PipelineStageProgressView[]
  current_stage: number
  limitations: number
  seed_ideas: number
  good_ideas: number
  eliminated_ideas: number
  best_review_score: number | null
  agent_calls: number
  total_agent_budget: number
  loop_counters: Record<string, number>
  h_best_id: string | null
  h_best_title: string | null
  finished_reason: string | null
}

export interface PipelineEventView {
  id: string
  event_type: string
  payload: Record<string, unknown>
  created_at: string
}

/**
 * R3 · 指标台账条目（§3.2；宿主解析器是唯一写者，Claim 永远不能写进这里）
 * 字段与 `server/evidence/types.ts::MetricRecord` 一一对应。
 */
export interface PipelineMetricView {
  metric_id: string
  pipeline_id?: string
  idea_id?: string | null
  attempt_id: string
  name: string
  value: number
  higher_is_better: boolean
  split: string
  seed: number | null
  config_hash: string
  code_git_sha: string
  protocol_hash: string
  source: 'stdout_marker' | 'metrics_file'
  source_ref: string
  created_at: string
}

export interface CoeCitationCheck {
  ref_id: string
  title: string
  venue: string
  verified: boolean
  note: string
}

export interface CoeMethodCodeAlignment {
  component: string
  paper_claim: string
  code_symbol: string
  aligned: boolean
  note: string
}

export interface CoeAuditReport {
  generated_at: string
  draft_title: string
  draft_word_count: number
  draft_sections: Record<string, string>
  ablation_metrics: Record<string, number>
  citation_checks: CoeCitationCheck[]
  method_code_alignments: CoeMethodCodeAlignment[]
  integrity_passed: boolean
  issues: string[]
  /** R3：以下字段由宿主计算（只增字段，旧记录可能缺省） */
  numbers_found?: number
  numbers_aligned?: number
  unmatched_numbers?: Array<{ raw: string; context: string }>
  citation_verified?: number
  citation_unverified?: number
  /** computed = 由台账计算；legacy = 旧 run 无台账，跳过数字对齐 */
  generated_by?: 'computed' | 'legacy'
}

// ---------------------------------------------------------------------------
// R2B · goal / plan / steer 视图（只增字段）
// ---------------------------------------------------------------------------

export type GoalStatusView =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'usage_limited'
  | 'budget_limited'
  | 'complete'

export type AcceptanceKindView =
  | 'node_succeeded'
  | 'metric_at_least'
  | 'integrity_passed'
  | 'user_approved'

export interface PipelineAcceptanceCriterionView {
  id: string
  kind: AcceptanceKindView
  spec: Record<string, unknown>
  satisfied: boolean
  satisfied_by?: string
}

/** 线程级 goal（宿主维护；模型只能声明完成/阻塞） */
export interface PipelineGoalView {
  goal_id: string
  pipeline_id: string
  objective: string
  status: GoalStatusView
  acceptance: PipelineAcceptanceCriterionView[]
  token_budget: number | null
  tokens_used: number
  time_budget_sec: number | null
  time_used_seconds: number
  created_at: string
  updated_at: string
}

export interface PipelinePlanItemView {
  step: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface PipelineTurnInputView {
  input_id: string
  kind: 'user_message' | 'system_note' | 'goal_update'
  text: string
  consumed: boolean
  created_at?: string
}

export interface PipelineInputRequest {
  text: string
  kind?: 'user_message' | 'system_note' | 'goal_update'
}

// ---------------------------------------------------------------------------
// R4 · 控制面视图（§3.5 / §3.6；只增字段）
// ---------------------------------------------------------------------------

export type IdeaScopeStatusView =
  | 'seed'
  | 'coding'
  | 'good'
  | 'ablation'
  | 'selected'
  | 'eliminated'
  | 'documented'

/** 每个想法一个作用域单元（R8 并行分支的单元） */
export interface IdeaScopeStateView {
  idea_id: string
  title: string
  status: IdeaScopeStatusView
  eliminate_reason?: string
  best_git_sha?: string
  best_metrics?: PipelineMetricView[]
  /** per-idea 循环计数（key = `${loop_id}::${idea_id}`） */
  loops: Record<string, number>
}

/** attempt 记录（`pipeline_attempts` 行；D14 断点续跑的可见证据） */
export interface PipelineAttemptView {
  attempt_id: string
  pipeline_id: string
  node_id: string
  scope_key: string
  attempt_no: number
  status: 'running' | 'succeeded' | 'failed' | 'interrupted' | 'superseded'
  started_at: string
  finished_at?: string | null
  error?: string | null
  transition_json?: string | null
  step_id?: string | null
  git_sha_before?: string | null
  git_sha_after?: string | null
  tool_call_count?: number
  usage_json?: string | null
}

export interface PipelineInputResponse {
  run_id: string
  input_id: string
  kind: 'user_message' | 'system_note' | 'goal_update'
  /** 是否重开了同一 attempt（手动模式 awaiting_review） */
  reopened: boolean
  queue_length: number
  status: PipelineStatus
}

/** R5（§3.9）：上下文层的只读摘要（**不返回全文**） */
export interface PipelineContextLayerView {
  id: string
  priority: number
  tokens: number
  bytes: number
  preview: string
}

/** R5：一步的上下文快照摘要（`GET /api/v1/pipelines/:id/context/:step_id`） */
export interface PipelineContextSnapshotView {
  step_id: string
  role_id: string | null
  estimated_tokens: number
  budget: {
    window: number
    reserve_output: number
    compact_threshold: number
    hard_limit: number
  }
  compactions: number
  /** 'none' | 'summary' | 'reset' */
  compaction_mode: string
  dropped: Array<{ layer: string; reason: string; bytes: number; spill_ref?: string }>
  layers: PipelineContextLayerView[]
  created_at: string
}

export interface PipelineStateSnapshot {
  status: PipelineStatus
  execution_mode: PipelineExecutionMode
  current_stage: number
  current_role: string | null
  step_mode: boolean
  limitations: { verified?: boolean; limitations?: unknown[] } | null
  seed_ideas: unknown[]
  good_ideas: unknown[]
  tested_ideas: unknown[]
  eliminated_ideas: unknown[]
  h_best: { idea_id?: string; title?: string; novelty_score?: number } | null
  best_artifact: { artifact_id?: string; primary_metric_value?: number; scope?: string } | null
  comparison: {
    strictly_better?: boolean
    baseline_metric_value?: number
    candidate_metric_value?: number
    delta?: number
  } | null
  peer_reviews: Array<{ score?: number; decision?: string; weaknesses?: string[] }>
  meta_reviews: Array<{ decision?: string; score?: number; rationale?: string }>
  integrity: { passed?: boolean; issues?: string[] } | null
  coe_audit: CoeAuditReport | null
  loops: Record<string, number>
  total_agent_calls: number
  stage_status: Record<string, string>
  finished_reason: string | null
  failed_role_id: string | null
  error_message: string | null
  /** R2B：goal 镜像（宿主维护的状态机与预算用量） */
  goal?: PipelineGoalView | null
  /** R2B：最近一次 update_plan 的镜像（前端展示 plan 进度） */
  plan?: PipelinePlanItemView[]
  /** R2B：goal 注入差量签名（只在 status/acceptance/budget 变化时重新注入） */
  goal_context_signature?: string | null
  /** R2B：宿主记录的显式用户批准（acceptance: user_approved 用） */
  goal_approvals?: string[]
  /** R3：指标台账镜像（宿主解析器写入；只增字段，旧记录缺省为空） */
  metric_ledger?: PipelineMetricView[]
  // ---------------------------------------------------------------------
  // R4（§3.4 / §3.5 / §3.9；只增字段，旧记录缺省）
  // ---------------------------------------------------------------------
  /** R4：idea 作用域状态（每个想法一个作用域单元） */
  idea_scopes?: IdeaScopeStateView[]
  /** R4：h_best 数组（`h_best` 仍指向第一个，兼容旧前端） */
  h_best_list?: Array<{ idea_id?: string; title?: string; novelty_score?: number }>
  /** R4：节点运行时状态缓存（key = `${node_id}::${scope_key}`） */
  node_status?: Record<string, string>
  /** R4：`loop_back.resume_chain` 的落地 */
  node_resume?: Record<string, string[]>
  /** R4：当前作用域（idea_id 或 `__run__`） */
  current_scope_key?: string
  /** R4：手动模式延后执行的 `goto`（`advance` 时再落地） */
  deferred_goto?: { nodes: string[]; reason: string; chain?: boolean } | null
  /** R4：审稿轮次用尽后被标记（元评审必须看到） */
  low_score?: boolean
  /** R5（§3.9）：每步上下文层摘要（只读，不含全文；供 `GET /pipelines/:id/context/:step_id`） */
  context_snapshots?: Record<string, PipelineContextSnapshotView>
  /** R5（§3.5）：项目指令各文件的 sha 快照（变更 → 推 `project_instructions_changed`） */
  project_instruction_shas?: Record<string, string>
  /** R5（§3.8）：已推送过的预算预警（`max_cost_usd@0.7` 形式，防重复告警） */
  budget_warned?: string[]
  /** R8（§3.9）：`idea_selector` 的成本权衡说明（空 = 未说明，UI 标“未说明成本”） */
  cost_efficiency_note?: string | null
}

export interface PipelineDetailResponse extends PipelineView {
  budget: PipelineBudgetConfig
  stub_script: Record<string, unknown>
  overrides: Record<string, string | null>
  prompt_overrides: Record<string, Partial<AgentRoleParamConfig>>
  global_bindings: Record<string, string | null>
  agent_models: AgentRoleBindingView[]
  linked_session: SessionDetailResponse | null
  steps: PipelineStepArtifact[]
  logs_count: number
  state: PipelineStateSnapshot
  progress: PipelineProgressView
  events: PipelineEventView[]
  /** R2B：goal 视图（只增字段） */
  goal?: PipelineGoalView | null
  /** R2B：plan 进度镜像（只增字段） */
  plan?: PipelinePlanItemView[]
  /** R2B：steer 队列里未消费的输入条数（只增字段） */
  pending_input_count?: number
  /** R2B：运行档位（approval_policy / sandbox_mode，只增字段） */
  runtime_profile?: { approval_policy: string; sandbox_mode: string; name?: string }
  /** R4：attempt 列表（节点/作用域/断点续跑证据；只增字段） */
  attempts?: PipelineAttemptView[]
  /** Runner 层：本流水线的 Runner 覆盖（`{default, groups, roles}`；只增字段） */
  runner_overrides?: AgentRunnerOverridesView
}

export interface PipelineListResponse {
  items: PipelineView[]
  total: number
  limit: number
  offset: number
}

export interface PipelineContainerBindingInput {
  mode: 'project_container' | 'auto_create' | 'bind_existing' | 'none'
  template?: string | null
  image?: string | null
  gpu_ids?: string[]
  existing_session_id?: string | null
}

export interface PipelineCreateRequest {
  title: string
  problem_statement?: string
  execution_mode?: PipelineExecutionMode
  step_mode?: boolean
  budget_config?: Partial<PipelineBudgetConfig> | null
  agent_model_overrides?: Record<string, string | null> | null
  prompt_overrides?: Record<string, Partial<AgentRoleParamConfig>> | null
  /** Runner 层：单条流水线的 Runner 覆盖（`{default, groups, roles}`；`null` = 清空） */
  runner_overrides?: AgentRunnerOverridesView | null
  container_binding?: PipelineContainerBindingInput | null
  stub_script?: Record<string, unknown> | null
}

export interface PipelineUpdateRequest {
  title?: string
  problem_statement?: string
  execution_mode?: PipelineExecutionMode
  step_mode?: boolean
  budget_config?: Partial<PipelineBudgetConfig> | null
  /** Runner 层：单条流水线的 Runner 覆盖（`null` = 清空，回到配置中心默认） */
  runner_overrides?: AgentRunnerOverridesView | null
}

export interface PipelineRestartRequest {
  auto_start?: boolean
  clean_code_workspace?: boolean
}

export interface PipelineAgentModelsPatch {
  overrides?: Record<string, string | null> | null
  group_overrides?: Record<string, string | null> | null
  prompt_overrides?: Record<string, Partial<AgentRoleParamConfig> | null> | null
  reset?: boolean
  /** Runner 层：单条流水线的 Runner 覆盖（`null` = 清空，回到配置中心默认） */
  runner_overrides?: AgentRunnerOverridesView | null
}

// ---------------------------------------------------------------------------
// Runner 层（CLI-Only 执行引擎）：默认 Claude Code / Codex / DSH / Antigravity / 自定义 CLI
// ---------------------------------------------------------------------------

/** 已实现（可路由）的 Runner 种类；`claude_code` 是默认引擎 */
export type AgentRunnerKindView =
  | 'codex'
  | 'claude_code'
  | 'dsh'
  | 'antigravity'
  | 'custom_cli'
export type AgentRunnerExecutionTargetView = 'host_workspace' | 'in_container'
export type AgentRunnerSandboxView = 'read_only' | 'workspace_write' | 'danger_full_access'

export interface AgentRunnerConfigView {
  kind: AgentRunnerKindView
  execution_target?: AgentRunnerExecutionTargetView
  binary?: string
  extra_args?: string[]
  command_template?: string
  /** 敏感键（key/token/secret）在读取时脱敏为 `***`；写回 `***` 开头的值会被忽略 */
  env_overrides?: Record<string, string>
  sandbox?: AgentRunnerSandboxView
}

/** 单条流水线的 Runner 覆盖（`null` = 显式清空该槽位） */
export interface AgentRunnerOverridesView {
  default?: AgentRunnerConfigView | null
  groups?: Record<string, AgentRunnerConfigView | null>
  roles?: Record<string, AgentRunnerConfigView | null>
}

export interface AgentRunnerProbeFeaturesView {
  host_workspace: boolean
  in_container: boolean
  structured_output: boolean
  streaming_events: boolean
  local_model_env: boolean
  sandbox_control: boolean
}

export interface AgentRunnerProbeView {
  kind: string
  display_name: string
  available: boolean
  binary: string | null
  version: string | null
  message?: string
  features: AgentRunnerProbeFeaturesView
  checked_at: string
}

/** `GET /api/v1/projects/:projectId/runners/probe` —— **项目容器内**的 CLI 探测结果 */
export interface ProjectRunnerProbeResponse {
  container_running: boolean
  /** 容器名（缺省为 Docker ID）；容器不存在时为 null */
  container_ref: string | null
  container_name: string | null
  /** 面向用户的一行说明（未启动/未就绪的原因） */
  detail: string
  /** 容器未运行时为空数组 */
  items: AgentRunnerProbeView[]
}

/** 全局 Runner 绑定状态（`default` = 默认槽位，`groups`/`roles` = 覆盖） */
export interface AgentRunnerConfigStateView {
  default: AgentRunnerConfigView
  groups: Record<string, AgentRunnerConfigView>
  roles: Record<string, AgentRunnerConfigView>
}

export interface AgentRunnerConfigResponse extends AgentRunnerConfigStateView {
  kinds: string[]
  planned_kinds: string[]
  /** `PAPER_FACTORY_DEFAULT_RUNNER` 的生效值（null = 未设置） */
  env_default: string | null
}

export interface AgentRunnerConfigUpdate {
  default?: AgentRunnerConfigView | null
  groups?: Record<string, AgentRunnerConfigView | null> | null
  roles?: Record<string, AgentRunnerConfigView | null> | null
  /** true = 先清空全部分组/角色绑定再写入 */
  replace?: boolean
}

export interface AgentRunnerListResponse {
  items: AgentRunnerProbeView[]
  kinds: string[]
  planned_kinds: string[]
  bindings: AgentRunnerConfigStateView
  env_default: string | null
}

export interface PipelineAgentModelsResponse {
  run_id: string
  overrides: Record<string, string | null>
  prompt_overrides: Record<string, Partial<AgentRoleParamConfig>>
  /** Runner 层：本流水线的 Runner 覆盖（只增字段） */
  runner_overrides?: AgentRunnerOverridesView
  affected_roles: string[]
  items: AgentRoleBindingView[]
}

export interface StepChatRequest {
  message: string
  revise_output?: boolean
}

export interface StepChatResponse {
  run_id: string
  step: PipelineStepArtifact
  reply: AgentChatMessage
}

// ---------------------------------------------------------------------------
// R6b · 策略审计与人工审批视图（只增）
// ---------------------------------------------------------------------------

export type PolicyDecisionKind = 'exec' | 'network' | 'write' | 'approval'
export type PolicyDecisionValue = 'allow' | 'prompt' | 'forbidden' | 'approved' | 'denied'

/** `GET /api/v1/pipelines/:runId/policy-decisions` 的一行（`policy_decisions` 表投影） */
export interface PolicyDecisionView {
  decision_id: string
  pipeline_id: string
  step_id: string | null
  tool_call_id: string | null
  kind: PolicyDecisionKind
  /** 命令 / 域名 / 路径 */
  subject: string
  decision: PolicyDecisionValue
  matched_rule: string | null
  justification: string | null
  scope: 'once' | 'run' | 'rule' | null
  decided_by: 'policy' | 'user' | 'timeout'
  /** 只增：决定时扮演的角色（老库为空） */
  role_id?: string | null
  created_at: string
}

export interface PolicyDecisionListResponse {
  items: PolicyDecisionView[]
  total: number
  limit: number
}

export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'timeout'
export type ApprovalDecisionChoice = 'allow_once' | 'allow_for_run' | 'allow_rule' | 'deny'

/** `approvals` 表 + 进程内等待状态的投影 */
export interface ApprovalView {
  approval_id: string
  pipeline_id: string
  node_id: string
  step_id: string | null
  tool_call_id: string
  kind: 'exec' | 'network' | 'write_outside_profile' | 'long_running'
  payload: { cmd?: string; domain?: string; path?: string; estimated_duration_ms?: number }
  justification: string
  matched_rule: string | null
  signature: string | null
  created_at: string
  expires_at: string
  status: ApprovalStatus
  decision: string | null
  scope: string | null
  decided_by: string | null
  decided_at: string | null
}

export interface ApprovalListResponse {
  items: ApprovalView[]
  pending: number
}

/** `POST /api/v1/share/pull|push` 的返回（宿主侧搬运） */
export interface ShareTransferResponse {
  ok: boolean
  bytes: number
  files: number
  remote_path?: string
  local_path?: string
}

// ---------------------------------------------------------------------------
// R6 · Agent 会话控制台（`/api/v1/agent-sessions`，字段以 `server/routes/agentSessions.ts`
//      + `server/agent/session/manager.ts` 的 `SessionView` 为准）
// ---------------------------------------------------------------------------
export type AgentSessionStatus =
  | 'created'
  | 'running'
  | 'idle'
  | 'awaiting_input'
  | 'paused'
  | 'stopped'
  | 'failed'

/** attached = 编排驱动；standalone = 脱离编排单独驱动 */
export type AgentSessionMode = 'attached' | 'standalone'

/**
 * 控制面动作（`POST /:id/<action>`；`start/resume/pause/stop/restart/input` 与 `lifecycle.ts`
 * 的 `SessionAction` 同集合，`approve/reject` 是「节点审批台」新增的两个门控动作）。
 */
export type AgentSessionAction =
  | 'start'
  | 'resume'
  | 'pause'
  | 'stop'
  | 'restart'
  | 'input'
  | 'approve'
  | 'reject'

export type AgentSessionInputKind = 'user_message' | 'system_note' | 'goal_update'

export interface AgentSessionUsage {
  input_tokens: number
  output_tokens: number
  tool_calls: number
  wall_ms: number
}

export interface AgentSessionBudget {
  max_tokens?: number | null
  max_wall_ms?: number | null
  max_tool_calls?: number | null
}

/** 会话视图（不含 transcript；`allowed_actions` 是按钮灰度的唯一真相） */
export interface AgentSessionView {
  session_id: string
  id: string
  pipeline_id: string | null
  project_id: string
  stage: number
  role_id: string
  node_id: string | null
  scope_key: string | null
  attempt_no: number | null
  parent_session_id: string | null
  mode: AgentSessionMode
  status: AgentSessionStatus
  execution_mode: string | null
  runtime_profile: string | null
  workspace_path: string | null
  container_id: string | null
  /** Runner 层：本会话生效的执行引擎（CLI-Only，缺省 `codex`） */
  runner_kind?: string | null
  /** Phase 2/3：CLI 原生会话 id（`codex` thread / `claude` session / `dsh` session） */
  cli_session_id?: string | null
  /** Phase 2/3：该 `cli_session_id` 归属的 CLI（切引擎后不回填给别的 CLI） */
  cli_runner_kind?: string | null
  /** Runner 层：执行位置（`host_workspace` / `in_container`） */
  execution_target?: string | null
  budget: AgentSessionBudget | null
  usage: AgentSessionUsage
  turn_count: number
  created_at: string
  updated_at: string
  closed_at: string | null
  /** `pause` 已请求但当前 turn 未收尾（不硬杀） */
  pause_requested: boolean
  in_flight: boolean
  last_event_seq: number
  allowed_actions: AgentSessionAction[]
}

export interface AgentSessionConcurrencySnapshot {
  running?: number
  max_concurrency?: number
  queued?: number
  [key: string]: unknown
}

export interface AgentSessionListResponse {
  items: AgentSessionView[]
  total: number
  concurrency: AgentSessionConcurrencySnapshot
}

export interface AgentSessionMessageView {
  message_id: string
  seq: number
  role: string
  /** text | tool_call | tool_result | compaction | review_gate */
  kind: string | null
  content: string
  created_at: string
}

export interface AgentSessionMessagesResponse {
  session_id: string
  items: AgentSessionMessageView[]
  total: number
  has_more: boolean
  next_before_seq: number | null
}

export interface AgentSessionCreatePayload {
  project_id: string
  role_id: string
  stage: number
  /** attached 必填 */
  pipeline_id?: string | null
  node_id?: string | null
  scope_key?: string | null
  attempt_no?: number | null
  mode?: AgentSessionMode
  workspace_path?: string | null
  container_id?: string | null
  execution_mode?: string | null
  runtime_profile?: string | null
  /** Runner 层：本会话显式绑定的执行引擎（缺省 = 按全局 Runner 路由解析，默认 claude_code） */
  runner?: AgentRunnerConfigView | null
}

export interface AgentSessionCreateResponse {
  session: AgentSessionView
}

/** `POST /:id/input` 的返回（`deferred` = 当前 turn 的 drain 点生效） */
export interface AgentSessionInputResponse {
  session_id: string
  input_id: string
  kind: AgentSessionInputKind
  queued: boolean
  deferred: boolean
  /** true = 因为这条输入立即开了一个 turn */
  started_turn: boolean
  drained_at: string | null
  queue_length: number
  status: AgentSessionStatus
  action: 'input'
}

export interface AgentSessionActionResponse {
  session: AgentSessionView
  action: AgentSessionAction
  /** 仅 `pause` 返回 */
  pause_requested?: boolean
}

export interface AgentSessionStopResponse {
  session: AgentSessionView
  already_stopped: boolean
  kill_container_procs: { killed: number; skipped: boolean; reason?: string } | null
  action: 'stop'
}

export interface AgentSessionRestartResponse {
  session: AgentSessionView
  previous_session_id: string
  copied_messages: number
  workspace_reset: boolean
  action: 'restart'
}

/** `POST /:id/approve` 里回传的 run 摘要（只有 id + status，够刷新顶部状态条） */
export interface AgentSessionRunRef {
  id: string
  status: string
}

/**
 * `POST /:id/approve`（body `{}`）的返回。
 *
 * 409 = `not_attached`（会话没挂在编排上）/ `not_awaiting_input`（当前不在等待审批），404 = 会话不存在。
 * `next_session` 非空表示下一节点会话已经就绪，前端可直接切过去。
 */
export interface AgentSessionApproveResponse {
  ok: boolean
  approved: boolean
  session: AgentSessionView
  run: AgentSessionRunRef
  next_session: AgentSessionView | null
}

/**
 * `POST /:id/reject`（body `{note?}`）的返回。
 *
 * `session` 是退回后新建（或复用）的重做会话，`previous_session_id` 指向被退回的那个。
 */
export interface AgentSessionRejectResponse {
  ok: boolean
  rejected: boolean
  previous_session_id: string
  session: AgentSessionView
  run: AgentSessionRunRef
}


/** R5 才把审批归属到会话；当前服务端固定返回空数组 + `pending:0` */
export interface AgentSessionApprovalsResponse {
  items: ApprovalView[]
  pending: number
  session_id: string
}

// ---------------------------------------------------------------------------
// R6 · 会话事件流 WS（`GET /api/v1/agent-sessions/:id/events/ws?from_seq=`）
// 帧协议见 `server/agent/session/wsEvents.ts`
// ---------------------------------------------------------------------------
export interface AgentSessionSnapshotFrame {
  type: 'snapshot'
  session: AgentSessionView
  last_seq: number
}

export interface AgentSessionEventFrame {
  type: 'event'
  seq: number
  /** session_created | session_status | session_restarted | user_input_queued | turn_started | turn_finished | error | assistant_delta */
  event_type: string
  payload: Record<string, unknown>
  at: string
}

export interface AgentSessionHeartbeatFrame {
  type: 'heartbeat'
  ts: number
}

export interface AgentSessionErrorFrame {
  type: 'error'
  message: string
}

export type AgentSessionServerFrame =
  | AgentSessionSnapshotFrame
  | AgentSessionEventFrame
  | AgentSessionHeartbeatFrame
  | AgentSessionErrorFrame

export type AgentSessionClientFrame =
  | { type: 'ping' }
  | { type: 'subscribe'; from_seq: number }

// ---------------------------------------------------------------------------
// Phase 3 · UCIP（Unified CLI Interaction Protocol）事件类型
//
// 与 `server/agent/runners/ucip.ts` 的 13 类 `cli.*` 帧**严格一致**：后端把它们经
// `AgentSessionEventBus`（WS `event` 帧）下发，前端 `ucipReducer.ts` 归约成块级视图。
// 高频增量（thinking / assistant delta / exec output）只广播、不进断线回放缓冲。
// ---------------------------------------------------------------------------
export type UcipPlanStatus = 'pending' | 'in_progress' | 'completed'
export type UcipDiffAction = 'create' | 'modify' | 'delete'
export type UcipApprovalKind = 'shell' | 'file'
export type UcipApprovalDecision = 'allow_once' | 'allow_session' | 'deny'
export type UcipUsageSource = 'gateway' | 'cli'

export interface UcipPlanItem {
  id: string
  text: string
  status: UcipPlanStatus
}

export interface UcipTurnStartedEvent {
  type: 'cli.turn.started'
  turn: number
  runner_kind: string
  model: string | null
  cli_session_id: string | null
}

export interface UcipThinkingDeltaEvent {
  type: 'cli.thinking.delta'
  delta: string
  elapsed_ms?: number
}

export interface UcipPlanUpdatedEvent {
  type: 'cli.plan.updated'
  items: UcipPlanItem[]
}

export interface UcipExecStartedEvent {
  type: 'cli.tool.exec.started'
  call_id: string
  command: string
  cwd?: string
}

export interface UcipExecOutputEvent {
  type: 'cli.tool.exec.output'
  call_id: string
  stream: 'stdout' | 'stderr'
  chunk: string
}

export interface UcipExecFinishedEvent {
  type: 'cli.tool.exec.finished'
  call_id: string
  exit_code: number | null
  ok: boolean
  duration_ms: number
}

export interface UcipFileDiffEvent {
  type: 'cli.file.diff'
  call_id: string
  path: string
  action: UcipDiffAction
  diff?: string
}

export interface UcipApprovalRequestedEvent {
  type: 'cli.approval.requested'
  approval_id: string
  kind: UcipApprovalKind
  summary: string
  detail?: string
}

export interface UcipApprovalResolvedEvent {
  type: 'cli.approval.resolved'
  approval_id: string
  kind: UcipApprovalKind
  summary: string
  decision?: UcipApprovalDecision
  feedback?: string
}

/** Phase 6 · `pf_report_blocked` 的会话侧回执（前端渲染阻塞卡片） */
export interface UcipBlockedEvent {
  type: 'cli.blocked'
  reason: string
  category?: string
  suggested_action?: string | null
  role_id?: string | null
  stage?: number | null
  at?: string
}

export interface UcipAssistantDeltaEvent {
  type: 'cli.assistant.delta'
  text: string
}

export interface UcipAssistantCompletedEvent {
  type: 'cli.assistant.completed'
  text: string
}

export interface UcipTurnUsageEvent {
  type: 'cli.turn.usage'
  input_tokens: number
  output_tokens: number
  cached_input_tokens?: number
  context_window?: number
  source: UcipUsageSource
}

export interface UcipTurnCompletedEvent {
  type: 'cli.turn.completed'
  ok: boolean
  cli_session_id: string | null
  duration_ms: number
  error?: string
}

export type UcipEvent =
  | UcipTurnStartedEvent
  | UcipThinkingDeltaEvent
  | UcipPlanUpdatedEvent
  | UcipExecStartedEvent
  | UcipExecOutputEvent
  | UcipExecFinishedEvent
  | UcipFileDiffEvent
  | UcipApprovalRequestedEvent
  | UcipApprovalResolvedEvent
  | UcipBlockedEvent
  | UcipAssistantDeltaEvent
  | UcipAssistantCompletedEvent
  | UcipTurnUsageEvent
  | UcipTurnCompletedEvent

export type UcipEventType = UcipEvent['type']

/** 高频增量：只广播、不进断线回放缓冲（与后端 `UCIP_TRANSIENT_TYPES` 一致） */
export const UCIP_TRANSIENT_TYPES: ReadonlySet<string> = new Set<string>([
  'cli.assistant.delta',
  'cli.thinking.delta',
  'cli.tool.exec.output',
])

/** `PATCH /api/v1/agent-sessions/:id/runner` 的返回（含已写入 transcript 的交接摘要） */
export interface AgentSessionRunnerSwitchResponse {
  session: AgentSessionView
  previous_runner_kind: string
  handoff: {
    digest: string
    goal: string
    recent_count: number
    git_status: string
    git_diff_stat: string
  } | null
}

/** `POST /api/v1/agent-sessions/:id/interrupt` 的返回（不销毁会话） */
export interface AgentSessionInterruptResponse {
  session: AgentSessionView
  interrupted: boolean
  action: 'interrupt'
}

// ---------------------------------------------------------------------------
// Phase 3 · CLI 原生 TUI 接管 WS（`GET /api/v1/agent-sessions/:id/tui/ws`）
// 帧协议与容器终端一致（下行 ready / data / exit / error / heartbeat，上行 input / resize / ping）
// ---------------------------------------------------------------------------
export interface AgentTuiReadyFrame {
  type: 'ready'
  term_id: string
  shell: string
  cols: number
  rows: number
  tty: boolean
  kind?: string
  label?: string
  resume?: boolean
  cli_session_id?: string | null
}

export interface AgentTuiDataFrame {
  type: 'data'
  data: string
}

export interface AgentTuiExitFrame {
  type: 'exit'
  code: number | null
}

export interface AgentTuiErrorFrame {
  type: 'error'
  message: string
}

export interface AgentTuiHeartbeatFrame {
  type: 'heartbeat'
  ts: number
}

export type AgentTuiServerFrame =
  | AgentTuiReadyFrame
  | AgentTuiDataFrame
  | AgentTuiExitFrame
  | AgentTuiErrorFrame
  | AgentTuiHeartbeatFrame

// ---------------------------------------------------------------------------
// Phase 7 · CLI 运行时只读可观测性（`GET /api/v1/system/cli-runtime`）
// ---------------------------------------------------------------------------

export interface SystemGatewayRecentEvent {
  at: string
  kind: 'llm' | 'mcp'
  /** 模型名或 MCP 工具名 */
  target: string
  status: number
  latency_ms: number
  session_id?: string | null
}

export interface SystemGatewayLlmStats {
  total_requests: number
  success_requests: number
  error_requests: number
  rate_limited_429: number
  total_input_tokens: number
  total_output_tokens: number
}

export interface SystemGatewayMcpStats {
  total_calls: number
  error_calls: number
  by_tool: Record<string, number>
}

/** 网关关闭时只有 `{ running: false }`，其余字段一律可选 */
export interface SystemGatewayStatsView {
  running: boolean
  host?: string
  port?: number
  started_at?: string
  uptime_ms?: number
  active_tokens?: number
  llm?: SystemGatewayLlmStats
  mcp?: SystemGatewayMcpStats
  recent_events?: SystemGatewayRecentEvent[]
}

export interface SystemToolingBinaryView {
  name: string
  available: boolean
  path: string | null
  version: string | null
  /** 默认必需项（claude / node）；可选项缺失不影响 ready */
  required: boolean
}

export interface SystemToolingView {
  root_dir: string
  exists: boolean
  bin_dir: string
  container_mount_path: string
  ready: boolean
  node_available: boolean
  setup_command: string
  message: string
  binaries: SystemToolingBinaryView[]
}

export interface SystemRuntimePolicyView {
  profile_env: string
  approval_policy: string
  sandbox_mode: string
  /** `true` = 人工档位，`pf_request_approval` 会真的挂起等点击 */
  mcp_approval_suspends: boolean
  mcp_approval_timeout_ms: number
}

export interface SystemDefaultRunnerView {
  kind: string
  execution_target: string | null
  sandbox: string | null
  env_default: string | null
}

export interface SystemCliRuntimeView {
  gateway: SystemGatewayStatsView
  tooling: SystemToolingView
  runtime_policy: SystemRuntimePolicyView
  default_runner: SystemDefaultRunnerView
  generated_at: string
}

// ---------------------------------------------------------------------------
// Phase 8 · 一键诊断快照（`GET /api/v1/system/cli-diagnostics`）
// ---------------------------------------------------------------------------

/** 会话摘要：**只有**这几个字段（不含消息正文 / 环境变量 / 令牌） */
export interface SystemCliDiagnosticsSessionRow {
  session_id: string
  mode: string
  runner_kind: string
  status: string
  input_tokens: number
  output_tokens: number
}

export interface SystemCliDiagnosticsView {
  version: string
  node_version: string
  platform: string
  generated_at: string
  /** 与 `/api/v1/system/cli-runtime` 同源 */
  cli_runtime: SystemCliRuntimeView
  active_sessions_summary: {
    total: number
    by_status: Record<string, number>
    by_runner: Record<string, number>
    sessions: SystemCliDiagnosticsSessionRow[]
  }
}
