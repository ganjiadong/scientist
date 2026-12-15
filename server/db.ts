import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import type {
  AgentRoleParamConfig,
  ContainerBaselineConfig,
  ContainerTemplateView,
  EffectiveConfigView,
  ExecTaskView,
  LLMProfileView,
  PipelineAttemptView,
  PipelineLogEntry,
  PipelineStepArtifact,
  ProjectContainerSpec,
  ProjectView,
  ProposalView,
  SessionView,
  TimelineEventView,
} from '../frontend/src/api/types'
import type { SerializedPipelineRecord } from './pipelineEngine'
import type { EvidenceRecord, MetricRecord } from './evidence/types'
import type { PipelineGoal } from './pipeline/goal'

export interface DbProfileRow extends LLMProfileView {
  raw_api_key: string
}

export interface DbTemplateRow extends ContainerTemplateView {
  raw_secret_env: Record<string, string>
}

export interface DbProjectRow {
  id: string
  name: string
  description: string
  default_template: string | null
  default_llm_profile: string | null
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

export interface DbSessionRow extends SessionView {
  effective_config: EffectiveConfigView
  gpu_ids: string[]
  allow_shell: boolean
}

export interface DbExecTaskRow extends ExecTaskView {
  project_id: string
  log_file_path: string
}

/** R6（§3.8）：策略决策审计行 */
export interface PolicyDecisionRow {
  decision_id: string
  pipeline_id: string
  step_id: string | null
  tool_call_id: string | null
  kind: string
  subject: string
  decision: string
  matched_rule: string | null
  justification: string | null
  scope: string | null
  decided_by: string
  created_at: string
}

/** R6（§3.7.3）：审批行 */
export interface ApprovalRow {
  approval_id: string
  pipeline_id: string
  /**
   * R5（§3）· 归属会话（`agent_sessions.id`）。
   * 旧数据 / 未接线时为 `null` —— 这类行只能在 run 级端点看到，会话级端点按它过滤。
   */
  agent_session_id: string | null
  node_id: string
  step_id: string | null
  tool_call_id: string
  kind: string
  payload_json: string
  justification: string
  matched_rule: string | null
  signature: string | null
  created_at: string
  expires_at: string
  decision: string | null
  scope: string | null
  decided_by: string | null
  decided_at: string | null
}

/**
 * R2（`terminal_sessions`）：交互式终端会话审计行。
 * 开 → `insertTerminalSession`；关 → `updateTerminalSession`（补 `closed_at` / `close_reason` / `bytes_*`）。
 */
export interface TerminalSessionDbRow {
  id: string
  session_id: string
  container_id: string
  exec_id: string | null
  client_ip: string | null
  cols: number | null
  rows: number | null
  bytes_in: number
  bytes_out: number
  opened_at: string
  closed_at: string | null
  close_reason: string | null
}

/**
 * R3（§3）：Agent 会话行（`agent_sessions`）。
 * `budget_json` / `usage_json` 存 JSON 字符串；运行期视图见 `server/agent/session/types.ts`。
 */
export interface AgentSessionDbRow {
  id: string
  pipeline_id: string | null
  project_id: string
  stage: number
  role_id: string
  node_id: string | null
  scope_key: string | null
  attempt_no: number | null
  parent_session_id: string | null
  /** attached | standalone */
  mode: string
  /** created | running | idle | awaiting_input | paused | stopped | failed */
  status: string
  execution_mode: string | null
  runtime_profile: string | null
  workspace_path: string | null
  container_id: string | null
  /** Phase 2：CLI 原生会话 id（`codex` thread / `claude` session / `dsh` session） */
  cli_session_id?: string | null
  /** Phase 2：该 `cli_session_id` 归属的 CLI（切引擎后不复用别的 CLI 的会话文件） */
  cli_runner_kind?: string | null
  /** Runner 层：会话绑定的执行引擎 JSON（null = 按全局路由解析） */
  runner_config_json?: string | null
  budget_json: string | null
  usage_json: string | null
  turn_count: number
  created_at: string
  updated_at: string
  closed_at: string | null
}

/** R3（§3）：transcript 的一条消息（`content` 是 `ChatMessageInput` 的 JSON） */
export interface AgentMessageDbRow {
  id: string
  session_id: string
  seq: number
  /** system | user | assistant | tool */
  role: string
  /** text | tool_call | tool_result | compaction | review_gate */
  kind: string | null
  content: string
  created_at: string
}

/** R3（§3）：会话收件箱（steer / 多轮输入；被消费前置 `consumed_at`） */
export interface AgentInboxDbRow {
  id: string
  session_id: string
  /** user_message | system_note | goal_update */
  kind: string
  text: string
  consumed_at: string | null
  created_at: string
}

function newLocalId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

export interface LegacyDiskState {
  version?: number
  profiles?: DbProfileRow[]
  templates?: DbTemplateRow[]
  agentBindings?: Record<string, string>
  roleParams?: Record<string, Partial<AgentRoleParamConfig>>
  projects?: Array<ProjectView & { task_dir_path?: string; root_path?: string }>
  proposals?: ProposalView[]
  sessions?: DbSessionRow[]
  tasks?: Array<ExecTaskView & { project_id: string; log_file_path?: string; logText?: string }>
  timeline?: TimelineEventView[]
  pipelines?: SerializedPipelineRecord[]
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function sqlStr(v: unknown, fallback = ''): string {
  return v === undefined || v === null ? fallback : String(v)
}

function sqlOptStr(v: unknown): string | null {
  return v === undefined || v === null ? null : String(v)
}

function sqlNum(v: unknown, fallback = 0): number {
  if (v === undefined || v === null || v === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function sqlOptNum(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export class PaperFactoryDb {
  readonly dbPath: string
  readonly db: DatabaseSync
  journalMode = 'wal'
  private txDepth = 0

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath)
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true })
    this.db = new DatabaseSync(this.dbPath)
    this.initPragmasAndSchema()
  }

  private initPragmasAndSchema(): void {
    const modeRow = this.db.prepare('PRAGMA journal_mode = WAL').get() as
      | { journal_mode?: string }
      | undefined
    this.journalMode = String(modeRow?.journal_mode ?? 'wal').toLowerCase()
    this.db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS llm_profiles (
        name TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        base_url TEXT NOT NULL,
        raw_api_key TEXT NOT NULL,
        model TEXT NOT NULL,
        http_proxy TEXT NOT NULL,
        timeout_sec INTEGER NOT NULL,
        extra_params_json TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS container_templates (
        name TEXT PRIMARY KEY,
        image TEXT NOT NULL,
        gpu_ids_json TEXT NOT NULL,
        shm_size TEXT NOT NULL,
        mem_limit TEXT,
        timeout_sec INTEGER NOT NULL,
        shell_prefix TEXT NOT NULL,
        default_cwd TEXT NOT NULL,
        env_json TEXT NOT NULL,
        raw_secret_env_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_bindings (
        role_key TEXT PRIMARY KEY,
        profile_name TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_role_params (
        role_id TEXT PRIMARY KEY,
        params_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        default_template TEXT,
        default_llm_profile TEXT,
        task_dir_path TEXT NOT NULL,
        container_session_id TEXT,
        container_name TEXT NOT NULL DEFAULT '',
        container_id TEXT,
        container_status TEXT NOT NULL DEFAULT 'stopped',
        config_dirty INTEGER NOT NULL DEFAULT 0,
        container_spec_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        doc_path TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        source_proposal_id TEXT,
        parent_exp_id TEXT,
        pipeline_run_id TEXT,
        container_id TEXT,
        status TEXT NOT NULL,
        workspace_path TEXT,
        effective_config_json TEXT NOT NULL,
        gpu_ids_json TEXT NOT NULL,
        allow_shell INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS exec_tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        source_role TEXT,
        command TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        exit_code INTEGER,
        log_path TEXT,
        log_file_path TEXT NOT NULL,
        pgid INTEGER,
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS timeline_events (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        session_id TEXT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pipelines (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        problem_statement TEXT NOT NULL,
        status TEXT NOT NULL,
        execution_mode TEXT NOT NULL,
        current_stage INTEGER NOT NULL,
        current_role TEXT,
        failed_role_id TEXT,
        awaiting_step_id TEXT,
        linked_session_id TEXT,
        workspace_path TEXT NOT NULL,
        step_mode INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        stub_script_json TEXT NOT NULL,
        overrides_json TEXT NOT NULL,
        prompt_overrides_json TEXT NOT NULL,
        -- Runner 层（可插拔执行引擎）：单条流水线的 Runner 覆盖（缺省 '{}' = 不覆盖）
        runner_overrides_json TEXT NOT NULL DEFAULT '{}',
        state_json TEXT NOT NULL,
        stage_entered_json TEXT NOT NULL,
        pending_queue_json TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 0,
        workflow_version INTEGER NOT NULL DEFAULT 1,
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pipeline_steps (
        step_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        stage INTEGER NOT NULL,
        role_id TEXT NOT NULL,
        role_display_name TEXT NOT NULL,
        llm_profile_name TEXT NOT NULL,
        model TEXT NOT NULL,
        model_source TEXT NOT NULL,
        execution_kind TEXT NOT NULL,
        verdict TEXT NOT NULL,
        output_type TEXT NOT NULL,
        output_summary_json TEXT NOT NULL,
        output_json TEXT NOT NULL,
        conversation_json TEXT NOT NULL,
        duration_ms REAL NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pipeline_logs (
        pipeline_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        stage INTEGER NOT NULL,
        role_id TEXT,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        PRIMARY KEY (pipeline_id, seq),
        FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pipeline_events (
        id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS pipeline_goals (
        goal_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        objective TEXT NOT NULL,
        status TEXT NOT NULL,
        acceptance_json TEXT NOT NULL,
        token_budget INTEGER,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        time_budget_sec INTEGER,
        time_used_seconds INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_proposals_project ON proposals(project_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
      CREATE INDEX IF NOT EXISTS idx_exec_tasks_session ON exec_tasks(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_timeline_project ON timeline_events(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_pipelines_project ON pipelines(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_pipeline_steps_pipe ON pipeline_steps(pipeline_id, step_index);
      CREATE INDEX IF NOT EXISTS idx_pipeline_events_pipe ON pipeline_events(pipeline_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_pipeline_goals_pipe ON pipeline_goals(pipeline_id);

      -- R3 · 指标台账（§3.3；只新增表，不改旧表）
      CREATE TABLE IF NOT EXISTS pipeline_metrics (
        metric_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        step_id TEXT,
        idea_id TEXT,
        name TEXT NOT NULL,
        value REAL NOT NULL,
        higher_is_better INTEGER NOT NULL,
        split TEXT NOT NULL,
        seed INTEGER,
        config_hash TEXT NOT NULL,
        code_git_sha TEXT NOT NULL,
        protocol_hash TEXT NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_metrics_pipe ON pipeline_metrics(pipeline_id, created_at);

      -- R3 · 证据台账（§3.1；指向 metric / task_id / 文件 / git sha）
      CREATE TABLE IF NOT EXISTS pipeline_evidence (
        evidence_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        step_id TEXT,
        metric_id TEXT,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_evidence_pipe ON pipeline_evidence(pipeline_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_evidence_metric ON pipeline_evidence(metric_id);

      -- R4 · attempt 记录（§3.6；D14/D15 断点续跑的主键来源）
      CREATE TABLE IF NOT EXISTS pipeline_attempts (
        attempt_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        error TEXT,
        transition_json TEXT,
        step_id TEXT,
        git_sha_before TEXT,
        git_sha_after TEXT,
        tool_call_count INTEGER DEFAULT 0,
        usage_json TEXT,
        FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_attempts_pipe ON pipeline_attempts(pipeline_id, started_at);

      CREATE TABLE IF NOT EXISTS policy_decisions (
        decision_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        step_id TEXT,
        tool_call_id TEXT,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        decision TEXT NOT NULL,
        matched_rule TEXT,
        justification TEXT,
        scope TEXT,
        decided_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        node_id TEXT NOT NULL DEFAULT '',
        -- R5（§3）：归属会话（可空；旧数据为 NULL，迁移用 pragma_table_info 判存在性后 ALTER TABLE）
        agent_session_id TEXT,
        step_id TEXT,
        tool_call_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        justification TEXT NOT NULL,
        matched_rule TEXT,
        signature TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decision TEXT,
        scope TEXT,
        decided_by TEXT,
        decided_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_policy_decisions_pipe ON policy_decisions(pipeline_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_approvals_pipe ON approvals(pipeline_id, created_at);

      -- R7 · 事件序号（§3.2；per-pipeline 单调，UPDATE ... RETURNING 原子自增）
      CREATE TABLE IF NOT EXISTS pipeline_seq (
        pipeline_id TEXT PRIMARY KEY,
        last_seq INTEGER NOT NULL DEFAULT 0
      );

      -- R7 · 工具调用记录（§3.4；事件流之外供查询的投影）
      CREATE TABLE IF NOT EXISTS tool_calls (
        tool_call_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        attempt_id TEXT,
        step_id TEXT,
        node_id TEXT,
        scope_key TEXT,
        seq_in_step INTEGER NOT NULL,
        name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        ok INTEGER NOT NULL,
        exit_code INTEGER,
        duration_ms INTEGER,
        output_bytes INTEGER,
        truncated INTEGER DEFAULT 0,
        spill_path TEXT,
        policy_decision TEXT,
        error_hint TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tool_calls_pipe ON tool_calls(pipeline_id, seq_in_step);
      CREATE INDEX IF NOT EXISTS idx_tool_calls_attempt ON tool_calls(attempt_id);

      -- R7 · 变更账本（§3.5；不可变追加，revision 为 run 内同文件修改序号）
      CREATE TABLE IF NOT EXISTS file_changes (
        change_id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL,
        path TEXT NOT NULL,
        change TEXT NOT NULL,
        before_sha TEXT,
        after_sha TEXT,
        lines_added INTEGER NOT NULL DEFAULT 0,
        lines_removed INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        by_role_id TEXT,
        source TEXT NOT NULL DEFAULT 'tool',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_file_changes_pipe ON file_changes(pipeline_id, attempt_id);
    `)
    // R4（§3.10）：旧库增量列（CREATE 里已带默认值，这里兜已有表）
    this.ensureColumn('pipelines', 'workflow_version', 'INTEGER NOT NULL DEFAULT 1')
    // Runner 层：单条流水线的 Runner 覆盖列（旧库幂等补列；新库 CREATE 里已带默认值）
    this.ensureColumn('pipelines', 'runner_overrides_json', "TEXT NOT NULL DEFAULT '{}'")
    // R5（§3.2 / §3.8）：旧库增量列（幂等 `ensureColumn`）
    this.ensureColumn('llm_profiles', 'context_window', 'INTEGER')
    // 端点级输出上限（`max_tokens`）：NULL = 未设置（回退到角色 front-matter / 4096）
    this.ensureColumn('llm_profiles', 'max_tokens', 'INTEGER')
    this.ensureColumn('pipeline_steps', 'prompt_tokens', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('pipeline_steps', 'completion_tokens', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('pipeline_steps', 'cached_tokens', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('pipeline_steps', 'cost_usd', 'REAL NOT NULL DEFAULT 0')
    // R7（§3.2）：`pipeline_events` 从「整块快照」升级为「追加事件流」——只加列，不动旧行
    this.ensureColumn('pipeline_events', 'seq', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('pipeline_events', 'attempt_id', 'TEXT')
    this.ensureColumn('pipeline_events', 'node_id', 'TEXT')
    this.ensureColumn('pipeline_events', 'scope_key', 'TEXT')
    this.ensureColumn('pipeline_events', 'schema_version', 'INTEGER NOT NULL DEFAULT 1')
    // R5（§3）：`approvals` 归属列（幂等：`ensureColumn` 内部先 `pragma_table_info` 判存在性，
    // 只 `ALTER TABLE ADD COLUMN`，**不重建表**，所以旧库重复执行也安全）
    this.ensureColumn('approvals', 'agent_session_id', 'TEXT')
    try {
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_approvals_session ON approvals(agent_session_id, created_at)',
      )
    } catch (err) {
      console.error('[Paper Factory] approvals(agent_session_id) 建索引失败:', err)
    }
    try {
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_pipeline_events_seq ON pipeline_events(pipeline_id, seq)',
      )
    } catch (err) {
      console.error('[Paper Factory] pipeline_events(seq) 建索引失败:', err)
    }
    // R2（§3）：交互式终端会话审计表（幂等；不动任何既有表）
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS terminal_sessions (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          container_id TEXT NOT NULL,
          exec_id TEXT,
          client_ip TEXT,
          cols INTEGER,
          rows INTEGER,
          bytes_in INTEGER NOT NULL DEFAULT 0,
          bytes_out INTEGER NOT NULL DEFAULT 0,
          opened_at TEXT NOT NULL,
          closed_at TEXT,
          close_reason TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_terminal_sessions_session
          ON terminal_sessions(session_id, opened_at);
        CREATE INDEX IF NOT EXISTS idx_terminal_sessions_open
          ON terminal_sessions(closed_at);
      `)
    } catch (err) {
      console.error('[Paper Factory] terminal_sessions 建表失败:', err)
    }
    // R3（§3）：Agent 会话 / transcript / 收件箱（幂等；不动任何既有表）
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS agent_sessions (
          id TEXT PRIMARY KEY,
          pipeline_id TEXT,
          project_id TEXT NOT NULL,
          stage INTEGER NOT NULL,
          role_id TEXT NOT NULL,
          node_id TEXT, scope_key TEXT,
          attempt_no INTEGER,
          parent_session_id TEXT,
          mode TEXT NOT NULL DEFAULT 'attached',
          status TEXT NOT NULL DEFAULT 'created',
          execution_mode TEXT,
          runtime_profile TEXT,
          workspace_path TEXT, container_id TEXT,
          budget_json TEXT, usage_json TEXT, runner_config_json TEXT,
          turn_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_agent_sessions_pipeline ON agent_sessions(pipeline_id, status);
        CREATE INDEX IF NOT EXISTS idx_agent_sessions_project ON agent_sessions(project_id, updated_at);
        CREATE TABLE IF NOT EXISTS agent_messages (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
          role TEXT NOT NULL,
          kind TEXT,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_messages_seq ON agent_messages(session_id, seq);
        CREATE TABLE IF NOT EXISTS agent_inbox (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
          kind TEXT NOT NULL, text TEXT NOT NULL,
          consumed_at TEXT, created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agent_inbox_open ON agent_inbox(session_id, consumed_at);
      `)
    } catch (err) {
      console.error('[Paper Factory] agent_sessions 建表失败:', err)
    }
    // Runner 层：会话绑定的执行引擎（旧库幂等加列；`null` = 按全局路由解析，默认 claude_code）
    this.ensureColumn('agent_sessions', 'runner_config_json', 'TEXT')
    // Phase 2：有状态 CLI 会话（原生 session id + 归属 CLI）；旧库幂等加列
    this.ensureColumn('agent_sessions', 'cli_session_id', 'TEXT')
    this.ensureColumn('agent_sessions', 'cli_runner_kind', 'TEXT')
    this.ensureColumn('pipeline_steps', 'cli_session_id', 'TEXT')
    // Runner 层（可插拔执行引擎）：配置中心的 Runner 绑定（幂等；不动任何既有表）
    //   scope_key = '__default__' | 'group:<group>' | 'role:<role_id>'
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS agent_runner_config (
          scope_key TEXT PRIMARY KEY,
          config_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `)
    } catch (err) {
      console.error('[Paper Factory] agent_runner_config 建表失败:', err)
    }
  }

  /** 幂等补列（`ALTER TABLE ... ADD COLUMN`；已存在则跳过） */
  private ensureColumn(table: string, column: string, decl: string): void {
    try {
      const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>
      if (rows.some((row) => String(row.name ?? '').toLowerCase() === column.toLowerCase())) return
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
    } catch (err) {
      console.error(`[Paper Factory] 补列失败 ${table}.${column}:`, err)
    }
  }

  // -------------------------------------------------------------------------
  // R6（§3.8）策略决策审计 + （§3.7.3）审批
  // -------------------------------------------------------------------------

  insertPolicyDecision(
    entry: Omit<PolicyDecisionRow, 'decision_id'> & { decision_id?: string },
  ): void {
    const id = entry.decision_id ?? newLocalId('pd')
    this.db
      .prepare(
        `INSERT OR REPLACE INTO policy_decisions
         (decision_id, pipeline_id, step_id, tool_call_id, kind, subject, decision, matched_rule, justification, scope, decided_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        sqlStr(id),
        sqlStr(entry.pipeline_id, ''),
        sqlOptStr(entry.step_id ?? null),
        sqlOptStr(entry.tool_call_id ?? null),
        sqlStr(entry.kind, 'exec'),
        sqlStr(entry.subject, ''),
        sqlStr(entry.decision, 'allow'),
        sqlOptStr(entry.matched_rule ?? null),
        sqlOptStr(entry.justification ?? null),
        sqlOptStr(entry.scope ?? null),
        sqlStr(entry.decided_by, 'policy'),
        sqlStr(entry.created_at, new Date().toISOString()),
      )
  }

  listPolicyDecisions(pipelineId: string, limit = 500): PolicyDecisionRow[] {
    return this.db
      .prepare(`SELECT * FROM policy_decisions WHERE pipeline_id = ? ORDER BY created_at ASC LIMIT ?`)
      .all(pipelineId, Math.max(1, limit)) as unknown as PolicyDecisionRow[]
  }

  insertApproval(
    entry: Omit<ApprovalRow, 'decision' | 'scope' | 'decided_by' | 'decided_at'> & {
      /** R5（§3）：归属会话；缺省 `null`（旧调用点不传 → 只能在 run 级端点看到） */
      agent_session_id?: string | null
    },
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO approvals
         (approval_id, pipeline_id, agent_session_id, node_id, step_id, tool_call_id, kind, payload_json, justification, matched_rule, signature, created_at, expires_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        sqlStr(entry.approval_id),
        sqlStr(entry.pipeline_id, ''),
        sqlOptStr(entry.agent_session_id ?? null),
        sqlStr(entry.node_id, ''),
        sqlOptStr(entry.step_id ?? null),
        sqlStr(entry.tool_call_id, ''),
        sqlStr(entry.kind, 'exec'),
        sqlStr(entry.payload_json, '{}'),
        sqlStr(entry.justification, ''),
        sqlOptStr(entry.matched_rule ?? null),
        sqlOptStr(entry.signature ?? null),
        sqlStr(entry.created_at, new Date().toISOString()),
        sqlStr(entry.expires_at, new Date().toISOString()),
      )
  }

  resolveApproval(
    approvalId: string,
    decision: string,
    scope: string,
    decidedBy: string,
    decidedAt: string,
  ): void {
    this.db
      .prepare(
        `UPDATE approvals SET decision = ?, scope = ?, decided_by = ?, decided_at = ? WHERE approval_id = ?`,
      )
      .run(
        sqlStr(decision, 'deny'),
        sqlStr(scope, 'deny'),
        sqlStr(decidedBy, 'timeout'),
        sqlStr(decidedAt, new Date().toISOString()),
        sqlStr(approvalId),
      )
  }

  listApprovals(pipelineId: string, limit = 200): ApprovalRow[] {
    return this.db
      .prepare(`SELECT * FROM approvals WHERE pipeline_id = ? ORDER BY created_at ASC LIMIT ?`)
      .all(pipelineId, Math.max(1, limit)) as unknown as ApprovalRow[]
  }

  /**
   * R5（§3）· 会话级审批查询（按 `agent_session_id` 精确匹配）。
   *
   * 注意：**旧数据（`agent_session_id IS NULL`）不会出现在这里** —— 它们只能在 run 级端点
   * （`listApprovals(pipelineId)`）查到，这是有意的兼容策略，避免旧审批被误归属到某个新会话。
   */
  listApprovalsBySession(sessionId: string, limit = 200): ApprovalRow[] {
    return this.db
      .prepare(
        `SELECT * FROM approvals WHERE agent_session_id = ? ORDER BY created_at ASC LIMIT ?`,
      )
      .all(sessionId, Math.max(1, limit)) as unknown as ApprovalRow[]
  }

  /** R5（§3）：按 id 取单条审批（会话级决策端点用它做归属校验） */
  getApproval(approvalId: string): ApprovalRow | null {
    const row = this.db.prepare(`SELECT * FROM approvals WHERE approval_id = ?`).get(approvalId)
    return (row as unknown as ApprovalRow | undefined) ?? null
  }

  /** R5（§3）：某会话未决审批数（UI 角标用） */
  countPendingApprovalsBySession(sessionId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM approvals WHERE agent_session_id = ? AND decision IS NULL`,
      )
      .get(sessionId) as unknown as { c?: number } | undefined
    return Number(row?.c ?? 0) || 0
  }

  runTransaction(fn: () => void): void {
    const depth = this.txDepth
    const sp = `sp_${depth}`
    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE')
    } else {
      this.db.exec(`SAVEPOINT ${sp}`)
    }
    this.txDepth += 1
    try {
      fn()
      this.txDepth -= 1
      if (depth === 0) {
        this.db.exec('COMMIT')
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      }
    } catch (err) {
      this.txDepth -= 1
      if (depth === 0) {
        this.db.exec('ROLLBACK')
      } else {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      }
      throw err
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key) as
      | { value?: string }
      | undefined
    return row?.value ?? null
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(sqlStr(key), sqlStr(value))
  }

  isEmpty(): boolean {
    const p = this.db.prepare('SELECT COUNT(*) AS cnt FROM projects').get() as { cnt: number }
    const l = this.db.prepare('SELECT COUNT(*) AS cnt FROM llm_profiles').get() as { cnt: number }
    const r = this.db.prepare('SELECT COUNT(*) AS cnt FROM pipelines').get() as { cnt: number }
    return (p?.cnt ?? 0) === 0 && (l?.cnt ?? 0) === 0 && (r?.cnt ?? 0) === 0
  }

  getRecordCounts(): {
    projects: number
    sessions: number
    pipelines: number
    exec_tasks: number
    llm_profiles: number
  } {
    const countOf = (table: string) =>
      ((this.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number } | undefined)?.cnt ?? 0)
    return {
      projects: countOf('projects'),
      sessions: countOf('sessions'),
      pipelines: countOf('pipelines'),
      exec_tasks: countOf('exec_tasks'),
      llm_profiles: countOf('llm_profiles'),
    }
  }

  // -------------------------------------------------------------------------
  // Baseline Container Config
  // -------------------------------------------------------------------------
  loadBaseline(defaultVal: ContainerBaselineConfig): ContainerBaselineConfig {
    const raw = this.getMeta('container_baseline')
    if (!raw) return defaultVal
    const parsed = safeJsonParse<Partial<ContainerBaselineConfig>>(raw, {})
    return {
      ...defaultVal,
      ...parsed,
      default_proxy: {
        ...defaultVal.default_proxy,
        ...(parsed.default_proxy ?? {}),
      },
    }
  }

  saveBaseline(cfg: ContainerBaselineConfig): void {
    this.setMeta('container_baseline', JSON.stringify(cfg))
  }

  // -------------------------------------------------------------------------
  // LLM Profiles
  // -------------------------------------------------------------------------
  loadProfiles(): DbProfileRow[] {
    const rows = this.db.prepare('SELECT * FROM llm_profiles').all() as Array<{
      name: string
      provider: string
      base_url: string
      raw_api_key: string
      model: string
      http_proxy: string
      timeout_sec: number
      extra_params_json: string
      enabled: number
      /** R5：上下文窗口（可能为 NULL，旧库补列后为 null） */
      context_window?: number | null
      /** 端点级输出上限（可能为 NULL，旧库补列后为 null） */
      max_tokens?: number | null
    }>
    return rows.map((r) => ({
      name: r.name,
      provider: r.provider,
      base_url: r.base_url,
      raw_api_key: r.raw_api_key,
      api_key: '',
      has_api_key: Boolean(r.raw_api_key),
      model: r.model,
      http_proxy: r.http_proxy ?? '',
      timeout_sec: r.timeout_sec,
      extra_params: safeJsonParse<Record<string, unknown>>(r.extra_params_json, {}),
      enabled: r.enabled !== 0,
      ...(typeof r.context_window === 'number' && r.context_window > 0
        ? { context_window: r.context_window }
        : {}),
      // 端点级输出上限：NULL / 非法 → `null`（= 未设置，运行时回退角色值 / 4096）
      max_tokens:
        typeof r.max_tokens === 'number' && Number.isFinite(r.max_tokens) && r.max_tokens >= 1
          ? Math.floor(r.max_tokens)
          : null,
    }))
  }

  upsertProfile(p: DbProfileRow): void {
    this.db
      .prepare(
        `INSERT INTO llm_profiles (name, provider, base_url, raw_api_key, model, http_proxy, timeout_sec, extra_params_json, enabled, context_window, max_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           provider = excluded.provider,
           base_url = excluded.base_url,
           raw_api_key = excluded.raw_api_key,
           model = excluded.model,
           http_proxy = excluded.http_proxy,
           timeout_sec = excluded.timeout_sec,
           extra_params_json = excluded.extra_params_json,
          enabled = excluded.enabled,
          context_window = excluded.context_window,
          max_tokens = excluded.max_tokens`,
      )
      .run(
        sqlStr(p.name),
        sqlStr(p.provider, 'openai'),
        sqlStr(p.base_url),
        sqlStr(p.raw_api_key),
        sqlStr(p.model),
        sqlStr(p.http_proxy),
        sqlNum(p.timeout_sec, 120),
        JSON.stringify(p.extra_params ?? {}),
        p.enabled !== false ? 1 : 0,
        sqlOptNum(p.context_window ?? null),
        sqlOptNum(p.max_tokens ?? null),
      )
  }

  deleteProfile(name: string): void {
    this.db.prepare('DELETE FROM llm_profiles WHERE name = ?').run(name)
  }

  // -------------------------------------------------------------------------
  // Container Templates
  // -------------------------------------------------------------------------
  loadTemplates(): DbTemplateRow[] {
    const rows = this.db.prepare('SELECT * FROM container_templates').all() as Array<{
      name: string
      image: string
      gpu_ids_json: string
      shm_size: string
      mem_limit: string | null
      timeout_sec: number
      shell_prefix: string
      default_cwd: string
      env_json: string
      raw_secret_env_json: string
    }>
    return rows.map((r) => ({
      name: r.name,
      image: r.image,
      gpu_ids: safeJsonParse<string[]>(r.gpu_ids_json, []),
      shm_size: r.shm_size,
      mem_limit: r.mem_limit ?? null,
      timeout_sec: r.timeout_sec,
      shell_prefix: r.shell_prefix ?? '',
      default_cwd: r.default_cwd || '/workspace',
      mounts: [],
      env: safeJsonParse<Record<string, string>>(r.env_json, {}),
      secret_env: {},
      raw_secret_env: safeJsonParse<Record<string, string>>(r.raw_secret_env_json, {}),
    }))
  }

  upsertTemplate(t: DbTemplateRow): void {
    this.db
      .prepare(
        `INSERT INTO container_templates (name, image, gpu_ids_json, shm_size, mem_limit, timeout_sec, shell_prefix, default_cwd, env_json, raw_secret_env_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           image = excluded.image,
           gpu_ids_json = excluded.gpu_ids_json,
           shm_size = excluded.shm_size,
           mem_limit = excluded.mem_limit,
           timeout_sec = excluded.timeout_sec,
           shell_prefix = excluded.shell_prefix,
           default_cwd = excluded.default_cwd,
           env_json = excluded.env_json,
           raw_secret_env_json = excluded.raw_secret_env_json`,
      )
      .run(
        sqlStr(t.name),
        sqlStr(t.image, 'python:3.11-slim'),
        JSON.stringify(t.gpu_ids ?? []),
        sqlStr(t.shm_size, '16g'),
        sqlOptStr(t.mem_limit),
        sqlNum(t.timeout_sec, 3600),
        sqlStr(t.shell_prefix),
        sqlStr(t.default_cwd, '/workspace') || '/workspace',
        JSON.stringify(t.env ?? {}),
        JSON.stringify(t.raw_secret_env ?? {}),
      )
  }

  deleteTemplate(name: string): void {
    this.db.prepare('DELETE FROM container_templates WHERE name = ?').run(name)
  }

  // -------------------------------------------------------------------------
  // Agent Bindings & Role Params
  // -------------------------------------------------------------------------
  loadAgentBindings(): Record<string, string> {
    const rows = this.db.prepare('SELECT role_key, profile_name FROM agent_bindings').all() as Array<{
      role_key: string
      profile_name: string
    }>
    const out: Record<string, string> = {}
    for (const r of rows) out[r.role_key] = r.profile_name
    return out
  }

  replaceAllBindings(bindings: Map<string, string>): void {
    this.runTransaction(() => {
      this.db.prepare('DELETE FROM agent_bindings').run()
      const stmt = this.db.prepare('INSERT INTO agent_bindings (role_key, profile_name) VALUES (?, ?)')
      for (const [k, v] of bindings.entries()) {
        stmt.run(sqlStr(k), sqlStr(v))
      }
    })
  }

  loadRoleParams(): Record<string, Partial<AgentRoleParamConfig>> {
    const rows = this.db.prepare('SELECT role_id, params_json FROM agent_role_params').all() as Array<{
      role_id: string
      params_json: string
    }>
    const out: Record<string, Partial<AgentRoleParamConfig>> = {}
    for (const r of rows) {
      out[r.role_id] = safeJsonParse<Partial<AgentRoleParamConfig>>(r.params_json, {})
    }
    return out
  }

  replaceAllRoleParams(roleParams: Map<string, Partial<AgentRoleParamConfig>>): void {
    this.runTransaction(() => {
      this.db.prepare('DELETE FROM agent_role_params').run()
      const stmt = this.db.prepare('INSERT INTO agent_role_params (role_id, params_json) VALUES (?, ?)')
      for (const [k, v] of roleParams.entries()) {
        stmt.run(sqlStr(k), JSON.stringify(v ?? {}))
      }
    })
  }

  // -------------------------------------------------------------------------
  // Runner 绑定（可插拔执行引擎；`scope_key` = __default__ / group:<g> / role:<id>）
  // -------------------------------------------------------------------------
  loadRunnerConfigRows(): Array<{ scope_key: string; config_json: string; updated_at: string }> {
    const rows = this.db
      .prepare('SELECT scope_key, config_json, updated_at FROM agent_runner_config')
      .all() as Array<{ scope_key: string; config_json: string; updated_at: string }>
    return rows.map((row) => ({
      scope_key: String(row.scope_key ?? ''),
      config_json: String(row.config_json ?? '{}'),
      updated_at: String(row.updated_at ?? ''),
    }))
  }

  /** 全量替换（配置中心是一次性提交，语义简单且不会出现半新半旧） */
  replaceRunnerConfig(entries: Map<string, unknown>): void {
    this.runTransaction(() => {
      this.db.prepare('DELETE FROM agent_runner_config').run()
      const stmt = this.db.prepare(
        'INSERT INTO agent_runner_config (scope_key, config_json, updated_at) VALUES (?, ?, ?)',
      )
      const now = new Date().toISOString()
      for (const [scopeKey, config] of entries.entries()) {
        if (!scopeKey) continue
        stmt.run(sqlStr(scopeKey), JSON.stringify(config ?? {}), now)
      }
    })
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------
  loadProjects(defaultSpecFactory: () => ProjectContainerSpec): DbProjectRow[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as Array<{
      id: string
      name: string
      description: string
      default_template: string | null
      default_llm_profile: string | null
      task_dir_path: string
      container_session_id: string | null
      container_name: string
      container_id: string | null
      container_status: string
      config_dirty: number
      container_spec_json: string
      created_at: string
      updated_at: string
    }>
    return rows.map((r) => {
      const def = defaultSpecFactory()
      const parsed = safeJsonParse<Partial<ProjectContainerSpec>>(r.container_spec_json, {})
      return {
        id: r.id,
        name: r.name,
        description: r.description ?? '',
        default_template: r.default_template ?? null,
        default_llm_profile: r.default_llm_profile ?? null,
        task_dir_path: r.task_dir_path,
        container_session_id: r.container_session_id ?? null,
        container_name: r.container_name || `pf_${r.id}`,
        container_id: r.container_id ?? null,
        container_status: r.container_status || 'stopped',
        config_dirty: r.config_dirty !== 0,
        container_spec: {
          ...def,
          ...parsed,
          proxy: { ...def.proxy, ...(parsed.proxy ?? {}) },
          env: { ...def.env, ...(parsed.env ?? {}) },
          gpu_ids: Array.isArray(parsed.gpu_ids) ? parsed.gpu_ids : def.gpu_ids,
        },
        created_at: r.created_at,
        updated_at: r.updated_at,
      }
    })
  }

  upsertProject(p: DbProjectRow): void {
    this.db
      .prepare(
        `INSERT INTO projects (id, name, description, default_template, default_llm_profile, task_dir_path, container_session_id, container_name, container_id, container_status, config_dirty, container_spec_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           default_template = excluded.default_template,
           default_llm_profile = excluded.default_llm_profile,
           task_dir_path = excluded.task_dir_path,
           container_session_id = excluded.container_session_id,
           container_name = excluded.container_name,
           container_id = excluded.container_id,
           container_status = excluded.container_status,
           config_dirty = excluded.config_dirty,
           container_spec_json = excluded.container_spec_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        sqlStr(p.id),
        sqlStr(p.name),
        sqlStr(p.description),
        sqlOptStr(p.default_template),
        sqlOptStr(p.default_llm_profile),
        sqlStr(p.task_dir_path),
        sqlOptStr(p.container_session_id),
        sqlStr(p.container_name),
        sqlOptStr(p.container_id),
        sqlStr(p.container_status, 'stopped'),
        p.config_dirty ? 1 : 0,
        JSON.stringify(p.container_spec ?? {}),
        sqlStr(p.created_at),
        sqlStr(p.updated_at),
      )
  }

  deleteProject(projectId: string): void {
    this.runTransaction(() => {
      this.db.prepare('DELETE FROM exec_tasks WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM timeline_events WHERE project_id = ?').run(projectId)
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId)
    })
  }

  // -------------------------------------------------------------------------
  // Proposals
  // -------------------------------------------------------------------------
  loadProposals(): ProposalView[] {
    return this.db.prepare('SELECT * FROM proposals ORDER BY created_at DESC').all() as unknown as ProposalView[]
  }

  upsertProposal(prop: ProposalView): void {
    this.db
      .prepare(
        `INSERT INTO proposals (id, project_id, title, doc_path, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           doc_path = excluded.doc_path,
           status = excluded.status`,
      )
      .run(
        sqlStr(prop.id),
        sqlStr(prop.project_id),
        sqlStr(prop.title),
        sqlStr(prop.doc_path),
        sqlStr(prop.status, 'draft'),
        sqlStr(prop.created_at),
      )
  }

  deleteProposal(proposalId: string): void {
    this.db.prepare('DELETE FROM proposals WHERE id = ?').run(proposalId)
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------
  loadSessions(): DbSessionRow[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY created_at DESC').all() as Array<{
      id: string
      project_id: string
      source_proposal_id: string | null
      parent_exp_id: string | null
      pipeline_run_id: string | null
      container_id: string | null
      status: string
      workspace_path: string | null
      effective_config_json: string
      gpu_ids_json: string
      allow_shell: number
      created_at: string
      updated_at: string
    }>
    return rows.map((r) => ({
      id: r.id,
      project_id: r.project_id,
      source_proposal_id: r.source_proposal_id ?? null,
      parent_exp_id: r.parent_exp_id ?? null,
      pipeline_run_id: r.pipeline_run_id ?? null,
      container_id: r.container_id ?? null,
      status: r.status,
      workspace_path: r.workspace_path ?? null,
      effective_config: safeJsonParse<EffectiveConfigView>(r.effective_config_json, {}),
      gpu_ids: safeJsonParse<string[]>(r.gpu_ids_json, []),
      allow_shell: r.allow_shell !== 0,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }))
  }

  upsertSession(s: DbSessionRow): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, project_id, source_proposal_id, parent_exp_id, pipeline_run_id, container_id, status, workspace_path, effective_config_json, gpu_ids_json, allow_shell, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source_proposal_id = excluded.source_proposal_id,
           parent_exp_id = excluded.parent_exp_id,
           pipeline_run_id = excluded.pipeline_run_id,
           container_id = excluded.container_id,
           status = excluded.status,
           workspace_path = excluded.workspace_path,
           effective_config_json = excluded.effective_config_json,
           gpu_ids_json = excluded.gpu_ids_json,
           allow_shell = excluded.allow_shell,
           updated_at = excluded.updated_at`,
      )
      .run(
        sqlStr(s.id),
        sqlStr(s.project_id),
        sqlOptStr(s.source_proposal_id),
        sqlOptStr(s.parent_exp_id),
        sqlOptStr(s.pipeline_run_id),
        sqlOptStr(s.container_id),
        sqlStr(s.status, 'stopped'),
        sqlOptStr(s.workspace_path),
        JSON.stringify(s.effective_config ?? {}),
        JSON.stringify(s.gpu_ids ?? []),
        s.allow_shell !== false ? 1 : 0,
        sqlStr(s.created_at),
        sqlStr(s.updated_at),
      )
  }

  deleteSession(sessionId: string): void {
    this.runTransaction(() => {
      this.db.prepare('DELETE FROM exec_tasks WHERE session_id = ?').run(sessionId)
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId)
    })
  }

  // -------------------------------------------------------------------------
  // Exec Tasks & Timeline
  // -------------------------------------------------------------------------
  loadExecTasks(limit = 500): DbExecTaskRow[] {
    const rows = this.db
      .prepare('SELECT * FROM exec_tasks ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      id: string
      session_id: string
      project_id: string
      source_role: string | null
      command: string
      cwd: string
      status: string
      exit_code: number | null
      log_path: string | null
      log_file_path: string
      pgid: number | null
      started_at: string | null
      finished_at: string | null
      created_at: string
    }>
    return rows.reverse().map((r) => ({
      id: r.id,
      session_id: r.session_id,
      project_id: r.project_id,
      source_role: r.source_role ?? null,
      command: r.command,
      cwd: r.cwd,
      status: r.status,
      exit_code: r.exit_code ?? null,
      log_path: r.log_path ?? null,
      log_file_path: r.log_file_path,
      pgid: r.pgid ?? null,
      started_at: r.started_at ?? null,
      finished_at: r.finished_at ?? null,
      created_at: r.created_at,
    }))
  }

  upsertExecTask(t: DbExecTaskRow): void {
    this.db
      .prepare(
        `INSERT INTO exec_tasks (id, session_id, project_id, source_role, command, cwd, status, exit_code, log_path, log_file_path, pgid, started_at, finished_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           exit_code = excluded.exit_code,
           pgid = excluded.pgid,
           finished_at = excluded.finished_at`,
      )
      .run(
        sqlStr(t.id),
        sqlStr(t.session_id),
        sqlStr(t.project_id),
        sqlOptStr(t.source_role),
        sqlStr(t.command),
        sqlStr(t.cwd, '/workspace'),
        sqlStr(t.status, 'pending'),
        sqlOptNum(t.exit_code),
        sqlOptStr(t.log_path),
        sqlStr(t.log_file_path),
        sqlOptNum(t.pgid),
        sqlOptStr(t.started_at),
        sqlOptStr(t.finished_at),
        sqlStr(t.created_at),
      )
  }

  loadTimeline(limit = 600): TimelineEventView[] {
    const rows = this.db
      .prepare('SELECT * FROM timeline_events ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      id: string
      project_id: string
      session_id: string | null
      event_type: string
      payload_json: string
      created_at: string
    }>
    return rows.map((r) => ({
      id: r.id,
      project_id: r.project_id,
      session_id: r.session_id ?? null,
      event_type: r.event_type,
      payload: safeJsonParse<Record<string, unknown>>(r.payload_json, {}),
      created_at: r.created_at,
    }))
  }

  insertTimelineEvent(ev: TimelineEventView): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO timeline_events (id, project_id, session_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sqlStr(ev.id),
        sqlStr(ev.project_id),
        sqlOptStr(ev.session_id),
        sqlStr(ev.event_type),
        JSON.stringify(ev.payload ?? {}),
        sqlStr(ev.created_at),
      )
  }

  deleteTimelineBySession(sessionId: string): void {
    this.db.prepare('DELETE FROM timeline_events WHERE session_id = ?').run(sessionId)
  }

  // -------------------------------------------------------------------------
  // Pipelines, Steps, Logs, Events
  // -------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // R2B · pipeline_goals（线程级 goal；不删不改旧表）
  // ---------------------------------------------------------------------------

  upsertPipelineGoal(goal: PipelineGoal): void {
    this.db
      .prepare(
        `INSERT INTO pipeline_goals (goal_id, pipeline_id, objective, status, acceptance_json, token_budget, tokens_used, time_budget_sec, time_used_seconds, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(goal_id) DO UPDATE SET
           objective = excluded.objective,
           status = excluded.status,
           acceptance_json = excluded.acceptance_json,
           token_budget = excluded.token_budget,
           tokens_used = excluded.tokens_used,
           time_budget_sec = excluded.time_budget_sec,
           time_used_seconds = excluded.time_used_seconds,
           updated_at = excluded.updated_at`,
      )
      .run(
        sqlStr(goal.goal_id),
        sqlStr(goal.pipeline_id),
        sqlStr(goal.objective),
        sqlStr(goal.status, 'active'),
        JSON.stringify(goal.acceptance ?? []),
        sqlOptNum(goal.token_budget),
        sqlNum(goal.tokens_used, 0),
        sqlOptNum(goal.time_budget_sec),
        sqlNum(goal.time_used_seconds, 0),
        sqlStr(goal.created_at),
        sqlStr(goal.updated_at),
      )
  }

  loadPipelineGoals(): PipelineGoal[] {
    const rows = this.db
      .prepare('SELECT * FROM pipeline_goals ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>
    return rows.map((r) => ({
      goal_id: String(r.goal_id),
      pipeline_id: String(r.pipeline_id),
      objective: String(r.objective ?? ''),
      status: String(r.status ?? 'active') as PipelineGoal['status'],
      acceptance: safeJsonParse(String(r.acceptance_json ?? '[]'), []),
      token_budget: sqlOptNum(r.token_budget),
      tokens_used: sqlNum(r.tokens_used, 0),
      time_budget_sec: sqlOptNum(r.time_budget_sec),
      time_used_seconds: sqlNum(r.time_used_seconds, 0),
      created_at: String(r.created_at ?? ''),
      updated_at: String(r.updated_at ?? ''),
    }))
  }

  getPipelineGoal(pipelineId: string): PipelineGoal | null {
    const row = this.db
      .prepare('SELECT * FROM pipeline_goals WHERE pipeline_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(sqlStr(pipelineId)) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      goal_id: String(row.goal_id),
      pipeline_id: String(row.pipeline_id),
      objective: String(row.objective ?? ''),
      status: String(row.status ?? 'active') as PipelineGoal['status'],
      acceptance: safeJsonParse(String(row.acceptance_json ?? '[]'), []),
      token_budget: sqlOptNum(row.token_budget),
      tokens_used: sqlNum(row.tokens_used, 0),
      time_budget_sec: sqlOptNum(row.time_budget_sec),
      time_used_seconds: sqlNum(row.time_used_seconds, 0),
      created_at: String(row.created_at ?? ''),
      updated_at: String(row.updated_at ?? ''),
    }
  }

  loadPipelines(): SerializedPipelineRecord[] {
    const pipeRows = this.db.prepare('SELECT * FROM pipelines ORDER BY created_at DESC').all() as Array<
      Record<string, unknown>
    >
    const stepRows = this.db
      .prepare('SELECT * FROM pipeline_steps ORDER BY step_index ASC')
      .all() as Array<Record<string, unknown>>
    const logRows = this.db
      .prepare('SELECT * FROM pipeline_logs ORDER BY pipeline_id ASC, seq ASC')
      .all() as Array<{
      pipeline_id: string
      seq: number
      timestamp: string
      stage: number
      role_id: string | null
      level: PipelineLogEntry['level']
      message: string
    }>
    const eventRows = this.db
      .prepare('SELECT * FROM pipeline_events ORDER BY pipeline_id ASC, seq ASC, created_at ASC, rowid ASC')
      .all() as Array<{
      id: string
      pipeline_id: string
      event_type: string
      payload_json: string
      created_at: string
    }>

    const stepsByPipe = new Map<string, SerializedPipelineRecord['steps']>()
    for (const r of stepRows) {
      const pid = String(r.pipeline_id)
      const list = stepsByPipe.get(pid) ?? []
      list.push({
        step_id: String(r.step_id),
        step_index: Number(r.step_index),
        stage: Number(r.stage),
        role_id: String(r.role_id),
        role_display_name: String(r.role_display_name),
        llm_profile_name: String(r.llm_profile_name),
        model: String(r.model),
        model_source: String(r.model_source),
        execution_kind: (r.execution_kind === 'simulation' ? 'simulation' : 'live') as
          | 'live'
          | 'simulation',
        verdict: String(r.verdict),
        output_type: String(r.output_type),
        output_summary: safeJsonParse(String(r.output_summary_json ?? '{}'), {}),
        output: safeJsonParse(String(r.output_json ?? '{}'), {}),
        conversation: safeJsonParse(String(r.conversation_json ?? '[]'), []),
        duration_ms: Number(r.duration_ms),
        created_at: String(r.created_at),
        updated_at: String(r.updated_at),
        // R5（§3.8）：token / 成本列（旧行为 NULL，读成 0）
        prompt_tokens: Number(r.prompt_tokens ?? 0),
        completion_tokens: Number(r.completion_tokens ?? 0),
        cached_tokens: Number(r.cached_tokens ?? 0),
        cost_usd: Number(r.cost_usd ?? 0),
        // Phase 3：外部 CLI 原生会话 id（续接 / TUI 接管都要用它）
        ...(typeof r.cli_session_id === 'string' && r.cli_session_id
          ? { cli_session_id: r.cli_session_id }
          : {}),
      })
      stepsByPipe.set(pid, list)
    }

    const logsByPipe = new Map<string, PipelineLogEntry[]>()
    for (const r of logRows) {
      const list = logsByPipe.get(r.pipeline_id) ?? []
      list.push({
        seq: r.seq,
        timestamp: r.timestamp,
        stage: r.stage,
        role_id: r.role_id ?? null,
        level: r.level,
        message: r.message,
      })
      logsByPipe.set(r.pipeline_id, list)
    }

    const eventsByPipe = new Map<string, SerializedPipelineRecord['events']>()
    for (const r of eventRows) {
      const list = eventsByPipe.get(r.pipeline_id) ?? []
      list.push({
        id: r.id,
        event_type: r.event_type,
        payload: safeJsonParse(r.payload_json, {}),
        created_at: r.created_at,
      })
      eventsByPipe.set(r.pipeline_id, list)
    }

    return pipeRows.map((r) => {
      const id = String(r.id)
      return {
        id,
        project_id: String(r.project_id),
        title: String(r.title),
        problem_statement: String(r.problem_statement ?? ''),
        status: String(r.status) as SerializedPipelineRecord['status'],
        execution_mode: (r.execution_mode === 'manual' ? 'manual' : 'auto') as
          | 'auto'
          | 'manual',
        current_stage: Number(r.current_stage),
        current_role: (r.current_role as string | null) ?? null,
        failed_role_id: (r.failed_role_id as string | null) ?? null,
        awaiting_step_id: (r.awaiting_step_id as string | null) ?? null,
        linked_session_id: (r.linked_session_id as string | null) ?? null,
        workspace_path: String(r.workspace_path ?? ''),
        step_mode: Boolean(r.step_mode),
        error_message: (r.error_message as string | null) ?? null,
        created_at: String(r.created_at),
        updated_at: String(r.updated_at),
        budget: safeJsonParse(String(r.budget_json), {} as SerializedPipelineRecord['budget']),
        stub_script: safeJsonParse(String(r.stub_script_json), {}),
        overrides: safeJsonParse(String(r.overrides_json), {}),
        prompt_overrides: safeJsonParse(String(r.prompt_overrides_json), {}),
        runner_overrides: safeJsonParse(
          String(r.runner_overrides_json ?? '{}'),
          {} as NonNullable<SerializedPipelineRecord['runner_overrides']>,
        ),
        state: safeJsonParse(String(r.state_json), {} as SerializedPipelineRecord['state']),
        stageEntered: safeJsonParse(String(r.stage_entered_json), {}),
        pendingQueue: safeJsonParse(String(r.pending_queue_json), []),
        generation: Number(r.generation ?? 0),
        workflow_version: Number(r.workflow_version ?? 1),
        steps: stepsByPipe.get(id) ?? [],
        logEntries: logsByPipe.get(id) ?? [],
        events: eventsByPipe.get(id) ?? [],
      }
    })
  }

  upsertPipelineRecord(run: SerializedPipelineRecord): void {
    this.runTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO pipelines (id, project_id, title, problem_statement, status, execution_mode, current_stage, current_role, failed_role_id, awaiting_step_id, linked_session_id, workspace_path, step_mode, error_message, created_at, updated_at, budget_json, stub_script_json, overrides_json, prompt_overrides_json, runner_overrides_json, state_json, stage_entered_json, pending_queue_json, generation, workflow_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             problem_statement = excluded.problem_statement,
             status = excluded.status,
             execution_mode = excluded.execution_mode,
             current_stage = excluded.current_stage,
             current_role = excluded.current_role,
             failed_role_id = excluded.failed_role_id,
             awaiting_step_id = excluded.awaiting_step_id,
             linked_session_id = excluded.linked_session_id,
             workspace_path = excluded.workspace_path,
             step_mode = excluded.step_mode,
             error_message = excluded.error_message,
             updated_at = excluded.updated_at,
             budget_json = excluded.budget_json,
             stub_script_json = excluded.stub_script_json,
             overrides_json = excluded.overrides_json,
             prompt_overrides_json = excluded.prompt_overrides_json,
             runner_overrides_json = excluded.runner_overrides_json,
             state_json = excluded.state_json,
             stage_entered_json = excluded.stage_entered_json,
             pending_queue_json = excluded.pending_queue_json,
             generation = excluded.generation,
             workflow_version = excluded.workflow_version`,
        )
        .run(
          sqlStr(run.id),
          sqlStr(run.project_id),
          sqlStr(run.title),
          sqlStr(run.problem_statement),
          sqlStr(run.status, 'pending'),
          sqlStr(run.execution_mode, 'auto'),
          sqlNum(run.current_stage, 1),
          sqlOptStr(run.current_role),
          sqlOptStr(run.failed_role_id),
          sqlOptStr(run.awaiting_step_id),
          sqlOptStr(run.linked_session_id),
          sqlStr(run.workspace_path),
          run.step_mode ? 1 : 0,
          sqlOptStr(run.error_message),
          sqlStr(run.created_at),
          sqlStr(run.updated_at),
          JSON.stringify(run.budget ?? {}),
          JSON.stringify(run.stub_script ?? {}),
          JSON.stringify(run.overrides ?? {}),
          JSON.stringify(run.prompt_overrides ?? {}),
          JSON.stringify(run.runner_overrides ?? {}),
          JSON.stringify(run.state ?? {}),
          JSON.stringify(run.stageEntered ?? {}),
          JSON.stringify(run.pendingQueue ?? []),
          sqlNum(run.generation, 0),
          sqlNum(run.workflow_version, 1),
        )

      this.db.prepare('DELETE FROM pipeline_steps WHERE pipeline_id = ?').run(sqlStr(run.id))
      const stepStmt = this.db.prepare(
        `INSERT INTO pipeline_steps (step_id, pipeline_id, step_index, stage, role_id, role_display_name, llm_profile_name, model, model_source, execution_kind, verdict, output_type, output_summary_json, output_json, conversation_json, duration_ms, created_at, updated_at, prompt_tokens, completion_tokens, cached_tokens, cost_usd, cli_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const s of run.steps ?? []) {
        stepStmt.run(
          sqlStr(s.step_id),
          sqlStr(run.id),
          sqlNum(s.step_index, 0),
          sqlNum(s.stage, 1),
          sqlStr(s.role_id),
          sqlStr(s.role_display_name),
          sqlStr(s.llm_profile_name),
          sqlStr(s.model),
          sqlStr(s.model_source, 'fallback'),
          sqlStr(s.execution_kind, 'live'),
          sqlStr(s.verdict),
          sqlStr(s.output_type, 'json'),
          JSON.stringify(s.output_summary ?? {}),
          JSON.stringify(s.output ?? {}),
          JSON.stringify(s.conversation ?? []),
          sqlNum(s.duration_ms, 0),
          sqlStr(s.created_at, sqlStr(run.created_at)),
          sqlStr(s.updated_at, sqlStr(run.updated_at)),
          sqlNum(s.prompt_tokens ?? 0, 0),
          sqlNum(s.completion_tokens ?? 0, 0),
          sqlNum(s.cached_tokens ?? 0, 0),
          sqlNum(s.cost_usd ?? 0, 0),
          sqlOptStr((s as { cli_session_id?: string | null }).cli_session_id ?? null),
        )
      }

      this.db.prepare('DELETE FROM pipeline_logs WHERE pipeline_id = ?').run(sqlStr(run.id))
      const logStmt = this.db.prepare(
        `INSERT INTO pipeline_logs (pipeline_id, seq, timestamp, stage, role_id, level, message)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const entry of (run.logEntries ?? []).slice(-2000)) {
        logStmt.run(
          sqlStr(run.id),
          sqlNum(entry.seq, 0),
          sqlStr(entry.timestamp),
          sqlNum(entry.stage, 0),
          sqlOptStr(entry.role_id),
          sqlStr(entry.level, 'info'),
          sqlStr(entry.message),
        )
      }

      // R7（§3.2）：**不再整块覆盖**事件表 —— 追加写是唯一真相。这里只补写内存里有、
      // 库里还没有的行（`INSERT OR IGNORE`；事件 id 与内存 `PipelineEventView.id` 一致）。
      const evStmt = this.db.prepare(
        `INSERT OR IGNORE INTO pipeline_events (id, pipeline_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      for (const ev of (run.events ?? []).slice(-600)) {
        evStmt.run(
          sqlStr(ev.id),
          sqlStr(run.id),
          sqlStr(ev.event_type),
          JSON.stringify(ev.payload ?? {}),
          sqlStr(ev.created_at),
        )
      }
    })
  }

  // -------------------------------------------------------------------------
  // R4 · pipeline_attempts（§3.6：attempt 记录 + 断点续跑 + 状态快照）
  // -------------------------------------------------------------------------

  /** D14：**先写库**（status=running）再执行节点 —— 崩溃后能知道「哪一步开了没关」 */
  beginPipelineAttempt(attempt: PipelineAttemptView): void {
    this.db
      .prepare(
        `INSERT INTO pipeline_attempts (attempt_id, pipeline_id, node_id, scope_key, attempt_no, status, started_at, finished_at, error, transition_json, step_id, git_sha_before, git_sha_after, tool_call_count, usage_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(attempt_id) DO UPDATE SET
           status = excluded.status,
           started_at = excluded.started_at,
           finished_at = excluded.finished_at,
           error = excluded.error,
           transition_json = excluded.transition_json,
           step_id = excluded.step_id,
           git_sha_before = excluded.git_sha_before,
           git_sha_after = excluded.git_sha_after,
           tool_call_count = excluded.tool_call_count,
           usage_json = excluded.usage_json`,
      )
      .run(
        sqlStr(attempt.attempt_id),
        sqlStr(attempt.pipeline_id),
        sqlStr(attempt.node_id),
        sqlStr(attempt.scope_key, '__run__'),
        sqlNum(attempt.attempt_no, 1),
        sqlStr(attempt.status, 'running'),
        sqlStr(attempt.started_at),
        sqlOptStr(attempt.finished_at ?? null),
        sqlOptStr(attempt.error ?? null),
        sqlOptStr(attempt.transition_json ?? null),
        sqlOptStr(attempt.step_id ?? null),
        sqlOptStr(attempt.git_sha_before ?? null),
        sqlOptStr(attempt.git_sha_after ?? null),
        sqlNum(attempt.tool_call_count, 0),
        sqlOptStr(attempt.usage_json ?? null),
      )
  }

  /** 只更新 attempt 完成态（失败/中断用） */
  finishPipelineAttempt(attempt: PipelineAttemptView): void {
    this.db
      .prepare(
        `UPDATE pipeline_attempts SET
           status = ?,
           finished_at = ?,
           error = ?,
           transition_json = ?,
           step_id = ?,
           git_sha_after = ?,
           tool_call_count = ?,
           usage_json = ?
         WHERE attempt_id = ?`,
      )
      .run(
        sqlStr(attempt.status, 'succeeded'),
        sqlOptStr(attempt.finished_at ?? null),
        sqlOptStr(attempt.error ?? null),
        sqlOptStr(attempt.transition_json ?? null),
        sqlOptStr(attempt.step_id ?? null),
        sqlOptStr(attempt.git_sha_after ?? null),
        sqlNum(attempt.tool_call_count, 0),
        sqlOptStr(attempt.usage_json ?? null),
        sqlStr(attempt.attempt_id),
      )
  }

  /**
   * `commitAttempt`：**同一次事务**里写 attempt 完成态 + `pipeline_steps` 行 + 状态快照。
   * 传入的 `run` 必须已经包含本步的 step（调用方 push 之后再 serialize），
   * 由 `upsertPipelineRecord` 统一落 steps/state（幂等）。
   */
  commitPipelineAttempt(
    attempt: PipelineAttemptView,
    run?: SerializedPipelineRecord | null,
  ): void {
    this.runTransaction(() => {
      this.finishPipelineAttempt(attempt)
      if (run) this.upsertPipelineRecord(run)
    })
  }

  listPipelineAttempts(pipelineId: string, limit = 200): PipelineAttemptView[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM pipeline_attempts WHERE pipeline_id = ? ORDER BY started_at ASC, attempt_no ASC LIMIT ?',
      )
      .all(sqlStr(pipelineId), limit) as Array<Record<string, unknown>>
    return rows.map((row) => this.attemptRowOf(row))
  }

  /** 启动期 reconcile：`running` → `interrupted`（**不**自动重跑，交给 resume/retry 决定） */
  reconcileRunningAttempts(pipelineId?: string): number {
    const now = new Date().toISOString()
    const stmt = pipelineId
      ? this.db.prepare(
          "UPDATE pipeline_attempts SET status = 'interrupted', finished_at = ?, error = COALESCE(error, '进程退出前未提交（启动期 reconcile）') WHERE status = 'running' AND pipeline_id = ?",
        )
      : this.db.prepare(
          "UPDATE pipeline_attempts SET status = 'interrupted', finished_at = ?, error = COALESCE(error, '进程退出前未提交（启动期 reconcile）') WHERE status = 'running'",
        )
    const res = pipelineId ? stmt.run(sqlStr(now), sqlStr(pipelineId)) : stmt.run(sqlStr(now))
    const changes = (res as { changes?: number | bigint }).changes
    return typeof changes === 'bigint' ? Number(changes) : Number(changes ?? 0)
  }

  private attemptRowOf(row: Record<string, unknown>): PipelineAttemptView {
    return {
      attempt_id: String(row.attempt_id),
      pipeline_id: String(row.pipeline_id),
      node_id: String(row.node_id),
      scope_key: String(row.scope_key ?? '__run__'),
      attempt_no: Number(row.attempt_no ?? 1),
      status: String(row.status ?? 'succeeded') as PipelineAttemptView['status'],
      started_at: String(row.started_at ?? ''),
      finished_at: (row.finished_at as string | null) ?? null,
      error: (row.error as string | null) ?? null,
      transition_json: (row.transition_json as string | null) ?? null,
      step_id: (row.step_id as string | null) ?? null,
      git_sha_before: (row.git_sha_before as string | null) ?? null,
      git_sha_after: (row.git_sha_after as string | null) ?? null,
      tool_call_count: Number(row.tool_call_count ?? 0),
      usage_json: (row.usage_json as string | null) ?? null,
    }
  }

  deletePipeline(runId: string): void {
    this.runTransaction(() => {
      // R7：新增表没有外键级联（迁移期不便加约束），显式清理
      this.db.prepare('DELETE FROM tool_calls WHERE pipeline_id = ?').run(sqlStr(runId))
      this.db.prepare('DELETE FROM file_changes WHERE pipeline_id = ?').run(sqlStr(runId))
      this.db.prepare('DELETE FROM pipeline_seq WHERE pipeline_id = ?').run(sqlStr(runId))
      this.db.prepare('DELETE FROM pipelines WHERE id = ?').run(sqlStr(runId))
    })
  }

  appendPipelineLog(runId: string, entry: PipelineLogEntry): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO pipeline_logs (pipeline_id, seq, timestamp, stage, role_id, level, message)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sqlStr(runId),
        sqlNum(entry.seq, 0),
        sqlStr(entry.timestamp),
        sqlNum(entry.stage, 0),
        sqlOptStr(entry.role_id),
        sqlStr(entry.level, 'info'),
        sqlStr(entry.message),
      )
  }

  // -------------------------------------------------------------------------
  // R3 · 指标台账 / 证据台账（pipeline_metrics / pipeline_evidence）
  // -------------------------------------------------------------------------

  /** 幂等 upsert（同 metric_id 覆盖；台账只增不改旧表） */
  upsertPipelineMetric(metric: MetricRecord): void {
    this.db
      .prepare(
        `INSERT INTO pipeline_metrics (metric_id, pipeline_id, step_id, idea_id, name, value, higher_is_better, split, seed, config_hash, code_git_sha, protocol_hash, source, source_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(metric_id) DO UPDATE SET
           name = excluded.name,
           value = excluded.value,
           higher_is_better = excluded.higher_is_better,
           split = excluded.split,
           seed = excluded.seed,
           config_hash = excluded.config_hash,
           code_git_sha = excluded.code_git_sha,
           protocol_hash = excluded.protocol_hash,
           source = excluded.source,
           source_ref = excluded.source_ref`,
      )
      .run(
        sqlStr(metric.metric_id),
        sqlStr(metric.pipeline_id),
        sqlOptStr(metric.attempt_id),
        sqlOptStr(metric.idea_id),
        sqlStr(metric.name),
        sqlNum(metric.value, 0),
        metric.higher_is_better ? 1 : 0,
        sqlStr(metric.split, 'test'),
        sqlOptNum(metric.seed),
        sqlStr(metric.config_hash),
        sqlStr(metric.code_git_sha),
        sqlStr(metric.protocol_hash),
        sqlStr(metric.source, 'stdout_marker'),
        sqlStr(metric.source_ref),
        sqlStr(metric.created_at),
      )
  }

  upsertPipelineMetrics(metrics: MetricRecord[]): void {
    if (metrics.length === 0) return
    this.runTransaction(() => {
      for (const metric of metrics) this.upsertPipelineMetric(metric)
    })
  }

  /** 按 pipeline 读取台账（与 `state.metric_ledger` 同序：created_at ASC, rowid ASC） */
  loadPipelineMetrics(pipelineId?: string): MetricRecord[] {
    const rows = (
      pipelineId
        ? this.db
            .prepare('SELECT * FROM pipeline_metrics WHERE pipeline_id = ? ORDER BY created_at ASC, rowid ASC')
            .all(sqlStr(pipelineId))
        : this.db.prepare('SELECT * FROM pipeline_metrics ORDER BY created_at ASC, rowid ASC').all()
    ) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      metric_id: String(r.metric_id),
      pipeline_id: String(r.pipeline_id),
      idea_id: r.idea_id === null || r.idea_id === undefined ? null : String(r.idea_id),
      attempt_id: String(r.step_id ?? ''),
      name: String(r.name),
      value: sqlNum(r.value, 0),
      higher_is_better: Number(r.higher_is_better ?? 1) !== 0,
      split: String(r.split ?? 'test'),
      seed: sqlOptNum(r.seed),
      config_hash: String(r.config_hash ?? ''),
      code_git_sha: String(r.code_git_sha ?? ''),
      protocol_hash: String(r.protocol_hash ?? ''),
      source: r.source === 'metrics_file' ? 'metrics_file' : 'stdout_marker',
      source_ref: String(r.source_ref ?? ''),
      created_at: String(r.created_at ?? ''),
    }))
  }

  upsertPipelineEvidence(record: EvidenceRecord): void {
    this.db
      .prepare(
        `INSERT INTO pipeline_evidence (evidence_id, pipeline_id, step_id, metric_id, kind, ref, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(evidence_id) DO UPDATE SET
           kind = excluded.kind,
           ref = excluded.ref,
           detail = excluded.detail`,
      )
      .run(
        sqlStr(record.evidence_id),
        sqlStr(record.pipeline_id),
        sqlOptStr(record.step_id),
        sqlOptStr(record.metric_id),
        sqlStr(record.kind, 'warn'),
        sqlStr(record.ref),
        sqlStr(record.detail),
        sqlStr(record.created_at),
      )
  }

  upsertPipelineEvidenceBatch(records: EvidenceRecord[]): void {
    if (records.length === 0) return
    this.runTransaction(() => {
      for (const record of records) this.upsertPipelineEvidence(record)
    })
  }

  loadPipelineEvidence(pipelineId: string, limit = 2000): EvidenceRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM pipeline_evidence WHERE pipeline_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?',
      )
      .all(sqlStr(pipelineId), sqlNum(limit, 2000)) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      evidence_id: String(r.evidence_id),
      pipeline_id: String(r.pipeline_id),
      step_id: r.step_id === null || r.step_id === undefined ? null : String(r.step_id),
      metric_id: r.metric_id === null || r.metric_id === undefined ? null : String(r.metric_id),
      kind: String(r.kind ?? 'warn') as EvidenceRecord['kind'],
      ref: String(r.ref ?? ''),
      detail: String(r.detail ?? ''),
      created_at: String(r.created_at ?? ''),
    }))
  }
  // -------------------------------------------------------------------------
  // R7（§3.2）事件流：`pipeline_events` 追加写 + per-pipeline 单调 seq
  // -------------------------------------------------------------------------

  /**
   * 取该 pipeline 的下一个 `seq`（`pipeline_seq` 表 `UPDATE ... RETURNING`，原子自增）。
   * 不用时间戳排序：同一毫秒内的多条事件顺序不可靠。
   */
  nextPipelineSeq(pipelineId: string): number {
    try {
      const row = this.db
        .prepare(
          `INSERT INTO pipeline_seq (pipeline_id, last_seq) VALUES (?, 1)
           ON CONFLICT(pipeline_id) DO UPDATE SET last_seq = last_seq + 1
           RETURNING last_seq`,
        )
        .get(sqlStr(pipelineId)) as { last_seq?: number } | undefined
      if (row && Number.isFinite(Number(row.last_seq))) return Number(row.last_seq)
    } catch {
      /* 老 SQLite 无 RETURNING：退回 max(seq)+1 */
    }
    const fallback = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM pipeline_events WHERE pipeline_id = ?')
      .get(sqlStr(pipelineId)) as { s?: number } | undefined
    return Number(fallback?.s ?? 0) + 1
  }

  /** 当前已用的最大 seq（投影/回放用；0 表示没有事件流） */
  maxPipelineSeq(pipelineId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM pipeline_events WHERE pipeline_id = ?')
      .get(sqlStr(pipelineId)) as { s?: number } | undefined
    return Number(row?.s ?? 0)
  }

  /** 单条事件 INSERT（同一个事务里取 seq + 写行；调用方已做脱敏/裁剪） */
  appendPipelineEvent(row: {
    event_id: string
    pipeline_id: string
    event_type: string
    payload_json: string
    created_at: string
    attempt_id?: string | null
    node_id?: string | null
    scope_key?: string | null
    schema_version?: number
    seq?: number
  }): number {
    let seq = 0
    this.runTransaction(() => {
      seq =
        typeof row.seq === 'number' && row.seq > 0 ? row.seq : this.nextPipelineSeq(row.pipeline_id)
      this.db
        .prepare(
          `INSERT OR REPLACE INTO pipeline_events
             (id, pipeline_id, event_type, payload_json, created_at, seq, attempt_id, node_id, scope_key, schema_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sqlStr(row.event_id),
          sqlStr(row.pipeline_id),
          sqlStr(row.event_type),
          sqlStr(row.payload_json, '{}'),
          sqlStr(row.created_at),
          sqlNum(seq, 1),
          sqlOptStr(row.attempt_id ?? null),
          sqlOptStr(row.node_id ?? null),
          sqlOptStr(row.scope_key ?? null),
          sqlNum(row.schema_version, 1),
        )
    })
    return seq
  }

  /** 事件分页读取（按 seq 升序；`from_seq` 为**排他**下界） */
  listPipelineEvents(
    pipelineId: string,
    fromSeq = 0,
    limit = 100,
  ): Array<{
    id: string
    pipeline_id: string
    event_type: string
    payload_json: string
    created_at: string
    seq: number
    attempt_id: string | null
    node_id: string | null
    scope_key: string | null
    schema_version: number
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, pipeline_id, event_type, payload_json, created_at, seq, attempt_id, node_id, scope_key, schema_version
           FROM pipeline_events
          WHERE pipeline_id = ? AND seq > ?
          ORDER BY seq ASC, rowid ASC
          LIMIT ?`,
      )
      .all(sqlStr(pipelineId), sqlNum(fromSeq, 0), sqlNum(limit, 100)) as Array<
      Record<string, unknown>
    >
    return rows.map((r) => ({
      id: String(r.id),
      pipeline_id: String(r.pipeline_id),
      event_type: String(r.event_type),
      payload_json: String(r.payload_json ?? '{}'),
      created_at: String(r.created_at ?? ''),
      seq: Number(r.seq ?? 0),
      attempt_id: r.attempt_id === null || r.attempt_id === undefined ? null : String(r.attempt_id),
      node_id: r.node_id === null || r.node_id === undefined ? null : String(r.node_id),
      scope_key: r.scope_key === null || r.scope_key === undefined ? null : String(r.scope_key),
      schema_version: Number(r.schema_version ?? 1),
    }))
  }

  countPipelineEvents(pipelineId?: string): number {
    const row = (
      pipelineId
        ? this.db
            .prepare('SELECT COUNT(*) AS c FROM pipeline_events WHERE pipeline_id = ?')
            .get(sqlStr(pipelineId))
        : this.db.prepare('SELECT COUNT(*) AS c FROM pipeline_events').get()
    ) as { c?: number } | undefined
    return Number(row?.c ?? 0)
  }

  // -------------------------------------------------------------------------
  // R7（§3.4）tool_calls：查询用投影
  // -------------------------------------------------------------------------

  insertToolCalls(
    rows: Array<{
      tool_call_id: string
      pipeline_id: string
      attempt_id?: string | null
      step_id?: string | null
      node_id?: string | null
      scope_key?: string | null
      seq_in_step: number
      name: string
      args_json: string
      ok: boolean
      exit_code?: number | null
      duration_ms?: number | null
      output_bytes?: number | null
      truncated?: boolean
      spill_path?: string | null
      policy_decision?: string | null
      error_hint?: string | null
      created_at: string
    }>,
  ): void {
    if (rows.length === 0) return
    this.runTransaction(() => {
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO tool_calls
           (tool_call_id, pipeline_id, attempt_id, step_id, node_id, scope_key, seq_in_step, name, args_json,
            ok, exit_code, duration_ms, output_bytes, truncated, spill_path, policy_decision, error_hint, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const row of rows) {
        stmt.run(
          sqlStr(row.tool_call_id),
          sqlStr(row.pipeline_id),
          sqlOptStr(row.attempt_id ?? null),
          sqlOptStr(row.step_id ?? null),
          sqlOptStr(row.node_id ?? null),
          sqlOptStr(row.scope_key ?? null),
          sqlNum(row.seq_in_step, 0),
          sqlStr(row.name),
          sqlStr(row.args_json, '{}'),
          row.ok ? 1 : 0,
          sqlOptNum(row.exit_code ?? null),
          sqlOptNum(row.duration_ms ?? null),
          sqlOptNum(row.output_bytes ?? null),
          row.truncated ? 1 : 0,
          sqlOptStr(row.spill_path ?? null),
          sqlOptStr(row.policy_decision ?? null),
          sqlOptStr(row.error_hint ?? null),
          sqlStr(row.created_at),
        )
      }
    })
  }

  listToolCalls(
    pipelineId: string,
    filter: { node?: string | null; name?: string | null; ok?: boolean | null; limit?: number } = {},
  ): Array<Record<string, unknown>> {
    const where = ['pipeline_id = ?']
    const args: Array<string | number> = [sqlStr(pipelineId)]
    if (filter.node) {
      where.push('(node_id = ? OR step_id = ?)')
      args.push(sqlStr(filter.node), sqlStr(filter.node))
    }
    if (filter.name) {
      where.push('name = ?')
      args.push(sqlStr(filter.name))
    }
    if (filter.ok !== null && filter.ok !== undefined) {
      where.push('ok = ?')
      args.push(filter.ok ? 1 : 0)
    }
    args.push(sqlNum(filter.limit, 500))
    return this.db
      .prepare(
        `SELECT * FROM tool_calls WHERE ${where.join(' AND ')} ORDER BY created_at ASC, rowid ASC LIMIT ?`,
      )
      .all(...args) as Array<Record<string, unknown>>
  }

  // -------------------------------------------------------------------------
  // R7（§3.5）变更账本
  // -------------------------------------------------------------------------

  insertFileChanges(
    rows: Array<{
      change_id: string
      pipeline_id: string
      attempt_id: string
      path: string
      change: string
      before_sha?: string | null
      after_sha?: string | null
      lines_added?: number
      lines_removed?: number
      revision?: number
      by_role_id?: string | null
      source?: string
      created_at: string
    }>,
  ): void {
    if (rows.length === 0) return
    this.runTransaction(() => {
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO file_changes
           (change_id, pipeline_id, attempt_id, path, change, before_sha, after_sha,
            lines_added, lines_removed, revision, by_role_id, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const row of rows) {
        stmt.run(
          sqlStr(row.change_id),
          sqlStr(row.pipeline_id),
          sqlStr(row.attempt_id),
          sqlStr(row.path),
          sqlStr(row.change, 'update'),
          sqlOptStr(row.before_sha ?? null),
          sqlOptStr(row.after_sha ?? null),
          sqlNum(row.lines_added, 0),
          sqlNum(row.lines_removed, 0),
          sqlNum(row.revision, 1),
          sqlOptStr(row.by_role_id ?? null),
          sqlStr(row.source, 'tool'),
          sqlStr(row.created_at),
        )
      }
    })
  }

  listFileChanges(pipelineId: string, attemptId?: string): Array<Record<string, unknown>> {
    return (
      attemptId
        ? this.db
            .prepare(
              'SELECT * FROM file_changes WHERE pipeline_id = ? AND attempt_id = ? ORDER BY created_at ASC, rowid ASC',
            )
            .all(sqlStr(pipelineId), sqlStr(attemptId))
        : this.db
            .prepare(
              'SELECT * FROM file_changes WHERE pipeline_id = ? ORDER BY created_at ASC, rowid ASC',
            )
            .all(sqlStr(pipelineId))
    ) as Array<Record<string, unknown>>
  }

  // -------------------------------------------------------------------------
  // R7（§3.6）启动 reconcile 的 DB 侧动作
  // -------------------------------------------------------------------------

  /** 待 reconcile 的 `running` attempt 快照（改状态之前取，用于写 attempt_interrupted 事件） */
  listRunningAttempts(pipelineId?: string): Array<{ attempt_id: string; pipeline_id: string; node_id: string; scope_key: string }> {
    const rows = (
      pipelineId
        ? this.db
            .prepare(
              "SELECT attempt_id, pipeline_id, node_id, scope_key FROM pipeline_attempts WHERE status = 'running' AND pipeline_id = ?",
            )
            .all(sqlStr(pipelineId))
        : this.db
            .prepare(
              "SELECT attempt_id, pipeline_id, node_id, scope_key FROM pipeline_attempts WHERE status = 'running'",
            )
            .all()
    ) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      attempt_id: String(r.attempt_id),
      pipeline_id: String(r.pipeline_id),
      node_id: String(r.node_id ?? ''),
      scope_key: String(r.scope_key ?? '__run__'),
    }))
  }

  /** `exec_tasks` 里 `running` 但进程已不存在 → `orphaned` */
  reconcileOrphanExecTasks(): Array<{ id: string; session_id: string; pgid: number | null; command: string }> {
    const rows = this.db
      .prepare("SELECT id, session_id, pgid, command FROM exec_tasks WHERE status = 'running'")
      .all() as Array<Record<string, unknown>>
    if (rows.length === 0) return []
    const now = new Date().toISOString()
    const stmt = this.db.prepare(
      "UPDATE exec_tasks SET status = 'orphaned', finished_at = COALESCE(finished_at, ?) WHERE id = ? AND status = 'running'",
    )
    this.runTransaction(() => {
      for (const row of rows) stmt.run(sqlStr(now), sqlStr(String(row.id)))
    })
    return rows.map((r) => ({
      id: String(r.id),
      session_id: String(r.session_id ?? ''),
      pgid: r.pgid === null || r.pgid === undefined ? null : Number(r.pgid),
      command: String(r.command ?? ''),
    }))
  }

  /** 过期审批（`expires_at < now` 且未决策）→ denied（`decided_by = 'timeout'`） */
  expireApprovals(now = new Date().toISOString()): number {
    const res = this.db
      .prepare(
        `UPDATE approvals
            SET decision = 'deny', decided_by = 'timeout', decided_at = ?, scope = NULL
          WHERE decision IS NULL AND expires_at < ?`,
      )
      .run(sqlStr(now), sqlStr(now))
    const changes = (res as { changes?: number | bigint }).changes
    return typeof changes === 'bigint' ? Number(changes) : Number(changes ?? 0)
  }

  // -------------------------------------------------------------------------
  // R7（§3.8）指标聚合（`/metrics` 的数据源；只读）
  // -------------------------------------------------------------------------

  metricAggregates(): {
    steps: Array<{ pipeline_id: string; role_id: string; verdict: string; count: number }>
    tools: Array<{ name: string; ok: number; count: number }>
    tool_durations: Array<{ name: string; duration_sum: number }>
    tokens: Array<{ model: string; prompt_tokens: number; completion_tokens: number }>
    costs: Array<{ pipeline_id: string; cost_usd: number }>
    compactions: Array<{ pipeline_id: string; count: number }>
    approvals_pending: number
  } {
    const steps = this.db
      .prepare(
        `SELECT pipeline_id, role_id, verdict, COUNT(*) AS c
           FROM pipeline_steps GROUP BY pipeline_id, role_id, verdict`,
      )
      .all() as Array<Record<string, unknown>>
    const tools = this.db
      .prepare(
        `SELECT name, ok, COUNT(*) AS c
           FROM tool_calls GROUP BY name, ok`,
      )
      .all() as Array<Record<string, unknown>>
    const toolDurations = this.db
      .prepare(
        `SELECT name, COALESCE(SUM(duration_ms), 0) AS d FROM tool_calls GROUP BY name`,
      )
      .all() as Array<Record<string, unknown>>
    const tokens = this.db
      .prepare(
        `SELECT model, COALESCE(SUM(prompt_tokens), 0) AS p, COALESCE(SUM(completion_tokens), 0) AS o
           FROM pipeline_steps GROUP BY model`,
      )
      .all() as Array<Record<string, unknown>>
    const costs = this.db
      .prepare(
        `SELECT pipeline_id, COALESCE(SUM(cost_usd), 0) AS c FROM pipeline_steps GROUP BY pipeline_id`,
      )
      .all() as Array<Record<string, unknown>>
    const compactions = this.db
      .prepare(
        `SELECT pipeline_id, COUNT(*) AS c FROM pipeline_events
          WHERE event_type IN ('context_compacted', 'agent_turn_compacted')
          GROUP BY pipeline_id`,
      )
      .all() as Array<Record<string, unknown>>
    const pending = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM approvals WHERE decision IS NULL AND expires_at >= ?",
      )
      .get(sqlStr(new Date().toISOString())) as { c?: number } | undefined
    return {
      steps: steps.map((r) => ({
        pipeline_id: String(r.pipeline_id),
        role_id: String(r.role_id ?? ''),
        verdict: String(r.verdict ?? ''),
        count: Number(r.c ?? 0),
      })),
      tools: tools.map((r) => ({
        name: String(r.name ?? ''),
        ok: Number(r.ok ?? 0),
        count: Number(r.c ?? 0),
      })),
      tool_durations: toolDurations.map((r) => ({
        name: String(r.name ?? ''),
        duration_sum: Number(r.d ?? 0),
      })),
      tokens: tokens.map((r) => ({
        model: String(r.model ?? ''),
        prompt_tokens: Number(r.p ?? 0),
        completion_tokens: Number(r.o ?? 0),
      })),
      costs: costs.map((r) => ({ pipeline_id: String(r.pipeline_id), cost_usd: Number(r.c ?? 0) })),
      compactions: compactions.map((r) => ({
        pipeline_id: String(r.pipeline_id),
        count: Number(r.c ?? 0),
      })),
      approvals_pending: Number(pending?.c ?? 0),
    }
  }

  // -------------------------------------------------------------------------
  // R2（§3）：交互式终端会话审计（`terminal_sessions`）
  // -------------------------------------------------------------------------

  insertTerminalSession(row: TerminalSessionDbRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO terminal_sessions
         (id, session_id, container_id, exec_id, client_ip, cols, rows, bytes_in, bytes_out, opened_at, closed_at, close_reason)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        sqlStr(row.id, newLocalId('term')),
        sqlStr(row.session_id, ''),
        sqlStr(row.container_id, ''),
        sqlOptStr(row.exec_id ?? null),
        sqlOptStr(row.client_ip ?? null),
        sqlOptNum(row.cols ?? null),
        sqlOptNum(row.rows ?? null),
        sqlNum(row.bytes_in, 0),
        sqlNum(row.bytes_out, 0),
        sqlStr(row.opened_at, new Date().toISOString()),
        sqlOptStr(row.closed_at ?? null),
        sqlOptStr(row.close_reason ?? null),
      )
  }

  updateTerminalSession(row: TerminalSessionDbRow): void {
    this.db
      .prepare(
        `UPDATE terminal_sessions
            SET container_id = ?, exec_id = ?, client_ip = ?, cols = ?, rows = ?,
                bytes_in = ?, bytes_out = ?, closed_at = ?, close_reason = ?
          WHERE id = ?`,
      )
      .run(
        sqlStr(row.container_id, ''),
        sqlOptStr(row.exec_id ?? null),
        sqlOptStr(row.client_ip ?? null),
        sqlOptNum(row.cols ?? null),
        sqlOptNum(row.rows ?? null),
        sqlNum(row.bytes_in, 0),
        sqlNum(row.bytes_out, 0),
        sqlOptStr(row.closed_at ?? null),
        sqlOptStr(row.close_reason ?? null),
        sqlStr(row.id, ''),
      )
  }

  listOpenTerminalSessions(limit = 100): TerminalSessionDbRow[] {
    return this.db
      .prepare(
        `SELECT * FROM terminal_sessions
          WHERE closed_at IS NULL
          ORDER BY opened_at DESC
          LIMIT ?`,
      )
      .all(Math.max(1, limit)) as unknown as TerminalSessionDbRow[]
  }
  // -------------------------------------------------------------------------
  // R3（§3）：Agent 会话 / transcript / 收件箱（`agent_sessions` / `agent_messages` / `agent_inbox`）
  // -------------------------------------------------------------------------

  insertAgentSession(row: AgentSessionDbRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agent_sessions
         (id, pipeline_id, project_id, stage, role_id, node_id, scope_key, attempt_no, parent_session_id,
          mode, status, execution_mode, runtime_profile, workspace_path, container_id, runner_config_json,
          cli_session_id, cli_runner_kind,
          budget_json, usage_json, turn_count, created_at, updated_at, closed_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        sqlStr(row.id, newLocalId('ags')),
        sqlOptStr(row.pipeline_id ?? null),
        sqlStr(row.project_id, ''),
        sqlNum(row.stage, 1),
        sqlStr(row.role_id, ''),
        sqlOptStr(row.node_id ?? null),
        sqlOptStr(row.scope_key ?? null),
        sqlOptNum(row.attempt_no ?? null),
        sqlOptStr(row.parent_session_id ?? null),
        sqlStr(row.mode, 'attached'),
        sqlStr(row.status, 'created'),
        sqlOptStr(row.execution_mode ?? null),
        sqlOptStr(row.runtime_profile ?? null),
        sqlOptStr(row.workspace_path ?? null),
        sqlOptStr(row.container_id ?? null),
        sqlOptStr(row.runner_config_json ?? null),
        sqlOptStr(row.cli_session_id ?? null),
        sqlOptStr(row.cli_runner_kind ?? null),
        sqlOptStr(row.budget_json ?? null),
        sqlOptStr(row.usage_json ?? null),
        sqlNum(row.turn_count, 0),
        sqlStr(row.created_at, new Date().toISOString()),
        sqlStr(row.updated_at, new Date().toISOString()),
        sqlOptStr(row.closed_at ?? null),
      )
  }

  /** 整行更新（registry 先 load → 合并 → update，避免逐列 COALESCE 的语义黑洞） */
  updateAgentSession(row: AgentSessionDbRow): void {
    this.insertAgentSession(row)
  }

  loadAgentSession(id: string): AgentSessionDbRow | null {
    const row = this.db.prepare(`SELECT * FROM agent_sessions WHERE id = ?`).get(sqlStr(id)) as
      | AgentSessionDbRow
      | undefined
    return row ?? null
  }

  listAgentSessions(
    filter: {
      pipelineId?: string | null
      projectId?: string | null
      status?: string | null
      limit?: number
    } = {},
  ): AgentSessionDbRow[] {
    const where: string[] = []
    const params: string[] = []
    if (filter.pipelineId !== undefined && filter.pipelineId !== null) {
      where.push('pipeline_id = ?')
      params.push(sqlStr(filter.pipelineId))
    }
    if (filter.projectId !== undefined && filter.projectId !== null) {
      where.push('project_id = ?')
      params.push(sqlStr(filter.projectId))
    }
    if (filter.status !== undefined && filter.status !== null) {
      where.push('status = ?')
      params.push(sqlStr(filter.status))
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
    const limit = Math.max(1, filter.limit ?? 500)
    return this.db
      .prepare(`SELECT * FROM agent_sessions ${clause} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as unknown as AgentSessionDbRow[]
  }

  /** 追加一条 transcript 消息：`seq` 由 `MAX(seq)+1` 分配（同一 session 内唯一） */
  appendAgentMessage(row: {
    id?: string
    session_id: string
    role: string
    kind?: string | null
    content: string
    created_at?: string
  }): AgentMessageDbRow {
    const seqRow = this.db
      .prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM agent_messages WHERE session_id = ?`)
      .get(sqlStr(row.session_id)) as { next?: number } | undefined
    const stored: AgentMessageDbRow = {
      id: row.id ?? newLocalId('msg'),
      session_id: row.session_id,
      seq: sqlNum(seqRow?.next, 1),
      role: row.role,
      kind: row.kind ?? null,
      content: row.content ?? '',
      created_at: row.created_at ?? new Date().toISOString(),
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agent_messages (id, session_id, seq, role, kind, content, created_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(
        sqlStr(stored.id),
        sqlStr(stored.session_id),
        sqlNum(stored.seq, 1),
        sqlStr(stored.role, 'user'),
        sqlOptStr(stored.kind),
        sqlStr(stored.content),
        sqlStr(stored.created_at, new Date().toISOString()),
      )
    return stored
  }

  /** transcript 分页：取 `seq < beforeSeq` 的**最近** limit 条，返回升序 */
  listAgentMessages(
    sessionId: string,
    options: { beforeSeq?: number | null; limit?: number } = {},
  ): AgentMessageDbRow[] {
    const limit = Math.max(1, options.limit ?? 100)
    const before = options.beforeSeq ?? null
    const rows =
      before === null
        ? (this.db
            .prepare(`SELECT * FROM agent_messages WHERE session_id = ? ORDER BY seq DESC LIMIT ?`)
            .all(sqlStr(sessionId), limit) as unknown as AgentMessageDbRow[])
        : (this.db
            .prepare(
              `SELECT * FROM agent_messages WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
            )
            .all(sqlStr(sessionId), sqlNum(before, 0), limit) as unknown as AgentMessageDbRow[])
    return rows.slice().reverse()
  }

  countAgentMessages(sessionId: string, beforeSeq?: number | null): number {
    const row =
      beforeSeq === undefined || beforeSeq === null
        ? (this.db
            .prepare(`SELECT COUNT(*) AS c FROM agent_messages WHERE session_id = ?`)
            .get(sqlStr(sessionId)) as { c?: number } | undefined)
        : (this.db
            .prepare(`SELECT COUNT(*) AS c FROM agent_messages WHERE session_id = ? AND seq < ?`)
            .get(sqlStr(sessionId), sqlNum(beforeSeq, 0)) as { c?: number } | undefined)
    return sqlNum(row?.c, 0)
  }

  insertAgentInbox(row: {
    id?: string
    session_id: string
    kind: string
    text: string
    consumed_at?: string | null
    created_at?: string
  }): AgentInboxDbRow {
    const stored: AgentInboxDbRow = {
      id: row.id ?? newLocalId('in'),
      session_id: row.session_id,
      kind: row.kind,
      text: row.text ?? '',
      consumed_at: row.consumed_at ?? null,
      created_at: row.created_at ?? new Date().toISOString(),
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO agent_inbox (id, session_id, kind, text, consumed_at, created_at)
         VALUES (?,?,?,?,?,?)`,
      )
      .run(
        sqlStr(stored.id),
        sqlStr(stored.session_id),
        sqlStr(stored.kind, 'user_message'),
        sqlStr(stored.text),
        sqlOptStr(stored.consumed_at),
        sqlStr(stored.created_at, new Date().toISOString()),
      )
    return stored
  }

  /** 未消费的收件箱条目（升序 = 入队顺序） */
  listOpenInbox(sessionId: string, limit = 200): AgentInboxDbRow[] {
    return this.db
      .prepare(
        `SELECT * FROM agent_inbox
          WHERE session_id = ? AND consumed_at IS NULL
          ORDER BY created_at ASC
          LIMIT ?`,
      )
      .all(sqlStr(sessionId), Math.max(1, limit)) as unknown as AgentInboxDbRow[]
  }

  markInboxConsumed(ids: string[], consumedAt = new Date().toISOString()): number {
    const list = ids.filter((item) => typeof item === 'string' && item.length > 0)
    if (list.length === 0) return 0
    const placeholders = list.map(() => '?').join(',')
    const info = this.db
      .prepare(
        `UPDATE agent_inbox SET consumed_at = ? WHERE consumed_at IS NULL AND id IN (${placeholders})`,
      )
      .run(sqlStr(consumedAt), ...list)
    return Number(info?.changes ?? 0)
  }

  /** 丢弃 `seq > afterSeq` 的消息（restart / 回滚 transcript 用；R3 只提供能力） */
  deleteAgentMessagesAfter(sessionId: string, afterSeq: number): number {
    const info = this.db
      .prepare(`DELETE FROM agent_messages WHERE session_id = ? AND seq > ?`)
      .run(sqlStr(sessionId), sqlNum(afterSeq, 0))
    return Number(info?.changes ?? 0)
  }

  close(): void {
    try {
      this.db.close()
    } catch {
      /* ignore close errors */
    }
  }
}
