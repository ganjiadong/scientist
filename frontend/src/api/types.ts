/**
 * 后端 API 契约（与 backend/app/api/schemas.py 一一对应）。
 * 所有时间字段都是 ISO8601 UTC 字符串。
 */

export interface HealthResponse {
  status: string
  sqlite_wal_enabled: boolean
  allowed_cidrs_count: number
  config_loaded: boolean
  journal_mode: string | null
  database: string | null
  version: string
}

export interface TokenResponse {
  access_token: string
  token_type: string
  expires_in: number
  expires_at: number
  subject: string
}

export interface MeResponse {
  authenticated: boolean
  subject: string
  issued_at: number
  expires_at: number
}

export interface GpuLeaseView {
  enabled: boolean
  owners: Record<string, string>
  leases: Record<string, string[]>
  devices: Array<Record<string, unknown>>
  device_count: number
}

// ---------------------------------------------------------------------------
// 配置中心
// ---------------------------------------------------------------------------
export interface LLMProfileView {
  name: string
  provider: string
  base_url: string
  api_key: string
  model: string
  http_proxy: string
  timeout_sec: number
  extra_params: Record<string, unknown>
}

/** 单条局部更新请求体（后端 ``LLMProfileUpsertRequest``：未传字段沿用现有值） */
export interface LLMProfilePayload {
  name?: string
  provider?: string
  base_url?: string
  api_key?: string
  model?: string
  http_proxy?: string
  timeout_sec?: number
  extra_params?: Record<string, unknown>
}

export type MountMode = 'ro' | 'rw'
export type MountLayer = 'dataset' | 'workspace' | 'cache'

export interface MountRule {
  host_path: string
  container_path: string
  mode: MountMode
  layer: MountLayer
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

/** 后端 422 挂载白名单越界的 detail 结构 */
export interface MountViolationDetail {
  message: string
  allowed_roots: string[]
  violations: Array<{
    template: string
    host_path: string
    container_path: string
    reason: string
  }>
}

// ---------------------------------------------------------------------------
// 项目 / 方案 / 会话
// ---------------------------------------------------------------------------
export interface ProjectView {
  id: string
  name: string
  description: string
  default_template: string | null
  default_llm_profile: string | null
  root_path: string
  created_at: string
  updated_at: string
}

export interface ProjectWorkspaceView {
  research_root: string
  experiments_root: string
  directories: string[]
}

export type ProjectDetailResponse = ProjectView & { workspace: ProjectWorkspaceView }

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
  container_id: string | null
  status: string
  workspace_path: string | null
  created_at: string
  updated_at: string
}

export interface EffectiveConfigView {
  image?: string | null
  gpu_ids?: string[]
  shm_size?: string
  mem_limit?: string | null
  timeout_sec?: number
  shell_prefix?: string
  default_cwd?: string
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
  image?: string | null
  gpu_ids?: string[]
  shell_prefix?: string | null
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
// 时间线 / 任务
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
// 阶段4：ScientistTwo 流水线 / 子 Agent 角色 / 会话内模型热切换
// ---------------------------------------------------------------------------
export type AgentGroupKey = 'ideation' | 'coding' | 'review' | 'writing'
export type AgentWorkspaceScope = 'research' | 'experiment' | 'both'
export type AgentModelSource = 'session_override' | 'global_default' | 'fallback' | 'unbound'

export interface AgentRoleView {
  role_id: string
  display_name: string
  stage: number
  stage_label: string
  group: AgentGroupKey
  group_label: string
  workspace_scope: AgentWorkspaceScope
  description: string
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

/** 某角色当前生效的模型绑定（`source` 标注：会话覆盖 / 全局默认 / 兜底） */
export interface AgentRoleBindingView {
  role_id: string
  display_name: string
  stage: number
  group: AgentGroupKey
  llm_profile_name: string | null
  model: string
  provider: string
  source: AgentModelSource
}

export interface AgentRoleListResponse {
  items: AgentRoleView[]
  count: number
  groups: AgentGroupView[]
  stages: AgentStageView[]
  bindings: Record<string, string | null>
  default_binding: string | null
  profiles: string[]
}

/** 全局默认映射更新：`null` 表示清除该键（回退到全局兜底） */
export interface AgentModelBindingsUpdate {
  bindings?: Record<string, string | null> | null
  group_bindings?: Record<string, string | null> | null
  replace?: boolean
}

export interface AgentModelBindingsResponse {
  bindings: Record<string, string | null>
  default_binding: string | null
  profiles: string[]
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
}

export type PipelineStatus =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'no_improvement'

export interface PipelineView {
  id: string
  project_id: string
  title: string
  problem_statement: string
  status: PipelineStatus
  current_stage: number
  current_role: string | null
  step_mode: boolean
  error_message: string | null
  created_at: string
  updated_at: string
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

/** 断点快照（`pipeline_runs.state_json` 的只读视图，前端只用到少数字段） */
export interface PipelineStateSnapshot {
  status: PipelineStatus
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
  comparison: { strictly_better?: boolean; delta?: number } | null
  peer_reviews: Array<{ score?: number; decision?: string }>
  meta_reviews: Array<{ decision?: string; score?: number }>
  integrity: { passed?: boolean; issues?: string[] } | null
  loops: Record<string, number>
  total_agent_calls: number
  stage_status: Record<string, string>
  finished_reason: string | null
  error_message: string | null
}

export interface PipelineDetailResponse extends PipelineView {
  budget: PipelineBudgetConfig
  stub_script: Record<string, unknown>
  overrides: Record<string, string | null>
  global_bindings: Record<string, string | null>
  agent_models: AgentRoleBindingView[]
  state: PipelineStateSnapshot
  progress: PipelineProgressView
  events: PipelineEventView[]
}

export interface PipelineListResponse {
  items: PipelineView[]
  total: number
  limit: number
  offset: number
}

export interface PipelineCreateRequest {
  title: string
  problem_statement?: string
  step_mode?: boolean
  budget_config?: Partial<PipelineBudgetConfig> | null
  agent_model_overrides?: Record<string, string | null> | null
  stub_script?: Record<string, unknown> | null
}

export interface PipelineAgentModelsPatch {
  overrides?: Record<string, string | null> | null
  group_overrides?: Record<string, string | null> | null
  reset?: boolean
}

export interface PipelineAgentModelsResponse {
  run_id: string
  overrides: Record<string, string | null>
  affected_roles: string[]
  items: AgentRoleBindingView[]
}
