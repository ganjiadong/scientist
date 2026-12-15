/**
 * Phase 5 · MCP 宿主钩子的**真实实现**（把 `/mcp` 的四个工具接到平台能力上）
 *
 * MCP 协议层（`server/mcp/server.ts`）只管协议 + 校验 + 鉴权上下文；
 * `pf_get_stage_context` / `pf_share_pull` / `pf_report_blocked` 真正要碰的是流水线状态、
 * 共享目录与事件流 —— 那些都在 `store` 里，所以实现集中在这里，由 `server.ts` 在启动
 * 统一网关时注入（`ensureLlmGateway({ mcp: createHostMcpHooks(store, …) })`）。
 *
 * 两条硬约束：
 * 1. **不泄露宿主绝对路径与密钥**：回给模型的全是相对路径 / 名称 / 数值 / 摘要；
 * 2. **路径穿越防护**：`pf_share_pull` 一律走 `shareTransfer.resolveInsideRoot`（含 `..` 校验），
 *    失败只回可读错误，绝不把异常 stack 抛给 CLI。
 */
import path from 'node:path'

import type { EvidenceRecord, MetricRecord } from '../evidence/types'
import type { PipelineGoal } from '../pipeline/goal'
import type { PipelineRecord } from '../pipelineEngine'
import { normalizeRelativePath, pullFromShare } from '../shareTransfer'
import { RUNTIME_PROFILE_ENV, RUNTIME_PROFILE_PRESETS } from '../agent/runtime/policy'
import {
  requiresHumanApproval,
  type ApprovalChoice,
  type ApprovalRequest,
  type ApprovalResolution,
} from '../policy/approvals'
import type { McpContext, McpHostHooks, McpToolOutcome, RequestApprovalArgs } from './server'

/** 需要的 store 能力（结构化声明，便于单测用假 store；不 import 整个 ScientistStore） */
export interface HostMcpStore {
  db: {
    loadPipelineGoals(): PipelineGoal[]
    loadPipelineMetrics(pipelineId?: string): MetricRecord[]
    loadPipelineEvidence(pipelineId: string, limit?: number): EvidenceRecord[]
  }
  pipelines: {
    get(runId: string): PipelineRecord | null | undefined
  }
  events: {
    append(input: {
      pipeline_id: string
      type: string
      payload: Record<string, unknown>
      attempt_id?: string | null
      node_id?: string | null
      scope_key?: string | null
    }): unknown
  }
  agentSessions?: {
    /** 会话事件流广播（`cli.blocked` → 前端 ActionNeededBanner） */
    notifyBlocked?(sessionId: string, payload: Record<string, unknown>): void
    /** Phase 6：MCP 审批事件广播（`cli.approval.requested|resolved` → 行内审批栏） */
    notifyCliApproval?(sessionId: string, phase: 'requested' | 'resolved', payload: Record<string, unknown>): void
  }
  /** 审批落库 / 等待者 / 会话级放行缓存（`store.approvals` = `ApprovalStore`） */
  approvals?: HostApprovalPort
}

export interface HostMcpHookOptions {
  /** 宿主侧共享目录（`<storage>/share`，容器内 `/share`） */
  shareRoot: string
  /** 证据条数上限（默认 40，避免把模型上下文撑爆） */
  maxEvidence?: number
  /** 上游步骤摘要上限（默认 8 步） */
  maxUpstreamSteps?: number
  /** 单段摘要字符上限（默认 400） */
  maxSummaryChars?: number
  /**
   * 当前部署的人工审批档位（`never` / `granular` / `untrusted` / `on_request`）。
   *
   * 缺省从 `PAPER_FACTORY_RUNTIME_PROFILE` 解析；只有 `untrusted` / `on_request`
   * 才真的挂起 `pf_request_approval`。
   */
  approvalPolicy?: () => string | null
  /** 等待人工决策的超时（毫秒，默认 10 分钟；超时自动 deny） */
  approvalTimeoutMs?: number
  log?: (message: string) => void
}

/**
 * 审批能力（`store.approvals` 注入；此处只声明用到的那部分，
 * 单测可以直接给一个内存实现，不必拉起整个 store）。
 */
export interface HostApprovalPort {
  /** 会话级放行缓存查询（`allow_for_run` / `allow_rule`） */
  lookup(input: { run_id?: string; signature?: string | null; rule?: string | null }): ApprovalChoice | null
  /**
   * 发起审批并**等待**结论（落库 + `onPending` 回调；超时由 `timeout_ms` 驱动，
   * 不实现它的 mock 会退回构造时的默认超时）。
   */
  request(
    input: {
      run_id?: string
      pipeline_id?: string
      /** 会话归属（Standalone 审批唯一可查的依据） */
      agent_session_id?: string | null
      node_id?: string
      step_id?: string | null
      tool_call_id: string
      kind: 'exec' | 'network' | 'write_outside_profile' | 'long_running'
      payload: { cmd?: string; domain?: string; path?: string; estimated_duration_ms?: number }
      justification: string
      signature?: string
      matched_rule?: string | null
      /** 单次超时覆盖（毫秒） */
      timeout_ms?: number
    },
    hooks?: { onPending?: (request: ApprovalRequest) => void },
  ): Promise<ApprovalResolution>
}

const SECTIONS = ['all', 'goal', 'upstream', 'coe', 'constraints', 'evidence'] as const
export type StageContextSection = (typeof SECTIONS)[number]

export function isStageContextSection(value: unknown): value is StageContextSection {
  return typeof value === 'string' && (SECTIONS as readonly string[]).includes(value)
}

function clip(text: unknown, limit = 400): string {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!value) return ''
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

function latestGoalFor(store: HostMcpStore, runId: string | null): PipelineGoal | null {
  if (!runId) return null
  try {
    const goals = store.db.loadPipelineGoals().filter((goal) => goal.pipeline_id === runId)
    if (goals.length === 0) return null
    return goals[goals.length - 1] ?? null
  } catch {
    return null
  }
}

function runOf(store: HostMcpStore, runId: string | null): PipelineRecord | null {
  if (!runId) return null
  try {
    return store.pipelines.get(runId) ?? null
  } catch {
    return null
  }
}

/** 上游步骤摘要（只给角色 / 阶段 / 判决 / 一行产出，不含宿主路径） */
function renderUpstream(record: PipelineRecord | null, stage: number | null, maxSteps: number, limit: number): string[] {
  const steps = record?.steps ?? []
  const upstream = (stage ? steps.filter((step) => Number(step.stage) < stage) : steps).slice(-maxSteps)
  if (upstream.length === 0) return ['（尚无已完成的上游步骤）']
  return upstream.map((step) => {
    const verdict = step.verdict ? ` · 判决=${step.verdict}` : ''
    return `- S${step.stage} ${step.role_id}${verdict} · ${clip(step.output_summary, limit) || '（无摘要）'}`
  })
}

function renderEvidence(
  store: HostMcpStore,
  runId: string | null,
  maxEvidence: number,
  limit: number,
): { text: string[]; metrics: Array<{ name: string; value: number; split: string | null }>; evidenceCount: number } {
  if (!runId) return { text: ['（尚无证据台账）'], metrics: [], evidenceCount: 0 }
  let metrics: MetricRecord[] = []
  let evidence: EvidenceRecord[] = []
  try {
    metrics = store.db.loadPipelineMetrics(runId)
    evidence = store.db.loadPipelineEvidence(runId, maxEvidence)
  } catch {
    return { text: ['（证据台账读取失败）'], metrics: [], evidenceCount: 0 }
  }
  const lines: string[] = []
  if (metrics.length === 0) lines.push('（尚无宿主采集的指标）')
  for (const metric of metrics.slice(-maxEvidence)) {
    lines.push(`- ${metric.name} = ${metric.value}${metric.split ? `（${metric.split}）` : ''}`)
  }
  if (evidence.length > 0) {
    const kinds = new Map<string, number>()
    for (const item of evidence) kinds.set(item.kind, (kinds.get(item.kind) ?? 0) + 1)
    lines.push(
      `证据台账：${evidence.length} 条（${[...kinds.entries()].map(([kind, count]) => `${kind}×${count}`).join(' / ')}）`,
    )
    for (const item of evidence.slice(-Math.min(maxEvidence, 10))) {
      lines.push(`  · [${item.kind}] ${clip(item.detail ?? item.ref, limit)}`)
    }
  }
  return {
    text: lines,
    metrics: metrics.map((metric) => ({ name: metric.name, value: metric.value, split: metric.split ?? null })),
    evidenceCount: evidence.length,
  }
}

/**
 * `pf_get_stage_context`：按 section 返回精简上下文。
 *
 * 导出为独立函数（而不是只藏在 `createHostMcpHooks` 里）方便单测直接断言文本/结构。
 */
export function getStageContext(
  store: HostMcpStore,
  context: McpContext,
  args: { section: string },
  options: HostMcpHookOptions,
): McpToolOutcome {
  const limit = options.maxSummaryChars ?? 400
  const section = (isStageContextSection(args.section) ? args.section : 'all') as StageContextSection
  const goal = latestGoalFor(store, context.runId)
  const record = runOf(store, context.runId)
  const wantsAll = section === 'all'
  const lines: string[] = []
  const structured: Record<string, unknown> = {
    run_id: context.runId,
    role_id: context.roleId,
    stage: context.stage ?? null,
    section,
  }

  if (wantsAll || section === 'goal' || section === 'constraints') {
    lines.push('## 目标（goal）')
    if (goal) {
      lines.push(`- 目标：${clip(goal.objective, Math.max(limit, 600))}`)
      lines.push(`- 状态：${goal.status}`)
      const acceptance = goal.acceptance && goal.acceptance.length > 0 ? goal.acceptance : []
      if (acceptance.length > 0) {
        lines.push('- 验收条件：')
        for (const item of acceptance) lines.push(`  · ${clip(item, limit)}`)
      }
      if (goal.token_budget) {
        lines.push(`- token 预算：${goal.tokens_used ?? 0}/${goal.token_budget}`)
      }
      structured.goal = {
        objective: clip(goal.objective, 600),
        status: goal.status,
        acceptance,
      }
    } else {
      lines.push('（本次 run 没有登记 goal —— 按任务包里的指令执行）')
    }
    lines.push('')
  }

  if (wantsAll || section === 'upstream') {
    const upstream = renderUpstream(record, context.stage ?? null, options.maxUpstreamSteps ?? 8, limit)
    lines.push('## 上游阶段产出摘要')
    lines.push(...upstream)
    lines.push('')
    structured.upstream_steps = (record?.steps ?? []).map((step) => ({
      stage: step.stage,
      role_id: step.role_id,
      verdict: step.verdict ?? null,
      summary: clip(step.output_summary, limit),
    }))
  }

  if (wantsAll || section === 'coe' || section === 'evidence') {
    const evidence = renderEvidence(store, context.runId, options.maxEvidence ?? 40, limit)
    lines.push('## 证据与指标（CoE）')
    lines.push(...evidence.text)
    lines.push('')
    structured.metrics = evidence.metrics
    structured.evidence_count = evidence.evidenceCount
  }

  if (wantsAll) {
    lines.push('## 交付提醒')
    lines.push('- 结构化结果请用 `pf_submit_result` 提交（校验不通过会回字段级错误，改完重试即可）。')
    lines.push('- 卡住时用 `pf_report_blocked` 登记，不要编造结果。')
  }

  return {
    ok: true,
    text: lines.join('\n').trim(),
    structured,
  }
}

/**
 * `pf_share_pull`：把只读共享目录里的资产受控拷进工作区。
 *
 * 目标路径 = `<target_subdir>/<asset basename>`（缺省 `shared/`），并做 `..` 穿越防护；
 * 成功后写一条流水线事件（`mcp.share_pull`）便于时间线追溯。
 */
export function sharePull(
  store: HostMcpStore,
  context: McpContext,
  args: { assetPath: string; targetSubdir: string | null },
  options: HostMcpHookOptions,
): McpToolOutcome {
  const workspaceRoot = String(context.workspacePath ?? '').trim()
  if (!workspaceRoot) {
    return { ok: false, text: 'pf_share_pull 不可用：当前令牌没有绑定工作区。' }
  }
  let remotePath: string
  let localDir: string
  try {
    remotePath = normalizeRelativePath(args.assetPath, 'asset_path')
    localDir = args.targetSubdir ? normalizeRelativePath(args.targetSubdir, 'target_subdir') : 'shared'
  } catch (err) {
    return { ok: false, text: `pf_share_pull 参数非法：${(err as Error)?.message ?? String(err)}` }
  }
  const localPath = path.posix.join(localDir.replace(/\/+$/, '') || 'shared', path.posix.basename(remotePath))
  let result: ReturnType<typeof pullFromShare>
  try {
    result = pullFromShare({ sharedRoot: options.shareRoot, workspaceRoot }, remotePath, localPath)
  } catch (err) {
    return {
      ok: false,
      text: `pf_share_pull 失败：${(err as Error)?.message ?? String(err)}`,
      structured: { asset_path: remotePath, local_path: localPath },
    }
  }
  if (context.runId) {
    try {
      store.events.append({
        pipeline_id: context.runId,
        type: 'mcp.share_pull',
        payload: {
          asset_path: result.remote_path,
          local_path: result.local_path,
          files: result.files,
          bytes: result.bytes,
          role_id: context.roleId ?? null,
          stage: context.stage ?? null,
        },
      })
    } catch (err) {
      options.log?.(`[mcp] share_pull 事件写入失败（已忽略）：${(err as Error)?.message ?? String(err)}`)
    }
  }
  return {
    ok: true,
    text:
      `已从共享目录拉取 \`${result.remote_path}\` → \`${result.local_path}\`` +
      `（${result.files} 个文件 / ${result.bytes} 字节）。可直接在当前工作区使用。`,
    structured: {
      asset_path: result.remote_path,
      local_path: result.local_path,
      files: result.files,
      bytes: result.bytes,
    },
  }
}

/**
 * `pf_report_blocked`：登记阻塞 → 流水线事件 + 会话事件（前端 ActionNeededBanner 立即弹出）。
 */
export function reportBlocked(
  store: HostMcpStore,
  context: McpContext,
  args: { reason: string; category: string | null; suggestedAction: string | null },
  options: HostMcpHookOptions,
): McpToolOutcome {
  const payload: Record<string, unknown> = {
    reason: clip(args.reason, 800),
    category: args.category ?? 'unknown',
    suggested_action: args.suggestedAction ?? null,
    role_id: context.roleId ?? null,
    stage: context.stage ?? null,
    session_id: context.sessionId ?? null,
    step_id: context.stepId ?? null,
  }
  let recorded = false
  if (context.runId) {
    try {
      store.events.append({ pipeline_id: context.runId, type: 'cli_blocked', payload })
      recorded = true
    } catch (err) {
      options.log?.(`[mcp] cli_blocked 事件写入失败（已忽略）：${(err as Error)?.message ?? String(err)}`)
    }
  }
  if (context.sessionId) {
    try {
      store.agentSessions?.notifyBlocked?.(context.sessionId, payload)
    } catch (err) {
      options.log?.(`[mcp] 会话阻塞广播失败（已忽略）：${(err as Error)?.message ?? String(err)}`)
    }
  }
  return {
    ok: true,
    text:
      '已登记阻塞：平台会在界面上提示人工介入（补齐信息 / 修环境后可从同一步继续）。' +
      `\n- 原因：${payload.reason}` +
      (args.suggestedAction ? `\n- 建议：${args.suggestedAction}` : ''),
    structured: { ...payload, recorded },
  }
}

// ---------------------------------------------------------------------------
// Phase 6 · `pf_request_approval`（MCP 交互式审批双向闭环）
// ---------------------------------------------------------------------------

/** 默认等待人工决策的时间（默认 10 分钟）：超时自动 `deny`，避免连接被永久挂住 */
export const MCP_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000

/**
 * 当前部署的人工审批档位。
 *
 * 只在 `untrusted` / `on_request` 下挂起；`yolo`（默认）/ `granular` 一律秒回，避免默认路径上
 * 多出「等用户点同意」这一步（与策略层 `requiresHumanApproval()` 保持一致）。
 *
 * **注意 `strict` 不是人工档**：`PAPER_FACTORY_RUNTIME_PROFILE=strict` 映射到 `granular`
 * （命中规则自动拦截并回灌，不挂起）。要交互式挂起必须设 `on_request`，或 `readonly` / `untrusted`。
 */
function approvalPolicyOf(options: HostMcpHookOptions): string {
  if (options.approvalPolicy) {
    try {
      return options.approvalPolicy() ?? 'never'
    } catch {
      return 'never'
    }
  }
  const preset = String(process.env[RUNTIME_PROFILE_ENV] ?? '')
    .trim()
    .toLowerCase()
  return RUNTIME_PROFILE_PRESETS[preset]?.approval_policy ?? 'never'
}

/** 审批签名：`allow_session`（= `allow_for_run`）按它复用，粒度是「同会话同类操作」 */
export function approvalSignatureOf(args: RequestApprovalArgs): string {
  const subject = (args.command ?? args.path ?? args.summary).replace(/\s+/g, ' ').trim()
  return `${args.kind}:${subject}`.slice(0, 400)
}

function decisionOfScope(scope: ApprovalChoice): 'allow_once' | 'allow_session' | 'deny' {
  if (scope === 'deny') return 'deny'
  return scope === 'allow_for_run' || scope === 'allow_rule' ? 'allow_session' : 'allow_once'
}

/**
 * `pf_request_approval`：在人工审批档位下**挂起**这次工具调用，等前端行内审批栏的结论。
 *
 * 流程（与 `ApprovalStore` + `POST /agent-sessions/:id/approvals/:id/decision` 对接）：
 * 1. `yolo` / `granular` 档 → 秒回放行（`bypass: 'policy'`）；
 * 2. 会话内已有同类放行（`allow_for_run` / `allow_rule`）→ 秒回放行（`bypass: 'session_cache'`）；
 * 3. 否则 `ApprovalStore.request()`：落 `approvals` 表 pending 行 + 发 `cli.approval.requested`
 *    → 用户点 `[Y]/[A]/[N]` 时 `ApprovalStore.approve()` 唤醒等待者
 *    → 这里发 `cli.approval.resolved` 并把 `{approved, decision, feedback?}` 回给 CLI；
 * 4. 超时（默认 10 分钟）→ 自动 `deny`，绝不让 CLI 永久挂在一次请求上。
 */
export async function requestApproval(
  store: HostMcpStore,
  context: McpContext,
  args: RequestApprovalArgs,
  options: HostMcpHookOptions,
): Promise<McpToolOutcome> {
  const summary = clip(args.summary, 500) || '（未提供摘要）'
  const detail = clip(args.detail ?? args.command ?? args.path ?? '', 2000) || null
  const signature = approvalSignatureOf(args)
  // 统一作用域键：流水线步骤用 runId；独立会话（无 runId）用 `session:<sessionId>`，
  // 这样 `allow_for_run` / pending 归属 / 事件都能落到同一个作用域上。
  const scopeId = context.runId ?? (context.sessionId ? `session:${context.sessionId}` : undefined)
  const policy = approvalPolicyOf(options)

  // 1) 非人工档位：不挂起
  if (!requiresHumanApproval(policy)) {
    return {
      ok: true,
      text: `已直接放行（当前档位 approval_policy=${policy} 不做人工审批）：${summary}`,
      structured: { approved: true, decision: 'allow_session', bypass: 'policy', policy, signature },
    }
  }

  const port = store.approvals
  if (!port) {
    return {
      ok: false,
      text: 'pf_request_approval 在当前部署里不可用（宿主未接线审批存储）。',
      structured: { approved: false, decision: 'deny', signature },
    }
  }

  // 2) 本会话 / 本 run 同类操作已放行（scopeId 与下面 request 的 pipeline_id 必须一致）
  try {
    const cached = port.lookup({ ...(scopeId ? { run_id: scopeId } : {}), signature })
    if (cached === 'allow_for_run' || cached === 'allow_rule') {
      return {
        ok: true,
        text: `本会话已放行同类操作（${cached}），无需再次审批：${summary}`,
        structured: { approved: true, decision: 'allow_session', bypass: 'session_cache', signature },
      }
    }
  } catch (err) {
    options.log?.(`[mcp] 审批缓存查询失败（按未放行处理）：${(err as Error)?.message ?? String(err)}`)
  }

  const emit = (phase: 'requested' | 'resolved', payload: Record<string, unknown>): void => {
    if (context.sessionId) {
      try {
        store.agentSessions?.notifyCliApproval?.(context.sessionId, phase, payload)
      } catch (err) {
        options.log?.(`[mcp] cli.approval.${phase} 广播失败（已忽略）：${(err as Error)?.message ?? String(err)}`)
      }
    }
    if (context.runId) {
      try {
        store.events.append({
          pipeline_id: context.runId,
          type: phase === 'requested' ? 'cli_approval_requested' : 'cli_approval_resolved',
          payload,
        })
      } catch {
        /* 事件写入失败不影响审批结论 */
      }
    }
  }

  const envTimeoutMs = Number(process.env.PAPER_FACTORY_MCP_APPROVAL_TIMEOUT_MS ?? '')
  const timeoutMs = Math.max(
    1_000,
    options.approvalTimeoutMs ??
      (Number.isFinite(envTimeoutMs) && envTimeoutMs > 0 ? envTimeoutMs : MCP_APPROVAL_TIMEOUT_MS),
  )
  let approvalId = ''
  let pending: Promise<ApprovalResolution>
  try {
    pending = port.request(
      {
        // 统一作用域键：流水线用 runId，独立会话用 `session:<id>`。
        // 与上面 `lookup()` 用同一个 scopeId，`[A] 本会话放行` 才能真正命中缓存。
        ...(scopeId ? { pipeline_id: scopeId } : {}),
        // Standalone 审批的归属依据（`GET /agent-sessions/:id/approvals` 按它过滤）
        agent_session_id: context.sessionId ?? null,
        node_id: context.stepId ?? '',
        step_id: context.stepId ?? null,
        tool_call_id: `mcp_${Date.now().toString(36)}`,
        kind: args.kind === 'file' ? 'write_outside_profile' : 'exec',
        payload: {
          ...(args.command ? { cmd: args.command } : {}),
          ...(args.path ? { path: args.path } : {}),
        },
        justification: summary,
        signature,
        // 单次超时覆盖：`expires_at` 与内部定时器都用它（单一真相源）
        timeout_ms: timeoutMs,
      },
      {
        onPending: (request) => {
          approvalId = request.approval_id
          emit('requested', {
            approval_id: request.approval_id,
            kind: args.kind,
            summary,
            ...(detail ? { detail } : {}),
            signature,
            expires_at: request.expires_at,
          })
        },
      },
    )
  } catch (err) {
    return {
      ok: false,
      text: `pf_request_approval 发起失败：${(err as Error)?.message ?? String(err)}`,
      structured: { approved: false, decision: 'deny', signature },
    }
  }

  // 单一超时真相源：超时完全交给 `ApprovalStore`（`timeout_ms` 已随 request 传进去）。
  // 这里**不再**自己 `Promise.race` —— 双计时器会造成「外部先 deny、内部仍 pending」的僵尸审批，
  // 并且会让超时后的迟到点击仍然拿到 200。
  let resolution: ApprovalResolution
  try {
    resolution = await pending
  } catch (err) {
    return {
      ok: false,
      text: `pf_request_approval 等待失败：${(err as Error)?.message ?? String(err)}`,
      structured: { approved: false, decision: 'deny', approval_id: approvalId, signature },
    }
  }

  const decision = decisionOfScope(resolution.scope)
  // 人工反馈：前端 `[N] 拒绝并反馈` 的 note 原样回传给 CLI（超时仍用固定文案）
  const humanNote = String(resolution.note ?? '').trim()
  const feedback =
    resolution.decided_by === 'timeout'
      ? `等待人工审批超时（${Math.round(timeoutMs / 1000)}s），已自动拒绝`
      : humanNote || undefined
  emit('resolved', {
    approval_id: approvalId,
    kind: args.kind,
    summary,
    decision,
    ...(feedback ? { feedback } : {}),
    ...(resolution.decided_by === 'timeout' ? { decided_by: 'timeout' } : {}),
  })
  if (decision === 'deny') {
    return {
      ok: true,
      text:
        `人工已拒绝：${summary}${feedback ? `（${feedback}）` : ''}\n` +
        '请改用别的方案，不要重复提交同一操作；需要人工补数据 / 修环境时用 pf_report_blocked 登记。',
      structured: {
        approved: false,
        decision,
        approval_id: approvalId,
        signature,
        ...(feedback ? { feedback } : {}),
      },
    }
  }
  return {
    ok: true,
    text:
      `人工已放行（${decision}）：${summary}` +
      `${feedback ? `\n- 备注：${feedback}` : ''}\n可以继续执行这一步。`,
    structured: {
      approved: true,
      decision,
      approval_id: approvalId,
      signature,
      ...(feedback ? { feedback } : {}),
    },
  }
}

/**
 * 构造 `LlmGatewayOptions['mcp']`：五个工具 + 提交回执日志。
 *
 * `pf_submit_result` 的落盘/内存确认由协议层完成，这里只记一行日志（网关侧还有
 * `submittedResult` 的租约闭环，见 `gateway.ts` 的 `/mcp` 分支）；
 * `pf_request_approval` 复用 `ApprovalStore`（落库 + 等待者 + 会话级放行缓存），
 * 决策由既有 `POST /api/v1/agent-sessions/:id/approvals/:approvalId/decision` 唤醒。
 */
export function createHostMcpHooks(store: HostMcpStore, options: HostMcpHookOptions): Partial<McpHostHooks> {
  return {
    stageContext: (context, args) => getStageContext(store, context, args, options),
    sharePull: (context, args) => sharePull(store, context, args, options),
    reportBlocked: (context, args) => reportBlocked(store, context, args, options),
    requestApproval: (context, args) => requestApproval(store, context, args, options),
    onResultSubmitted: (context, _payload, meta) => {
      options.log?.(
        `[mcp] 结构化结果已提交（run=${context.runId ?? '-'} step=${context.stepId ?? '-'} stored=${meta.stored}）`,
      )
    },
    log: (message) => options.log?.(message),
  }
}
