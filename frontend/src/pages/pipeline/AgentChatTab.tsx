/**
 * 「Agent 对话与成果精修 (旧)」页签。
 *
 * 从 `PipelinePage.tsx` 抽出（含 verdict 配色与工具参数预览两个小工具）：
 * 只对已产出的 step 追问，不是实时会话；实时会话在右侧「Agent 控制台」。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Bot, Check, Loader2, Send, Sparkles, Terminal as TerminalIcon, User } from 'lucide-react'

import { listAgentSessions } from '../../api/agentSessions'
import type {
  AgentRunnerConfigStateView,
  AgentSessionView,
  PipelineDetailResponse,
  PipelineStepArtifact,
} from '../../api/types'
import CliAgentViewport from '../../components/CliViewport/CliAgentViewport'
import CliStreamTimeline from '../../components/CliViewport/CliStreamTimeline'
import type { CliBlock, CliUsageState } from '../../components/CliViewport/ucipReducer'
import { cx, formatTime } from '../../lib/format'
import ContextCostCard from './ContextCostCard'
import StepEvidencePanel from './EvidencePanel'
import RunnerBadge, { mergeRunnerState, resolveRunnerForRole } from './runnerLabel'

export function verdictTone(verdict: string): string {
  if (
    verdict === 'Good' ||
    verdict === 'Accept' ||
    verdict === 'Passed' ||
    verdict === 'Verified' ||
    verdict === 'StrictlyBetter'
  ) {
    return 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
  }
  if (verdict === 'Engineer' || verdict === 'Refine' || verdict === 'Rebuttal' || verdict === 'NotBetter') {
    return 'border-amber-500/40 bg-amber-500/15 text-amber-300'
  }
  if (verdict === 'Bad' || verdict === 'Rejected' || verdict === 'Failed' || verdict === 'Reject') {
    return 'border-rose-500/40 bg-rose-500/15 text-rose-300'
  }
  return 'border-line bg-surface text-ink-700'
}

/** R2 B 波：工具调用参数预览（单行截断，避免撑爆步骤详情） */
export function previewToolArgs(args: Record<string, unknown> | undefined, maxChars = 300): string {
  if (!args) return '{}'
  try {
    const text = JSON.stringify(args)
    return text.length > maxChars ? `${text.slice(0, maxChars)}...` : text
  } catch {
    return '{...}'
  }
}

/**
 * Phase 3：把已产出的 step 折成 CLI 块（没有关联 AgentSession 时用 `CliStreamTimeline` 渲染，
 * 与 Agent 控制台保持同一套块级视觉）。
 */
export function stepBlocksOf(step: PipelineStepArtifact | null): CliBlock[] {
  if (!step) return []
  const blocks: CliBlock[] = []
  ;(step.conversation ?? []).forEach((message, index) => {
    if (String(message.role) === 'system') return
    blocks.push({
      kind: 'history',
      id: `step_hist_${index}`,
      role: message.role === 'user' ? 'user' : 'assistant',
      text: String(message.content ?? ''),
      messageKind: null,
      seq: index,
      at: String(message.created_at ?? step.updated_at),
    })
  })
  ;(step.tool_calls ?? []).forEach((call, index) => {
    const args = (call.arguments ?? {}) as Record<string, unknown>
    const command = String(args.command ?? args.path ?? call.name ?? 'tool')
    blocks.push({
      kind: 'exec',
      id: `step_exec_${index}`,
      callId: String(call.call_id ?? `step_${index}`),
      command,
      stdout: '',
      stderr: '',
      exitCode: typeof call.exit_code === 'number' ? call.exit_code : null,
      ok: call.ok ?? null,
      durationMs: typeof call.duration_ms === 'number' ? call.duration_ms : null,
    })
  })
  return blocks
}

/** Phase 3：step 的 token 用量 → CLI 状态条形状 */
export function stepUsageOf(step: PipelineStepArtifact | null): CliUsageState {
  const usage = step?.usage ?? null
  return {
    inputTokens: Number(usage?.input_tokens ?? 0),
    outputTokens: Number(usage?.output_tokens ?? 0),
    cachedInputTokens: Number(usage?.cached_input_tokens ?? 0),
    contextWindow: null,
    source: null,
  }
}
/** 追问快捷提示词 */
const QUICK_PROMPTS = [
  '解释关键假设与理论依据',
  '检查当前实验边界条件与潜在偏差',
  '补充消融验证依据与量化结论',
]

export default function AgentChatTab({
  detail,
  selectedStepId,
  onSelectStep,
  onSendChat,
  onOpenConsole,
  chatBusy,
  runnerState,
  onInspectCli,
}: {
  detail: PipelineDetailResponse
  selectedStepId: string | null
  onSelectStep: (stepId: string) => void
  onSendChat: (stepId: string, message: string, reviseOutput: boolean) => Promise<void>
  /**
   * 放行改由「Agent 控制台（节点审批台）」的 `通过并继续` 负责（会话级 `POST /:id/approve`），
   * 旧页签这里只做入口跳转，避免两个入口的语义打架。
   */
  onOpenConsole: () => void
  chatBusy: boolean
  /** 配置中心的全局 Runner 绑定（与流水线覆盖合并后展示节点级 Runner 徽标） */
  runnerState: AgentRunnerConfigStateView | null
  /** 打开「CLI 任务包与复现命令」弹窗（仅外部 CLI 步骤提供入口） */
  onInspectCli?: (stepId: string) => void
}) {
  const [draftMsg, setDraftMsg] = useState('')
  const [reviseOutput, setReviseOutput] = useState(true)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  // Phase 3：本流水线的 Agent 会话（用于把「已关联会话」的步骤直接嵌进 `<CliAgentViewport />`）
  const [stepSessions, setStepSessions] = useState<AgentSessionView[]>([])

  const activeStep: PipelineStepArtifact | null = useMemo(() => {
    if (detail.steps.length === 0) return null
    if (selectedStepId) {
      const found = detail.steps.find((s) => s.step_id === selectedStepId)
      if (found) return found
    }
    if (detail.awaiting_step_id) {
      const awaiting = detail.steps.find((s) => s.step_id === detail.awaiting_step_id)
      if (awaiting) return awaiting
    }
    return detail.steps[detail.steps.length - 1]
  }, [detail.steps, detail.awaiting_step_id, selectedStepId])
  // Phase 3：拉一次本流水线的 Agent 会话表（步骤 ↔ 会话按 role/scope/attempt 对齐）
  useEffect(() => {
    let disposed = false
    void (async () => {
      try {
        const list = await listAgentSessions({ pipelineId: detail.id, limit: 200 })
        if (!disposed) setStepSessions(list.items)
      } catch {
        if (!disposed) setStepSessions([])
      }
    })()
    return () => {
      disposed = true
    }
  }, [detail.id, detail.steps.length, detail.status])

  /** 当前 step 对应的 Agent 会话（同 role + scope 的最新一条） */
  const stepSession: AgentSessionView | null = useMemo(() => {
    if (!activeStep) return null
    const matched = stepSessions.filter(
      (item) =>
        item.role_id === activeStep.role_id &&
        (item.scope_key ?? '') === (activeStep.scope_key ?? '') &&
        (activeStep.attempt_no === undefined || item.attempt_no === null
          ? true
          : item.attempt_no === activeStep.attempt_no),
    )
    if (matched.length === 0) return null
    return matched.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1))[0] ?? null
  }, [activeStep, stepSessions])


  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [activeStep?.step_id, activeStep?.conversation.length])

  /** 角色 → 能力分组（节点 Runner 解析要用） */
  const roleGroupById = useMemo(() => {
    const map = new Map<string, string>()
    ;(detail.agent_models ?? []).forEach((item) => map.set(item.role_id, item.group))
    return map
  }, [detail.agent_models])

  /** 配置中心 + 本流水线覆盖合并后的 Runner 状态 */
  const mergedRunnerState = useMemo(
    () => mergeRunnerState(runnerState, detail.runner_overrides ?? null),
    [runnerState, detail.runner_overrides],
  )

  /** 某角色本步实际生效的 Runner（优先 `runner_selected` 事件） */
  const runnerOf = (roleId: string, model?: string | null) =>
    resolveRunnerForRole({
      roleId,
      group: roleGroupById.get(roleId) ?? 'ideation',
      state: mergedRunnerState,
      events: detail.events,
      fallbackModel: model ?? null,
    })

  const submitChat = async () => {
    if (!activeStep || !draftMsg.trim() || chatBusy) return
    const msg = draftMsg.trim()
    setDraftMsg('')
    await onSendChat(activeStep.step_id, msg, reviseOutput)
  }

  if (detail.steps.length === 0) {
    return (
      <div className="card flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <Bot className="h-7 w-7 text-sky-400/70" />
        <div className="text-xs font-medium text-ink-900">流水线尚未产出台账步骤</div>
        <div className="max-w-md text-[11px] text-ink-500">
          点击顶部「启动」推进 26 个子 Agent 流程。
          {detail.execution_mode === 'manual'
            ? '当前为手动审阅模式：每个 Agent 完成自身子任务后会自动停靠在此，等待您追问、精修并手动放行下一 Agent。'
            : '当前为全自动模式：Agent 之间将自动衔接推进直至 Stage 6 CoE 终审。'}
        </div>
      </div>
    )
  }

  const isAwaitingThis =
    detail.status === 'awaiting_review' && activeStep?.step_id === detail.awaiting_step_id
  const summaryText =
    typeof activeStep?.output_summary?.text === 'string'
      ? activeStep.output_summary.text
      : JSON.stringify(activeStep?.output_summary ?? {})

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* R6：新控制台上线，本页签保留一个版本周期（round-06 §风险与回滚） */}
      <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[10px] leading-snug text-amber-200">
        旧对话页签：只对「已产出的 step」追问，不是实时会话。请改用右侧「Agent 控制台」
        （流式对话 / 工具调用 / 生命周期按钮 / 容器内交互终端，支持运行中插话）。
      </div>
      {/* Phase 3：实时 CLI 视图 —— 已关联 AgentSession 的直接嵌 `<CliAgentViewport />`，
          只有 step 产物的复用 `CliStreamTimeline` 的块级视觉（Plan / Exec / Diff / Usage 一套代码） */}
      {activeStep ? (
        <div className="flex min-h-0 flex-col" style={{ minHeight: '18rem', maxHeight: '52vh' }}>
          {stepSession ? (
            <CliAgentViewport
              sessionId={stepSession.session_id}
              session={stepSession}
              compact
              onSessionUpdated={(next) =>
                setStepSessions((current) =>
                  current.map((item) => (item.session_id === next.session_id ? next : item)),
                )
              }
              extraHeader={
                onInspectCli && activeStep.runner_meta ? (
                  <button
                    type="button"
                    className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
                    onClick={() => onInspectCli(activeStep.step_id)}
                  >
                    <TerminalIcon className="h-3 w-3" />
                    查看 CLI 任务包
                  </button>
                ) : null
              }
            />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-line bg-panel">
              <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2 py-1 font-mono text-[10px] text-ink-500">
                <Sparkles className="h-3 w-3" />
                结构化 CLI 块（本步骤无关联 Agent 会话，展示落库产物）
                {activeStep.cli_session_id ? (
                  <span className="chip border-line bg-surface !px-1 !py-0 text-[10px]">
                    {String(activeStep.cli_session_id).slice(0, 10)}
                  </span>
                ) : null}
                <span className="ml-auto">
                  in {stepUsageOf(activeStep).inputTokens} · out {stepUsageOf(activeStep).outputTokens}
                </span>
              </div>
              <CliStreamTimeline blocks={stepBlocksOf(activeStep)} plan={[]} running={false} />
            </div>
          )}
        </div>
      ) : null}

      {/* 步骤选择器 */}
      <div className="card flex items-center gap-1.5 overflow-x-auto px-2 py-1.5">
        <span className="shrink-0 text-[10px] font-medium uppercase tracking-wide text-ink-500">
          执行步骤 ({detail.steps.length})
        </span>
        {detail.steps.map((step) => {
          const isSelected = activeStep?.step_id === step.step_id
          const isAwaiting = detail.status === 'awaiting_review' && detail.awaiting_step_id === step.step_id
          return (
            <button
              key={step.step_id}
              type="button"
              onClick={() => onSelectStep(step.step_id)}
              className={cx(
                'inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-[11px] transition',
                isSelected
                  ? 'border-sky-400/50 bg-sky-500/20 text-sky-200 ring-1 ring-sky-400/30'
                  : isAwaiting
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                    : 'border-line bg-surface text-ink-700 hover:border-slate-600 hover:text-ink-900',
              )}
            >
              <span className="font-mono text-[10px] opacity-75">
                #{step.step_index + 1}·S{step.stage}
              </span>
              <span className="font-medium">{step.role_display_name}</span>
              <RunnerBadge info={runnerOf(step.role_id, step.model)} compact />
              {isAwaiting && <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />}
            </button>
          )
        })}
      </div>

      {/* 选中步骤成果与对话区 */}
      {activeStep && (
        <div className="card flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* 步骤头与结构化产出 */}
          <div className="border-b border-line bg-surface/60 px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="chip border-line bg-panel font-mono text-[10px] text-ink-700">
                S{activeStep.stage} · #{activeStep.step_index + 1}
              </span>
              <span className="text-xs font-semibold text-ink-900">
                {activeStep.role_display_name}
              </span>
              <span className="font-mono text-[10px] text-ink-500">{activeStep.role_id}</span>
              <span
                className="chip border-emerald-500/40 bg-emerald-500/15 text-[10px] text-emerald-300"
              >
                真实端点
              </span>
              <span className="chip border-indigo-500/35 bg-indigo-500/15 font-mono text-[10px] text-indigo-300">
                {activeStep.llm_profile_name || 'default'} / {activeStep.model}
              </span>
              <RunnerBadge info={runnerOf(activeStep.role_id, activeStep.model)} />
              {activeStep.verdict && (
                <span className={cx('chip text-[10px]', verdictTone(activeStep.verdict))}>
                  {activeStep.verdict}
                </span>
              )}
              <span className="ml-auto font-mono text-[10px] text-ink-500 tabular-nums">
                {activeStep.duration_ms.toFixed(0)} ms · {formatTime(activeStep.updated_at)}
              </span>
            </div>

            <div className="mt-1.5 rounded border border-line bg-console-bg/70 px-2.5 py-1.5 text-[11px] text-ink-700">
              <span className="font-medium text-sky-300">产出摘要：</span>
              {summaryText}
            </div>

            {Array.isArray(activeStep.output?.container_exec_results) &&
              activeStep.output.container_exec_results.length > 0 && (
                <div className="mt-1.5 rounded border border-cyan-500/30 bg-cyan-500/5 px-2.5 py-1.5">
                  <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold text-cyan-300">
                    <TerminalIcon className="h-3 w-3" />
                    <span>docker exec 容器隔离执行记录 ({activeStep.output.container_exec_results.length})</span>
                  </div>
                  <div className="space-y-1">
                    {(activeStep.output.container_exec_results as Array<Record<string, unknown>>).map(
                      (item, idx) => {
                        const isPatch = item.type === 'patch'
                        const ok = item.ok !== false
                        const exitCode =
                          typeof item.exit_code === 'number' ? item.exit_code : null
                        const title = isPatch
                          ? `PATCH /workspace/${String(item.path ?? '')}`
                          : `docker exec ${String(item.command ?? item.cmd ?? item.task_id ?? '')}`
                        const tail = typeof item.tail === 'string' ? item.tail.trim() : ''
                        return (
                          <div
                            key={`${idx}-${String(item.task_id ?? item.path ?? idx)}`}
                            className="rounded border border-line bg-console-bg px-2 py-1 font-mono text-[10px]"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={cx(
                                  'chip !px-1 !py-0 text-[9px]',
                                  ok
                                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                    : 'border-rose-500/40 bg-rose-500/15 text-rose-300',
                                )}
                              >
                                {isPatch ? 'WRITE' : exitCode !== null ? `exit=${exitCode}` : String(item.status ?? 'ok')}
                              </span>
                              <span className="truncate text-ink-900">{title}</span>
                              {typeof item.commit_sha === 'string' && item.commit_sha && (
                                <span className="ml-auto text-[9px] text-ink-500">
                                  git {item.commit_sha.slice(0, 8)}
                                </span>
                              )}
                              {typeof item.task_id === 'string' && item.task_id && (
                                <span className="ml-auto text-[9px] text-ink-500">
                                  task {item.task_id.slice(0, 8)}
                                </span>
                              )}
                            </div>
                            {tail && (
                              <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap text-[9px] leading-relaxed text-ink-500">
                                {tail}
                              </pre>
                            )}
                          </div>
                        )
                      },
                    )}
                  </div>
                </div>
              )}

            {Array.isArray(activeStep.tool_calls) && activeStep.tool_calls.length > 0 && (
              <details className="mt-1.5 rounded border border-indigo-500/30 bg-indigo-500/5 px-2.5 py-1.5">
                <summary className="cursor-pointer text-[10px] font-semibold text-indigo-300">
                  <TerminalIcon className="mr-1 inline h-3 w-3" />
                  工具调用 ({activeStep.tool_calls.length})
                  {typeof activeStep.turns === 'number' ? ` · ${activeStep.turns} 轮` : ''}
                </summary>
                <div className="mt-1 space-y-1">
                  {activeStep.tool_calls.map((call, callIndex) => (
                    <div
                      key={call.call_id || `${call.name}-${callIndex}`}
                      className="rounded border border-line bg-console-bg px-2 py-1 font-mono text-[10px]"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cx(
                            'chip !px-1 !py-0 text-[9px]',
                            call.ok
                              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                              : 'border-rose-500/40 bg-rose-500/15 text-rose-300',
                          )}
                        >
                          {call.ok ? 'ok' : 'fail'}
                        </span>
                        <span className="font-semibold text-ink-900">{call.name}</span>
                        {typeof call.exit_code === 'number' && (
                          <span className="text-ink-500">exit={call.exit_code}</span>
                        )}
                        <span className="text-ink-500 tabular-nums">
                          {Math.round(call.duration_ms)}ms
                        </span>
                        {call.truncated && <span className="text-amber-300">已截断</span>}
                        <span className="ml-auto max-w-[45%] truncate text-[9px] text-ink-500">
                          {previewToolArgs(call.arguments)}
                        </span>
                      </div>
                      {(call.spill_path || call.error || call.hint) && (
                        <div className="mt-0.5 space-y-0.5 text-[9px] leading-relaxed">
                          {call.spill_path && (
                            <div className="text-ink-500">spill: {call.spill_path}</div>
                          )}
                          {call.error && <div className="text-rose-300/80">{call.error}</div>}
                          {call.hint && <div className="text-amber-300/80">hint: {call.hint}</div>}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </details>
            )}

            {/* R3：步骤「证据」页签（指标台账 + task_id + spill + repro） */}
            {/* Runner 层：外部 CLI 步骤 → 「查看 CLI 任务包」（prompt.md / result.json + 脱敏复现命令） */}
            {activeStep.runner_meta && onInspectCli && (
              <div className="mb-1 flex flex-wrap items-center gap-1.5 rounded border border-sky-500/30 bg-sky-500/10 px-2 py-1 text-[10px] text-sky-200">
                <TerminalIcon className="h-3 w-3" />
                <span className="font-mono">
                  {activeStep.runner_meta.kind} ·{' '}
                  {activeStep.runner_meta.execution_target === 'in_container' ? '容器内' : '宿主机'}
                </span>
                {activeStep.runner_meta.container_ref && (
                  <span className="font-mono text-sky-300/80">
                    {activeStep.runner_meta.container_ref}
                  </span>
                )}
                <button
                  type="button"
                  className="btn btn-ghost ml-auto !px-1.5 !py-0.5 !text-[10px]"
                  onClick={() => onInspectCli(activeStep.step_id)}
                  title="查看本步的 prompt.md / result.json 与脱敏后的等效复现命令"
                >
                  查看 CLI 任务包
                </button>
              </div>
            )}

            <StepEvidencePanel step={activeStep} ledger={detail.state.metric_ledger ?? []} />

            <ContextCostCard step={activeStep} steps={detail.steps} />

            <details className="mt-1.5">
              <summary className="cursor-pointer text-[10px] text-ink-500 hover:text-ink-900">
                查看本步结构化输出 JSON（{activeStep.output_type}）
              </summary>
              <pre className="mt-1 max-h-48 overflow-auto rounded border border-line bg-console-bg p-2 font-mono text-[10px] leading-relaxed text-ink-700">
                {JSON.stringify(activeStep.output, null, 2)}
              </pre>
            </details>
          </div>

          {/* 手动等待放行提示条：放行入口已挪到右侧「Agent 控制台」（节点审批台） */}
          {isAwaitingThis && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5">
              <div className="flex items-center gap-1.5 text-[11px] text-amber-200">
                <Sparkles className="h-3.5 w-3.5 text-amber-400" />
                <span>
                  该 Agent 已完成内部流程，正在等待您审阅。您可以继续对话追问/修订，满意后到右侧
                  「Agent 控制台」点「通过并继续」，不满意就「退回重做」并附言。
                </span>
              </div>
              <button
                type="button"
                className="btn border-emerald-400/40 bg-emerald-500 text-slate-950 font-semibold hover:bg-emerald-400 !py-1"
                onClick={onOpenConsole}
                title="打开右侧「Agent 控制台」，在会话级审批里放行该 Agent"
              >
                <Check className="h-3 w-3" />
                去控制台审批该 Agent
              </button>
            </div>
          )}

          {/* 对话历史 */}
          <div ref={scrollRef} className="min-h-0 flex-1 space-y-2.5 overflow-auto p-3">
            {activeStep.conversation.map((msg) => (
              <div
                key={msg.id}
                className={cx(
                  'flex gap-2',
                  msg.role === 'user' ? 'justify-end' : 'justify-start',
                )}
              >
                {msg.role === 'assistant' && (
                  <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-sky-500/35 bg-sky-500/15 text-sky-300">
                    <Bot className="h-3.5 w-3.5" />
                  </div>
                )}
                <div
                  className={cx(
                    'max-w-[85%] rounded-lg border px-3 py-2 text-xs leading-relaxed',
                    msg.role === 'user'
                      ? 'border-sky-500/40 bg-sky-500/15 text-sky-100'
                      : 'border-line bg-surface text-ink-900',
                  )}
                >
                  <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[10px] text-ink-500">
                    <span className="font-medium text-ink-700">
                      {msg.role === 'user' ? '研究者（您）' : activeStep.role_display_name}
                    </span>
                    {msg.model && <span className="font-mono">{msg.model}</span>}
                    {msg.revised && (
                      <span className="chip border-emerald-500/40 bg-emerald-500/15 !py-0 text-[9px] text-emerald-300">
                        已同步修订产出
                      </span>
                    )}
                    <span className="ml-auto">{formatTime(msg.created_at)}</span>
                  </div>
                  <div className="whitespace-pre-wrap break-words">{msg.content}</div>
                </div>
                {msg.role === 'user' && (
                  <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-ink-700">
                    <User className="h-3.5 w-3.5" />
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* 追问与精修输入区 */}
          <div className="border-t border-line bg-surface/50 p-2.5">
            <div className="mb-1.5 flex flex-wrap items-center gap-1">
              {QUICK_PROMPTS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="rounded border border-line bg-panel px-2 py-0.5 text-[10px] text-ink-500 transition hover:border-sky-500/40 hover:text-sky-300"
                  onClick={() => setDraftMsg(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
            <div className="flex items-end gap-2">
              <textarea
                className="input min-h-[52px] flex-1 resize-y text-xs"
                value={draftMsg}
                onChange={(e) => setDraftMsg(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault()
                    void submitChat()
                  }
                }}
                placeholder={`向「${activeStep.role_display_name}」追问、要求解释或下达修订意见（Ctrl/Cmd + Enter 发送）…`}
              />
              <button
                type="button"
                className="btn btn-primary h-[52px] shrink-0 px-3"
                disabled={chatBusy || !draftMsg.trim()}
                onClick={() => void submitChat()}
              >
                {chatBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                发送
              </button>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <label className="flex cursor-pointer items-center gap-1.5 text-ink-700">
                <input
                  type="checkbox"
                  checked={reviseOutput}
                  onChange={(e) => setReviseOutput(e.target.checked)}
                />
                <span>同时修订本步产出（写入结构化结果供下游 Agent 继承）</span>
              </label>
              {(detail.status === 'awaiting_review' || detail.status === 'paused') && (
                <button
                  type="button"
                  className="btn border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 !py-1"
                  onClick={onOpenConsole}
                  title="打开右侧「Agent 控制台」，在会话级审批里放行该 Agent"
                >
                  <Check className="h-3 w-3" />
                  去控制台审批该 Agent
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
