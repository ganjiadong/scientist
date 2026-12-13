import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { ApprovalStore, decidePersistedApproval, type ApprovalChoice, type ApprovalRequest } from './policy/approvals'
import type { ApprovalRow } from './db'
import type { SessionApprovalDecision, SessionApprovalItem } from './agent/session/approvals'
import type { ApprovalView, PolicyDecisionView } from '../frontend/src/api/types'
import type { AgentShareCapability } from './agent/types'
import { resolveRuntimeProfile } from './agent/runtime/policy'
import { pullFromShare, pushToShare, type ShareTransferResult } from './shareTransfer'
import type {
  AgentGroupKey,
  AgentModelSource,
  AgentRoleBindingView,
  AgentRoleParamConfig,
  AgentRunnerConfigResponse,
  AgentRunnerConfigUpdate,
  AgentRunnerConfigView,
  CoeAuditReport,
  ContainerActionResponse,
  ContainerBaselineConfig,
  ContainerProxyConfig,
  ContainerTemplateView,
  EffectiveConfigView,
  ExecTaskView,
  FindEntry,
  FindResult,
  GpuLeaseView,
  LLMProfilePayload,
  LLMProfileView,
  PipelineCreateRequest,
  PipelineDetailResponse,
  PipelineInputResponse,
  PipelineAttemptView,
  PipelineStepArtifact,
  PipelineUpdateRequest,
  ProjectContainerSpec,
  ProjectCreatePayload,
  ProjectDetailResponse,
  ProjectUpdatePayload,
  ProjectView,
  ProposalView,
  SessionCreateRequest,
  SessionDetailResponse,
  SessionStopResponse,
  SessionView,
  StorageLayoutView,
  StoragePathStatus,
  TaskKillResult,
  TaskLogsResponse,
  TaskSnapshot,
  TimelineEventView,
  ViewFileResult,
} from '../frontend/src/api/types'
import type {
  AgentExecCapability,
  AgentExecLogChunk,
  AgentExecSnapshot,
  AgentExecStopResult,
  AgentWorkspaceLike,
} from './agent/types'
// Runner 层（可插拔执行引擎）：配置中心持久化 + 路由解析
import {
  envDefaultRunnerKind,
  normalizeRunnerScopeConfig,
  resolveRunnerRoute,
  runnersDisabled,
  RUNNER_DEFAULT_SCOPE_KEY,
  type RunnerRoute,
  type RunnerScopeConfig,
} from './agent/runners/routing'
import {
  AGENT_RUNNER_KINDS,
  DEFAULT_AGENT_RUNNER_CONFIG,
  isAgentRunnerKind,
  isPlannedRunnerKind,
  normalizeRunnerConfig,
  PLANNED_RUNNER_KINDS,
  type AgentRunnerConfig,
} from './agent/runners/types'
import { redactSecret } from './agent/runners/localModelEnv'
import {
  PipelineEventStore,
  syntheticEventsFromRecord,
  type PipelineEventEnvelope,
} from './telemetry/events'
import {
  ChangeLedger,
  diffLedgerAgainstGit,
  fileChangesFromToolCall,
  parseNumstat,
  runGitNumstat,
} from './telemetry/changeLedger'
import { collectMetricsSnapshot, renderMetrics } from './telemetry/metrics'
import {
  applyProjectionToState,
  projectLoops,
  projectRunState,
  projectSteps,
  projectToolCalls,
  sliceEvents,
  diffRecords,
  type ProjectedRunState,
} from './telemetry/projections'
import {
  reconcileInterruptedAttempts,
  runStartupReconcile,
  type ReconcileReport,
} from './telemetry/reconcile'
import { PaperFactoryDb, type DbProjectRow, type LegacyDiskState } from './db'
import {
  buildExternalCliBridgeCommand,
  buildSecurityFlagsList,
  DockerRuntime,
  type ContainerExecHandle,
} from './dockerRuntime'
import { DiskFileWorkspace, WorkspaceFileError } from './fileStore'
import { GpuMonitor } from './gpuMonitor'
import { type LlmCallConfig } from './llmClient'
import { asOutputTokenLimit, MAX_OUTPUT_TOKENS_LIMIT, resolveOutputMaxTokens } from './llm/maxTokens'
import { detectContextWindowForModel, probeEndpointModels } from './llm/probe'
import {
  ensureStorageLayout,
  getDataDir,
  isPathInside,
  readJsonSafe,
  type StorageLayout,
} from './persistence'
import {
  buildRoleManifest,
  PipelineEngine,
  type ContainerActionExecResult,
  type ContainerHookAction,
  type PipelineRecord,
  type ResolvedRoleExecution,
  type SerializedPipelineRecord,
} from './pipelineEngine'
// R4（§1 真实接线）：会话运行时（registry / runtime / manager / 事件总线）
import { AgentSessionEventBus } from './agent/session/events'
import { AgentSessionManager, type SessionStepBuildContext } from './agent/session/manager'
import { AgentSessionRegistry } from './agent/session/registry'
import type { AgentSessionRecord } from './agent/session/types'
import { createToolPolicy } from './policy'
import { budgetForRole, type AgentStepInput } from './agent/types'
import { AGENT_GROUP_VIEWS, AGENT_ROLES, DEFAULT_BINDING_KEY, ROLE_MAP } from './roles'

export const REDACTED_MARKER = '***REDACTED***'
const MAX_MEM_LOG_BYTES = 2 * 1024 * 1024
/** Runner 绑定的 scope_key 前缀（`agent_runner_config.scope_key`） */
export const RUNNER_GROUP_PREFIX = 'group:'
export const RUNNER_ROLE_PREFIX = 'role:'
/** 环境变量里看起来像密钥的键名（视图层脱敏判据） */
const SECRET_ENV_KEY_PATTERN = /(key|token|secret|password|passwd|credential)/i

function nowIso(): string {
  return new Date().toISOString()
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`
}

function defaultProxyConfig(): ContainerProxyConfig {
  return {
    http_proxy: (process.env.PAPER_FACTORY_DEFAULT_HTTP_PROXY ?? '').trim(),
    https_proxy: (process.env.PAPER_FACTORY_DEFAULT_HTTPS_PROXY ?? '').trim(),
    all_proxy: (process.env.PAPER_FACTORY_DEFAULT_ALL_PROXY ?? '').trim(),
    no_proxy:
      (process.env.PAPER_FACTORY_DEFAULT_NO_PROXY ?? '').trim() ||
      'localhost,127.0.0.1,host.docker.internal',
  }
}

function defaultBaselineConfig(): ContainerBaselineConfig {
  const pids = Number(process.env.PAPER_FACTORY_DEFAULT_PIDS_LIMIT ?? 512)
  return {
    default_proxy: defaultProxyConfig(),
    pids_limit: Number.isFinite(pids) ? Math.max(64, Math.min(8192, Math.round(pids))) : 512,
    drop_all_caps: true,
    no_new_privileges: true,
    add_host_gateway: true,
    default_shm_size: '16g',
    default_mem_limit: '64g',
    auto_start_on_project_create: true,
  }
}

function normalizeProxy(
  raw: Partial<ContainerProxyConfig> | undefined,
  fallback: ContainerProxyConfig,
): ContainerProxyConfig {
  return {
    http_proxy: raw?.http_proxy !== undefined ? String(raw.http_proxy).trim() : fallback.http_proxy,
    https_proxy:
      raw?.https_proxy !== undefined ? String(raw.https_proxy).trim() : fallback.https_proxy,
    all_proxy: raw?.all_proxy !== undefined ? String(raw.all_proxy).trim() : fallback.all_proxy,
    no_proxy: raw?.no_proxy !== undefined ? String(raw.no_proxy).trim() : fallback.no_proxy,
  }
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

export interface StoredProfile extends LLMProfileView {
  raw_api_key: string
}

export interface StoredTemplate extends ContainerTemplateView {
  raw_secret_env: Record<string, string>
}

export interface StoredProject extends ProjectView {
  taskWorkspace: DiskFileWorkspace
}

export interface StoredSession extends SessionView {
  effective_config: EffectiveConfigView
  gpu_ids: string[]
  allow_shell: boolean
  workspace: DiskFileWorkspace
}

export interface StoredTask extends ExecTaskView {
  project_id: string
  log_file_path: string
  logChunks: Buffer[]
  logSize: number
  listeners: Set<() => void>
  doneWaiters: Set<() => void>
  execHandle: ContainerExecHandle | null
}

export class HttpError extends Error {
  readonly status: number
  readonly detail: unknown
  constructor(status: number, detail: unknown) {
    super(typeof detail === 'string' ? detail : `HTTP ${status}`)
    this.status = status
    this.detail = detail
  }
}

/**
 * 端点 `max_tokens` 的保存校验（`PUT /api/v1/config/llm-profiles/:name` 的入参门）。
 *
 * - `undefined`：本次没提交 → 沿用旧值（不动库里的列）
 * - `null` / `''`：显式清除 → `null`（= 未设置，运行时按「窗口余量」封顶）
 * - 其余必须是 **≥1 的整数**，且不超过 `MAX_OUTPUT_TOKENS_LIMIT`（4_000_000，防手滑）；
 *   `0` / 负数 / `'abc'` / 超上限 → `HttpError(400)`
 *
 * 为什么在 store：`server.ts` 的 llm-profile 路由只做转发，错误中间件把
 * `HttpError.status` 原样映射成 HTTP 状态码 —— 校验放这里，其他入口也一并受管。
 */
export function normalizeProfileMaxTokens(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw === 'string' && raw.trim() === '') return null
  const n =
    typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN
  if (!Number.isFinite(n)) {
    throw new HttpError(400, `max_tokens 必须是 ≥1 的整数（收到 ${JSON.stringify(raw)}）`)
  }
  const value = Math.round(n)
  if (value < 1) {
    throw new HttpError(400, `max_tokens 必须是 ≥1 的整数（收到 ${JSON.stringify(raw)}）`)
  }
  if (value > MAX_OUTPUT_TOKENS_LIMIT) {
    throw new HttpError(
      400,
      `max_tokens 不能超过 ${MAX_OUTPUT_TOKENS_LIMIT}（收到 ${JSON.stringify(raw)}）`,
    )
  }
  return value
}

/**
 * `context_window` 的宽松读数：只认「有效正整数」，其余（undefined / null / 0 /
 * 负数 / 非数字字符串）一律当「没填」。保存路径用它判断「要不要自动探测」。
 */
export function asPositiveWindow(raw: unknown): number | null {
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw.trim())
        : Number.NaN
  if (!Number.isFinite(n)) return null
  const floored = Math.floor(n)
  return floored >= 1 ? floored : null
}

export class ScientistStore {
  readonly storageLayout: StorageLayout
  readonly dataDir: string
  readonly db: PaperFactoryDb
  readonly dockerRuntime = new DockerRuntime()
  readonly gpuMonitor = new GpuMonitor(2000)
  readonly profiles = new Map<string, StoredProfile>()
  readonly templates = new Map<string, StoredTemplate>()
  readonly agentBindings = new Map<string, string>()
  readonly roleParams = new Map<string, Partial<AgentRoleParamConfig>>()
  readonly projects = new Map<string, StoredProject>()
  readonly proposals = new Map<string, ProposalView>()
  readonly sessions = new Map<string, StoredSession>()
  /**
   * Runner 层（可插拔执行引擎）：配置中心的 Runner 绑定。
   * - `runnerDefault` = 全局默认槽位（`global.__default__`），缺省 `builtin`（零破坏）；
   * - `runnerGroups` / `runnerRoles` = 分组 / 单角色覆盖。
   */
  runnerDefault: AgentRunnerConfig = { ...DEFAULT_AGENT_RUNNER_CONFIG }
  readonly runnerGroups = new Map<string, AgentRunnerConfig>()
  readonly runnerRoles = new Map<string, AgentRunnerConfig>()
  readonly tasks = new Map<string, StoredTask>()
  readonly timeline: TimelineEventView[] = []
  readonly pipelines: PipelineEngine
  /**
   * R4（§1）· Agent 会话控制面（默认启用）。
   * `PAPER_FACTORY_AGENT_SESSIONS=0` 仍可退回旧路径（见 `pipelineEngine.agentSessions()`）。
   */
  readonly agentSessions: AgentSessionManager
  /** R6（§3.7.3）：审批缓存 + 落库（`approvals` 表） */
  readonly approvals: ApprovalStore
  /** R7（§3.2）：事件流（唯一真相的追加写入口；`pushEvent` 收敛到这里） */
  readonly events: PipelineEventStore
  /** R7（§3.5）：变更账本（run 级；进程内 + `file_changes` 表） */
  readonly changeLedger = new ChangeLedger()
  /**
   * R7（§3.3）：**读路径来源**（安全灰度）。
   * - `json`（默认）：读 `state_json`（双写仍在，回滚只需改环境变量）
   * - `events`：读事件流投影（`pipeline_events` → 投影）
   */
  readonly stateSource: 'json' | 'events'
  /** R7（§3.6）：启动 reconcile 报告（观测用） */
  startupReconcile: ReconcileReport | null = null
  baseline: ContainerBaselineConfig
  migratedFromJson: string | null = null
  private dirtyPipelineTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** R7（§3.2）：run 行尚未落库时积压的事件（按序补写，绝不丢） */
  private pendingEvents: Array<{
    pipelineId: string
    type: string
    payload: Record<string, unknown>
    ctx: { attempt_id: string | null; node_id: string | null; scope_key: string | null }
    createdAt?: string
    eventId?: string
  }> = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null

  constructor(dataDir?: string) {
    this.storageLayout = ensureStorageLayout()
    this.dataDir = dataDir ?? this.storageLayout.meta_dir ?? getDataDir()
    const dbPath = dataDir ? path.join(this.dataDir, 'paper_factory.db') : this.storageLayout.db_path
    this.db = new PaperFactoryDb(dbPath)
    // R7（§3.2）：事件流（大载荷 spill 到 `<dataDir>/spill/<pipeline_id>/`）
    this.events = new PipelineEventStore(this.db, {
      spillDir: path.join(this.dataDir, 'spill'),
    })
    // R7（§3.3）：读路径来源（默认 `json`；`events` 灰度用投影）
    this.stateSource =
      String(process.env.PAPER_FACTORY_STATE_SOURCE ?? 'json').toLowerCase() === 'events'
        ? 'events'
        : 'json'
    this.baseline = this.db.loadBaseline(defaultBaselineConfig())

    // R6（§3.7.3）：审批请求落 `approvals` 表（进程内缓存 allow_for_run / allow_rule）
    this.approvals = new ApprovalStore({
      persistence: {
        insertApproval: (request) => {
          try {
            this.db.insertApproval({
              approval_id: request.approval_id,
              pipeline_id: request.pipeline_id,
              // R5（§3）：审批归属 —— 策略层只认识 (pipeline_id, node_id)，这里反查该节点的会话
              agent_session_id: this.sessionIdForApproval(request.pipeline_id, request.node_id),
              node_id: request.node_id,
              step_id: request.step_id ?? null,
              tool_call_id: request.tool_call_id,
              kind: request.kind,
              payload_json: JSON.stringify(request.payload ?? {}),
              justification: request.justification,
              matched_rule: request.matched_rule ?? null,
              signature: request.signature ?? null,
              created_at: request.created_at,
              expires_at: request.expires_at,
            })
          } catch (err) {
            console.error('[Paper Factory] 审批落库失败:', err)
          }
        },
        resolveApproval: (approvalId, decision, scope, decidedBy, decidedAt) => {
          try {
            this.db.resolveApproval(approvalId, decision, scope, decidedBy, decidedAt)
          } catch (err) {
            console.error('[Paper Factory] 审批结果落库失败:', err)
          }
        },
      },
    })

    this.pipelines = new PipelineEngine({
      // R4（§1）：会话运行时**真实接线**（R3 的可选 hook 位点，此处填上）
      getAgentSessions: () => this.agentSessions?.runtime ?? null,
      // R5（§1 / §3）：会话闸门放行 + 审批事件进会话事件流（都必须经过 manager，不能直连 registry）
      releaseSession: (sessionId, options) => {
        try {
          this.agentSessions.releaseSession(sessionId, options ?? {})
          return true
        } catch (err) {
          console.error('[Paper Factory] 会话放行失败（继续按 run 级推进）:', err)
          return false
        }
      },
      notifySessionApproval: (sessionId, type, payload) =>
        this.agentSessions.notifyApproval(sessionId, type, payload),
      resolveRoleExecution: (roleId, overrides, promptOverrides) =>
        this.resolveRoleExecution(roleId, overrides, promptOverrides),
      // Runner 层：配置中心 + 环境变量 → 本步执行引擎（缺省 builtin，行为不变）
      resolveRunnerRoute: (args) => this.resolveRunnerRouteFor(args),
      onContainerAction: (sessionId, action) => this.handlePipelineContainerAction(sessionId, action),
      getAgentWorkspace: (run) => this.getAgentWorkspace(run),
      getAgentExec: (sessionId) => {
        const session = this.sessions.get(sessionId)
        return session ? this.buildAgentExecCapability(session.id) : null
      },
      killBackgroundTask: async (taskId) => {
        const res = await this.killTask(taskId)
        return { status: res.status, exit_code: res.exit_code, terminated: res.terminated }
      },
      ensureProjectContainerReady: (projectId) => this.ensureProjectContainerReady(projectId),
      getSessionDetail: (sessionId) => {
        const found = this.sessions.get(sessionId)
        return found ? this.toSessionDetail(found) : null
      },
      getTaskSummary: (projectId) => this.getProjectTaskSummary(projectId),
      getWorkspaceFiles: (sessionId) => {
        const found = this.sessions.get(sessionId)
        return found ? found.workspace.listRawFiles() : []
      },
      resolveTaskWorkspacePath: (projectId, runId) => this.resolveProjectTaskDir(projectId, runId),
      // R5（§3.5）：项目指令分层查找的边界（`<storage>/share/AGENTS.md` + `<task_dir>/AGENTS.md`）
      getStorageRoot: () => this.storageLayout.shared_root,
      getTaskDir: (run) => this.resolveProjectTaskDir(run.project_id, run.id),
      getTaskSharedFiles: (run) => this.getTaskWorkspace(run.id).listRawFiles(),
      onTaskStepSaved: (run, step) => {
        this.saveTaskStepArtifact(run, step)
        // R7（§3.4 / §3.5）：工具调用落 `tool_calls` 表 + 变更落账本
        this.recordStepToolCalls(run, step)
      },
      onTaskCoeSaved: (run, report) => this.saveTaskCoeArtifact(run, report),
      onGoalSaved: (_run, goal) => {
        try {
          this.db.upsertPipelineGoal(goal)
        } catch (err) {
          console.error('[Paper Factory] Failed to persist pipeline goal:', err)
        }
      },
      // R3：指标台账 / 证据台账落库（幂等 upsert；不改 pipelines / pipeline_steps 旧表）
      onMetricsCollected: (_run, metrics, evidence) => {
        try {
          this.db.upsertPipelineMetrics(metrics)
          this.db.upsertPipelineEvidenceBatch(evidence)
        } catch (err) {
          console.error('[Paper Factory] Failed to persist pipeline metrics:', err)
        }
      },
      // R4（§3.6）：attempt 先写库（status=running）再执行节点 —— 崩溃后能知道「哪一步开了没关」
      onAttemptStarted: (run, attempt) => {
        try {
          this.db.beginPipelineAttempt({ ...attempt, pipeline_id: run.id })
        } catch (err) {
          console.error('[Paper Factory] Failed to persist pipeline attempt:', err)
        }
      },
      // R4（§3.6）：同一次事务写 attempt 完成态 + pipeline_steps 行 + 状态快照
      onAttemptCommitted: (run, attempt) => {
        try {
          this.db.commitPipelineAttempt(
            { ...attempt, pipeline_id: run.id },
            this.pipelines.serializeOne(run.id),
          )
        } catch (err) {
          console.error('[Paper Factory] Failed to commit pipeline attempt:', err)
        }
        // R7（§3.3）：attempt 完成事件（带 step 快照 —— 回放/步骤投影的来源）
        this.appendAttemptFinishedEvent(run, attempt)
        // R7（§3.5）：attempt 结束时用 `git diff base..head --numstat` 交叉校验账本
        // （不一致以 git 为准，并写 `file_changed{drift:true}` 告警）
        if (
          attempt.git_sha_before &&
          attempt.git_sha_after &&
          attempt.git_sha_before !== attempt.git_sha_after
        ) {
          try {
            this.crossCheckAttemptDiff(
              run.id,
              attempt.attempt_id,
              this.resolveProjectTaskDir(run.project_id, run.id),
              attempt.git_sha_before,
              attempt.git_sha_after,
            )
          } catch {
            /* 工作区不可用（容器已销毁）→ 无法交叉校验，不阻断主流程 */
          }
        }
      },
      // R7（§3.2）：`pushEvent` 的落库出口（唯一事件入口的 store 侧）
      onEventAppended: (run, event, ctx) => {
        this.appendPipelineEvent(
      run.id,
      event.event_type,
      event.payload,
      ctx,
      event.created_at,
      event.id,
    )
      },
      loadAttempts: (runId) => this.db.listPipelineAttempts(runId),
      // R6（§3.8）：策略决策审计落 `policy_decisions` 表
      getPolicyAudit: () => ({
        record: (entry) => {
          try {
            this.db.insertPolicyDecision({
              ...entry,
              step_id: entry.step_id ?? null,
              tool_call_id: entry.tool_call_id ?? null,
              matched_rule: entry.matched_rule ?? null,
              justification: entry.justification ?? null,
              scope: entry.scope ?? null,
            })
          } catch (err) {
            console.error('[Paper Factory] 策略决策落库失败:', err)
          }
        },
      }),
      // R6（§3.7.3）：审批缓存（仅 untrusted / on_request 档会用到）
      getApprovals: () => this.approvals,
      // R6b（§3.5）：`share_pull` 工具的宿主能力（写时间线 file_pulled_from_share）
      getAgentShare: (run) => this.buildAgentShareCapability(run),
      onTaskResetWorkspace: (run, cleanCodeWorkspace) =>
        this.resetTaskWorkspaceDir(run, Boolean(cleanCodeWorkspace)),
      onLogAppended: (runId, entry) => {
        try {
          this.db.appendPipelineLog(runId, entry)
        } catch {
          /* non-fatal */
        }
      },
      onDirty: (runId) => {
        if (runId) {
          this.schedulePipelinePersist(runId)
        } else {
          for (const run of this.pipelines.listAll()) {
            this.schedulePipelinePersist(run.id)
          }

        }
      },
    })

    // R4（§1）：构造会话控制面并注入 `pipelineEngine`（上面的 hook 已指向它）。
    // 默认启用；`PAPER_FACTORY_AGENT_SESSIONS=0` 时 `engine.agentSessions()` 直接返回 null（旧路径）。
    this.agentSessions = new AgentSessionManager({
      registry: new AgentSessionRegistry({ db: this.db }),
      events: new AgentSessionEventBus(),
      log: (message, detail) => {
        if (detail === undefined) console.warn(message)
        else console.warn(message, detail)
      },
      // standalone（脱离编排的调试会话）的 step 组装：真实工作区 + 容器 exec + 档位策略
      buildStep: (ctx) => this.buildStandaloneStepInput(ctx),
      // `restart{clean_workspace:true}`：复用既有的任务工作区复位（tasks/<project>/workspace 等）
      resetWorkspace: (session) => this.resetSessionWorkspace(session),
      // attached 会话的 input 走 `pipelineEngine` 的 per-session steer 队列（同一数组引用语义）
      routeAttachedInput: (session, input) =>
        this.pipelines.submitSessionInput(session.id, { text: input.text, kind: input.kind }),
      // attached 会话 restart = 该节点重做（不重排 attempt_no）
      onAttachedRestart: (previous) => {
        if (!previous.pipeline_id) return
        this.pipelines.redoNodeForSession({
          pipelineId: previous.pipeline_id,
          nodeId: previous.node_id,
          scopeKey: previous.scope_key,
        })
      },
      killContainerProcs: (session) => this.killSessionContainerProcs(session),
      isContainerRunning: (sessionId) => this.isSessionContainerRunning(sessionId),
      resolveSessionEnv: (input) => this.resolveSessionEnvForProject(input.projectId),
      // R5（§1）：attached 会话的 `resume` = 放行审阅 checkpoint（下一 turn 由编排器装配）
      routeAttachedResume: (session, options) =>
        this.pipelines.resumeSessionReview(session.id, options),
      // R7（Agent 逐个审批）：approve = 先收口该会话的 in-turn 等待者，再走 advance / releaseSessionCheckpoint
      routeAttachedApprove: (session) =>
        this.pipelines.approveSessionCheckpoint(session.id, { reason: 'approve' }),
      // R7：响应里的 `run: {id, status}` 投影（run 不存在 → null）
      getRunStatus: (pipelineId) => this.pipelines.get(pipelineId)?.status ?? null,
      // R5（§4）：档位的 run 级 base（与 `pipelineEngine` 构造时同一份档位）
      getBaseRuntimeProfile: () => this.pipelines.runtimeProfile,
      // R5（§1）：会话没设 `execution_mode` 时继承 run 的
      getRunExecutionMode: (session) =>
        session.pipeline_id ? (this.pipelines.get(session.pipeline_id)?.execution_mode ?? null) : null,
      // R5（§3）：审批归属到会话（内部复用 run 级决策逻辑）
      approvals: {
        list: (sessionId) => this.listSessionApprovals(sessionId),
        decide: (input) =>
          this.decideSessionApproval(input.sessionId, input.approvalId, input.choice, input.note),
      },
    })

    if (this.db.isEmpty()) {
      const migrated = this.tryMigrateLegacyJsonState()
      if (!migrated) {
        this.seedDefaults()
      }
    }

    this.loadFromDb()
    this.migratedFromJson = this.db.getMeta('migrated_from_state_json')
  }

  private schedulePipelinePersist(runId: string): void {
    const existing = this.dirtyPipelineTimers.get(runId)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.dirtyPipelineTimers.delete(runId)
      const serialized = this.pipelines.serializeOne(runId)
      if (serialized) {
        try {
          this.db.upsertPipelineRecord(serialized)
        } catch (err) {
          console.error('[Paper Factory] Failed to persist pipeline:', err)
        }
      }
      // R7（§3.2）：run 行已落库 → 补写积压的事件
      this.flushPendingEvents()
    }, 250)
    this.dirtyPipelineTimers.set(runId, timer)
  }

  // -------------------------------------------------------------------------
  // R7（§3.2 / §3.3 / §3.4 / §3.5 / §3.7 / §3.8）事件流 / 投影 / 回放 / 指标
  // -------------------------------------------------------------------------

  /**
   * `pushEvent` 的**唯一**落库出口（§3.2）。
   *
   * 关键点：`pipeline_created` 会在 `pipelines` 行落库之前到达（`create()` 里 `onDirty`
   * 是 250ms 去抖的），而 `pipeline_events.pipeline_id` 有外键。这里的处理：
   * 1. 先尝试补写 run 行再写一次；
   * 2. 仍失败（run 行落不下去）→ 进**待写队列**，等 run 行落库后按原顺序补写
   *    （`flushPendingEvents` 由 `persistNow` / `schedulePipelinePersist` 回调触发）。
   * 事件不许因为"行还没落库"而丢。
   */
  private appendPipelineEvent(
    pipelineId: string,
    type: string,
    payload: Record<string, unknown>,
    ctx: { attempt_id: string | null; node_id: string | null; scope_key: string | null },
    createdAt?: string,
    eventId?: string,
  ): void {
    const args = { pipelineId, type, payload, ctx, createdAt, eventId }
    // 保证顺序：先补写之前积压的事件
    if (this.pendingEvents.length > 0) this.flushPendingEvents()
    try {
      this.writePipelineEvent(args)
      return
    } catch {
      /* 继续走补写 run 行的路径 */
    }
    try {
      const serialized = this.pipelines.serializeOne(pipelineId)
      if (serialized) this.db.upsertPipelineRecord(serialized)
      this.writePipelineEvent(args)
    } catch {
      this.pendingEvents.push(args)
      if (this.pendingEvents.length > 2000) this.pendingEvents.shift()
      this.scheduleFlushPending()
    }
  }

  private writePipelineEvent(args: {
    pipelineId: string
    type: string
    payload: Record<string, unknown>
    ctx: { attempt_id: string | null; node_id: string | null; scope_key: string | null }
    createdAt?: string
    eventId?: string
  }): void {
    this.events.append({
      ...(args.eventId ? { event_id: args.eventId } : {}),
      pipeline_id: args.pipelineId,
      type: args.type,
      payload: args.payload,
      attempt_id: args.ctx.attempt_id,
      node_id: args.ctx.node_id,
      scope_key: args.ctx.scope_key,
      ...(args.createdAt ? { created_at: args.createdAt } : {}),
    })
  }

  /** 把待写队列按原顺序补写（run 行落库之后调用；幂等） */
  flushPendingEvents(): void {
    if (this.pendingEvents.length === 0) return
    const queue = [...this.pendingEvents]
    this.pendingEvents.length = 0
    for (const args of queue) {
      try {
        this.writePipelineEvent(args)
      } catch {
        this.pendingEvents.push(args)
      }
    }
  }

  private scheduleFlushPending(): void {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      try {
        this.flushPendingEvents()
      } catch {
        /* 下一轮 persistNow 再试 */
      }
    }, 500)
    const timer = this.flushTimer
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
      ;(timer as unknown as { unref: () => void }).unref()
    }
  }
  /** attempt 完成事件（带 step 快照：步骤投影/回放的来源） */
  private appendAttemptFinishedEvent(
    run: PipelineRecord,
    attempt: PipelineAttemptView,
  ): void {
    const step = attempt.step_id
      ? (run.steps.find((item) => item.step_id === attempt.step_id) ?? null)
      : (run.steps[run.steps.length - 1] ?? null)
    this.appendPipelineEvent(
      run.id,
      'attempt_finished',
      {
        attempt_id: attempt.attempt_id,
        attempt_no: attempt.attempt_no,
        node_id: attempt.node_id,
        scope_key: attempt.scope_key,
        status: attempt.status,
        verdict: step?.verdict ?? '',
        step_id: attempt.step_id ?? step?.step_id ?? null,
        tool_call_count: attempt.tool_call_count ?? step?.tool_calls?.length ?? 0,
        git_sha_after: attempt.git_sha_after ?? null,
        ...(step ? { step_snapshot: step } : {}),
      },
      {
        attempt_id: attempt.attempt_id,
        node_id: attempt.node_id,
        scope_key: attempt.scope_key,
      },
      attempt.finished_at ?? undefined,
    )
  }

  /**
   * R7（§3.4 / §3.5）：一步结束时的工具调用与文件变更落库。
   * - `tool_calls` 行数 === `step.tool_calls.length`（查询用投影）
   * - `apply_patch` / `write_file` 的 `data` → `ChangeLedger` + `file_changes` 表
   */
  recordStepToolCalls(run: PipelineRecord, step: PipelineStepArtifact): void {
    const calls = step.tool_calls ?? []
    if (calls.length === 0) return
    const attempt =
      run.attempts.find((item) => item.step_id === step.step_id) ??
      run.attempts[run.attempts.length - 1] ??
      null
    const createdAt = step.updated_at || step.created_at || new Date().toISOString()
    const scopeKey = step.scope_key ?? run.state.current_scope_key ?? '__run__'
    const rows = calls.map((call, index) => {
      const policy = call.policy
        ? call.policy.decision === 'prompt' || call.policy.decision === 'forbidden'
          ? `${call.policy.decision}: ${call.policy.justification ?? ''}`.trim()
          : call.policy.decision
        : null
      return {
        tool_call_id: `${run.id}:${step.step_id}:${call.call_id || index + 1}`,
        pipeline_id: run.id,
        attempt_id: attempt?.attempt_id ?? null,
        step_id: step.step_id,
        node_id: step.role_id,
        scope_key: scopeKey,
        seq_in_step: index + 1,
        name: call.name,
        args_json: JSON.stringify(call.arguments ?? {}),
        ok: call.ok,
        exit_code: call.exit_code ?? null,
        duration_ms: Math.round(call.duration_ms ?? 0),
        output_bytes: Buffer.byteLength(String(call.data?.bytes ?? ''), 'utf-8') || null,
        truncated: Boolean(call.truncated),
        spill_path: call.spill_path ?? null,
        policy_decision: policy,
        error_hint: call.hint ?? call.error ?? null,
        created_at: createdAt,
      }
    })
    try {
      this.db.insertToolCalls(rows)
    } catch (err) {
      console.error('[Paper Factory] 工具调用落库失败:', err)
    }

    // §3.5：账本（产物路径不入账，只计数）
    const changeRows: Array<Record<string, unknown>> = []
    for (const call of calls) {
      for (const hint of fileChangesFromToolCall({
        name: call.name,
        ok: call.ok,
        data: call.data,
      })) {
        const entry = this.changeLedger.record({
          pipeline_id: run.id,
          path: hint.path,
          change: hint.change,
          before_sha: hint.before_sha,
          after_sha: hint.after_sha,
          lines_added: hint.lines_added,
          lines_removed: hint.lines_removed,
          by_attempt_id: attempt?.attempt_id ?? step.step_id,
          by_role_id: step.role_id,
          created_at: createdAt,
        })
        if (!entry) continue
        changeRows.push({
          change_id: `${run.id}:${entry.by_attempt_id}:${entry.path}:${entry.revision}`,
          pipeline_id: run.id,
          attempt_id: entry.by_attempt_id,
          path: entry.path,
          change: entry.change,
          before_sha: entry.before_sha,
          after_sha: entry.after_sha,
          lines_added: entry.lines_added,
          lines_removed: entry.lines_removed,
          revision: entry.revision,
          by_role_id: entry.by_role_id,
          source: 'tool',
          created_at: entry.created_at,
        })
      }
    }
    if (changeRows.length > 0) {
      try {
        this.db.insertFileChanges(changeRows as never)
      } catch (err) {
        console.error('[Paper Factory] 变更账本落库失败:', err)
      }
    }
  }

  /**
   * R7（§3.5）：attempt 结束时 `git diff base..head --numstat` 交叉校验。
   * **不一致以 git 为准**并返回 `drift` 告警（不静默吞掉）。
   */
  crossCheckAttemptDiff(
    runId: string,
    attemptId: string,
    workspaceDir: string,
    baseSha: string,
    headSha: string,
  ): { agree: boolean; drifts: Array<Record<string, unknown>>; artifacts_written: number } {
    const files = this.changeLedger.listForAttempt(runId, attemptId)
    const numstat = parseNumstat(runGitNumstat(workspaceDir, baseSha, headSha))
    const report = diffLedgerAgainstGit(files, numstat)
    if (!report.agree) {
      this.appendPipelineEvent(
        runId,
        'file_changed',
        {
          drift: true,
          attempt_id: attemptId,
          base_git_sha: baseSha,
          head_git_sha: headSha,
          drifts: report.drifts,
          merged: report.merged,
          source: 'git',
        },
        { attempt_id: attemptId, node_id: null, scope_key: null },
      )
    }
    return {
      agree: report.agree,
      drifts: report.drifts as unknown as Array<Record<string, unknown>>,
      artifacts_written: report.artifacts_written,
    }
  }

  /**
   * R7（§3.7）：事件流来源。
   * 有真实事件 → 返回事件流；旧 run（无事件流）→ 由 `state_json` **合成**（不写库）。
   */
  pipelineEventsForReplay(runId: string): {
    events: PipelineEventEnvelope[]
    synthetic: boolean
    max_seq: number
  } {
    const real = this.events.listAll(runId)
    if (real.length > 0) {
      return { events: real, synthetic: false, max_seq: real[real.length - 1]?.seq ?? 0 }
    }
    const run = this.pipelines.get(runId)
    if (!run) return { events: [], synthetic: false, max_seq: 0 }
    const serialized = this.pipelines.serializeOne(runId)
    const synthetic = syntheticEventsFromRecord({
      id: run.id,
      status: run.status,
      created_at: run.created_at,
      updated_at: run.updated_at,
      workflow_version: run.workflow_version,
      state: run.state,
      steps: serialized?.steps ?? run.steps,
    })
    return {
      events: synthetic,
      synthetic: true,
      max_seq: synthetic[synthetic.length - 1]?.seq ?? 0,
    }
  }

  /** `GET /pipelines/:id/timeline?from_seq=&limit=` */
  listPipelineTimeline(
    runId: string,
    fromSeq = 0,
    limit = 100,
  ): {
    items: Array<{
      event_id: string
      seq: number
      type: string
      schema_version: number
      attempt_id: string | null
      node_id: string | null
      scope_key: string | null
      payload: unknown
      created_at: string
      synthetic?: boolean
    }>
    next_seq: number
    synthetic: boolean
  } {
    const source = this.pipelineEventsForReplay(runId)
    const capped = Math.max(1, Math.min(1000, Math.floor(limit) || 100))
    const items = source.events
      .filter((event) => event.seq > fromSeq)
      .slice(0, capped)
      .map((event) => ({
        event_id: event.event_id,
        seq: event.seq,
        type: String(event.type),
        schema_version: event.schema_version,
        attempt_id: event.attempt_id,
        node_id: event.node_id,
        scope_key: event.scope_key,
        payload: event.payload,
        created_at: event.created_at,
        ...(event.synthetic ? { synthetic: true } : {}),
      }))
    return {
      items,
      next_seq: items.length > 0 ? items[items.length - 1]!.seq : fromSeq,
      synthetic: source.synthetic,
    }
  }

  /** `GET /pipelines/:id/replay?upto_seq=` —— **由事件流重建**，不读 `state_json` */
  replayPipeline(runId: string, uptoSeq = 0): {
    run_id: string
    upto_seq: number
    max_seq: number
    synthetic: boolean
    state: ProjectedRunState
    steps: PipelineStepArtifact[]
    tool_calls: unknown[]
    loops: Record<string, number>
    readiness: string[]
  } {
    const source = this.pipelineEventsForReplay(runId)
    const sliced = sliceEvents(source.events, uptoSeq)
    const state = projectRunState(sliced, { status: this.pipelines.get(runId)?.status })
    return {
      run_id: runId,
      upto_seq: uptoSeq > 0 ? uptoSeq : source.max_seq,
      max_seq: source.max_seq,
      synthetic: source.synthetic,
      state,
      steps: projectSteps(sliced),
      tool_calls: projectToolCalls(sliced),
      loops: projectLoops(sliced),
      readiness: state.pending_queue,
    }
  }

  /** `GET /pipelines/:id/replay/diff?seq_a=&seq_b=` —— 字段级差异 */
  replayDiff(
    runId: string,
    seqA: number,
    seqB: number,
  ): {
    run_id: string
    seq_a: number
    seq_b: number
    changes: Array<{ path: string; from: unknown; to: unknown }>
  } {
    const source = this.pipelineEventsForReplay(runId)
    const stateA = projectRunState(sliceEvents(source.events, seqA)) as unknown as Record<
      string,
      unknown
    >
    const stateB = projectRunState(sliceEvents(source.events, seqB)) as unknown as Record<
      string,
      unknown
    >
    return { run_id: runId, seq_a: seqA, seq_b: seqB, changes: diffRecords(stateA, stateB) }
  }

  /** `GET /pipelines/:id/tool-calls?node=&name=&ok=&limit=` */
  listRunToolCalls(
    runId: string,
    filter: { node?: string | null; name?: string | null; ok?: boolean | null; limit?: number } = {},
  ): { items: Array<Record<string, unknown>>; total: number; limit: number } {
    const limit = Math.max(1, Math.min(2000, Math.floor(filter.limit ?? 500) || 500))
    const rows = this.db.listToolCalls(runId, { ...filter, limit })
    return { items: rows, total: rows.length, limit }
  }

  /** `GET /metrics`（Prometheus 文本；零依赖手写序列化） */
  metricsText(): string {
    return renderMetrics(collectMetricsSnapshot(this.db))
  }

  /** R7（§3.6）：启动 reconcile（第 2/4/5/6 步；第 3 步容器对账由 `reconcileContainers`） */
  async runStartupReconcile(): Promise<ReconcileReport> {
    const report = await runStartupReconcile({
      db: this.db,
      events: this.events,
      log: (message) => console.warn(`[Paper Factory] ${message}`),
      killOrphanTask: async (task) => {
        if (!task.id) return
        try {
          await this.killTask(task.id)
        } catch {
          /* 容器已不在：只标记状态 */
        }
      },
    })
    this.startupReconcile = report
    return report
  }
  persistNow(): void {
    for (const [runId, timer] of this.dirtyPipelineTimers.entries()) {
      clearTimeout(timer)
      this.dirtyPipelineTimers.delete(runId)
      const serialized = this.pipelines.serializeOne(runId)
      if (serialized) {
        try {
          this.db.upsertPipelineRecord(serialized)
        } catch {
          /* ignore */
        }
      }
    }
    // R7（§3.2）：双写完成后再把积压事件补写掉（关闭前也必须落库）
    this.flushPendingEvents()
  }

  close(): void {
    this.persistNow()
    this.db.close()
  }

  private tryMigrateLegacyJsonState(): boolean {
    const candidates = [
      path.join(this.dataDir, 'state.json'),
      path.join(this.storageLayout.meta_dir, 'state.json'),
      path.resolve(process.cwd(), 'data', 'state.json'),
    ]
    const sourcePath = candidates.find((p) => fs.existsSync(p))
    if (!sourcePath) return false
    const disk = readJsonSafe<LegacyDiskState>(sourcePath)
    if (!disk || !Array.isArray(disk.profiles)) return false

    this.db.runTransaction(() => {
      this.db.saveBaseline(this.baseline)

      for (const p of disk.profiles ?? []) {
        this.db.upsertProfile({
          name: p.name,
          provider: p.provider ?? 'openai',
          base_url: p.base_url ?? '',
          raw_api_key: p.raw_api_key ?? '',
          api_key: '',
          has_api_key: Boolean(p.raw_api_key),
          model: p.model ?? '',
          http_proxy: p.http_proxy ?? '',
          timeout_sec: p.timeout_sec ?? 120,
          extra_params: p.extra_params ?? {},
          enabled: p.enabled !== false,
        })
      }

      for (const t of disk.templates ?? []) {
        this.db.upsertTemplate({
          name: t.name,
          image: t.image ?? 'python:3.11-slim',
          gpu_ids: t.gpu_ids ?? [],
          shm_size: t.shm_size ?? '16g',
          mem_limit: t.mem_limit ?? null,
          timeout_sec: t.timeout_sec ?? 3600,
          shell_prefix: t.shell_prefix ?? '',
          default_cwd: t.default_cwd ?? '/workspace',
          mounts: [],
          env: t.env ?? {},
          secret_env: {},
          raw_secret_env: t.raw_secret_env ?? {},
        })
      }

      if (disk.agentBindings) {
        const map = new Map<string, string>(Object.entries(disk.agentBindings))
        this.db.replaceAllBindings(map)
      }
      if (disk.roleParams) {
        const map = new Map<string, Partial<AgentRoleParamConfig>>(Object.entries(disk.roleParams))
        this.db.replaceAllRoleParams(map)
      }

      const sessionByProject = new Map<string, string>()
      for (const s of disk.sessions ?? []) {
        if (!sessionByProject.has(s.project_id)) {
          sessionByProject.set(s.project_id, s.id)
        }
      }

      for (const p of disk.projects ?? []) {
        const taskDirPath = path.resolve(this.storageLayout.tasks_root, p.id)
        const spec = this.buildProjectContainerSpec(p.default_template ?? null, p.container_spec)
        const sessId = p.container_session_id ?? sessionByProject.get(p.id) ?? `sess_${p.id}`
        this.db.upsertProject({
          id: p.id,
          name: p.name,
          description: p.description ?? '',
          default_template: p.default_template ?? null,
          default_llm_profile: p.default_llm_profile ?? null,
          task_dir_path: taskDirPath,
          container_session_id: sessId,
          container_name: p.container_name || `pf_${p.id}`,
          container_id: p.container_id ?? null,
          container_status: p.container_status || 'stopped',
          config_dirty: Boolean(p.config_dirty),
          container_spec: spec,
          created_at: p.created_at ?? nowIso(),
          updated_at: p.updated_at ?? nowIso(),
        })
      }

      for (const prop of disk.proposals ?? []) {
        this.db.upsertProposal(prop)
      }

      for (const s of disk.sessions ?? []) {
        const taskDirPath = path.resolve(this.storageLayout.tasks_root, s.project_id)
        this.db.upsertSession({
          ...s,
          workspace_path: taskDirPath,
          effective_config: s.effective_config ?? {},
          gpu_ids: s.gpu_ids ?? [],
          allow_shell: s.allow_shell !== false,
        })
      }

      for (const t of disk.tasks ?? []) {
        const taskDirPath = path.resolve(this.storageLayout.tasks_root, t.project_id)
        const logFilePath = t.log_file_path
          ? path.resolve(process.cwd(), t.log_file_path)
          : path.join(taskDirPath, 'logs', `${t.id}.log`)
        this.db.upsertExecTask({
          id: t.id,
          session_id: t.session_id,
          project_id: t.project_id,
          source_role: t.source_role ?? 'terminal',
          command: t.command ?? '',
          cwd: t.cwd ?? '/workspace',
          status: t.status === 'running' ? 'killed' : t.status,
          exit_code: t.status === 'running' ? -15 : (t.exit_code ?? null),
          log_path: t.log_path ?? null,
          log_file_path: logFilePath,
          pgid: t.pgid ?? null,
          started_at: t.started_at ?? null,
          finished_at: t.finished_at ?? (t.status === 'running' ? nowIso() : null),
          created_at: t.created_at ?? nowIso(),
        })
      }

      for (const ev of disk.timeline ?? []) {
        this.db.insertTimelineEvent(ev)
      }

      for (const run of disk.pipelines ?? []) {
        const taskDirPath = path.resolve(this.storageLayout.tasks_root, run.project_id)
        this.db.upsertPipelineRecord({
          ...run,
          problem_statement: run.problem_statement ?? '',
          current_role: run.current_role ?? null,
          failed_role_id: run.failed_role_id ?? null,
          awaiting_step_id: run.awaiting_step_id ?? null,
          error_message: run.error_message ?? null,
          step_mode: Boolean(run.step_mode),
          generation: run.generation ?? 0,
          steps: Array.isArray(run.steps) ? run.steps : [],
          logEntries: Array.isArray(run.logEntries) ? run.logEntries : [],
          events: Array.isArray(run.events) ? run.events : [],
          workspace_path: taskDirPath,
          linked_session_id:
            run.linked_session_id ?? sessionByProject.get(run.project_id) ?? `sess_${run.project_id}`,
        })
      }

      this.db.setMeta('migrated_from_state_json', sourcePath)
    })

    try {
      fs.renameSync(sourcePath, `${sourcePath}.migrated.bak`)
    } catch {
      /* ignore backup rename error */
    }
    return true
  }

  private defaultSpecTemplate(templateName: string | null = null): ProjectContainerSpec {
    const tpl =
      (templateName ? this.templates.get(templateName) : undefined) ??
      this.templates.get('pytorch-cu121') ??
      this.templates.values().next().value
    return {
      template: tpl?.name ?? templateName ?? 'pytorch-cu121',
      image: tpl?.image ?? 'pytorch/pytorch:2.3.0-cuda12.1-cudnn8-devel',
      gpu_ids: [...(tpl?.gpu_ids ?? [])],
      shm_size: tpl?.shm_size ?? this.baseline.default_shm_size ?? '16g',
      mem_limit: tpl?.mem_limit ?? this.baseline.default_mem_limit ?? '64g',
      timeout_sec: tpl?.timeout_sec ?? 7200,
      shell_prefix: tpl?.shell_prefix ?? '',
      default_cwd: tpl?.default_cwd ?? '/workspace',
      proxy: { ...this.baseline.default_proxy },
      env: { ...(tpl?.env ?? {}) },
    }
  }

  private buildProjectContainerSpec(
    templateName: string | null,
    patch?: Partial<ProjectContainerSpec> | null,
  ): ProjectContainerSpec {
    const base = this.defaultSpecTemplate(patch?.template ?? templateName)
    return {
      template: patch?.template !== undefined ? patch.template : base.template,
      image: patch?.image?.trim() || base.image,
      gpu_ids: Array.isArray(patch?.gpu_ids)
        ? patch.gpu_ids.map((g) => String(g).trim()).filter(Boolean)
        : [...base.gpu_ids],
      shm_size: patch?.shm_size?.trim() || base.shm_size,
      mem_limit: patch?.mem_limit !== undefined ? patch.mem_limit : base.mem_limit,
      timeout_sec:
        typeof patch?.timeout_sec === 'number' && patch.timeout_sec > 0
          ? patch.timeout_sec
          : base.timeout_sec,
      shell_prefix: patch?.shell_prefix !== undefined ? patch.shell_prefix : base.shell_prefix,
      default_cwd: patch?.default_cwd?.trim() || base.default_cwd || '/workspace',
      proxy: normalizeProxy(patch?.proxy, base.proxy),
      env: patch?.env ? { ...patch.env } : { ...base.env },
    }
  }

  private loadFromDb(): void {
    this.baseline = this.db.loadBaseline(defaultBaselineConfig())

    this.profiles.clear()
    for (const p of this.db.loadProfiles()) {
      this.profiles.set(p.name, {
        ...p,
        api_key: p.raw_api_key ? REDACTED_MARKER : '',
        has_api_key: Boolean(p.raw_api_key),
      })
    }
    this.ensureMobiusProfiles()

    this.templates.clear()
    for (const t of this.db.loadTemplates()) {
      this.templates.set(t.name, t)
    }

    this.agentBindings.clear()
    for (const [k, v] of Object.entries(this.db.loadAgentBindings())) {
      this.agentBindings.set(k, v)
    }

    this.roleParams.clear()
    for (const [k, v] of Object.entries(this.db.loadRoleParams())) {
      this.roleParams.set(k, v)
    }
    // Runner 层：配置中心的 Runner 绑定（旧库无该表/无数据 → 空 = 全部 builtin）
    this.loadRunnerConfigFromDb()

    const dbSessions = this.db.loadSessions()
    const rawSessionsByProject = new Map<string, (typeof dbSessions)[number]>()
    for (const s of dbSessions) {
      if (!rawSessionsByProject.has(s.project_id)) {
        rawSessionsByProject.set(s.project_id, s)
      }
    }

    this.projects.clear()
    this.sessions.clear()

    const dbProjects = this.db.loadProjects(() => this.defaultSpecTemplate())
    for (const p of dbProjects) {
      const taskDirPath = path.resolve(this.storageLayout.tasks_root, p.id)
      this.ensureProjectTaskDirs(taskDirPath)
      const taskWorkspace = new DiskFileWorkspace(taskDirPath, {})

      const existingSessRow =
        (p.container_session_id
          ? dbSessions.find((s) => s.id === p.container_session_id)
          : undefined) ?? rawSessionsByProject.get(p.id)

      const sessId = existingSessRow?.id ?? p.container_session_id ?? `sess_${p.id}`
      const containerName = p.container_name || `pf_${p.id}`
      const effectiveConfig = this.buildEffectiveConfigFromSpec(containerName, p.container_spec)

      const storedSession: StoredSession = {
        id: sessId,
        project_id: p.id,
        source_proposal_id: existingSessRow?.source_proposal_id ?? null,
        parent_exp_id: existingSessRow?.parent_exp_id ?? null,
        pipeline_run_id: existingSessRow?.pipeline_run_id ?? null,
        container_id: existingSessRow?.container_id ?? p.container_id ?? null,
        status: existingSessRow?.status ?? p.container_status ?? 'stopped',
        workspace_path: taskDirPath,
        created_at: existingSessRow?.created_at ?? p.created_at,
        updated_at: existingSessRow?.updated_at ?? p.updated_at,
        effective_config: effectiveConfig,
        gpu_ids: existingSessRow?.gpu_ids ?? [],
        allow_shell: true,
        workspace: taskWorkspace,
      }
      this.sessions.set(sessId, storedSession)

      const storedProj: StoredProject = {
        id: p.id,
        name: p.name,
        description: p.description,
        default_template: p.default_template,
        default_llm_profile: p.default_llm_profile,
        root_path: taskDirPath,
        task_dir_path: taskDirPath,
        container_session_id: sessId,
        container_name: containerName,
        container_id: storedSession.container_id,
        container_status: storedSession.status,
        config_dirty: p.config_dirty,
        container_spec: p.container_spec,
        created_at: p.created_at,
        updated_at: p.updated_at,
        taskWorkspace,
      }
      this.projects.set(p.id, storedProj)

      if (!existingSessRow) {
        this.db.upsertSession(this.toDbSessionRow(storedSession))
        this.db.upsertProject(this.toDbProjectRow(storedProj))
      }
    }

    // Keep any legacy extra sessions pointing to their project task workspace
    for (const s of dbSessions) {
      if (this.sessions.has(s.id)) continue
      const proj = this.projects.get(s.project_id)
      const wsPath = proj ? proj.task_dir_path : path.resolve(this.storageLayout.tasks_root, s.project_id)
      const ws = proj ? proj.taskWorkspace : new DiskFileWorkspace(wsPath, {})
      this.sessions.set(s.id, {
        ...s,
        workspace_path: wsPath,
        workspace: ws,
      })
    }

    this.proposals.clear()
    for (const prop of this.db.loadProposals()) {
      this.proposals.set(prop.id, prop)
    }

    this.tasks.clear()
    for (const t of this.db.loadExecTasks(500)) {
      let diskSize = 0
      try {
        if (fs.existsSync(t.log_file_path)) {
          diskSize = fs.statSync(t.log_file_path).size
        }
      } catch {
        diskSize = 0
      }
      const wasRunning = t.status === 'running'
      this.tasks.set(t.id, {
        ...t,
        status: wasRunning ? 'killed' : t.status,
        exit_code: wasRunning ? -15 : t.exit_code,
        finished_at: wasRunning ? (t.finished_at ?? nowIso()) : t.finished_at,
        logChunks: [],
        logSize: diskSize,
        listeners: new Set(),
        doneWaiters: new Set(),
        execHandle: null,
      })
    }

    this.timeline.length = 0
    for (const ev of this.db.loadTimeline(600)) {
      this.timeline.push(ev)
    }

    // R7（§3.6 第 2 步）：启动期 reconcile —— 所有 `running` 的 attempt 标为 `interrupted`
    // 并各写一条 `attempt_interrupted` 事件。**不自动重跑**（交由 control('resume'/'retry') 决定）
    try {
      const interrupted = reconcileInterruptedAttempts({ db: this.db, events: this.events })
      if (interrupted.count > 0) {
        console.log(
          `[Paper Factory] 已把 ${interrupted.count} 个未提交的 pipeline attempt 标记为 interrupted`,
        )
      }
    } catch (err) {
      console.error('[Paper Factory] Failed to reconcile running attempts:', err)
    }
    const loadedPipes = this.db.loadPipelines()
    this.pipelines.loadSerialized(loadedPipes)
    // R2B：goal 表回填（以 state.goal 为准；表用于审计/独立查询）
    const storedGoals = this.db.loadPipelineGoals()
    const goalByPipe = new Map(storedGoals.map((goal) => [goal.pipeline_id, goal]))
    for (const run of this.pipelines.listAll()) {
      const proj = this.projects.get(run.project_id)
      if (proj) {
        run.workspace_path = proj.task_dir_path
        if (!run.linked_session_id && proj.container_session_id) {
          run.linked_session_id = proj.container_session_id
        }
      }
      if (!run.state.goal) {
        const stored = goalByPipe.get(run.id)
        if (stored) run.state.goal = stored
      }
    // R7（§3.3）：读路径分流（`json` = 什么都不做；`events` = 投影覆盖）
    this.applyStateSourceToRuns()
    }
  }

  /**
   * R7（§3.3）：`PAPER_FACTORY_STATE_SOURCE` 的**唯一读路径分流点**。
   * - `json`（默认）：什么都不做 —— 读 `state_json`（双写仍在，回滚只需改环境变量）
   * - `events`：用事件流投影覆盖 state 里的事件派生字段（其余字段仍来自 `state_json` 基线）
   */
  private applyStateSourceToRuns(): void {
    if (this.stateSource !== 'events') return
    for (const run of this.pipelines.listAll()) {
      const events = this.events.listAll(run.id)
      if (events.length === 0) continue
      const projected = projectRunState(events, { status: run.status })
      run.state = applyProjectionToState(run.state, projected)
    }
  }

  /**
   * 服务端启动时将数据库状态中的容器与宿主机真实 Docker 容器对齐。
   */
  async reconcileContainers(): Promise<void> {
    const health = await this.dockerRuntime.checkHealth(true)
    const managed = health.docker_available ? await this.dockerRuntime.listManagedContainers() : []
    const bySessionId = new Map<string, (typeof managed)[number]>()
    const byProjectId = new Map<string, (typeof managed)[number]>()
    const byContainerId = new Map<string, (typeof managed)[number]>()
    for (const row of managed) {
      if (row.session_id) bySessionId.set(row.session_id, row)
      if (row.project_id) byProjectId.set(row.project_id, row)
      if (row.id) byContainerId.set(row.id, row)
    }

    for (const s of this.sessions.values()) {
      const proj = this.projects.get(s.project_id)
      if (s.status !== 'running') continue

      if (!health.docker_available) {
        s.status = 'stopped'
        s.gpu_ids = []
        s.updated_at = nowIso()
        this.db.upsertSession(this.toDbSessionRow(s))
        if (proj && proj.container_session_id === s.id) {
          proj.container_status = 'stopped'
          proj.updated_at = s.updated_at
          this.db.upsertProject(this.toDbProjectRow(proj))
        }
        this.addTimeline(s.project_id, s.id, 'session_reconciled', {
          reason: 'docker_unavailable_on_startup',
        })
        continue
      }

      let match = bySessionId.get(s.id) ?? byProjectId.get(s.project_id)
      if (!match && s.container_id) {
        match =
          byContainerId.get(s.container_id) ??
          managed.find(
            (row) => row.id.startsWith(s.container_id!) || s.container_id!.startsWith(row.id),
          )
      }

      if (match && match.state === 'running') {
        if (s.container_id !== match.id) {
          s.container_id = match.id
          this.db.upsertSession(this.toDbSessionRow(s))
          if (proj && proj.container_session_id === s.id) {
            proj.container_id = match.id
            this.db.upsertProject(this.toDbProjectRow(proj))
          }
        }
      } else {
        const released = [...s.gpu_ids]
        s.status = 'stopped'
        s.gpu_ids = []
        s.updated_at = nowIso()
        this.db.upsertSession(this.toDbSessionRow(s))
        if (proj && proj.container_session_id === s.id) {
          proj.container_status = 'stopped'
          proj.updated_at = s.updated_at
          this.db.upsertProject(this.toDbProjectRow(proj))
        }
        this.addTimeline(s.project_id, s.id, 'session_reconciled', {
          reason: match ? `container_state_${match.state}` : 'container_missing',
          released_gpus: released,
        })
      }
    }
  }

  private ensureMobiusProfiles(): void {
    const defaultMobiusKey = (process.env.MOBIUS_API_KEY || '').trim()
    const seeds: StoredProfile[] = [
      {
        name: 'qwen4-35b-a3b',
        provider: 'openai',
        base_url: 'https://mobius.sea-group.org/v1',
        api_key: defaultMobiusKey ? REDACTED_MARKER : '',
        has_api_key: Boolean(defaultMobiusKey),
        raw_api_key: defaultMobiusKey,
        model: 'Qwen4-35B-A3B',
        http_proxy: '',
        timeout_sec: 120,
        extra_params: { temperature: 0.2 },
        enabled: true,
      },
      {
        name: 'qwen3.8-27b',
        provider: 'openai',
        base_url: 'https://mobius.sea-group.org/v1',
        api_key: defaultMobiusKey ? REDACTED_MARKER : '',
        has_api_key: Boolean(defaultMobiusKey),
        raw_api_key: defaultMobiusKey,
        model: 'Qwen3.8-27B',
        http_proxy: '',
        timeout_sec: 120,
        extra_params: { temperature: 0.2 },
        enabled: true,
      },
    ]
    for (const seed of seeds) {
      if (!this.profiles.has(seed.name)) {
        this.profiles.set(seed.name, seed)
        this.db.upsertProfile(seed)
      }
    }
  }

  private seedDefaults(): void {
    this.db.saveBaseline(this.baseline)
    this.ensureMobiusProfiles()

    const tpl1: StoredTemplate = {
      name: 'pytorch-cu121',
      image: 'pytorch/pytorch:2.3.0-cuda12.1-cudnn8-devel',
      gpu_ids: ['0'],
      shm_size: '16g',
      mem_limit: '64g',
      timeout_sec: 7200,
      shell_prefix: '',
      default_cwd: '/workspace',
      mounts: [],
      env: { PYTHONUNBUFFERED: '1', CUDA_DEVICE_ORDER: 'PCI_BUS_ID' },
      secret_env: { WANDB_API_KEY: '', HF_TOKEN: '' },
      raw_secret_env: { WANDB_API_KEY: '', HF_TOKEN: '' },
    }
    const tpl2: StoredTemplate = {
      name: 'cpu-debug',
      image: 'python:3.11-slim',
      gpu_ids: [],
      shm_size: '1g',
      mem_limit: '16g',
      timeout_sec: 1800,
      shell_prefix: '',
      default_cwd: '/workspace',
      mounts: [],
      env: { PYTHONUNBUFFERED: '1' },
      secret_env: {},
      raw_secret_env: {},
    }
    this.templates.set(tpl1.name, tpl1)
    this.templates.set(tpl2.name, tpl2)
    this.db.upsertTemplate(tpl1)
    this.db.upsertTemplate(tpl2)

    this.agentBindings.set(DEFAULT_BINDING_KEY, 'qwen4-35b-a3b')
    this.db.replaceAllBindings(this.agentBindings)

    // Sample 1:1 Project + Task Dir + Session + Proposal + Pipeline
    const id = newId('proj')
    const now = nowIso()
    const taskDirPath = path.resolve(this.storageLayout.tasks_root, id)
    this.ensureProjectTaskDirs(taskDirPath)
    const ws = this.createInitialTaskWorkspace(
      taskDirPath,
      'Adaptive-Sparse-Attention',
      '面向长上下文 Transformer 的动态路由块稀疏注意力研究与自动化消融验证。',
    )
    const spec = this.buildProjectContainerSpec('pytorch-cu121', { gpu_ids: ['0'] })
    const sessId = `sess_${id}`
    const containerName = `pf_${id}`
    const sampleSession: StoredSession = {
      id: sessId,
      project_id: id,
      source_proposal_id: null,
      parent_exp_id: null,
      pipeline_run_id: null,
      container_id: null,
      status: 'stopped',
      workspace_path: taskDirPath,
      created_at: now,
      updated_at: now,
      effective_config: this.buildEffectiveConfigFromSpec(containerName, spec),
      gpu_ids: [],
      allow_shell: true,
      workspace: ws,
    }
    const sampleProject: StoredProject = {
      id,
      name: 'Adaptive-Sparse-Attention',
      description: '面向长上下文 Transformer 的动态路由块稀疏注意力研究与自动化消融验证。',
      default_template: 'pytorch-cu121',
      default_llm_profile: 'qwen4-35b-a3b',
      root_path: taskDirPath,
      task_dir_path: taskDirPath,
      container_session_id: sessId,
      container_name: containerName,
      container_id: null,
      container_status: 'stopped',
      config_dirty: false,
      container_spec: spec,
      created_at: now,
      updated_at: now,
      taskWorkspace: ws,
    }
    this.db.upsertProject(this.toDbProjectRow(sampleProject))
    this.db.upsertSession(this.toDbSessionRow(sampleSession))

    const prop: ProposalView = {
      id: newId('prop'),
      project_id: id,
      title: 'DR-BSA：动态路由块稀疏注意力方案 v1',
      doc_path: 'research/proposals/dr_bsa_v1.md',
      status: 'approved',
      created_at: now,
    }
    this.db.upsertProposal(prop)

    const samplePipe = this.pipelines.create({
      project_id: id,
      title: 'DR-BSA 六阶段自动科研流水线',
      problem_statement:
        '设计一种低显存开销、可泛化的动态路由块稀疏注意力算子，并在 32k 长上下文基准上严格超越 Dense Baseline。',
      execution_mode: 'manual',
      linked_session_id: sessId,
      step_mode: false,
    })
    samplePipe.workspace_path = taskDirPath
    const ser = this.pipelines.serializeOne(samplePipe.id)
    if (ser) this.db.upsertPipelineRecord(ser)
  }

  private ensureProjectTaskDirs(taskDirPath: string): void {
    for (const sub of ['', 'research', 'research/proposals', 'research/notes', 'workspace', 'stages', 'artifacts', 'logs']) {
      fs.mkdirSync(sub ? path.join(taskDirPath, sub) : taskDirPath, { recursive: true })
    }
  }

  private createInitialTaskWorkspace(
    taskDirPath: string,
    projectName: string,
    description: string,
  ): DiskFileWorkspace {
    return new DiskFileWorkspace(taskDirPath, {
      'research/README.md':
        `# ${projectName}\n\n` +
        `${description || 'Paper Factory 容器隔离科研任务工作区。'}\n\n` +
        '## 容器挂载说明\n' +
        '- `/workspace`：当前项目独立读写目录（含 `research/`、`workspace/`、`stages/`、`artifacts/`、`logs/`）\n' +
        '- `/share`：跨任务共享读写缓存目录（HuggingFace 模型与数据集缓存在此持久化）\n',
      'research/proposals/dr_bsa_v1.md':
        '# 动态路由块稀疏注意力 (DR-BSA)\n\n' +
        '## 1. 核心假设\n在 32k 长序列推理中，通过轻量级路由头动态选择 Top-K 注意力块，可在保持 >99% 全注意力精度的同时降低 60% 显存占用。\n\n' +
        '## 2. 评测指标\n- Primary Metric: `val_score` (LongBench / RULER 平均分)\n- Efficiency: 峰值显存 (GB) 与吞吐量 (tokens/s)\n',
      'research/notes/literature_notes.md':
        '# 文献笔记\n\n' +
        '- FlashAttention-2: IO-aware exact attention，但时间复杂度仍为 O(N^2)。\n' +
        '- Sliding Window / Sink Attention: 固定稀疏模式在跨段落检索任务上掉点明显。\n',
    })
  }

  private buildEffectiveConfigFromSpec(
    containerName: string,
    spec: ProjectContainerSpec,
  ): EffectiveConfigView {
    return {
      container_name: containerName,
      image: spec.image,
      gpu_ids: [...spec.gpu_ids],
      shm_size: spec.shm_size,
      mem_limit: spec.mem_limit,
      timeout_sec: spec.timeout_sec,
      shell_prefix: spec.shell_prefix,
      default_cwd: spec.default_cwd || '/workspace',
      proxy: { ...spec.proxy },
      security_flags: buildSecurityFlagsList({
        dropAllCaps: this.baseline.drop_all_caps,
        noNewPrivileges: this.baseline.no_new_privileges,
        pidsLimit: this.baseline.pids_limit,
        addHostGateway: this.baseline.add_host_gateway,
      }),
      mounts: [],
      env: { ...spec.env },
    }
  }

  private resolveProjectTaskDir(projectId: string, runId?: string): string {
    const project = this.projects.get(projectId)
    if (project) return project.task_dir_path
    return path.resolve(this.storageLayout.tasks_root, projectId || runId || 'default')
  }

  private getProjectTaskSummary(projectId: string): string {
    const project = this.projects.get(projectId)
    if (!project) return ''
    const files = project.taskWorkspace
      .listRawFiles()
      .filter((f) => f.startsWith('research/') || f.startsWith('workspace/'))
      .slice(0, 6)
    const snippets: string[] = []
    for (const rel of files) {
      try {
        const view = project.taskWorkspace.viewFile(rel, 1, 25)
        snippets.push(`### /workspace/${rel}\n${view.content}`)
      } catch {
        /* ignore unreadable */
      }
    }
    return snippets.join('\n\n').slice(0, 2400)
  }

  private async handlePipelineContainerAction(
    sessionId: string,
    action: ContainerHookAction,
  ): Promise<ContainerActionExecResult> {
    const session = this.sessions.get(sessionId)
    if (!session || session.status !== 'running') {
      return {
        type: action.type,
        ok: false,
        error: `绑定的 1:1 项目容器会话 ${sessionId} 未处于运行状态`,
      }
    }

    if (action.type === 'patch' && action.rel_path && action.content !== undefined) {
      try {
        const res = session.workspace.applyPatch(
          action.rel_path,
          '',
          action.content,
          action.create_if_missing ?? true,
        )
        this.addTimeline(session.project_id, session.id, 'file_patched', {
          path: res.path,
          commit_sha: res.commit_sha,
          by_role: action.role_id,
        })
        return {
          type: 'patch',
          ok: true,
          path: res.path,
          commit_sha: res.commit_sha,
        }
      } catch (err) {
        return {
          type: 'patch',
          ok: false,
          path: action.rel_path,
          error: (err as Error).message,
        }
      }
    }

    if (action.type === 'exec' && action.cmd) {
      return this.execContainerCommand(session.id, {
        cmd: action.cmd,
        ...(action.cwd ? { cwd: action.cwd } : {}),
        role_id: action.role_id,
      })
    }

    return {
      type: action.type,
      ok: false,
      error: '无效的容器操作指令',
    }
  }

  /**
   * 容器 exec 的可复用入口（R2 B 波抽取，行为与 handlePipelineContainerAction 的 exec 分支一致）：
   * 阻塞等待到命令结束（容器模板 timeout_sec 为上限），返回 TaskSnapshot 的投影。
   */
  async execContainerCommand(
    sessionId: string,
    payload: { cmd: string; cwd?: string; role_id?: string },
  ): Promise<ContainerActionExecResult> {
    const session = this.sessions.get(sessionId)
    if (!session || session.status !== 'running') {
      return {
        type: 'exec',
        ok: false,
        cmd: payload.cmd,
        error: `绑定的 1:1 项目容器会话 ${sessionId} 未处于运行状态`,
      }
    }
    try {
      const snap = await this.execInSessionAndWait(session.id, {
        cmd: payload.cmd,
        cwd: payload.cwd,
        source_role: payload.role_id ? `agent:${payload.role_id}` : 'agent',
      })
      return {
        type: 'exec',
        ok: snap.status === 'succeeded' && snap.exit_code === 0,
        cmd: payload.cmd,
        task_id: snap.task_id,
        exit_code: snap.exit_code,
        status: snap.status,
        tail: snap.tail,
      }
    } catch (err) {
      return {
        type: 'exec',
        ok: false,
        cmd: payload.cmd,
        error: (err as Error).message,
      }
    }
  }

  /**
   * R2 B 波：给 agent 工具循环注入的容器执行能力（exec_command / read_command_output / stop_command）。
   * - `run` → `execInSession`（最多等 wait_ms 后返回快照，正是 yield_ms 的语义）
   * - `readOutput` → `readTaskLogs`
   * - `stop` → `killTask`
   * 注：容器网关把 stdout/stderr 写进同一份日志，因此 `stdout` 承载合并日志，`stderr` 为空。
   */
  buildAgentExecCapability(sessionId: string): AgentExecCapability {
    return {
      run: async (request): Promise<AgentExecSnapshot> => {
        const snap = await this.execInSession(sessionId, {
          cmd: request.cmd,
          ...(request.cwd ? { cwd: request.cwd } : {}),
          ...(typeof request.wait_ms === 'number' ? { wait_ms: request.wait_ms } : {}),
          source_role: 'agent:tool',
        })
        const running = snap.status === 'running' || snap.status === 'pending'
        let merged = snap.tail ?? ''
        if (!running) {
          // 已结束：读全量日志（上限 4MB），让截断层决定回灌多少
          try {
            const full = this.readTaskLogs(snap.task_id, 0, 4 * 1024 * 1024)
            if (full.data) merged = full.data
          } catch {
            /* 读不到全量时退回 tail */
          }
        }
        return {
          task_id: snap.task_id,
          status: snap.status,
          exit_code: snap.exit_code,
          stdout: merged,
          stderr: '',
          tail: snap.tail ?? '',
          next_offset: snap.next_offset,
          cwd: snap.cwd,
          log_path: snap.log_path ?? undefined,
        }
      },
      readOutput: async (request): Promise<AgentExecLogChunk> => {
        const res = this.readTaskLogs(request.task_id, request.offset ?? 0, request.limit)
        return {
          task_id: res.task_id,
          status: res.status,
          exit_code: res.exit_code,
          data: res.data,
          offset: res.offset,
          next_offset: res.next_offset,
          eof: res.eof,
          size: res.size,
        }
      },
      stop: async (request): Promise<AgentExecStopResult> => {
        const res = await this.killTask(request.task_id)
        return {
          task_id: res.task_id,
          status: res.status,
          exit_code: res.exit_code,
          terminated: res.terminated,
          signal: res.signal,
          reason: res.reason,
        }
      },
    }
  }

  /** R2 B 波：agent 文件工具使用的工作区（与容器 /workspace 同源，路径语义对齐 exec 的 cwd） */
  getAgentWorkspace(run: PipelineRecord): AgentWorkspaceLike {
    const session = run.linked_session_id ? this.sessions.get(run.linked_session_id) : undefined
    if (session) return session.workspace
    return this.getTaskWorkspace(run.id)
  }


  // -------------------------------------------------------------------------
  // R6b · 策略审计 / 人工审批 / /share 显式搬运（REST 与 Agent 工具共用）
  // -------------------------------------------------------------------------

  /** `GET /pipelines/:runId/policy-decisions` 的数据源 */
  listPolicyDecisions(
    runId: string,
    limit = 200,
  ): { items: PolicyDecisionView[]; total: number; limit: number } {
    const capped = Math.max(1, Math.min(2000, Math.floor(limit) || 200))
    const items: PolicyDecisionView[] = this.db.listPolicyDecisions(runId, capped).map((row) => ({
      decision_id: row.decision_id,
      pipeline_id: row.pipeline_id,
      step_id: row.step_id ?? null,
      tool_call_id: row.tool_call_id ?? null,
      kind: (row.kind as PolicyDecisionView['kind']) ?? 'exec',
      subject: row.subject,
      decision: (row.decision as PolicyDecisionView['decision']) ?? 'allow',
      matched_rule: row.matched_rule ?? null,
      justification: row.justification ?? null,
      scope: (row.scope as PolicyDecisionView['scope']) ?? null,
      decided_by: (row.decided_by as PolicyDecisionView['decided_by']) ?? 'policy',
      created_at: row.created_at,
    }))
    return { items, total: items.length, limit: capped }
  }

  private toApprovalView(source: ApprovalRequest | ApprovalRow): ApprovalView {
    const isRow = 'payload_json' in source
    const payload = isRow
      ? (() => {
          try {
            return JSON.parse(source.payload_json || '{}') as ApprovalView['payload']
          } catch {
            return {}
          }
        })()
      : (source.payload ?? {})
    const decision = isRow ? source.decision ?? null : null
    const decidedBy = isRow ? source.decided_by ?? null : null
    const status: ApprovalView['status'] = isRow
      ? decision === null
        ? 'pending'
        : decidedBy === 'timeout'
          ? 'timeout'
          : decision === 'allow'
            ? 'allowed'
            : 'denied'
      : this.approvals.pending(source.pipeline_id).some((item) => item.approval_id === source.approval_id)
        ? 'pending'
        : 'allowed'
    return {
      approval_id: source.approval_id,
      pipeline_id: source.pipeline_id,
      node_id: source.node_id,
      step_id: source.step_id ?? null,
      tool_call_id: source.tool_call_id,
      kind: source.kind as ApprovalView['kind'],
      payload,
      justification: source.justification,
      matched_rule: source.matched_rule ?? null,
      signature: source.signature ?? null,
      created_at: source.created_at,
      expires_at: source.expires_at,
      status,
      decision,
      scope: isRow ? source.scope ?? null : null,
      decided_by: decidedBy,
      decided_at: isRow ? source.decided_at ?? null : null,
    }
  }

  /** 未决 + 最近已决（DB 为底，内存补刚落库前的请求） */
  listRunApprovals(runId: string): { items: ApprovalView[]; pending: number } {
    const rows = this.db.listApprovals(runId, 200)
    const items = rows.map((row) => this.toApprovalView(row))
    const known = new Set(items.map((item) => item.approval_id))
    for (const request of this.approvals.list(runId)) {
      if (!known.has(request.approval_id)) items.push(this.toApprovalView(request))
    }
    items.sort((a, b) => (a.created_at === b.created_at ? 0 : a.created_at < b.created_at ? -1 : 1))
    return { items, pending: items.filter((item) => item.status === 'pending').length }
  }

  /**
   * `POST /pipelines/:runId/approvals/:id/decision`：
   * 命中进程内等待者 → 唤醒策略层的 await（run 继续执行）；
   * 只命中库里的挂起行（服务重启后）→ 只结案落库，不再唤醒。
   */
  decideApproval(
    runId: string,
    approvalId: string,
    choice: ApprovalChoice,
    note?: string,
  ): { ok: true; approval: ApprovalView } {
    const outcome = this.approvals.resolveByUser(approvalId, choice)
    const row = this.db.listApprovals(runId, 500).find((item) => item.approval_id === approvalId) ?? null

    if (!outcome.ok) {
      if (outcome.status === 404 && !row) {
        throw new HttpError(404, `审批不存在: ${approvalId}`)
      }
      if (outcome.status === 404 && row) {
        const persisted = decidePersistedApproval(row, choice)
        if (!persisted.ok) throw new HttpError(persisted.status, persisted.detail ?? '审批已处理')
        return this.applyApprovalDecision(runId, row, choice, note, false)
      }
      throw new HttpError(outcome.status, outcome.detail ?? '审批状态不允许该操作')
    }

    const request = outcome.resolution?.request ?? this.approvals.get(approvalId) ?? null
    const source: ApprovalRequest | ApprovalRow | null = row ?? request
    if (!source) throw new HttpError(404, `审批不存在: ${approvalId}`)
    return this.applyApprovalDecision(runId, source, choice, note, true)
  }

  private applyApprovalDecision(
    runId: string,
    source: ApprovalRequest | ApprovalRow,
    choice: ApprovalChoice,
    note: string | undefined,
    resumed: boolean,
  ): { ok: true; approval: ApprovalView } {
    const decision: 'allow' | 'deny' = choice === 'deny' ? 'deny' : 'allow'
    const scope: 'once' | 'run' | 'rule' =
      choice === 'allow_rule' ? 'rule' : choice === 'allow_for_run' ? 'run' : 'once'
    const decidedAt = nowIso()
    let payload: ApprovalView['payload'] = {}
    if ('payload_json' in source) {
      try {
        payload = JSON.parse(source.payload_json || '{}') as ApprovalView['payload']
      } catch {
        payload = {}
      }
    } else {
      payload = source.payload ?? {}
    }
    if (!resumed) {
      // 库里遗留的挂起行：直接结案
      this.db.resolveApproval(source.approval_id, decision, scope, 'user', decidedAt)
    }
    const subject = payload.cmd ?? payload.path ?? payload.domain ?? source.approval_id
    try {
      this.db.insertPolicyDecision({
        pipeline_id: runId,
        step_id: source.step_id ?? null,
        tool_call_id: source.tool_call_id,
        kind: 'approval',
        subject,
        decision: decision === 'allow' ? 'approved' : 'denied',
        matched_rule: source.matched_rule ?? null,
        justification: note?.trim() || source.justification,
        scope,
        decided_by: 'user',
        created_at: decidedAt,
      })
    } catch (err) {
      console.error('[Paper Factory] 审批决策落库失败:', err)
    }
    // 命中等待者时，`approval_resolved` 已由策略层回调推送（单一事件源）；
    // 只有「重启后结案」才在这里补一条，避免重复事件。
    if (!resumed) {
      this.pipelines.pushRunEvent(runId, 'approval_resolved', {
        approval_id: source.approval_id,
        decision,
        decided_by: 'user',
        resumed: false,
      })
    }
    const fresh = this.db.listApprovals(runId, 500).find((item) => item.approval_id === source.approval_id)
    return { ok: true, approval: fresh ? this.toApprovalView(fresh) : this.toApprovalView(source) }
  }

  // -------------------------------------------------------------------------
  // R5（§3）· 审批归属到会话（保留上面的 run 级方法，不动签名）
  // -------------------------------------------------------------------------

  /**
   * 策略层只认识 `(pipeline_id, node_id)`，这里按节点反查它的会话。
   *
   * 为什么放在 store：`server/policy/**` 不在本轮写权限内，而且审批归属属于「宿主接线」的职责
   * （与 `getAgentSessions` / `routeAttachedInput` 同一层）。查不到 → `null`（旧数据语义不变）。
   */
  private sessionIdForApproval(
    pipelineId: string | null | undefined,
    nodeId: string | null | undefined,
  ): string | null {
    if (!pipelineId || !nodeId) return null
    try {
      return this.agentSessions?.registry.findAttached({ pipelineId, nodeId })?.id ?? null
    } catch (err) {
      console.error('[Paper Factory] 审批归属解析失败（按 NULL 落库）:', err)
      return null
    }
  }

  /** `ApprovalRow` → 会话级视图（多一个 `agent_session_id`，其余与 run 级同源） */
  private toSessionApprovalView(row: ApprovalRow): SessionApprovalItem {
    return { ...this.toApprovalView(row), agent_session_id: row.agent_session_id ?? null }
  }

  /**
   * `GET /api/v1/agent-sessions/:id/approvals` 的数据源。
   *
   * 只返回**归属到该会话**的行（`agent_session_id = id`）；旧数据（`NULL`）留在 run 级端点。
   * 另外补上「刚发起、还只在进程内」的请求（与 `listRunApprovals` 同语义）。
   */
  listSessionApprovals(sessionId: string): { items: SessionApprovalItem[]; pending: number } {
    const rows = this.db.listApprovalsBySession(sessionId, 200)
    const items = rows.map((row) => this.toSessionApprovalView(row))
    const known = new Set(items.map((item) => item.approval_id))
    const session = this.agentSessions?.registry.load(sessionId) ?? null
    const pipelineId = session?.pipeline_id ?? null
    if (pipelineId) {
      for (const request of this.approvals.pending(pipelineId)) {
        if (known.has(request.approval_id)) continue
        // 进程内请求还没落库时按节点归属兜底（同一 pipeline 下别的节点的审批不算本会话的）
        if (session?.node_id && request.node_id && request.node_id !== session.node_id) continue
        items.push({ ...this.toApprovalView(request), agent_session_id: sessionId })
      }
    }
    items.sort((a, b) => (a.created_at === b.created_at ? 0 : a.created_at < b.created_at ? -1 : 1))
    return { items, pending: items.filter((item) => item.status === 'pending').length }
  }

  /**
   * `POST /api/v1/agent-sessions/:id/approvals/:approvalId/decision`。
   *
   * 归属校验：行已归属**别的**会话 → 404（不泄露别人的审批）。
   * 决策本身复用 run 级 `decideApproval`（进程内等待者优先，库里遗留行结案），不重写一套。
   */
  decideSessionApproval(
    sessionId: string,
    approvalId: string,
    choice: ApprovalChoice,
    note?: string,
  ): SessionApprovalDecision {
    const row = this.db.getApproval(approvalId)
    if (row?.agent_session_id && row.agent_session_id !== sessionId) {
      throw new HttpError(404, `审批不存在: ${approvalId}`)
    }
    const session = this.agentSessions?.registry.load(sessionId) ?? null
    const pipelineId = row?.pipeline_id ?? session?.pipeline_id ?? null
    if (!pipelineId) throw new HttpError(404, `审批不存在: ${approvalId}`)
    const decided = this.decideApproval(pipelineId, approvalId, choice, note)
    return {
      ok: true,
      approval: { ...decided.approval, agent_session_id: row?.agent_session_id ?? null },
      routed_to: row?.agent_session_id ? 'session' : 'run',
    }
  }

  /** 项目工作区根（`/share` 搬运的落点；容器内 `/workspace`） */
  private projectWorkspaceRoot(projectId: string): string {
    const project = this.projects.get(projectId)
    if (project) return project.taskWorkspace.rootDir
    const fallback = path.resolve(this.storageLayout.tasks_root, projectId || 'default')
    fs.mkdirSync(fallback, { recursive: true })
    return fallback
  }

  private recordShareDecision(
    projectId: string,
    runId: string | null,
    subject: string,
    decision: 'allow' | 'forbidden',
    justification: string,
    matchedRule: string,
  ): void {
    try {
      this.db.insertPolicyDecision({
        pipeline_id: runId ?? projectId,
        step_id: null,
        tool_call_id: null,
        kind: 'write',
        subject,
        decision,
        matched_rule: matchedRule,
        justification,
        scope: null,
        decided_by: 'policy',
        created_at: nowIso(),
      })
    } catch (err) {
      console.error('[Paper Factory] share 决策落库失败:', err)
    }
  }

  /** R6b：`/share` → 任务工作区（默认 never 档下直接允许） */
  pullFromShareForProject(
    projectId: string,
    remotePath: string,
    localPath: string,
    runId?: string | null,
  ): ShareTransferResult {
    const result = pullFromShare(
      {
        sharedRoot: this.storageLayout.shared_root,
        workspaceRoot: this.projectWorkspaceRoot(projectId),
      },
      remotePath,
      localPath,
    )
    const run = runId ? this.pipelines.get(runId) : null
    this.addTimeline(run?.project_id ?? projectId, run?.linked_session_id ?? null, 'file_pulled_from_share', {
      run_id: runId ?? null,
      remote_path: result.remote_path,
      local_path: result.local_path,
      bytes: result.bytes,
      files: result.files,
    })
    return result
  }

  /**
   * R6b：任务工作区 → `/share`（宿主侧写通道）。
   * 默认 `never` 档允许并记 `policy_decisions`；其它档位一律拒绝（人工介入后再放宽）。
   */
  pushToShareForProject(
    projectId: string,
    localPath: string,
    remotePath: string,
    note?: string,
    runId?: string | null,
  ): ShareTransferResult {
    const runtime = resolveRuntimeProfile(process.env)
    if (runtime.approval_policy !== 'never') {
      this.recordShareDecision(
        projectId,
        runId ?? null,
        remotePath,
        'forbidden',
        `档位 ${runtime.approval_policy} 下不允许宿主侧 share_push：请人工确认后用 PAPER_FACTORY_RUNTIME_PROFILE=yolo 重试`,
        'share_push_requires_human',
      )
      throw new HttpError(
        403,
        `档位 ${runtime.approval_policy} 下不允许宿主侧 share_push（只读共享目录下请用 share_pull 读缓存）`,
      )
    }
    const result = pushToShare(
      {
        sharedRoot: this.storageLayout.shared_root,
        workspaceRoot: this.projectWorkspaceRoot(projectId),
      },
      localPath,
      remotePath,
    )
    this.recordShareDecision(
      projectId,
      runId ?? null,
      result.remote_path ?? remotePath,
      'allow',
      note?.trim() || '/share 只读：写回走宿主侧受限通道（share_push）',
      'share_push',
    )
    const run = runId ? this.pipelines.get(runId) : null
    this.addTimeline(run?.project_id ?? projectId, run?.linked_session_id ?? null, 'file_pushed_to_share', {
      run_id: runId ?? null,
      local_path: result.local_path,
      remote_path: result.remote_path,
      bytes: result.bytes,
      files: result.files,
    })
    return result
  }

  /** Agent 工具 `share_pull` 的宿主能力（写时间线，不直接碰 `/share`） */
  buildAgentShareCapability(run: PipelineRecord): AgentShareCapability {
    return {
      pull: async (input) => {
        const result = this.pullFromShareForProject(run.project_id, input.remote_path, input.local_path, run.id)
        return { bytes: result.bytes, files: result.files, remote_path: result.remote_path ?? null, local_path: result.local_path ?? null }
      },
    }
  }

  // -------------------------------------------------------------------------
  // Timeline
  // -------------------------------------------------------------------------
  addTimeline(
    projectId: string,
    sessionId: string | null,
    eventType: string,
    payload: Record<string, unknown>,
  ): TimelineEventView {
    const evt: TimelineEventView = {
      id: newId('ev'),
      project_id: projectId,
      session_id: sessionId,
      event_type: eventType,
      payload,
      created_at: nowIso(),
    }
    this.timeline.unshift(evt)
    if (this.timeline.length > 600) {
      this.timeline.length = 600
    }
    try {
      this.db.insertTimelineEvent(evt)
    } catch {
      /* non-fatal */
    }
    return evt
  }

  // -------------------------------------------------------------------------
  // Unified .env Storage Layout & SQLite Status & Read-Only /share Inspector
  // -------------------------------------------------------------------------
  private probeStoragePath(
    key: string,
    label: string,
    hostPath: string,
    containerPath: string | null,
    description: string,
  ): StoragePathStatus {
    const exists = fs.existsSync(hostPath)
    let writable = false
    if (exists) {
      try {
        fs.accessSync(hostPath, fs.constants.W_OK)
        writable = true
      } catch {
        writable = false
      }
    }
    return {
      key,
      label,
      host_path: hostPath,
      container_path: containerPath,
      exists,
      writable,
      description,
    }
  }

  getStorageLayoutView(): StorageLayoutView {
    const l = this.storageLayout
    const counts = this.db.getRecordCounts()
    return {
      storage_root: l.storage_root,
      env_var_name: l.env_var_name,
      meta_dir: l.meta_dir,
      db_path: this.db.dbPath,
      sqlite_wal_enabled: true,
      journal_mode: this.db.journalMode,
      migrated_from_json: this.migratedFromJson,
      shared_root: l.shared_root,
      hf_cache_dir: l.hf_cache_dir,
      datasets_dir: l.datasets_dir,
      models_dir: l.models_dir,
      tasks_root: l.tasks_root,
      record_counts: counts,
      paths: [
        this.probeStoragePath(
          'storage_root',
          '工程存储根目录 (.env)',
          l.storage_root,
          null,
          '由环境变量 PAPER_FACTORY_ROOT_DIR 指定的宿主机磁盘根目录，启动自动检查并建目录',
        ),
        this.probeStoragePath(
          'shared_root',
          '跨任务共享存储根目录 (share)',
          l.shared_root,
          '/share',
          '所有 1:1 项目容器均自动读写挂载至 /share，用于跨任务持久化 HF 模型与数据集缓存',
        ),
        this.probeStoragePath(
          'hf_cache_dir',
          'HuggingFace 模型/Hub 缓存',
          l.hf_cache_dir,
          '/share/huggingface',
          '自动注入 HF_HOME / TRANSFORMERS_CACHE / HUGGINGFACE_HUB_CACHE',
        ),
        this.probeStoragePath(
          'datasets_dir',
          '共享数据集缓存目录',
          l.datasets_dir,
          '/share/datasets',
          '自动注入 HF_DATASETS_CACHE，供各项目容器共享访问',
        ),
        this.probeStoragePath(
          'models_dir',
          '共享权重与 Torch 缓存',
          l.models_dir,
          '/share/models',
          '自动注入 TORCH_HOME，存放预训练权重检查点',
        ),
        this.probeStoragePath(
          'tasks_root',
          '项目独立任务目录根路径 (tasks)',
          l.tasks_root,
          '/workspace (按项目 1:1 挂载)',
          '每新建一个项目自动创建 <tasks_root>/<project_id>/ 并 1:1 挂载至容器 /workspace',
        ),
        this.probeStoragePath(
          'meta_dir',
          '平台 SQLite 元数据目录（宿主机隔离）',
          l.meta_dir,
          null,
          '存放 paper_factory.db (WAL 模式) 与安全策略 security.json，严禁挂载进容器',
        ),
      ],
    }
  }

  getBaselineConfig(): ContainerBaselineConfig {
    return {
      ...this.baseline,
      default_proxy: { ...this.baseline.default_proxy },
    }
  }

  saveBaselineConfig(patch: Partial<ContainerBaselineConfig>): ContainerBaselineConfig {
    const pids =
      patch.pids_limit !== undefined
        ? Math.max(64, Math.min(8192, Math.round(Number(patch.pids_limit) || 512)))
        : this.baseline.pids_limit
    this.baseline = {
      default_proxy: normalizeProxy(patch.default_proxy, this.baseline.default_proxy),
      pids_limit: pids,
      drop_all_caps: patch.drop_all_caps !== undefined ? Boolean(patch.drop_all_caps) : this.baseline.drop_all_caps,
      no_new_privileges:
        patch.no_new_privileges !== undefined
          ? Boolean(patch.no_new_privileges)
          : this.baseline.no_new_privileges,
      add_host_gateway:
        patch.add_host_gateway !== undefined
          ? Boolean(patch.add_host_gateway)
          : this.baseline.add_host_gateway,
      default_shm_size: patch.default_shm_size?.trim() || this.baseline.default_shm_size || '16g',
      default_mem_limit:
        patch.default_mem_limit !== undefined
          ? (patch.default_mem_limit?.trim() || null)
          : this.baseline.default_mem_limit,
      auto_start_on_project_create:
        patch.auto_start_on_project_create !== undefined
          ? Boolean(patch.auto_start_on_project_create)
          : this.baseline.auto_start_on_project_create,
    }
    this.db.saveBaseline(this.baseline)
    return this.getBaselineConfig()
  }

  private resolveSharePath(relPath: string): { abs: string; rel: string } {
    const root = fs.realpathSync(this.storageLayout.shared_root)
    const cleaned = (relPath || '.').trim().replace(/\\/g, '/').replace(/^\/+/, '') || '.'
    if (cleaned.includes('\0')) throw new WorkspaceFileError(403, '非法共享路径')
    const candidate = cleaned === '.' ? root : path.resolve(root, cleaned)
    if (candidate !== root && !isPathInside(root, candidate)) {
      throw new WorkspaceFileError(403, `路径越界，禁止访问共享根目录之外: ${relPath}`)
    }
    if (fs.existsSync(candidate)) {
      const realTarget = fs.realpathSync(candidate)
      if (realTarget !== root && !isPathInside(root, realTarget)) {
        throw new WorkspaceFileError(403, `符号链接越界，拒绝访问: ${relPath}`)
      }
    }
    const normRel = path.relative(root, candidate).replace(/\\/g, '/') || '.'
    return { abs: candidate, rel: normRel }
  }

  findShareFiles(globPattern = '*', relDir = '.', maxResults = 400): FindResult {
    const { abs: startAbs } = this.resolveSharePath(relDir)
    const root = fs.realpathSync(this.storageLayout.shared_root)
    const matcher = globToRegex(globPattern || '*')
    const entriesList: FindEntry[] = []
    let truncated = false

    const walk = (dir: string) => {
      if (entriesList.length >= maxResults) {
        truncated = true
        return
      }
      let dirEntries: fs.Dirent[]
      try {
        dirEntries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      } catch {
        return
      }
      for (const entry of dirEntries) {
        if (entriesList.length >= maxResults) {
          truncated = true
          return
        }
        const full = path.join(dir, entry.name)
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          walk(full)
        } else if (entry.isFile()) {
          const rel = path.relative(root, full).replace(/\\/g, '/')
          if (matcher.test(entry.name) || matcher.test(rel)) {
            let size = 0
            try {
              size = fs.statSync(full).size
            } catch {
              size = 0
            }
            entriesList.push({ path: rel, size_bytes: size, is_dir: false })
          }
        }
      }
    }

    if (fs.existsSync(startAbs) && fs.statSync(startAbs).isDirectory()) {
      walk(startAbs)
    }
    return {
      pattern: globPattern || '*',
      root: this.storageLayout.shared_root,
      entries: entriesList,
      truncated,
    }
  }

  viewShareFile(relPath: string, startLine = 1, endLine = 2000): ViewFileResult {
    const { abs, rel } = this.resolveSharePath(relPath)
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new WorkspaceFileError(404, `共享文件不存在: ${relPath}`)
    }
    const stat = fs.statSync(abs)
    if (stat.size > 512 * 1024) {
      throw new WorkspaceFileError(413, `共享文件过大 (${Math.round(stat.size / 1024)} KB)，请使用容器内脚本查看`)
    }
    const raw = fs.readFileSync(abs)
    if (raw.includes(0)) {
      throw new WorkspaceFileError(415, `二进制模型/权重文件暂不支持文本预览: ${rel}`)
    }
    const lines = raw.toString('utf-8').split(/\r?\n/)
    const total = lines.length
    const s = Math.max(1, Math.min(startLine, total))
    const e = Math.max(s, Math.min(endLine, total))
    return {
      path: rel,
      start_line: s,
      end_line: e,
      total_lines: total,
      truncated: e < total,
      size_bytes: stat.size,
      content: lines.slice(s - 1, e).join('\n'),
    }
  }

  private resetTaskWorkspaceDir(run: PipelineRecord, cleanCodeWorkspace = false): void {
    const project = this.projects.get(run.project_id)
    const wsPath = project?.task_dir_path || run.workspace_path || path.join(this.storageLayout.tasks_root, run.project_id)
    run.workspace_path = wsPath

    if (isPathInside(this.storageLayout.tasks_root, wsPath)) {
      const subDirsToClean = ['stages', 'artifacts', 'logs', '.logs']
      if (cleanCodeWorkspace) {
        subDirsToClean.push('workspace')
      }
      for (const sub of subDirsToClean) {
        const target = path.join(wsPath, sub)
        if (isPathInside(wsPath, target) && fs.existsSync(target)) {
          try {
            fs.rmSync(target, { recursive: true, force: true })
          } catch {
            /* ignore cleanup errors */
          }
        }
      }
    }
    this.ensureProjectTaskDirs(wsPath)
    if (project) {
      project.taskWorkspace = new DiskFileWorkspace(wsPath, {})
      const sess = project.container_session_id ? this.sessions.get(project.container_session_id) : undefined
      if (sess) sess.workspace = project.taskWorkspace
    }
  }

  // ---------------------------------------------------------------------------
  // R4（§1 / §3 / §4）· Agent 会话控制面的宿主能力
  // ---------------------------------------------------------------------------

  /**
   * R4（§3）· standalone（脱离编排的调试会话）的 `AgentStepInput` 组装。
   *
   * 与 `pipelineEngine.runLiveStep` 的差别（刻意最小化）：
   * - 没有 goal / 上下文 8 层装配 / 审阅闸门 / 子 Agent（调试会话只需要「跑得动」）；
   * - 工具表用角色默认集（`role` 里给 `group`，工具注册表按组过滤）；
   * - 工作区与 exec 是**真实**的（会改文件），所以 UI 必须明示 + `restart{clean_workspace:true}` 复位。
   */
  private buildStandaloneStepInput(ctx: SessionStepBuildContext): AgentStepInput {
    const session = ctx.session
    const resolved = this.resolveRoleExecution(session.role_id, {}, {})
    if (!resolved.llmConfig) {
      throw new HttpError(
        409,
        `角色 ${session.role_id} 没有绑定可用的 LLM 端点：无法启动调试会话（请在配置中心绑定端点）`,
      )
    }
    const role = buildRoleManifest(session.role_id, resolved.binding)
    const project = this.projects.get(session.project_id)
    const wsPath =
      session.workspace_path ??
      project?.task_dir_path ??
      this.resolveProjectTaskDir(session.project_id, session.pipeline_id ?? undefined)
    const workspace = new DiskFileWorkspace(wsPath, {})
    const exec = session.container_id ? this.buildAgentExecCapability(session.container_id) : undefined
    const instruction =
      ctx.pendingInput
        .map((item) => String(item.text ?? '').trim())
        .filter((text) => text.length > 0)
        .join('\n\n') || '（调试会话）请先阅读工作区现状，等待控制台下发具体任务。'
    const runtime = resolveRuntimeProfile(process.env)
    return {
      run: {
        run_id: `standalone:${session.id}`,
        project_id: session.project_id,
        session_id: session.container_id ?? '',
        stage: session.stage,
      },
      role,
      instruction,
      context: { digest: '' },
      budget: budgetForRole(role),
      signal: ctx.signal,
      policy: createToolPolicy({
        runtime,
        role_id: session.role_id,
        group: resolved.binding.group,
        pipeline_id: session.pipeline_id ?? `standalone:${session.id}`,
      }),
      cfg: resolved.llmConfig,
      workspace,
      ...(exec ? { exec } : {}),
      pendingInput: ctx.pendingInput,
      historySeed: ctx.historySeed,
      sessionId: session.id,
      temperature: resolved.binding.temperature,
      // 只有流水线级覆盖才进这里；端点值随 `cfg` 走（见 llm/maxTokens.ts 的两级链）
      maxTokens: resolved.step_max_tokens ?? undefined,
    }
  }

  /**
   * R4（§1 `restart{clean_workspace:true}`）· 调试会话的工作区复位。
   *
   * 规格书说「走 `server/agent/branches/isolation.ts` 的重置」，但该文件只提供
   * `branchRoot` / `mergeBranch`（**没有** reset API），所以这里复用 store 既有的
   * `resetTaskWorkspaceDir`（清 `stages/artifacts/logs/workspace` + 重建目录），语义更贴合「复位」。
   */
  private resetSessionWorkspace(session: AgentSessionRecord): boolean {
    const run = session.pipeline_id ? this.pipelines.get(session.pipeline_id) : null
    if (run) {
      this.resetTaskWorkspaceDir(run, true)
      return true
    }
    const project = this.projects.get(session.project_id)
    const wsPath =
      session.workspace_path ??
      project?.task_dir_path ??
      path.join(this.storageLayout.tasks_root, session.project_id)
    if (!isPathInside(this.storageLayout.tasks_root, wsPath)) return false
    for (const sub of ['stages', 'artifacts', 'logs', '.logs', 'workspace']) {
      const target = path.join(wsPath, sub)
      if (isPathInside(wsPath, target) && fs.existsSync(target)) {
        try {
          fs.rmSync(target, { recursive: true, force: true })
        } catch {
          /* 清理失败不阻断 restart */
        }
      }
    }
    this.ensureProjectTaskDirs(wsPath)
    return true
  }

  /** R4（§1 `stop{kill_container_procs:true}`）：按会话杀容器内进程组 —— 本仓库尚无 pgid 台账，跳过并 warn */
  private async killSessionContainerProcs(
    session: AgentSessionRecord,
  ): Promise<{ killed: number; skipped: boolean; reason?: string }> {
    // TODO(R7)：`agent_sessions` 没有 pgid 台账（R4 规格里的 `dockerRuntime.ts:495-516` 在当前仓库不存在），
    // 找不到就按规格「跳过并 warn」，不要让 stop 因为清理失败而变成 500。
    console.warn('[agent-session] kill_container_procs 跳过：尚无按会话记录的 pgid 台账', {
      session_id: session.id,
      container_id: session.container_id,
    })
    return { killed: 0, skipped: true, reason: 'no_session_pgid_registry' }
  }

  /** R4（§3）：挂载会话的容器是否在跑（`container_id` 存的是 store 的挂载会话 id） */
  private async isSessionContainerRunning(sessionId: string): Promise<boolean> {
    const mount = this.sessions.get(sessionId)
    const containerId = mount?.container_id
    if (!containerId) return false
    try {
      return await this.dockerRuntime.isContainerRunning(containerId)
    } catch {
      return false
    }
  }

  /** R4（§3）：standalone 建会话时的工作区 / 容器解析（沿用项目的 task dir 与挂载会话） */
  private resolveSessionEnvForProject(projectId: string): {
    workspacePath: string | null
    containerId: string | null
  } {
    const project = this.projects.get(projectId)
    if (!project) {
      throw new HttpError(404, `项目不存在: ${projectId}`)
    }
    return {
      workspacePath: project.task_dir_path ?? this.resolveProjectTaskDir(projectId),
      containerId: project.container_session_id ?? null,
    }
  }

  private saveTaskStepArtifact(run: PipelineRecord, step: PipelineStepArtifact): void {
    try {
      const ws = this.getTaskWorkspace(run.id)
      const stagesDir = path.join(ws.rootDir, 'stages')
      fs.mkdirSync(stagesDir, { recursive: true })
      const prefix = `S${step.stage}_${String(step.step_index + 1).padStart(2, '0')}_${step.role_id}`
      const mdContent =
        `# Stage ${step.stage} · ${step.role_display_name} (${step.role_id})\n\n` +
        `- 模型: ${step.llm_profile_name || 'default'} (${step.model})\n` +
        `- 判决: ${step.verdict || '—'}\n` +
        `- 时间: ${step.updated_at}\n\n` +
        `## 摘要\n\n${String(step.output_summary?.text ?? '')}\n\n` +
        `## 输出正文\n\n${String(step.output?.llm_response ?? JSON.stringify(step.output, null, 2))}\n`
      fs.writeFileSync(path.join(stagesDir, `${prefix}.md`), mdContent, 'utf-8')
      fs.writeFileSync(
        path.join(stagesDir, `${prefix}.json`),
        JSON.stringify(step.output, null, 2),
        'utf-8',
      )
    } catch {
      /* ignore non-fatal artifact write failure */
    }
  }

  private saveTaskCoeArtifact(run: PipelineRecord, report: CoeAuditReport): void {
    try {
      const ws = this.getTaskWorkspace(run.id)
      const artDir = path.join(ws.rootDir, 'artifacts')
      fs.mkdirSync(artDir, { recursive: true })
      fs.writeFileSync(
        path.join(artDir, 'coe_audit_report.json'),
        JSON.stringify(report, null, 2),
        'utf-8',
      )
      const sectionMd = Object.entries(report.draft_sections)
        .map(([sec, body]) => `## ${sec}\n\n${body}`)
        .join('\n\n')
      const paperMd = `# ${report.draft_title}\n\n${sectionMd}\n`
      fs.writeFileSync(path.join(artDir, 'paper_draft.md'), paperMd, 'utf-8')
    } catch {
      /* ignore non-fatal artifact write failure */
    }
  }

  getTaskWorkspace(runId: string): DiskFileWorkspace {
    const run = this.pipelines.get(runId)
    if (!run) throw new HttpError(404, `流水线任务不存在: ${runId}`)
    const proj = this.projects.get(run.project_id)
    if (proj) {
      this.ensureProjectTaskDirs(proj.task_dir_path)
      return proj.taskWorkspace
    }
    const wsPath = run.workspace_path || path.join(this.storageLayout.tasks_root, run.project_id)
    this.ensureProjectTaskDirs(wsPath)
    return new DiskFileWorkspace(wsPath, {})
  }

  // -------------------------------------------------------------------------
  // Config: LLM Profiles
  // -------------------------------------------------------------------------
  listProfiles(): LLMProfileView[] {
    return Array.from(this.profiles.values()).map((p) => this.maskProfile(p))
  }

  private maskProfile(p: StoredProfile): LLMProfileView {
    return {
      name: p.name,
      provider: p.provider,
      base_url: p.base_url,
      api_key: p.raw_api_key ? REDACTED_MARKER : '',
      has_api_key: Boolean(p.raw_api_key),
      model: p.model,
      http_proxy: p.http_proxy,
      timeout_sec: p.timeout_sec,
      extra_params: { ...p.extra_params },
      enabled: p.enabled !== false,
      ...(typeof p.context_window === 'number' && p.context_window > 0
        ? { context_window: p.context_window }
        : {}),
      // 端点级输出上限（`null` = 未设置 → 运行时按「窗口余量」封顶）
      max_tokens: asOutputTokenLimit(p.max_tokens),
    }
  }

  getRawProfile(name: string): StoredProfile | undefined {
    return this.profiles.get(name)
  }

  /**
   * 保存端点，并在「用户没填 `context_window` 且旧记录也没有」时**自动探测**
   * `{base_url}/models` 回填（vLLM `max_model_len` / LM Studio `max_context_length` /
   * 部分网关 `context_length`，见 `llm/probe.ts`）。
   *
   * 三条硬口径：
   * 1. 用户显式给了 `context_window` → **绝不覆盖**（也不探测）；
   * 2. 旧记录已有有效值 → 沿用，不探测（避免每次保存都打端点）；
   * 3. 探测失败 → 保存照常成功，`context_window` 保持未设置（运行期由 128000 / 环境变量兜底）。
   */
  async saveProfile(name: string, payload: LLMProfilePayload): Promise<LLMProfileView> {
    const cleanName = name.trim()
    if (!cleanName) throw new HttpError(422, 'Profile 名称不能为空')
    const existing = this.profiles.get(cleanName)
    // 保存校验：0 / 负数 / 非数字 / > 4_000_000 → HttpError(400)
    const requestedMaxTokens = normalizeProfileMaxTokens(payload.max_tokens)
    let nextKey = existing?.raw_api_key ?? ''
    if (payload.api_key !== undefined && payload.api_key !== REDACTED_MARKER) {
      nextKey = payload.api_key.trim()
    }
    const nextBaseUrl = payload.base_url ?? existing?.base_url ?? ''
    const nextModel = payload.model ?? existing?.model ?? ''
    /**
     * R5（§3.2）：上下文窗口。优先级：用户显式值 > 已有值 > **自动探测**。
     * 无效口径（0 / 负数 / 非数字）一律当「没填」。
     */
    let contextWindow =
      asPositiveWindow(payload.context_window) ?? asPositiveWindow(existing?.context_window)
    if (contextWindow === null) {
      contextWindow = await this.detectProfileContextWindow(nextBaseUrl, nextKey, nextModel)
    }
    const updated: StoredProfile = {
      name: cleanName,
      provider: payload.provider ?? existing?.provider ?? 'openai',
      base_url: nextBaseUrl,
      api_key: nextKey ? REDACTED_MARKER : '',
      has_api_key: Boolean(nextKey),
      raw_api_key: nextKey,
      model: nextModel,
      http_proxy: payload.http_proxy ?? existing?.http_proxy ?? '',
      timeout_sec: payload.timeout_sec ?? existing?.timeout_sec ?? 120,
      extra_params: payload.extra_params ?? existing?.extra_params ?? {},
      ...(contextWindow !== null ? { context_window: contextWindow } : {}),
      // 端点级输出上限：`undefined` = 沿用旧值；`null` = 显式清除（未设置）
      max_tokens:
        requestedMaxTokens !== undefined
          ? requestedMaxTokens
          : asOutputTokenLimit(existing?.max_tokens),
      enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : (existing?.enabled ?? true),
    }
    this.profiles.set(cleanName, updated)
    this.db.upsertProfile(updated)
    return this.maskProfile(updated)
  }

  /**
   * 保存路径的窗口自动探测：命中该模型**自己的**窗口 → 返回数字并打一行日志；
   * 其它情况（端点没起来 / 没这个模型 / 没有窗口字段）→ `null`，**不抛也不阻塞保存**。
   */
  private async detectProfileContextWindow(
    base_url: string,
    api_key: string,
    model: string,
  ): Promise<number | null> {
    const url = String(base_url ?? '').trim()
    if (!url) return null
    try {
      const probe = await probeEndpointModels({ base_url: url, api_key, model })
      const detected = probe.ok ? detectContextWindowForModel(probe, model) : null
      if (!detected) return null
      console.log(
        '[llm] 自动识别 context_window=%d（%s）',
        detected.context_window,
        `${detected.model_id ?? model} · ${detected.source_field}`,
      )
      return detected.context_window
    } catch {
      // 探测器本身约定不抛；这里只做最后一道保险：任何意外都不影响保存
      return null
    }
  }

  setProfileEnabled(name: string, enabled: boolean): LLMProfileView {
    const profile = this.profiles.get(name)
    if (!profile) {
      throw new HttpError(404, `LLM Profile 不存在: ${name}`)
    }
    profile.enabled = Boolean(enabled)
    this.db.upsertProfile(profile)
    return this.maskProfile(profile)
  }

  duplicateProfile(sourceName: string, newName?: string): LLMProfileView {
    const source = this.profiles.get(sourceName)
    if (!source) {
      throw new HttpError(404, `LLM Profile 不存在: ${sourceName}`)
    }
    let targetName = (newName ?? '').trim()
    if (targetName) {
      if (this.profiles.has(targetName)) {
        throw new HttpError(409, `目标 LLM Profile 标识名称已存在: ${targetName}`)
      }
    } else {
      let candidate = `${source.name}-copy`
      let index = 2
      while (this.profiles.has(candidate)) {
        candidate = `${source.name}-copy-${index}`
        index += 1
      }
      targetName = candidate
    }
    const cloned: StoredProfile = {
      ...source,
      name: targetName,
      api_key: source.raw_api_key ? REDACTED_MARKER : '',
      has_api_key: Boolean(source.raw_api_key),
      extra_params: { ...source.extra_params },
      enabled: source.enabled !== false,
    }
    this.profiles.set(targetName, cloned)
    this.db.upsertProfile(cloned)
    return this.maskProfile(cloned)
  }

  deleteProfile(name: string): void {
    if (!this.profiles.has(name)) {
      throw new HttpError(404, `LLM Profile 不存在: ${name}`)
    }
    this.profiles.delete(name)
    this.db.deleteProfile(name)
  }

  // -------------------------------------------------------------------------
  // Config: Container Templates
  // -------------------------------------------------------------------------
  listTemplates(): ContainerTemplateView[] {
    return Array.from(this.templates.values()).map((t) => this.maskTemplate(t))
  }

  private maskTemplate(t: StoredTemplate): ContainerTemplateView {
    const maskedSecrets: Record<string, string> = {}
    for (const [k, v] of Object.entries(t.raw_secret_env)) {
      maskedSecrets[k] = v ? REDACTED_MARKER : ''
    }
    return {
      name: t.name,
      image: t.image,
      gpu_ids: [...t.gpu_ids],
      shm_size: t.shm_size,
      mem_limit: t.mem_limit,
      timeout_sec: t.timeout_sec,
      shell_prefix: t.shell_prefix,
      default_cwd: t.default_cwd,
      mounts: [],
      env: { ...t.env },
      secret_env: maskedSecrets,
    }
  }

  saveTemplate(name: string, payload: Partial<ContainerTemplateView>): ContainerTemplateView {
    const cleanName = name.trim()
    if (!cleanName) throw new HttpError(422, '模板名称不能为空')
    const existing = this.templates.get(cleanName)

    const nextSecrets: Record<string, string> = { ...(existing?.raw_secret_env ?? {}) }
    if (payload.secret_env !== undefined) {
      const rebuilt: Record<string, string> = {}
      for (const [k, v] of Object.entries(payload.secret_env)) {
        if (v === REDACTED_MARKER && existing?.raw_secret_env[k] !== undefined) {
          rebuilt[k] = existing.raw_secret_env[k]
        } else {
          rebuilt[k] = v
        }
      }
      Object.keys(nextSecrets).forEach((k) => delete nextSecrets[k])
      Object.assign(nextSecrets, rebuilt)
    }

    const updated: StoredTemplate = {
      name: cleanName,
      image: payload.image ?? existing?.image ?? 'python:3.11-slim',
      gpu_ids: payload.gpu_ids ?? existing?.gpu_ids ?? [],
      shm_size: payload.shm_size ?? existing?.shm_size ?? '16g',
      mem_limit: payload.mem_limit !== undefined ? payload.mem_limit : (existing?.mem_limit ?? null),
      timeout_sec: payload.timeout_sec ?? existing?.timeout_sec ?? 3600,
      shell_prefix: payload.shell_prefix ?? existing?.shell_prefix ?? '',
      default_cwd: payload.default_cwd ?? existing?.default_cwd ?? '/workspace',
      mounts: [],
      env: payload.env ?? existing?.env ?? {},
      secret_env: {},
      raw_secret_env: nextSecrets,
    }
    this.templates.set(cleanName, updated)
    this.db.upsertTemplate(updated)
    return this.maskTemplate(updated)
  }

  deleteTemplate(name: string): void {
    if (!this.templates.has(name)) {
      throw new HttpError(404, `容器模板不存在: ${name}`)
    }
    this.templates.delete(name)
    this.db.deleteTemplate(name)
  }

  // -------------------------------------------------------------------------
  // Agent Model Bindings & Per-Role Prompt/Param Tuning
  // -------------------------------------------------------------------------
  getGlobalBindingsRecord(): Record<string, string | null> {
    const out: Record<string, string | null> = {}
    for (const [k, v] of this.agentBindings.entries()) {
      out[k] = v
    }
    return out
  }

  getGlobalRoleParamsRecord(): Record<string, Partial<AgentRoleParamConfig>> {
    const out: Record<string, Partial<AgentRoleParamConfig>> = {}
    for (const [k, v] of this.roleParams.entries()) {
      out[k] = { ...v }
    }
    return out
  }

  private findEnabledFallbackProfile(excludeName?: string): StoredProfile | undefined {
    const defaultKey = this.agentBindings.get(DEFAULT_BINDING_KEY)
    if (defaultKey && defaultKey !== excludeName) {
      const defProfile = this.profiles.get(defaultKey)
      if (defProfile && defProfile.enabled !== false) {
        return defProfile
      }
    }
    for (const p of this.profiles.values()) {
      if (p.enabled !== false && p.name !== excludeName) {
        return p
      }
    }
    for (const p of this.profiles.values()) {
      if (p.enabled !== false) {
        return p
      }
    }
    return undefined
  }

  resolveRoleExecution(
    roleId: string,
    overrides: Record<string, string | null> = {},
    promptOverrides: Record<string, Partial<AgentRoleParamConfig>> = {},
  ): ResolvedRoleExecution {
    const role = ROLE_MAP.get(roleId)
    let profile: StoredProfile | undefined
    let source: AgentModelSource = 'unbound'
    let configuredProfileName: string | null = null
    let configuredProfileDisabled = false
    let fallbackReason: string | null = null

    const sessionOverride = overrides[roleId]
    const globalBound = this.agentBindings.get(roleId) ?? null
    const defaultBound = this.agentBindings.get(DEFAULT_BINDING_KEY) ?? null

    if (sessionOverride && this.profiles.has(sessionOverride)) {
      const target = this.profiles.get(sessionOverride)!
      configuredProfileName = target.name
      if (target.enabled !== false) {
        profile = target
        source = 'session_override'
      } else {
        configuredProfileDisabled = true
        profile = this.findEnabledFallbackProfile(target.name)
        source = profile ? 'fallback' : 'unbound'
        fallbackReason = profile
          ? `原绑定端点 ${target.name} 已停用，已自动回退至 ${profile.name}`
          : `原绑定端点 ${target.name} 已停用，且无可用的启用端点`
      }
    } else if (globalBound && this.profiles.has(globalBound)) {
      const target = this.profiles.get(globalBound)!
      configuredProfileName = target.name
      if (target.enabled !== false) {
        profile = target
        source = 'global_default'
      } else {
        configuredProfileDisabled = true
        profile = this.findEnabledFallbackProfile(target.name)
        source = profile ? 'fallback' : 'unbound'
        fallbackReason = profile
          ? `原绑定端点 ${target.name} 已停用，已自动回退至 ${profile.name}`
          : `原绑定端点 ${target.name} 已停用，且无可用的启用端点`
      }
    } else if (defaultBound && this.profiles.has(defaultBound)) {
      const target = this.profiles.get(defaultBound)!
      configuredProfileName = target.name
      if (target.enabled !== false) {
        profile = target
        source = 'fallback'
      } else {
        configuredProfileDisabled = true
        profile = this.findEnabledFallbackProfile(target.name)
        source = profile ? 'fallback' : 'unbound'
        fallbackReason = profile
          ? `全局默认端点 ${target.name} 已停用，已自动回退至 ${profile.name}`
          : `全局默认端点 ${target.name} 已停用，且无可用的启用端点`
      }
    } else {
      profile = this.findEnabledFallbackProfile()
      source = profile ? 'fallback' : 'unbound'
    }

    const globalParam = this.roleParams.get(roleId)
    const sessionParam = promptOverrides[roleId]

    const defaultPrompt = role?.default_system_prompt ?? `你是 ${roleId}。`
    const defaultTemp = role?.default_temperature ?? 0.2

    const systemPrompt =
      sessionParam?.system_prompt ?? globalParam?.system_prompt ?? defaultPrompt
    const temperature =
      sessionParam?.temperature ?? globalParam?.temperature ?? defaultTemp
    /**
     * 输出上限链（高 → 低，单点真相在 `llm/maxTokens.ts::resolveOutputMaxTokens`）：
     * 1. `sessionParam`（流水线级覆盖，`prompt_overrides`）→ `AgentStepInput.maxTokens`（高级逃生口）
     * 2. 端点 profile 的 `max_tokens`（配置中心「添加 / 编辑端点」填）
     * 3. 都没有 → `null` = 不额外限制（实际请求由 `clampOutputTokens` 用窗口余量封顶）
     *
     * 配置中心 `role_params.max_tokens` / 角色 front-matter `max_tokens` **不再参与解析**
     * （字段仍在文件与类型里，但这里不读 —— 输出上限是模型能力属性）。
     */
    const maxTokens = resolveOutputMaxTokens({
      step_max_tokens: sessionParam?.max_tokens,
      endpoint_max_tokens: profile?.max_tokens,
    })

    const promptOverridden = Boolean(
      (sessionParam?.system_prompt && sessionParam.system_prompt !== defaultPrompt) ||
        (globalParam?.system_prompt && globalParam.system_prompt !== defaultPrompt) ||
        sessionParam?.temperature !== undefined ||
        globalParam?.temperature !== undefined ||
        sessionParam?.max_tokens !== undefined,
    )

    const binding: AgentRoleBindingView = {
      role_id: roleId,
      display_name: role?.display_name ?? roleId,
      stage: role?.stage ?? 1,
      group: (role?.group ?? 'ideation') as AgentGroupKey,
      llm_profile_name: profile?.name ?? null,
      model: profile?.model ?? '',
      provider: profile?.provider ?? '',
      has_api_key: Boolean(profile?.raw_api_key),
      source,
      configured_profile_name: configuredProfileName,
      configured_profile_disabled: configuredProfileDisabled,
      fallback_reason: fallbackReason,
      system_prompt: systemPrompt,
      temperature,
      // `0` = 不额外限制（窗口余量）。（`AgentRoleBindingView.max_tokens` 是前端共享类型
      // 的 `number`，暂不能改；解析侧的 `null` 在视图层用 0 编码，下游都按「0 → 不限制」处理。）
      max_tokens: maxTokens ?? 0,
      prompt_overridden: promptOverridden,
    }

    const llmConfig: LlmCallConfig | null = profile ? this.toLlmConfig(profile) : null

    return {
      binding,
      llmConfig,
      fallbacks: this.buildFallbackConfigs(profile),
      // R5（§3.2）：上下文窗口随端点走（配置中心可改，缺省 128000 由 engine 兜底）
      context_window:
        typeof profile?.context_window === 'number' && profile.context_window > 0
          ? profile.context_window
          : null,
      // 端点级输出上限（未收敛；`null` = 未设置 → 运行时按「窗口余量」封顶）
      max_tokens: asOutputTokenLimit(profile?.max_tokens),
      // 流水线级覆盖（`prompt_overrides` 的 max_tokens；`null` = 没覆盖 → 走端点值）
      step_max_tokens: asOutputTokenLimit(sessionParam?.max_tokens),
    }
  }

  /** 端点故障转移候选：同 provider 优先，其次任意启用端点（默认不启用，见 §3.8） */
  private buildFallbackConfigs(primary: StoredProfile | undefined): LlmCallConfig[] {
    const primaryName = primary?.name
    const primaryProvider = (primary?.provider ?? '').toLowerCase()
    const enabled = Array.from(this.profiles.values()).filter(
      (p) => p.enabled !== false && p.name !== primaryName && p.base_url.trim() && p.model.trim(),
    )
    const ordered = [
      ...enabled.filter((p) => (p.provider ?? '').toLowerCase() === primaryProvider),
      ...enabled.filter((p) => (p.provider ?? '').toLowerCase() !== primaryProvider),
    ]
    return ordered.map((p) => this.toLlmConfig(p))
  }

  private toLlmConfig(profile: StoredProfile): LlmCallConfig {
    return {
      provider: profile.provider,
      base_url: profile.base_url,
      api_key: profile.raw_api_key,
      model: profile.model,
      http_proxy: profile.http_proxy,
      timeout_sec: profile.timeout_sec,
      extra_params: profile.extra_params,
      // 端点级输出上限随端点走（`null` = 未设置；agentLoop 按优先级链回落）
      max_tokens: asOutputTokenLimit(profile.max_tokens),
    }
  }

  resolveAgentModel(
    roleId: string,
    overrides: Record<string, string | null> = {},
    promptOverrides: Record<string, Partial<AgentRoleParamConfig>> = {},
  ): AgentRoleBindingView {
    return this.resolveRoleExecution(roleId, overrides, promptOverrides).binding
  }

  // -------------------------------------------------------------------------
  // Runner 层（可插拔执行引擎）· 配置中心读写
  // -------------------------------------------------------------------------

  /** 从库加载 Runner 绑定（旧库无表/无行 → 全部 builtin，不报错） */
  private loadRunnerConfigFromDb(): void {
    this.runnerDefault = { ...DEFAULT_AGENT_RUNNER_CONFIG }
    this.runnerGroups.clear()
    this.runnerRoles.clear()
    let rows: Array<{ scope_key: string; config_json: string }> = []
    try {
      rows = this.db.loadRunnerConfigRows()
    } catch (err) {
      console.error('[Paper Factory] 读取 Runner 绑定失败（按 builtin 处理）:', err)
      return
    }
    for (const row of rows) {
      const key = String(row.scope_key ?? '')
      if (!key) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(row.config_json)
      } catch {
        continue
      }
      const config = normalizeRunnerConfig(parsed as Record<string, unknown>)
      if (key === RUNNER_DEFAULT_SCOPE_KEY) {
        this.runnerDefault = config
      } else if (key.startsWith(RUNNER_GROUP_PREFIX)) {
        const group = key.slice(RUNNER_GROUP_PREFIX.length)
        if (group) this.runnerGroups.set(group, config)
      } else if (key.startsWith(RUNNER_ROLE_PREFIX)) {
        const role = key.slice(RUNNER_ROLE_PREFIX.length)
        if (role) this.runnerRoles.set(role, config)
      }
    }
  }

  /** 全局 Runner 作用域（路由入口；每次读当前内存状态） */
  globalRunnerScope(): RunnerScopeConfig {
    const groups: Record<string, AgentRunnerConfig> = {}
    for (const [key, value] of this.runnerGroups.entries()) groups[key] = { ...value }
    const roles: Record<string, AgentRunnerConfig> = {}
    for (const [key, value] of this.runnerRoles.entries()) roles[key] = { ...value }
    // 纯 builtin 的默认槽位等价于「没配置」：不进 scope，路由 source 才会诚实显示 builtin_fallback
    const defaultConfig = this.runnerDefault
    const pureBuiltin =
      defaultConfig.kind === 'builtin' && Object.keys(defaultConfig).length <= 1
    return {
      ...(pureBuiltin ? {} : { default: { ...defaultConfig } }),
      groups,
      roles,
    }
  }

  /** `pipelineEngine` 的 Runner 路由 hook */
  resolveRunnerRouteFor(args: {
    roleId: string
    group: string
    pipeline?: RunnerScopeConfig | null
  }): RunnerRoute {
    return resolveRunnerRoute({
      roleId: args.roleId,
      group: args.group,
      global: this.globalRunnerScope(),
      pipeline: args.pipeline ? normalizeRunnerScopeConfig(args.pipeline) : null,
      env: process.env,
    })
  }

  /** 视图态（`env_overrides` 的敏感键脱敏，绝不回明文） */
  private runnerConfigViewOf(config: AgentRunnerConfig): AgentRunnerConfigView {
    const view: AgentRunnerConfigView = { kind: config.kind }
    if (config.execution_target) view.execution_target = config.execution_target
    if (config.binary) view.binary = config.binary
    if (config.extra_args && config.extra_args.length > 0) view.extra_args = [...config.extra_args]
    if (config.command_template) view.command_template = config.command_template
    if (config.sandbox) view.sandbox = config.sandbox
    if (config.env_overrides) {
      const masked: Record<string, string> = {}
      for (const [key, value] of Object.entries(config.env_overrides)) {
        masked[key] = SECRET_ENV_KEY_PATTERN.test(key) ? redactSecret(value) : value
      }
      view.env_overrides = masked
    }
    return view
  }

  getRunnerConfigView(): AgentRunnerConfigResponse {
    const groups: Record<string, AgentRunnerConfigView> = {}
    for (const [key, value] of this.runnerGroups.entries()) groups[key] = this.runnerConfigViewOf(value)
    const roles: Record<string, AgentRunnerConfigView> = {}
    for (const [key, value] of this.runnerRoles.entries()) roles[key] = this.runnerConfigViewOf(value)
    return {
      default: this.runnerConfigViewOf(this.runnerDefault),
      groups,
      roles,
      kinds: [...AGENT_RUNNER_KINDS],
      planned_kinds: [...PLANNED_RUNNER_KINDS],
      env_default: envDefaultRunnerKind(process.env),
      runners_disabled: runnersDisabled(process.env),
    }
  }

  /**
   * 更新 Runner 绑定（全局默认 / 分组 / 单角色）。
   * 语义与 LLM 端点绑定一致：`replace` 先清空，缺省值 `null` 表示「删除该覆盖」。
   */
  updateRunnerConfig(payload: AgentRunnerConfigUpdate): AgentRunnerConfigResponse {
    const body = payload ?? {}
    const validate = (
      raw: unknown,
      where: string,
      previous?: AgentRunnerConfig,
    ): AgentRunnerConfig => {
      if (!raw || typeof raw !== 'object') {
        throw new HttpError(422, `${where}: 需要一个 Runner 配置对象`)
      }
      const source = raw as Record<string, unknown>
      const kind = source.kind
      if (isPlannedRunnerKind(kind)) {
        throw new HttpError(422, `${where}: Runner「${String(kind)}」是预留扩展位，本轮尚未实现`)
      }
      if (!isAgentRunnerKind(kind)) {
        throw new HttpError(
          422,
          `${where}: 未知 Runner「${String(kind)}」（允许：${AGENT_RUNNER_KINDS.join(', ')}）`,
        )
      }
      const config = normalizeRunnerConfig(source)
      // 读接口把敏感 env 脱敏成 `***`；客户端原样回传时保留旧值（不把密钥写成星号）
      if (config.env_overrides) {
        const merged: Record<string, string> = {}
        for (const [key, value] of Object.entries(config.env_overrides)) {
          if (value.startsWith('***')) {
            const kept = previous?.env_overrides?.[key]
            if (kept !== undefined) merged[key] = kept
            continue
          }
          merged[key] = value
        }
        config.env_overrides = Object.keys(merged).length > 0 ? merged : undefined
      }
      if (config.kind === 'custom_cli' && !config.command_template) {
        throw new HttpError(422, `${where}: custom_cli 必须提供 command_template`)
      }
      return config
    }

    if (body.replace) {
      this.runnerGroups.clear()
      this.runnerRoles.clear()
      this.runnerDefault = { ...DEFAULT_AGENT_RUNNER_CONFIG }
    }
    if (body.default !== undefined) {
      this.runnerDefault =
        body.default === null
          ? { ...DEFAULT_AGENT_RUNNER_CONFIG }
          : validate(body.default, 'default', this.runnerDefault)
    }
    if (body.groups) {
      for (const [groupKey, value] of Object.entries(body.groups)) {
        const group = AGENT_GROUP_VIEWS.find((item) => item.key === groupKey)
        if (!group) throw new HttpError(422, `未知角色分组: ${groupKey}`)
        if (value === null || value === undefined) this.runnerGroups.delete(groupKey)
        else this.runnerGroups.set(groupKey, validate(value, `group:${groupKey}`, this.runnerGroups.get(groupKey)))
      }
    }
    if (body.roles) {
      for (const [roleId, value] of Object.entries(body.roles)) {
        if (roleId !== RUNNER_DEFAULT_SCOPE_KEY && !ROLE_MAP.has(roleId)) {
          throw new HttpError(422, `未注册的子 Agent 角色: ${roleId}`)
        }
        if (value === null || value === undefined) this.runnerRoles.delete(roleId)
        else this.runnerRoles.set(roleId, validate(value, `role:${roleId}`, this.runnerRoles.get(roleId)))
      }
    }

    // 持久化（全量替换：配置中心是一次性提交，避免半新半旧）
    const entries = new Map<string, unknown>()
    entries.set(RUNNER_DEFAULT_SCOPE_KEY, this.runnerDefault)
    for (const [key, value] of this.runnerGroups.entries()) {
      entries.set(`${RUNNER_GROUP_PREFIX}${key}`, value)
    }
    for (const [key, value] of this.runnerRoles.entries()) {
      entries.set(`${RUNNER_ROLE_PREFIX}${key}`, value)
    }
    this.db.replaceRunnerConfig(entries)
    return this.getRunnerConfigView()
  }

  updateGlobalBindings(payload: {
    bindings?: Record<string, string | null> | null
    group_bindings?: Record<string, string | null> | null
    role_params?: Record<string, Partial<AgentRoleParamConfig> | null> | null
    replace?: boolean
  }): void {
    if (payload.replace) {
      this.agentBindings.clear()
    }
    if (payload.group_bindings) {
      for (const [groupKey, profileName] of Object.entries(payload.group_bindings)) {
        const group = AGENT_GROUP_VIEWS.find((g) => g.key === groupKey)
        if (!group) throw new HttpError(422, `未知分组: ${groupKey}`)
        if (profileName && !this.profiles.has(profileName)) {
          throw new HttpError(422, `LLM Profile 不存在: ${profileName}`)
        }
        for (const roleId of group.role_ids) {
          if (profileName) this.agentBindings.set(roleId, profileName)
          else this.agentBindings.delete(roleId)
        }
      }
    }
    if (payload.bindings) {
      for (const [key, profileName] of Object.entries(payload.bindings)) {
        if (key !== DEFAULT_BINDING_KEY && !ROLE_MAP.has(key)) {
          throw new HttpError(422, `未注册的子 Agent 角色: ${key}`)
        }
        if (profileName && !this.profiles.has(profileName)) {
          throw new HttpError(422, `LLM Profile 不存在: ${profileName}`)
        }
        if (profileName) this.agentBindings.set(key, profileName)
        else this.agentBindings.delete(key)
      }
    }
    if (payload.role_params) {
      for (const [roleId, paramPatch] of Object.entries(payload.role_params)) {
        if (!ROLE_MAP.has(roleId)) {
          throw new HttpError(422, `未注册的子 Agent 角色: ${roleId}`)
        }
        if (paramPatch === null) {
          this.roleParams.delete(roleId)
        } else {
          const prev = this.roleParams.get(roleId) ?? {}
          const next: Partial<AgentRoleParamConfig> = { ...prev }
          if (paramPatch.system_prompt !== undefined) next.system_prompt = paramPatch.system_prompt
          if (paramPatch.temperature !== undefined) {
            next.temperature = Math.max(0, Math.min(2, Number(paramPatch.temperature)))
          }
          if (paramPatch.max_tokens !== undefined) {
            next.max_tokens = Math.max(128, Math.min(32768, Math.round(Number(paramPatch.max_tokens))))
          }
          this.roleParams.set(roleId, next)
        }
      }
    }
    this.db.replaceAllBindings(this.agentBindings)
    this.db.replaceAllRoleParams(this.roleParams)
  }

  // -------------------------------------------------------------------------
  // Projects (1:1 Task Dir + 1:1 Docker Container) & Proposals
  // -------------------------------------------------------------------------
  private toDbProjectRow(p: StoredProject): DbProjectRow {
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      default_template: p.default_template,
      default_llm_profile: p.default_llm_profile,
      task_dir_path: p.task_dir_path,
      container_session_id: p.container_session_id,
      container_name: p.container_name,
      container_id: p.container_id,
      container_status: p.container_status,
      config_dirty: p.config_dirty,
      container_spec: p.container_spec,
      created_at: p.created_at,
      updated_at: p.updated_at,
    }
  }

  private toDbSessionRow(s: StoredSession) {
    return {
      id: s.id,
      project_id: s.project_id,
      source_proposal_id: s.source_proposal_id,
      parent_exp_id: s.parent_exp_id,
      pipeline_run_id: s.pipeline_run_id,
      container_id: s.container_id,
      status: s.status,
      workspace_path: s.workspace_path,
      effective_config: s.effective_config,
      gpu_ids: [...s.gpu_ids],
      allow_shell: s.allow_shell,
      created_at: s.created_at,
      updated_at: s.updated_at,
    }
  }

  async createProject(payload: ProjectCreatePayload): Promise<ProjectDetailResponse> {
    const cleanName = payload.name.trim()
    if (!cleanName) throw new HttpError(422, '项目名称不能为空')

    const id = newId('proj')
    const now = nowIso()
    const taskDirPath = path.resolve(this.storageLayout.tasks_root, id)
    this.ensureProjectTaskDirs(taskDirPath)
    const taskWorkspace = this.createInitialTaskWorkspace(
      taskDirPath,
      cleanName,
      payload.description ?? '',
    )

    const spec = this.buildProjectContainerSpec(
      payload.default_template ?? null,
      payload.container_spec,
    )
    const sessId = `sess_${id}`
    const containerName = `pf_${id}`

    const storedSession: StoredSession = {
      id: sessId,
      project_id: id,
      source_proposal_id: null,
      parent_exp_id: null,
      pipeline_run_id: null,
      container_id: null,
      status: 'stopped',
      workspace_path: taskDirPath,
      created_at: now,
      updated_at: now,
      effective_config: this.buildEffectiveConfigFromSpec(containerName, spec),
      gpu_ids: [],
      allow_shell: true,
      workspace: taskWorkspace,
    }

    const stored: StoredProject = {
      id,
      name: cleanName,
      description: payload.description ?? '',
      default_template: spec.template ?? payload.default_template ?? null,
      default_llm_profile: payload.default_llm_profile ?? null,
      root_path: taskDirPath,
      task_dir_path: taskDirPath,
      container_session_id: sessId,
      container_name: containerName,
      container_id: null,
      container_status: 'stopped',
      config_dirty: false,
      container_spec: spec,
      created_at: now,
      updated_at: now,
      taskWorkspace,
    }

    this.sessions.set(sessId, storedSession)
    this.projects.set(id, stored)
    this.db.upsertProject(this.toDbProjectRow(stored))
    this.db.upsertSession(this.toDbSessionRow(storedSession))
    this.addTimeline(id, sessId, 'project_created', {
      name: cleanName,
      task_dir_path: taskDirPath,
      container_name: containerName,
    })

    const shouldAutoStart =
      payload.auto_start !== undefined
        ? Boolean(payload.auto_start)
        : this.baseline.auto_start_on_project_create

    if (shouldAutoStart) {
      try {
        await this.startProjectContainer(id)
      } catch (err) {
        this.addTimeline(id, sessId, 'container_auto_start_skipped', {
          reason: (err as Error).message,
        })
      }
    }

    return this.toProjectDetail(stored)
  }

  async updateProject(projectId: string, payload: ProjectUpdatePayload): Promise<ProjectDetailResponse> {
    const project = this.requireProject(projectId)
    if (payload.name !== undefined) {
      const cleanName = payload.name.trim()
      if (!cleanName) throw new HttpError(422, '项目名称不能为空')
      project.name = cleanName
    }
    if (payload.description !== undefined) {
      project.description = payload.description
    }
    if (payload.default_template !== undefined) {
      project.default_template = payload.default_template || null
    }
    if (payload.default_llm_profile !== undefined) {
      project.default_llm_profile = payload.default_llm_profile || null
    }

    if (payload.container_spec) {
      const prevJson = JSON.stringify(project.container_spec)
      const nextSpec: ProjectContainerSpec = {
        ...project.container_spec,
        ...payload.container_spec,
        proxy: normalizeProxy(payload.container_spec.proxy, project.container_spec.proxy),
        env:
          payload.container_spec.env !== undefined
            ? { ...payload.container_spec.env }
            : { ...project.container_spec.env },
        gpu_ids:
          payload.container_spec.gpu_ids !== undefined
            ? payload.container_spec.gpu_ids.map((g) => String(g).trim()).filter(Boolean)
            : [...project.container_spec.gpu_ids],
      }
      if (JSON.stringify(nextSpec) !== prevJson) {
        project.container_spec = nextSpec
        if (nextSpec.template !== undefined) {
          project.default_template = nextSpec.template
        }
        project.config_dirty = Boolean(project.container_id)
      }
    }

    project.updated_at = nowIso()
    this.db.upsertProject(this.toDbProjectRow(project))
    this.addTimeline(projectId, project.container_session_id, 'project_updated', {
      name: project.name,
      config_dirty: project.config_dirty,
    })
    return this.toProjectDetail(project)
  }

  async startProjectContainer(projectId: string): Promise<ContainerActionResponse> {
    const project = this.requireProject(projectId)
    const sess = this.ensureProjectSessionRecord(project)
    const dockerHealth = await this.dockerRuntime.checkHealth(true)
    if (!dockerHealth.docker_available) {
      throw new HttpError(
        503,
        `Docker 引擎不可用，无法启动项目 1:1 容器：${dockerHealth.docker_error ?? '请检查 Docker Daemon'}`,
      )
    }

    if (sess.status === 'running' && sess.container_id) {
      const alive = await this.dockerRuntime.isContainerRunning(sess.container_id)
      if (alive) {
        return {
          project_id: project.id,
          session_id: sess.id,
          container_id: sess.container_id,
          container_name: project.container_name,
          status: 'running',
          gpu_ids: [...sess.gpu_ids],
          config_dirty: project.config_dirty,
          detail: '项目容器已在运行中',
          error: null,
        }
      }
    }

    const spec = project.container_spec
    await this.assertGpusAvailable(spec.gpu_ids, sess.id)

    // Try resuming existing container if configuration isn't dirty
    let containerId = sess.container_id
    let resumed = false
    if (containerId && !project.config_dirty) {
      resumed = await this.dockerRuntime.startExistingContainer(containerId)
      if (resumed) {
        resumed = await this.dockerRuntime.isContainerRunning(containerId)
      }
    }

    const tpl = spec.template ? this.templates.get(spec.template) : undefined
    if (!resumed) {
      containerId = await this.dockerRuntime.createAndStartContainer({
        sessionId: sess.id,
        projectId: project.id,
        containerName: project.container_name,
        image: spec.image,
        gpuIds: spec.gpu_ids,
        shmSize: spec.shm_size || this.baseline.default_shm_size || '16g',
        memLimit: spec.mem_limit,
        defaultCwd: spec.default_cwd || '/workspace',
        workspaceHostPath: project.task_dir_path,
        sharedHostPath: this.storageLayout.shared_root,
        proxy: spec.proxy,
        security: {
          dropAllCaps: this.baseline.drop_all_caps,
          noNewPrivileges: this.baseline.no_new_privileges,
          pidsLimit: this.baseline.pids_limit,
          addHostGateway: this.baseline.add_host_gateway,
        },
        env: spec.env ?? {},
        secretEnv: tpl?.raw_secret_env ?? {},
      })
      project.config_dirty = false
    }

    const now = nowIso()
    sess.container_id = containerId
    sess.status = 'running'
    sess.gpu_ids = [...spec.gpu_ids]
    sess.effective_config = this.buildEffectiveConfigFromSpec(project.container_name, spec)
    sess.updated_at = now

    project.container_id = containerId
    project.container_status = 'running'
    project.updated_at = now

    this.db.upsertSession(this.toDbSessionRow(sess))
    this.db.upsertProject(this.toDbProjectRow(project))
    this.addTimeline(project.id, sess.id, 'session_started', {
      session_id: sess.id,
      container_id: containerId,
      container_name: project.container_name,
      image: spec.image,
      gpu_ids: spec.gpu_ids,
      resumed,
    })

    return {
      project_id: project.id,
      session_id: sess.id,
      container_id: containerId,
      container_name: project.container_name,
      status: 'running',
      gpu_ids: [...sess.gpu_ids],
      config_dirty: project.config_dirty,
      detail: resumed ? '已恢复运行现有项目容器' : '已启动 1:1 项目隔离容器',
      error: null,
    }
  }

  async stopProjectContainer(projectId: string): Promise<ContainerActionResponse> {
    const project = this.requireProject(projectId)
    const sess = this.ensureProjectSessionRecord(project)
    const res = await this.stopSession(sess.id, false, true)
    project.container_status = 'stopped'
    project.updated_at = nowIso()
    this.db.upsertProject(this.toDbProjectRow(project))

    return {
      project_id: project.id,
      session_id: sess.id,
      container_id: res.container_id,
      container_name: project.container_name,
      status: 'stopped',
      gpu_ids: [],
      config_dirty: project.config_dirty,
      detail: `已停止项目容器（工作区 /workspace 与缓存 /share 已保留）`,
      error: null,
    }
  }

  async rebuildProjectContainer(projectId: string): Promise<ContainerActionResponse> {
    const project = this.requireProject(projectId)
    const sess = this.ensureProjectSessionRecord(project)
    const dockerHealth = await this.dockerRuntime.checkHealth(true)
    if (!dockerHealth.docker_available) {
      throw new HttpError(
        503,
        `Docker 引擎不可用，无法重建容器：${dockerHealth.docker_error ?? '请检查 Docker Daemon'}`,
      )
    }

    for (const task of this.tasks.values()) {
      if (task.session_id === sess.id && task.status === 'running') {
        await this.killTask(task.id).catch(() => undefined)
      }
    }

    await this.dockerRuntime.stopContainer(sess.container_id || project.container_name, true)
    sess.status = 'stopped'
    sess.gpu_ids = []
    sess.container_id = null
    project.container_id = null
    project.container_status = 'stopped'

    const spec = project.container_spec
    await this.assertGpusAvailable(spec.gpu_ids, sess.id)
    const tpl = spec.template ? this.templates.get(spec.template) : undefined

    const newContainerId = await this.dockerRuntime.createAndStartContainer({
      sessionId: sess.id,
      projectId: project.id,
      containerName: project.container_name,
      image: spec.image,
      gpuIds: spec.gpu_ids,
      shmSize: spec.shm_size || this.baseline.default_shm_size || '16g',
      memLimit: spec.mem_limit,
      defaultCwd: spec.default_cwd || '/workspace',
      workspaceHostPath: project.task_dir_path,
      sharedHostPath: this.storageLayout.shared_root,
      proxy: spec.proxy,
      security: {
        dropAllCaps: this.baseline.drop_all_caps,
        noNewPrivileges: this.baseline.no_new_privileges,
        pidsLimit: this.baseline.pids_limit,
        addHostGateway: this.baseline.add_host_gateway,
      },
      env: spec.env ?? {},
      secretEnv: tpl?.raw_secret_env ?? {},
    })

    const now = nowIso()
    sess.container_id = newContainerId
    sess.status = 'running'
    sess.gpu_ids = [...spec.gpu_ids]
    sess.effective_config = this.buildEffectiveConfigFromSpec(project.container_name, spec)
    sess.updated_at = now

    project.container_id = newContainerId
    project.container_status = 'running'
    project.config_dirty = false
    project.updated_at = now

    this.db.upsertSession(this.toDbSessionRow(sess))
    this.db.upsertProject(this.toDbProjectRow(project))
    this.addTimeline(project.id, sess.id, 'container_rebuilt', {
      container_id: newContainerId,
      container_name: project.container_name,
      image: spec.image,
      gpu_ids: spec.gpu_ids,
      proxy: spec.proxy,
    })

    return {
      project_id: project.id,
      session_id: sess.id,
      container_id: newContainerId,
      container_name: project.container_name,
      status: 'running',
      gpu_ids: [...sess.gpu_ids],
      config_dirty: false,
      detail: '已应用最新环境变量、代理与 GPU 配置并重建容器（/workspace 与 /share 数据完整保留）',
      error: null,
    }
  }

  private ensureProjectSessionRecord(project: StoredProject): StoredSession {
    if (project.container_session_id && this.sessions.has(project.container_session_id)) {
      return this.sessions.get(project.container_session_id)!
    }
    const sessId = project.container_session_id ?? `sess_${project.id}`
    const now = nowIso()
    const created: StoredSession = {
      id: sessId,
      project_id: project.id,
      source_proposal_id: null,
      parent_exp_id: null,
      pipeline_run_id: null,
      container_id: project.container_id,
      status: project.container_status || 'stopped',
      workspace_path: project.task_dir_path,
      created_at: now,
      updated_at: now,
      effective_config: this.buildEffectiveConfigFromSpec(
        project.container_name,
        project.container_spec,
      ),
      gpu_ids: [],
      allow_shell: true,
      workspace: project.taskWorkspace,
    }
    this.sessions.set(sessId, created)
    project.container_session_id = sessId
    this.db.upsertSession(this.toDbSessionRow(created))
    this.db.upsertProject(this.toDbProjectRow(project))
    return created
  }

  async ensureProjectContainerReady(projectId: string): Promise<string | null> {
    const project = this.requireProject(projectId)
    const sess = this.ensureProjectSessionRecord(project)
    if (sess.status !== 'running' || !sess.container_id) {
      await this.startProjectContainer(projectId)
    } else {
      const alive = await this.dockerRuntime.isContainerRunning(sess.container_id)
      if (!alive) {
        await this.startProjectContainer(projectId)
      }
    }
    return sess.id
  }

  async deleteProject(projectId: string): Promise<{ detail: string; deleted_project_id: string }> {
    const project = this.requireProject(projectId)

    const projectPipelines = this.pipelines.listAll().filter((p) => p.project_id === projectId)
    for (const run of projectPipelines) {
      await this.deletePipeline(run.id)
    }

    const projectSessions = Array.from(this.sessions.values()).filter(
      (s) => s.project_id === projectId,
    )
    for (const sess of projectSessions) {
      for (const task of this.tasks.values()) {
        if (task.session_id === sess.id && task.status === 'running') {
          await this.killTask(task.id).catch(() => undefined)
        }
      }
      await this.dockerRuntime
        .stopContainer(sess.container_id || project.container_name, true)
        .catch(() => undefined)
      this.sessions.delete(sess.id)
      this.db.deleteSession(sess.id)
    }

    for (const [propId, prop] of this.proposals.entries()) {
      if (prop.project_id === projectId) {
        this.proposals.delete(propId)
      }
    }
    for (const [taskId, task] of this.tasks.entries()) {
      if (task.project_id === projectId) {
        this.tasks.delete(taskId)
      }
    }
    for (let i = this.timeline.length - 1; i >= 0; i -= 1) {
      if (this.timeline[i].project_id === projectId) {
        this.timeline.splice(i, 1)
      }
    }

    this.db.deleteProject(projectId)

    if (
      project.task_dir_path &&
      isPathInside(this.storageLayout.tasks_root, project.task_dir_path)
    ) {
      try {
        fs.rmSync(project.task_dir_path, { recursive: true, force: true })
      } catch {
        /* ignore cleanup errors */
      }
    }

    this.projects.delete(projectId)
    return { detail: `已删除项目及 1:1 容器与任务目录: ${project.name}`, deleted_project_id: projectId }
  }

  toProjectView(p: StoredProject): ProjectView {
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      default_template: p.default_template,
      default_llm_profile: p.default_llm_profile,
      root_path: p.task_dir_path,
      task_dir_path: p.task_dir_path,
      container_session_id: p.container_session_id,
      container_name: p.container_name,
      container_id: p.container_id,
      container_status: p.container_status,
      config_dirty: p.config_dirty,
      container_spec: {
        ...p.container_spec,
        proxy: { ...p.container_spec.proxy },
        env: { ...p.container_spec.env },
        gpu_ids: [...p.container_spec.gpu_ids],
      },
      created_at: p.created_at,
      updated_at: p.updated_at,
    }
  }

  toProjectDetail(p: StoredProject): ProjectDetailResponse {
    const sess = p.container_session_id ? this.sessions.get(p.container_session_id) : undefined
    return {
      ...this.toProjectView(p),
      workspace: {
        task_dir: p.task_dir_path,
        shared_dir: this.storageLayout.shared_root,
        container_workspace: '/workspace',
        container_share: '/share',
        directories: ['research', 'research/proposals', 'research/notes', 'workspace', 'stages', 'artifacts', 'logs'],
        external_cli_cmd: buildExternalCliBridgeCommand(
          p.container_name,
          p.container_spec.default_cwd || '/workspace',
        ),
      },
      container_session: sess ? this.toSessionDetail(sess) : null,
    }
  }

  requireProject(projectId: string): StoredProject {
    const found = this.projects.get(projectId)
    if (!found) throw new HttpError(404, `项目不存在: ${projectId}`)
    return found
  }

  createProposal(
    projectId: string,
    payload: { title: string; doc_path?: string; status?: string },
  ): ProposalView {
    this.requireProject(projectId)
    const id = newId('prop')
    const proposal: ProposalView = {
      id,
      project_id: projectId,
      title: payload.title.trim() || '未命名方案',
      doc_path: payload.doc_path?.trim() || `research/proposals/${id}.md`,
      status: payload.status || 'draft',
      created_at: nowIso(),
    }
    this.proposals.set(id, proposal)
    this.db.upsertProposal(proposal)
    this.addTimeline(projectId, null, 'proposal_created', {
      proposal_id: id,
      title: proposal.title,
    })
    return proposal
  }

  updateProposal(
    projectId: string,
    proposalId: string,
    payload: { title?: string; doc_path?: string; status?: string },
  ): ProposalView {
    const proposal = this.proposals.get(proposalId)
    if (!proposal || proposal.project_id !== projectId) {
      throw new HttpError(404, `方案不存在: ${proposalId}`)
    }
    if (payload.title !== undefined) proposal.title = payload.title.trim() || proposal.title
    if (payload.doc_path !== undefined) proposal.doc_path = payload.doc_path.trim()
    if (payload.status !== undefined) proposal.status = payload.status
    this.db.upsertProposal(proposal)
    this.addTimeline(projectId, null, 'proposal_updated', {
      proposal_id: proposalId,
      status: proposal.status,
    })
    return proposal
  }

  deleteProposal(projectId: string, proposalId: string): void {
    const proposal = this.proposals.get(proposalId)
    if (!proposal || proposal.project_id !== projectId) {
      throw new HttpError(404, `方案不存在: ${proposalId}`)
    }
    for (const sess of this.sessions.values()) {
      if (sess.source_proposal_id === proposalId) {
        sess.source_proposal_id = null
        sess.updated_at = nowIso()
        this.db.upsertSession(this.toDbSessionRow(sess))
      }
    }
    this.proposals.delete(proposalId)
    this.db.deleteProposal(proposalId)
    this.addTimeline(projectId, null, 'proposal_deleted', {
      proposal_id: proposalId,
      title: proposal.title,
    })
  }

  // -------------------------------------------------------------------------
  // Sessions & Real GPU Leases
  // -------------------------------------------------------------------------
  private async assertGpusAvailable(gpuIds: string[], ignoreSessionId?: string): Promise<void> {
    if (gpuIds.length === 0) return
    const leases = await this.getGpuLeases(true)
    if (!leases.nvidia_available) {
      throw new HttpError(
        503,
        `NVIDIA 显卡环境不可用，无法分配 GPU (${gpuIds.join(', ')})：${leases.probe_error ?? '未检测到 nvidia-smi'}`,
      )
    }

    const byId = new Map(leases.devices.map((d) => [d.id, d]))
    const missing = gpuIds.filter((gid) => !byId.has(gid))
    if (missing.length > 0) {
      const avail = leases.devices.map((d) => d.id).join(', ') || '无'
      throw new HttpError(422, `请求的 GPU ID 不存在：${missing.join(', ')}（本机可用 GPU: ${avail}）`)
    }

    const conflictMsgs: string[] = []
    for (const gid of gpuIds) {
      const dev = byId.get(gid)!
      if (dev.owner_session_id && dev.owner_session_id !== ignoreSessionId) {
        conflictMsgs.push(`GPU ${gid} (已被项目容器会话 ${dev.owner_session_id} 占用)`)
      } else if (dev.external_busy) {
        const procDesc =
          dev.external_processes.length > 0
            ? dev.external_processes
                .map((p) => `PID ${p.pid} ${p.process_name} ${p.used_memory_mb}MiB`)
                .join('; ')
            : `未归属显存占用 ${dev.memory_used_mb}/${dev.memory_total_mb}MiB`
        conflictMsgs.push(`GPU ${gid} (宿主机外部进程占用: ${procDesc})`)
      }
    }

    if (conflictMsgs.length > 0) {
      throw new HttpError(
        409,
        `GPU 占卡冲突：${conflictMsgs.join('，')}。请改选空闲显卡、切换 CPU 模式，或先释放占用进程。`,
      )
    }
  }

  async createSession(
    projectId: string,
    payload: SessionCreateRequest,
  ): Promise<SessionDetailResponse> {
    const project = this.requireProject(projectId)
    if (
      payload.image ||
      payload.gpu_ids ||
      payload.proxy ||
      payload.env ||
      payload.template ||
      payload.shm_size ||
      payload.mem_limit !== undefined ||
      payload.shell_prefix !== undefined
    ) {
      await this.updateProject(projectId, {
        default_template: payload.template ?? undefined,
        container_spec: {
          template: payload.template ?? undefined,
          image: payload.image ?? undefined,
          gpu_ids: payload.gpu_ids,
          shm_size: payload.shm_size ?? undefined,
          mem_limit: payload.mem_limit,
          shell_prefix: payload.shell_prefix ?? undefined,
          proxy: payload.proxy
            ? normalizeProxy(payload.proxy, project.container_spec.proxy)
            : undefined,
          env: payload.env ?? undefined,
        },
      })
      if (project.config_dirty && project.container_id) {
        await this.rebuildProjectContainer(projectId)
        return this.toSessionDetail(this.ensureProjectSessionRecord(project))
      }
    }
    await this.startProjectContainer(projectId)
    return this.toSessionDetail(this.ensureProjectSessionRecord(project))
  }

  async createPipelineWithContainerBinding(
    projectId: string,
    body: PipelineCreateRequest,
  ): Promise<PipelineDetailResponse> {
    const project = this.requireProject(projectId)
    const sess = this.ensureProjectSessionRecord(project)
    const title = String(body.title ?? '').trim()
    if (!title) {
      throw new HttpError(422, '流水线标题不能为空')
    }

    const pipe = this.pipelines.create({
      project_id: projectId,
      title,
      problem_statement: String(body.problem_statement ?? ''),
      execution_mode: body.execution_mode === 'manual' ? 'manual' : 'auto',
      step_mode: Boolean(body.step_mode),
      linked_session_id: sess.id,
      budget_config: body.budget_config ?? null,
      agent_model_overrides: body.agent_model_overrides ?? null,
      prompt_overrides: body.prompt_overrides ?? null,
      stub_script: body.stub_script ?? null,
      // Runner 层：单条流水线的 Runner 覆盖（非法 kind 直接 422，见 normalizePipelineRunnerOverrides）
      runner_overrides: this.normalizePipelineRunnerOverrides(
        (body as PipelineCreateRequest & { runner_overrides?: unknown }).runner_overrides,
      ),
    })
    pipe.workspace_path = project.task_dir_path
    sess.pipeline_run_id = pipe.id
    sess.updated_at = nowIso()

    const serialized = this.pipelines.serializeOne(pipe.id)
    if (serialized) this.db.upsertPipelineRecord(serialized)
    // R2B：goal 落 pipeline_goals（objective 超限的拒绝已在 engine.create 抛 422）
    if (pipe.state.goal) {
      try {
        this.db.upsertPipelineGoal(pipe.state.goal)
      } catch (err) {
        console.error('[Paper Factory] Failed to persist pipeline goal:', err)
      }
    }
    this.db.upsertSession(this.toDbSessionRow(sess))

    return this.pipelines.toDetail(pipe, this.getGlobalBindingsRecord())
  }

  /** R2B · steer 入口（POST /api/v1/pipelines/:id/input） */
  submitPipelineInput(
    runId: string,
    payload: { text: string; kind?: 'user_message' | 'system_note' | 'goal_update' },
  ): PipelineInputResponse {
    const run = this.pipelines.get(runId)
    if (!run) throw new HttpError(404, `流水线任务不存在: ${runId}`)
    const res = this.pipelines.submitPipelineInput(runId, payload)
    try {
      if (res.run.state.goal) this.db.upsertPipelineGoal(res.run.state.goal)
      const serialized = this.pipelines.serializeOne(runId)
      if (serialized) this.db.upsertPipelineRecord(serialized)
    } catch (err) {
      console.error('[Paper Factory] Failed to persist pipeline input:', err)
    }
    return {
      run_id: runId,
      input_id: res.input.input_id,
      kind: res.input.kind,
      reopened: res.reopened,
      queue_length: res.queue_length,
      status: res.run.status,
    }
  }

  /**
   * Runner 层：规范化 + 严格校验「单条流水线的 Runner 覆盖」。
   * - `undefined` → 不动（返回 null，调用方跳过）
   * - `null` → 清空（返回 `{}`）
   * - 非法 kind / 未知分组 / 未知角色 → 422（不静默收敛成 builtin，避免「以为换 Engine 了其实没换」）
   */
  normalizePipelineRunnerOverrides(raw: unknown): RunnerScopeConfig | null {
    if (raw === undefined) return null
    if (raw === null) return {}
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HttpError(422, 'runner_overrides 必须是对象（{default, groups, roles}）')
    }
    const source = raw as Record<string, unknown>
    const assertConfig = (value: unknown, where: string): void => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new HttpError(422, `${where}: 需要 Runner 配置对象`)
      }
      const kind = (value as Record<string, unknown>).kind
      if (!isAgentRunnerKind(kind)) {
        throw new HttpError(
          422,
          `${where}: 未知 Runner「${String(kind)}」（允许：${AGENT_RUNNER_KINDS.join(', ')}）`,
        )
      }
    }
    if (source.default) assertConfig(source.default, 'runner_overrides.default')
    if (source.groups !== undefined && source.groups !== null) {
      if (typeof source.groups !== 'object' || Array.isArray(source.groups)) {
        throw new HttpError(422, 'runner_overrides.groups 必须是对象')
      }
      for (const [groupKey, value] of Object.entries(source.groups as Record<string, unknown>)) {
        const group = AGENT_GROUP_VIEWS.find((item) => item.key === groupKey)
        if (!group) throw new HttpError(422, `未知角色分组: ${groupKey}`)
        if (value) assertConfig(value, `runner_overrides.groups.${groupKey}`)
      }
    }
    if (source.roles !== undefined && source.roles !== null) {
      if (typeof source.roles !== 'object' || Array.isArray(source.roles)) {
        throw new HttpError(422, 'runner_overrides.roles 必须是对象')
      }
      for (const [roleId, value] of Object.entries(source.roles as Record<string, unknown>)) {
        if (roleId !== RUNNER_DEFAULT_SCOPE_KEY && !ROLE_MAP.has(roleId)) {
          throw new HttpError(422, `未注册的子 Agent 角色: ${roleId}`)
        }
        if (value) assertConfig(value, `runner_overrides.roles.${roleId}`)
      }
    }
    return normalizeRunnerScopeConfig(source)
  }

  updatePipeline(runId: string, payload: PipelineUpdateRequest): PipelineDetailResponse {
    const runnerOverrides = this.normalizePipelineRunnerOverrides(
      (payload as PipelineUpdateRequest & { runner_overrides?: unknown }).runner_overrides,
    )
    const updated = this.pipelines.update(runId, {
      ...payload,
      ...(runnerOverrides === null ? {} : { runner_overrides: runnerOverrides }),
    })
    const serialized = this.pipelines.serializeOne(updated.id)
    if (serialized) this.db.upsertPipelineRecord(serialized)
    return this.pipelines.toDetail(updated, this.getGlobalBindingsRecord())
  }

  async restartPipeline(
    runId: string,
    autoStart = false,
    cleanCodeWorkspace = false,
  ): Promise<PipelineDetailResponse> {
    const run = this.pipelines.get(runId)
    if (!run) {
      throw new HttpError(404, `流水线任务不存在: ${runId}`)
    }
    const project = this.projects.get(run.project_id)
    const restarted = this.pipelines.restart(runId, autoStart, {
      keepLinkedSessionId: project?.container_session_id ?? run.linked_session_id,
      cleanCodeWorkspace,
    })
    const serialized = this.pipelines.serializeOne(restarted.id)
    if (serialized) this.db.upsertPipelineRecord(serialized)
    return this.pipelines.toDetail(restarted, this.getGlobalBindingsRecord())
  }

  async deletePipeline(runId: string): Promise<{ detail: string; deleted_run_id: string }> {
    const run = this.pipelines.get(runId)
    if (!run) {
      throw new HttpError(404, `流水线任务不存在: ${runId}`)
    }
    run.generation += 1
    this.pipelines.delete(runId)
    this.db.deletePipeline(runId)
    return { detail: `已删除流水线任务: ${runId}`, deleted_run_id: runId }
  }

  requireSession(sessionId: string): StoredSession {
    const found = this.sessions.get(sessionId)
    if (!found) throw new HttpError(404, `实验容器会话不存在: ${sessionId}`)
    return found
  }

  toSessionView(s: StoredSession): SessionView {
    return {
      id: s.id,
      project_id: s.project_id,
      source_proposal_id: s.source_proposal_id,
      parent_exp_id: s.parent_exp_id,
      pipeline_run_id: s.pipeline_run_id,
      container_id: s.container_id,
      status: s.status,
      workspace_path: s.workspace_path,
      created_at: s.created_at,
      updated_at: s.updated_at,
    }
  }

  toSessionDetail(s: StoredSession): SessionDetailResponse {
    return {
      ...this.toSessionView(s),
      effective_config: { ...s.effective_config },
      workspace: {
        path: s.workspace_path,
        files_count: s.workspace.listRawFiles().length,
      },
      gpu_ids: [...s.gpu_ids],
      allow_shell: s.allow_shell,
    }
  }

  async stopSession(
    sessionId: string,
    removeContainer = false,
    keepWorkspace = true,
  ): Promise<SessionStopResponse> {
    const session = this.requireSession(sessionId)
    const project = this.projects.get(session.project_id)

    for (const task of this.tasks.values()) {
      if (task.session_id === sessionId && task.status === 'running') {
        await this.killTask(task.id).catch(() => undefined)
      }
    }

    await this.dockerRuntime.stopContainer(
      session.container_id || project?.container_name || null,
      removeContainer,
    )

    const released = [...session.gpu_ids]
    session.gpu_ids = []
    session.status = 'stopped'
    session.updated_at = nowIso()
    if (removeContainer) {
      session.container_id = null
    }
    this.db.upsertSession(this.toDbSessionRow(session))
    if (project && project.container_session_id === session.id) {
      project.container_status = 'stopped'
      if (removeContainer) project.container_id = null
      project.updated_at = session.updated_at
      this.db.upsertProject(this.toDbProjectRow(project))
    }

    this.addTimeline(session.project_id, session.id, 'session_stopped', {
      session_id: session.id,
      released_gpus: released,
    })
    return {
      session_id: session.id,
      status: session.status,
      container_id: session.container_id,
      released_gpus: released,
      workspace_kept: keepWorkspace,
    }
  }

  async deleteSession(sessionId: string): Promise<SessionStopResponse> {
    const session = this.requireSession(sessionId)
    const project = this.projects.get(session.project_id)
    if (project && project.container_session_id === sessionId) {
      // For 1:1 project container, "deleting" resets/removes the container without erasing project linkage
      return this.stopSession(sessionId, true, true)
    }
    const result = await this.stopSession(sessionId, true, true)
    this.sessions.delete(sessionId)
    this.db.deleteSession(sessionId)
    for (const [taskId, task] of this.tasks.entries()) {
      if (task.session_id === sessionId) {
        this.tasks.delete(taskId)
      }
    }
    return result
  }

  async getGpuLeases(forceRefresh = false): Promise<GpuLeaseView> {
    const owners: Record<string, string> = {}
    const ownerPipelines: Record<string, string | null> = {}
    const leases: Record<string, string[]> = {}
    const runningContainerIds: string[] = []

    for (const s of this.sessions.values()) {
      if (s.status === 'running') {
        if (s.container_id) runningContainerIds.push(s.container_id)
        if (s.gpu_ids.length > 0) {
          leases[s.id] = [...s.gpu_ids]
          for (const gpu of s.gpu_ids) {
            owners[gpu] = s.id
            ownerPipelines[gpu] = s.pipeline_run_id ?? null
          }
        }
      }
    }

    const managedContainerPids = await this.dockerRuntime.collectManagedPids(runningContainerIds)
    return this.gpuMonitor.buildLeaseView({
      owners,
      ownerPipelines,
      leases,
      managedContainerPids,
      forceRefresh,
    })
  }

  // -------------------------------------------------------------------------
  // Command Execution & Streaming Disk Logs (docker exec)
  // -------------------------------------------------------------------------
  private createTaskRecord(
    session: StoredSession,
    command: string,
    cwd: string,
    sourceRole: string | null = 'terminal',
  ): StoredTask {
    const id = newId('task')
    const now = nowIso()
    const baseDir = session.workspace_path || path.join(this.storageLayout.tasks_root, session.project_id)
    const logDir = path.join(baseDir, 'logs')
    fs.mkdirSync(logDir, { recursive: true })
    const logFilePath = path.join(logDir, `${id}.log`)
    fs.writeFileSync(logFilePath, '', 'utf-8')

    const task: StoredTask = {
      id,
      session_id: session.id,
      project_id: session.project_id,
      source_role: sourceRole,
      command,
      cwd,
      status: 'running',
      exit_code: null,
      log_path: `/workspace/logs/${id}.log`,
      log_file_path: logFilePath,
      pgid: null,
      started_at: now,
      finished_at: null,
      created_at: now,
      logChunks: [],
      logSize: 0,
      listeners: new Set(),
      doneWaiters: new Set(),
      execHandle: null,
    }
    this.tasks.set(id, task)
    this.db.upsertExecTask({
      ...this.toTaskView(task),
      project_id: task.project_id,
      log_file_path: task.log_file_path,
    })
    return task
  }

  appendTaskLog(task: StoredTask, text: string): void {
    const buf = Buffer.from(text, 'utf-8')
    if (buf.length === 0) return
    try {
      fs.appendFileSync(task.log_file_path, buf)
    } catch {
      /* ignore disk write failure */
    }
    task.logSize += buf.length
    if (task.logSize <= MAX_MEM_LOG_BYTES) {
      task.logChunks.push(buf)
    } else if (task.logChunks.length > 0) {
      task.logChunks = []
    }
    task.listeners.forEach((fn) => fn())
  }

  getTaskLogBuffer(task: StoredTask): Buffer {
    if (task.logChunks.length > 0 && task.logSize <= MAX_MEM_LOG_BYTES) {
      return Buffer.concat(task.logChunks)
    }
    try {
      if (fs.existsSync(task.log_file_path)) {
        return fs.readFileSync(task.log_file_path)
      }
    } catch {
      /* ignore */
    }
    return Buffer.concat(task.logChunks)
  }

  private readTaskLogRange(
    task: StoredTask,
    offset: number,
    limit: number,
  ): {
    totalSize: number
    slice: Buffer
    start: number
    end: number
  } {
    if (fs.existsSync(task.log_file_path)) {
      const stat = fs.statSync(task.log_file_path)
      const totalSize = stat.size
      const start = Math.max(0, Math.min(offset, totalSize))
      const count = Math.max(0, Math.min(limit, totalSize - start))
      if (count === 0) {
        return { totalSize, slice: Buffer.alloc(0), start, end: start }
      }
      const fd = fs.openSync(task.log_file_path, 'r')
      try {
        const out = Buffer.allocUnsafe(count)
        const bytesRead = fs.readSync(fd, out, 0, count, start)
        return { totalSize, slice: out.subarray(0, bytesRead), start, end: start + bytesRead }
      } finally {
        fs.closeSync(fd)
      }
    }
    const full = Buffer.concat(task.logChunks)
    const start = Math.max(0, Math.min(offset, full.length))
    const end = Math.min(full.length, start + Math.max(0, limit))
    return { totalSize: full.length, slice: full.subarray(start, end), start, end }
  }

  private waitForTask(task: StoredTask, waitMs: number): Promise<void> {
    if (task.status !== 'running' && task.status !== 'pending') {
      return Promise.resolve()
    }
    if (waitMs <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const onDone = () => {
        if (timer) clearTimeout(timer)
        task.doneWaiters.delete(onDone)
        resolve()
      }
      task.doneWaiters.add(onDone)
      timer = setTimeout(onDone, waitMs)
    })
  }

  private async startContainerExecTask(
    session: StoredSession,
    cmd: string,
    cwd: string,
    timeoutSec?: number,
    sourceRole: string | null = 'terminal',
  ): Promise<StoredTask> {
    if (session.status !== 'running' || !session.container_id) {
      throw new HttpError(409, `项目 1:1 容器当前状态为 ${session.status}，请先启动容器再执行命令`)
    }
    const alive = await this.dockerRuntime.isContainerRunning(session.container_id)
    if (!alive) {
      session.status = 'stopped'
      session.gpu_ids = []
      session.updated_at = nowIso()
      this.db.upsertSession(this.toDbSessionRow(session))
      const proj = this.projects.get(session.project_id)
      if (proj && proj.container_session_id === session.id) {
        proj.container_status = 'stopped'
        proj.updated_at = session.updated_at
        this.db.upsertProject(this.toDbProjectRow(proj))
      }
      throw new HttpError(409, `底层 Docker 容器已退出 (${session.container_id})，请重新启动项目容器`)
    }

    const task = this.createTaskRecord(session, cmd, cwd, sourceRole)
    this.addTimeline(session.project_id, session.id, 'exec_started', {
      task_id: task.id,
      source_role: sourceRole,
      command: cmd,
      cwd,
    })

    this.appendTaskLog(
      task,
      `\x1b[38;5;244m[${sourceRole || 'terminal'} @ docker exec ${cwd}] $ ${cmd.trim()}\x1b[0m\n`,
    )

    const handle = this.dockerRuntime.execInContainer({
      containerId: session.container_id,
      taskId: task.id,
      cmd,
      cwd,
      env: session.effective_config.env ?? {},
      shellPrefix: session.effective_config.shell_prefix,
      timeoutSec: timeoutSec ?? session.effective_config.timeout_sec ?? 3600,
      onChunk: (chunk) => {
        this.appendTaskLog(task, chunk)
      },
      onExit: ({ exitCode, timedOut }) => {
        task.execHandle = null
        if (task.status === 'running') {
          task.status = !timedOut && exitCode === 0 ? 'succeeded' : 'failed'
          task.exit_code = exitCode ?? (timedOut ? -14 : 1)
          task.finished_at = nowIso()
          this.db.upsertExecTask({
            ...this.toTaskView(task),
            project_id: task.project_id,
            log_file_path: task.log_file_path,
          })
          this.addTimeline(session.project_id, session.id, 'exec_finished', {
            task_id: task.id,
            source_role: sourceRole,
            command: task.command,
            status: task.status,
            exit_code: task.exit_code,
          })
        }
        task.listeners.forEach((fn) => fn())
        task.doneWaiters.forEach((fn) => fn())
      },
    })

    task.pgid = handle.child.pid ?? null
    task.execHandle = handle
    this.db.upsertExecTask({
      ...this.toTaskView(task),
      project_id: task.project_id,
      log_file_path: task.log_file_path,
    })
    return task
  }

  async execInSession(
    sessionId: string,
    payload: { cmd: string; cwd?: string; wait_ms?: number; source_role?: string },
  ): Promise<TaskSnapshot> {
    const session = this.requireSession(sessionId)
    const cwd = payload.cwd || session.effective_config.default_cwd || '/workspace'
    const task = await this.startContainerExecTask(
      session,
      payload.cmd,
      cwd,
      undefined,
      payload.source_role ?? 'terminal',
    )
    const waitMs =
      typeof payload.wait_ms === 'number' && payload.wait_ms > 0
        ? Math.min(payload.wait_ms, 15000)
        : 350
    await this.waitForTask(task, waitMs)
    return this.toTaskSnapshot(task)
  }

  async execInSessionAndWait(
    sessionId: string,
    payload: { cmd: string; cwd?: string; timeoutSec?: number; source_role?: string },
  ): Promise<TaskSnapshot> {
    const session = this.requireSession(sessionId)
    const cwd = payload.cwd || session.effective_config.default_cwd || '/workspace'
    const maxSec = payload.timeoutSec ?? session.effective_config.timeout_sec ?? 3600
    const task = await this.startContainerExecTask(
      session,
      payload.cmd,
      cwd,
      maxSec,
      payload.source_role ?? 'agent',
    )
    await this.waitForTask(task, Math.max(maxSec * 1000, 1000))
    return this.toTaskSnapshot(task)
  }

  toTaskView(task: StoredTask): ExecTaskView {
    return {
      id: task.id,
      session_id: task.session_id,
      source_role: task.source_role ?? 'terminal',
      command: task.command,
      cwd: task.cwd,
      status: task.status,
      exit_code: task.exit_code,
      log_path: task.log_path,
      pgid: task.pgid,
      started_at: task.started_at,
      finished_at: task.finished_at,
      created_at: task.created_at,
    }
  }

  toTaskSnapshot(task: StoredTask): TaskSnapshot {
    const tailRange = this.readTaskLogRange(task, Math.max(0, task.logSize - 4096), 4096)
    const tail = tailRange.slice.toString('utf-8')
    return {
      task_id: task.id,
      session_id: task.session_id,
      project_id: task.project_id,
      source_role: task.source_role ?? 'terminal',
      command: task.command,
      cwd: task.cwd,
      status: task.status,
      exit_code: task.exit_code,
      pgid: task.pgid,
      log_path: task.log_path,
      next_offset: tailRange.totalSize,
      tail,
      started_at: task.started_at,
      finished_at: task.finished_at,
    }
  }

  async killTask(taskId: string): Promise<TaskKillResult> {
    const task = this.tasks.get(taskId)
    if (!task) throw new HttpError(404, `任务不存在: ${taskId}`)
    const wasRunning = task.status === 'running'
    if (wasRunning) {
      if (task.execHandle) {
        await task.execHandle.kill()
        task.execHandle = null
      }
      task.status = 'killed'
      task.exit_code = -15
      task.finished_at = nowIso()
      this.appendTaskLog(task, '\n\x1b[31m[SIGTERM] Task terminated by user.\x1b[0m\n')
      this.db.upsertExecTask({
        ...this.toTaskView(task),
        project_id: task.project_id,
        log_file_path: task.log_file_path,
      })
      task.doneWaiters.forEach((fn) => fn())
    }
    return {
      task_id: task.id,
      status: task.status,
      exit_code: task.exit_code,
      pgid: task.pgid,
      terminated: wasRunning,
      signal: wasRunning ? 'SIGTERM' : null,
      reason: wasRunning ? '已向容器进程组发送 SIGTERM' : '任务已处于终态',
    }
  }

  readTaskLogs(taskId: string, offset = 0, limit = 1024 * 1024): TaskLogsResponse {
    const task = this.tasks.get(taskId)
    if (!task) throw new HttpError(404, `任务不存在: ${taskId}`)
    const { totalSize, slice, start, end } = this.readTaskLogRange(task, offset, Math.max(1, limit))
    const isTerminal = task.status !== 'running' && task.status !== 'pending'
    return {
      task_id: task.id,
      status: task.status,
      exit_code: task.exit_code,
      log_path: task.log_path,
      data: slice.toString('utf-8'),
      offset: start,
      next_offset: end,
      eof: isTerminal && end >= totalSize,
      size: totalSize,
    }
  }

  getAllRoleBindings(
    overrides: Record<string, string | null> = {},
    promptOverrides: Record<string, Partial<AgentRoleParamConfig>> = {},
  ): AgentRoleBindingView[] {
    return AGENT_ROLES.map((role) =>
      this.resolveAgentModel(role.role_id, overrides, promptOverrides),
    )
  }

  markDirty(runId?: string): void {
    if (runId) {
      this.schedulePipelinePersist(runId)
    } else {
      for (const run of this.pipelines.listAll()) {
        this.schedulePipelinePersist(run.id)
      }
    }
  }
}
