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
import type { McpContext, McpHostHooks, McpToolOutcome } from './server'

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
  }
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
  log?: (message: string) => void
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

/**
 * 构造 `LlmGatewayOptions['mcp']`：三个工具 + 提交回执日志。
 *
 * `pf_submit_result` 的落盘/内存确认由协议层完成，这里只记一行日志（网关侧还有
 * `submittedResult` 的租约闭环，见 `gateway.ts` 的 `/mcp` 分支）。
 */
export function createHostMcpHooks(store: HostMcpStore, options: HostMcpHookOptions): Partial<McpHostHooks> {
  return {
    stageContext: (context, args) => getStageContext(store, context, args, options),
    sharePull: (context, args) => sharePull(store, context, args, options),
    reportBlocked: (context, args) => reportBlocked(store, context, args, options),
    onResultSubmitted: (context, _payload, meta) => {
      options.log?.(
        `[mcp] 结构化结果已提交（run=${context.runId ?? '-'} step=${context.stepId ?? '-'} stored=${meta.stored}）`,
      )
    },
    log: (message) => options.log?.(message),
  }
}
