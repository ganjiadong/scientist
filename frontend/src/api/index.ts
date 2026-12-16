/** 后端 API 端点（全部同源，支持动态 IP 白名单与双通道 WebSocket）。 */

import { request } from './client'
import type {
  AgentModelBindingsResponse,
  AgentModelBindingsUpdate,
  AgentRoleListResponse,
  AgentRunnerConfigResponse,
  AgentRunnerConfigUpdate,
  AgentRunnerListResponse,
  ApplyPatchResult,
  ContainerActionResponse,
  ContainerBaselineConfig,
  ContainerTemplateView,
  ExecTaskView,
  FindResult,
  GpuLeaseView,
  GrepResult,
  HealthResponse,
  ListResponse,
  LLMProfilePayload,
  LLMProfileView,
  LlmProbeRequest,
  LlmProbeResponse,
  LlmTestRequest,
  LlmTestResponse,
  MeResponse,
  MountRule,
  PagedResponse,
  PipelineAgentModelsPatch,
  PipelineAgentModelsResponse,
  PipelineCreateRequest,
  PipelineDetailResponse,
  PipelineExecutionMode,
  PipelineListResponse,
  PipelineLogEntry,
  PipelineRestartRequest,
  PipelineUpdateRequest,
  PipelineInputRequest,
  PipelineInputResponse,
  PipelineView,
  ProjectCreatePayload,
  ProjectDetailResponse,
  ProjectRunnerProbeResponse,
  PipelineStepRollbackResponse,
  PipelineStepCliArtifactsResponse,
  ProjectUpdatePayload,
  ProjectView,
  ProposalView,
  RollbackResult,
  SecurityPolicyUpdate,
  SecurityPolicyView,
  SessionCreateRequest,
  SessionDetailResponse,
  SessionStopResponse,
  SessionView,
  StepChatRequest,
  StepChatResponse,
  StorageLayoutView,
  SystemCliDiagnosticsView,
  SystemCliRuntimeView,
  TaskKillResult,
  TaskLogsResponse,
  TaskSnapshot,
  TimelineEventView,
  ViewFileResult,
} from './types'

// ---------------------------------------------------------------------------
// 系统 / 健康 / 访问控制
// ---------------------------------------------------------------------------
export const fetchHealth = () => request<HealthResponse>('/api/v1/health')

/** Phase 7 · CLI 运行时只读状态（统一网关指标 / 宿主机 `.tooling` / 审批档位） */
export const fetchSystemCliRuntime = () =>
  request<SystemCliRuntimeView>('/api/v1/system/cli-runtime')

/** Phase 8 · 一键诊断快照（严格脱敏：版本 + 运行时视图 + 会话摘要） */
export const fetchCliDiagnostics = () =>
  request<SystemCliDiagnosticsView>('/api/v1/system/cli-diagnostics')

export const fetchGpuLeases = () => request<GpuLeaseView>('/api/v1/gpu-leases')

export const fetchMe = () => request<MeResponse>('/api/v1/auth/me')

export const fetchSecurityPolicy = () => request<SecurityPolicyView>('/api/v1/config/security')

export const updateSecurityPolicy = (payload: SecurityPolicyUpdate) =>
  request<SecurityPolicyView>('/api/v1/config/security', {
    method: 'PUT',
    json: payload,
  })

export const fetchStorageLayout = () => request<StorageLayoutView>('/api/v1/config/storage')

export const fetchContainerBaseline = () =>
  request<ContainerBaselineConfig>('/api/v1/config/container-baseline')

export const saveContainerBaseline = (payload: Partial<ContainerBaselineConfig>) =>
  request<ContainerBaselineConfig>('/api/v1/config/container-baseline', {
    method: 'PUT',
    json: payload,
  })

export const findShareFiles = (globPattern = '*', relDir = '.', maxResults = 400) =>
  request<FindResult>('/api/v1/storage/share/files/find', {
    method: 'POST',
    json: { glob_pattern: globPattern, rel_dir: relDir, max_results: maxResults },
  })

export const viewShareFile = (relPath: string, startLine = 1, endLine = 2000) =>
  request<ViewFileResult>('/api/v1/storage/share/files/view', {
    method: 'POST',
    json: { rel_path: relPath, start_line: startLine, end_line: endLine },
  })

// ---------------------------------------------------------------------------
// 项目（1:1 任务目录 & Docker 容器） / 方案 / 时间线
// ---------------------------------------------------------------------------
export const listProjects = (limit = 200) =>
  request<PagedResponse<ProjectView>>('/api/v1/projects', { query: { limit } })

export const createProject = (payload: ProjectCreatePayload) =>
  request<ProjectDetailResponse>('/api/v1/projects', { method: 'POST', json: payload })

export const getProject = (projectId: string) =>
  request<ProjectDetailResponse>(`/api/v1/projects/${projectId}`)

export const updateProject = (projectId: string, payload: ProjectUpdatePayload) =>
  request<ProjectDetailResponse>(`/api/v1/projects/${projectId}`, {
    method: 'PATCH',
    json: payload,
  })

export const startProjectContainer = (projectId: string) =>
  request<ContainerActionResponse>(`/api/v1/projects/${projectId}/container/start`, {
    method: 'POST',
  })

export const stopProjectContainer = (projectId: string) =>
  request<ContainerActionResponse>(`/api/v1/projects/${projectId}/container/stop`, {
    method: 'POST',
  })

export const rebuildProjectContainer = (projectId: string) =>
  request<ContainerActionResponse>(`/api/v1/projects/${projectId}/container/rebuild`, {
    method: 'POST',
  })

/** `GET /api/v1/projects/:projectId/runners/probe`（容器内 CLI 探测；容器未运行返回 items: []） */
export const probeProjectContainerRunners = (projectId: string) =>
  request<ProjectRunnerProbeResponse>(`/api/v1/projects/${projectId}/runners/probe`)

export const deleteProject = (projectId: string) =>
  request<{ detail: string; deleted_project_id: string }>(`/api/v1/projects/${projectId}`, {
    method: 'DELETE',
  })

export const listProposals = (projectId: string, limit = 200) =>
  request<PagedResponse<ProposalView>>(`/api/v1/projects/${projectId}/proposals`, {
    query: { limit },
  })

export const createProposal = (
  projectId: string,
  payload: { title: string; doc_path?: string; status?: string },
) =>
  request<ProposalView>(`/api/v1/projects/${projectId}/proposals`, {
    method: 'POST',
    json: payload,
  })

export const updateProposal = (
  projectId: string,
  proposalId: string,
  payload: { title?: string; doc_path?: string; status?: string },
) =>
  request<ProposalView>(`/api/v1/projects/${projectId}/proposals/${proposalId}`, {
    method: 'PATCH',
    json: payload,
  })

export const deleteProposal = (projectId: string, proposalId: string) =>
  request<{ detail: string }>(`/api/v1/projects/${projectId}/proposals/${proposalId}`, {
    method: 'DELETE',
  })

export const listTimeline = (
  projectId: string,
  params: { sessionId?: string | null; limit?: number; offset?: number } = {},
) =>
  request<PagedResponse<TimelineEventView>>(`/api/v1/projects/${projectId}/timeline`, {
    query: {
      session_id: params.sessionId ?? undefined,
      limit: params.limit ?? 100,
      offset: params.offset ?? 0,
    },
  })

// ---------------------------------------------------------------------------
// 实验会话与容器
// ---------------------------------------------------------------------------
export const listSessions = (projectId: string, limit = 50) =>
  request<PagedResponse<SessionView>>(`/api/v1/projects/${projectId}/sessions`, {
    query: { limit },
  })

export const getSession = (sessionId: string) =>
  request<SessionDetailResponse>(`/api/v1/sessions/${sessionId}`)

export const createSession = (projectId: string, payload: SessionCreateRequest) =>
  request<SessionDetailResponse>(`/api/v1/projects/${projectId}/sessions`, {
    method: 'POST',
    json: payload,
  })

export const stopSession = (
  sessionId: string,
  payload: { timeout_sec?: number; remove_container?: boolean; keep_workspace?: boolean } = {},
) =>
  request<SessionStopResponse>(`/api/v1/sessions/${sessionId}/stop`, {
    method: 'POST',
    json: { timeout_sec: 10, remove_container: false, keep_workspace: true, ...payload },
  })

export const deleteSession = (sessionId: string) =>
  request<SessionStopResponse>(`/api/v1/sessions/${sessionId}`, { method: 'DELETE' })

export const listSessionTasks = (sessionId: string, limit = 50, offset = 0) =>
  request<PagedResponse<ExecTaskView>>(`/api/v1/sessions/${sessionId}/tasks`, {
    query: { limit, offset },
  })

// ---------------------------------------------------------------------------
// 命令执行与任务日志
// ---------------------------------------------------------------------------
export interface ExecPayload {
  cmd: string
  cwd?: string
  wait_ms?: number
  timeout_sec?: number
  source_role?: string
  env_override?: Record<string, string>
  shell_prefix?: string
}

export const execCommand = (sessionId: string, payload: ExecPayload) =>
  request<TaskSnapshot>(`/api/v1/sessions/${sessionId}/exec`, { method: 'POST', json: payload })

export const killTask = (taskId: string, graceSec = 5) =>
  request<TaskKillResult>(`/api/v1/tasks/${taskId}/kill`, {
    method: 'POST',
    query: { grace_sec: graceSec },
  })

export const fetchTaskLogs = (taskId: string, offset = 0, limit = 1024 * 1024) =>
  request<TaskLogsResponse>(`/api/v1/tasks/${taskId}/logs`, { query: { offset, limit } })

export function taskLogsSocketUrl(
  taskId: string,
  fromOffset: number | null,
  tailBytes = 204800,
): string {
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
  const params = new URLSearchParams()
  if (fromOffset === null) {
    params.set('tail_bytes', String(tailBytes))
  } else {
    params.set('offset', String(fromOffset))
  }
  return `${protocol}://${window.location.host}/api/v1/tasks/${taskId}/logs/ws?${params.toString()}`
}

// ---------------------------------------------------------------------------
// 文件工具：容器实验区
// ---------------------------------------------------------------------------
export const containerViewFile = (
  sessionId: string,
  relPath: string,
  startLine = 1,
  endLine = 2000,
) =>
  request<ViewFileResult>(`/api/v1/sessions/${sessionId}/files/view`, {
    method: 'POST',
    json: { rel_path: relPath, start_line: startLine, end_line: endLine },
  })

export interface PatchPayload {
  rel_path: string
  search_block: string
  replace_block: string
  create_if_missing: boolean
}

export const containerPatchFile = (sessionId: string, payload: PatchPayload) =>
  request<ApplyPatchResult>(`/api/v1/sessions/${sessionId}/files/patch`, {
    method: 'POST',
    json: payload,
  })

export const containerFindFiles = (sessionId: string, globPattern = '*', relDir = '.', maxResults = 400) =>
  request<FindResult>(`/api/v1/sessions/${sessionId}/files/find`, {
    method: 'POST',
    json: { glob_pattern: globPattern, rel_dir: relDir, max_results: maxResults },
  })

export const containerGrep = (sessionId: string, pattern: string, relDir = '.') =>
  request<GrepResult>(`/api/v1/sessions/${sessionId}/files/grep`, {
    method: 'POST',
    json: { pattern, rel_dir: relDir, max_results: 200 },
  })

export const containerRollback = (sessionId: string, commitSha: string) =>
  request<RollbackResult>(`/api/v1/sessions/${sessionId}/files/rollback`, {
    method: 'POST',
    json: { commit_sha: commitSha, remove_untracked: true },
  })

// Host research workspace endpoints removed; all operations execute inside 1:1 project containers (/workspace).

// ---------------------------------------------------------------------------
// 配置中心
// ---------------------------------------------------------------------------
export const listLlmProfiles = () =>
  request<ListResponse<LLMProfileView>>('/api/v1/config/llm-profiles')

export const saveLlmProfile = (name: string, payload: LLMProfilePayload) =>
  request<LLMProfileView>(`/api/v1/config/llm-profiles/${encodeURIComponent(name)}`, {
    method: 'PUT',
    json: payload,
  })

export const setLlmProfileEnabled = (name: string, enabled: boolean) =>
  request<LLMProfileView>(`/api/v1/config/llm-profiles/${encodeURIComponent(name)}/enabled`, {
    method: 'PATCH',
    json: { enabled },
  })

export const duplicateLlmProfile = (name: string, newName?: string) =>
  request<LLMProfileView>(`/api/v1/config/llm-profiles/${encodeURIComponent(name)}/duplicate`, {
    method: 'POST',
    json: newName ? { name: newName } : {},
  })

export const testLlmProfile = (payload: LlmTestRequest) =>
  request<LlmTestResponse>('/api/v1/config/llm-profiles/test', {
    method: 'POST',
    json: payload,
  })

/** 探测端点可用模型列表与自动识别的上下文窗口（POST /api/v1/config/llm-profiles/probe） */
export const probeLlmProfile = (payload: LlmProbeRequest) =>
  request<LlmProbeResponse>('/api/v1/config/llm-profiles/probe', {
    method: 'POST',
    json: payload,
  })

export const deleteLlmProfile = (name: string) =>
  request<{ detail: string }>('/api/v1/config/llm-profiles', {
    method: 'DELETE',
    query: { name },
  })

// ---------------------------------------------------------------------------
// Runner 层（可插拔执行引擎）：能力探测 + 全局运行时配置
// ---------------------------------------------------------------------------
/** `GET /api/v1/runners`：6 种 Runner 的实时探测结果 + 当前绑定 */
export const fetchRunners = () => request<AgentRunnerListResponse>('/api/v1/runners')

/** `GET /api/v1/config/runners`：全局默认 / 分组 / 单角色的 Runner 绑定 */
export const fetchRunnerConfig = () =>
  request<AgentRunnerConfigResponse>('/api/v1/config/runners')

/** `PUT /api/v1/config/runners`：保存 Runner 绑定（`null` 槽位 = 清空） */
export const saveRunnerConfig = (payload: AgentRunnerConfigUpdate) =>
  request<AgentRunnerConfigResponse>('/api/v1/config/runners', {
    method: 'PUT',
    json: payload,
  })

export type TemplatePayload = {
  image?: string
  gpu_ids?: string[]
  shm_size?: string
  mem_limit?: string | null
  timeout_sec?: number
  shell_prefix?: string
  default_cwd?: string
  mounts?: MountRule[]
  env?: Record<string, string>
  secret_env?: Record<string, string>
}

export const listTemplates = () =>
  request<ListResponse<ContainerTemplateView>>('/api/v1/config/templates')

export const saveTemplate = (name: string, payload: TemplatePayload) =>
  request<ContainerTemplateView>(`/api/v1/config/templates/${encodeURIComponent(name)}`, {
    method: 'PUT',
    json: payload,
  })

export const deleteTemplate = (name: string) =>
  request<{ detail: string }>('/api/v1/config/templates', {
    method: 'DELETE',
    query: { name },
  })

// ---------------------------------------------------------------------------
// 阶段4：子 Agent 角色 / 全局模型映射 / 流水线 / 手动对话 / 实时日志
// ---------------------------------------------------------------------------
export const fetchAgentRoles = () => request<AgentRoleListResponse>('/api/v1/agent/roles')

export const saveAgentModelBindings = (payload: AgentModelBindingsUpdate) =>
  request<AgentModelBindingsResponse>('/api/v1/config/agent-models', {
    method: 'PUT',
    json: payload,
  })

export const listPipelines = (projectId: string, limit = 50) =>
  request<PipelineListResponse>(`/api/v1/projects/${projectId}/pipelines`, {
    query: { limit },
  })

export const createPipeline = (projectId: string, payload: PipelineCreateRequest) =>
  request<PipelineDetailResponse>(`/api/v1/projects/${projectId}/pipelines`, {
    method: 'POST',
    json: payload,
  })

export const getPipeline = (runId: string, eventsLimit = 400) =>
  request<PipelineDetailResponse>(`/api/v1/pipelines/${runId}`, {
    query: { events_limit: eventsLimit },
  })

/**
 * `GET /api/v1/pipelines/:runId/steps/:stepId/cli-artifacts`
 * （外部 CLI 步骤的 prompt.md / result.json 原文 + 脱敏复现命令）
 */
export const fetchStepCliArtifacts = (runId: string, stepId: string) =>
  request<PipelineStepCliArtifactsResponse>(
    `/api/v1/pipelines/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/cli-artifacts`,
  )

/**
 * Phase 5 · `POST /api/v1/pipelines/:runId/steps/:stepId/rollback`
 * （把工作区恢复到该步执行前的 Git 快照；`safety_ref` 是回滚前的保险快照）
 */
export const rollbackPipelineStep = (runId: string, stepId: string) =>
  request<PipelineStepRollbackResponse>(
    `/api/v1/pipelines/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/rollback`,
    { method: 'POST' },
  )

export type PipelineAction = 'start' | 'pause' | 'resume' | 'step' | 'advance' | 'cancel' | 'retry'

export const controlPipeline = (runId: string, action: PipelineAction) =>
  request<PipelineView>(`/api/v1/pipelines/${runId}/${action}`, { method: 'POST' })

export const updatePipeline = (runId: string, payload: PipelineUpdateRequest) =>
  request<PipelineDetailResponse>(`/api/v1/pipelines/${runId}`, {
    method: 'PATCH',
    json: payload,
  })

export const deletePipeline = (runId: string) =>
  request<{ detail: string; deleted_run_id: string }>(`/api/v1/pipelines/${runId}`, {
    method: 'DELETE',
  })

export const restartPipeline = (runId: string, payload: PipelineRestartRequest = {}) =>
  request<PipelineDetailResponse>(`/api/v1/pipelines/${runId}/restart`, {
    method: 'POST',
    json: payload,
  })

export const pipelineFindFiles = (
  runId: string,
  globPattern = '*',
  relDir = '.',
  maxResults = 400,
) =>
  request<FindResult>(`/api/v1/pipelines/${runId}/files/find`, {
    method: 'POST',
    json: { glob_pattern: globPattern, rel_dir: relDir, max_results: maxResults },
  })

export const pipelineViewFile = (
  runId: string,
  relPath: string,
  startLine = 1,
  endLine = 2000,
) =>
  request<ViewFileResult>(`/api/v1/pipelines/${runId}/files/view`, {
    method: 'POST',
    json: { rel_path: relPath, start_line: startLine, end_line: endLine },
  })

export const pipelinePatchFile = (runId: string, payload: PatchPayload) =>
  request<ApplyPatchResult>(`/api/v1/pipelines/${runId}/files/patch`, {
    method: 'POST',
    json: payload,
  })

export const pipelineGrep = (runId: string, pattern: string, relDir = '.') =>
  request<GrepResult>(`/api/v1/pipelines/${runId}/files/grep`, {
    method: 'POST',
    json: { pattern, rel_dir: relDir, max_results: 200 },
  })

export const patchPipelineMode = (runId: string, executionMode: PipelineExecutionMode) =>
  request<PipelineView>(`/api/v1/pipelines/${runId}/mode`, {
    method: 'PATCH',
    json: { execution_mode: executionMode },
  })

export const patchPipelineAgentModels = (runId: string, payload: PipelineAgentModelsPatch) =>
  request<PipelineAgentModelsResponse>(`/api/v1/pipelines/${runId}/agent-models`, {
    method: 'PATCH',
    json: payload,
  })

export const chatPipelineStep = (runId: string, stepId: string, payload: StepChatRequest) =>
  request<StepChatResponse>(`/api/v1/pipelines/${runId}/steps/${encodeURIComponent(stepId)}/chat`, {
    method: 'POST',
    json: payload,
  })

/** R2B · steer：投递用户输入（手动模式 awaiting_review 时会重开同一 attempt） */
export const submitPipelineInput = (runId: string, payload: PipelineInputRequest) =>
  request<PipelineInputResponse>(`/api/v1/pipelines/${runId}/input`, {
    method: 'POST',
    json: payload,
  })

export const fetchPipelineLogs = (runId: string, fromSeq = 0) =>
  request<{ items: PipelineLogEntry[]; next_seq: number }>(`/api/v1/pipelines/${runId}/logs`, {
    query: { from_seq: fromSeq },
  })

export function pipelineLogsSocketUrl(runId: string, fromSeq = 0): string {
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${protocol}://${window.location.host}/api/v1/pipelines/${runId}/logs/ws?from_seq=${fromSeq}`
}

// ---------------------------------------------------------------------------
// R6b · 策略审计 / 人工审批 / /share 显式搬运
// ---------------------------------------------------------------------------
import type {
  ApprovalDecisionChoice,
  ApprovalListResponse,
  ApprovalView,
  PolicyDecisionListResponse,
  ShareTransferResponse,
} from './types'

export const fetchPolicyDecisions = (runId: string, limit = 200) =>
  request<PolicyDecisionListResponse>(`/api/v1/pipelines/${runId}/policy-decisions`, {
    query: { limit },
  })

export const fetchRunApprovals = (runId: string) =>
  request<ApprovalListResponse>(`/api/v1/pipelines/${runId}/approvals`)

export const decideRunApproval = (
  runId: string,
  approvalId: string,
  payload: { decision: ApprovalDecisionChoice; note?: string },
) =>
  request<{ ok: boolean; approval: ApprovalView }>(
    `/api/v1/pipelines/${runId}/approvals/${encodeURIComponent(approvalId)}/decision`,
    { method: 'POST', json: payload },
  )

export const pullSharePath = (payload: {
  remote_path: string
  local_path: string
  project_id?: string
}) => request<ShareTransferResponse>('/api/v1/share/pull', { method: 'POST', json: payload })

export const pushSharePath = (payload: {
  remote_path: string
  local_path: string
  project_id?: string
}) => request<ShareTransferResponse>('/api/v1/share/push', { method: 'POST', json: payload })
