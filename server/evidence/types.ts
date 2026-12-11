/**
 * R3 · 证据链共享类型（docs/agent-optimization/round-03-evidence-grounding.md §3.1 / §3.2）
 *
 * 铁律：**Claim（LLM 在 submit_result 里说的数字）永远不能写进 Metric。**
 * 本文件只定义「宿主解析器」的唯一写者契约，任何试图从 LLM 输出构造 MetricRecord 的
 * 代码路径都必须在 review 里被拒。
 */

/** metric 的来源通道（§3.2 两条解析通道） */
export type MetricSource = 'stdout_marker' | 'metrics_file'

/** 指标事实：宿主从真实进程输出 / 产物文件解析出的数字（唯一写者是宿主解析器） */
export interface MetricRecord {
  /** met_<hex> */
  metric_id: string
  pipeline_id: string
  /** R4 引入作用域后填写 */
  idea_id: string | null
  /** R4 之前用 step_id */
  attempt_id: string
  /** 'val_score' | 'perplexity' | ... */
  name: string
  value: number
  higher_is_better: boolean
  /** 'test' | 'val' | 'LongBench' */
  split: string
  seed: number | null
  /** 配置文件内容的 sha256（排序后 JSON） */
  config_hash: string
  /** 产生该指标的 /workspace git HEAD */
  code_git_sha: string
  /** 见 §3.5 */
  protocol_hash: string
  source: MetricSource
  /** task_id 或 artifacts 文件相对路径 */
  source_ref: string
  created_at: string
}

/**
 * 台账条目的宽松读入形态：`state.metric_ledger` 是只增字段，旧记录可能缺
 * `pipeline_id` / `idea_id`。纯计算函数（compareMetrics / buildCoeReport）用这个类型读入。
 */
export type MetricRecordLike = Omit<MetricRecord, 'pipeline_id' | 'idea_id'> &
  Partial<Pick<MetricRecord, 'pipeline_id' | 'idea_id'>>

/** 证据种类（只增不改） */
export type EvidenceKind =
  | 'stdout_marker'
  | 'metrics_file'
  | 'malformed_marker'
  | 'superseded'
  | 'code_sha_mismatch'
  | 'config_missing'
  | 'head_sha_missing'
  | 'citations_unparseable'
  | 'warn'

/**
 * 指向事实的引用：metric_id / 文件 sha / task_id / git sha。
 * `kind` 为 warn 类时 `metric_id` 为空，表示「这条链路没产出指标，原因见 detail」。
 */
export interface EvidenceRecord {
  /** ev_<hex> */
  evidence_id: string
  pipeline_id: string
  step_id: string | null
  metric_id: string | null
  kind: EvidenceKind
  /** task_id / 工作区相对路径 / 日志行号 */
  ref: string
  detail: string
  created_at: string
}

/**
 * protocol_hash 的输入（§3.5）。所有字段都是宿主已知信息，不向 LLM 索取。
 */
export interface ProtocolContext {
  /** 'test' */
  split: string
  /** 42 或 null */
  seed: number | null
  /** 评测入口文件的内容 sha（§3.8 的固定入口；探测不到时为空串） */
  eval_script_sha: string
  /** 数据集标识（从 config 里读，缺省 'unknown'） */
  dataset_id: string
  /** 指标定义：name + higher_is_better */
  metric_name: string
  higher_is_better: boolean
}

/** stdout 标记行 / metrics.json 解析出的原始条目（还没绑定血缘） */
export interface ParsedMetric {
  name: string
  value: number
  split: string
  seed: number | null
  higher_is_better: boolean
}

/** 单次采集的输入（宿主侧；全部来源都是宿主已知信息） */
export interface MetricCollectionInput {
  pipeline_id: string
  /** R4 之前就是 step_id */
  attempt_id: string
  step_id: string | null
  idea_id?: string | null
  /** 工作区绝对路径（与 DiskFileWorkspace.rootDir 同源） */
  root_dir: string
  /** 工作区 HEAD（DiskFileWorkspace.getHeadSha()） */
  head_sha: string | null
  /** 通道 A：本步 exec 任务的完整日志 */
  exec_logs?: Array<{ task_id: string; text: string }>
  /** 通道 B：是否扫描 /workspace/artifacts/**\/metrics.json（默认 true） */
  scan_artifacts?: boolean
  /** 现有台账（同 (name, source_ref, code_git_sha) 只保留最新） */
  ledger?: MetricRecord[]
  /** 注入时钟（测试用） */
  now?: () => string
}

export interface MetricCollectionResult {
  /** 本次新增 / 被替换后的台账条目（已去重） */
  metrics: MetricRecord[]
  evidence: EvidenceRecord[]
}
