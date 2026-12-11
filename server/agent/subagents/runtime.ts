/**
 * R8 · 子 Agent 运行时（规格 §3.3 第 5–7 点）
 *
 * **同步语义**：`spawn()` 内部把子 Agent 跑到自停，然后回传结构化摘要；
 * 父 Agent 的 `wait_subagent` 只是读同一份结果，不会把子 transcript 塞回父上下文。
 */
import { buildSubagentSummary, type SubagentRunOutcome } from './spawn'
import { withGlobalGate } from '../concurrency'
import type { SubagentMessage, SubagentSummary, SpawnSubagentRequest } from './types'
import type { AgentBudget } from '../types'

export interface SubagentPlan {
  role_id: string
  scope_id: string
  task: string
  inputs: string[]
  acceptance: NonNullable<SpawnSubagentRequest['acceptance']>
  budget: AgentBudget
  depth: number
  /** 继承自父 run 的档位（R2B §8.3：子 Agent 只能同档或更严，不允许提档） */
  runtime_profile_name: string
}

export interface SubagentRecord extends SubagentPlan {
  subagent_id: string
  status: SubagentSummary['status']
  messages: SubagentMessage[]
  summary: SubagentSummary | null
  started_at: string
}

/** 宿主注入的执行能力：把 `plan` 跑成一次结果（生产实现 = `runAgentStep`，测试 = 假执行器） */
export type SubagentRunner = (plan: SubagentPlan, signal: AbortSignal) => Promise<SubagentRunOutcome>

/** 工具层只依赖这个接口（`agent/types.ts` 的 `ToolContext.subagents`） */
export interface SubagentControl {
  spawn(request: Record<string, unknown>): Promise<{ ok: boolean; content: string; data?: Record<string, unknown> }>
  wait(scopeIds: string[], timeoutMs?: number): Promise<{ ok: boolean; content: string; data?: Record<string, unknown> }>
  list(): { ok: boolean; content: string; data?: Record<string, unknown> }
  sendMessage(scopeId: string, message: string): { ok: boolean; content: string; data?: Record<string, unknown> }
  stop(scopeId: string): { ok: boolean; content: string; data?: Record<string, unknown> }
  /** 当前深度（父 Agent 自己的深度；派生时子 = 父 + 1） */
  depth(): number
}

let counter = 0
function newSubagentId(): string {
  counter += 1
  return `sub_${Date.now().toString(36)}_${counter}`
}

export interface SubagentRuntimeOptions {
  run: SubagentRunner
  /** 父 Agent 自己的深度（父 = 1） */
  depth?: number
  /** 校验 / 预算 / 闸门由 `spawn.ts` + 调用方注入（保持本类只负责生命周期） */
  validate?: (request: Record<string, unknown>) => {
    ok: boolean
    errors: string[]
    plan?: SubagentPlan
  }
  onEvent?: (event: { type: string; payload: Record<string, unknown> }) => void
  /** 并发闸门（缺省 = 全局分支闸门 `MAX_CONCURRENT_BRANCHES`） */
  gate?: (work: () => Promise<SubagentRunOutcome>) => Promise<SubagentRunOutcome>
}

export class SubagentRuntime implements SubagentControl {
  private readonly records = new Map<string, SubagentRecord>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly opts: SubagentRuntimeOptions

  constructor(options: SubagentRuntimeOptions) {
    this.opts = options
  }

  depth(): number {
    return this.opts.depth ?? 1
  }

  list(): { ok: boolean; content: string; data?: Record<string, unknown> } {
    const items = [...this.records.values()].map((record) => ({
      subagent_id: record.subagent_id,
      role_id: record.role_id,
      scope_id: record.scope_id,
      status: record.status,
      depth: record.depth,
      cost_usd: record.summary?.cost_usd ?? 0,
      summary: record.summary?.summary ?? '',
    }))
    const content =
      items.length === 0
        ? '（当前没有派生过子 Agent）'
        : items
            .map(
              (item) =>
                `- ${item.scope_id} · ${item.role_id} · ${item.status} · $${item.cost_usd} · depth=${item.depth}` +
                (item.summary ? ` · ${item.summary}` : ''),
            )
            .join('\n')
    return { ok: true, content, data: { subagents: items } }
  }

  async spawn(request: Record<string, unknown>): Promise<{
    ok: boolean
    content: string
    data?: Record<string, unknown>
  }> {
    if (!this.opts.validate) {
      return { ok: false, content: '宿主未安装派生校验器（subagent runtime 未接线）' }
    }
    const verdict = this.opts.validate(request)
    if (!verdict.ok || !verdict.plan) {
      return {
        ok: false,
        content: `派生被拒绝：\n- ${verdict.errors.join('\n- ')}`,
        data: { errors: verdict.errors },
      }
    }
    const plan = verdict.plan
    const subagentId = newSubagentId()
    const controller = new AbortController()
    const record: SubagentRecord = {
      ...plan,
      subagent_id: subagentId,
      status: 'running',
      messages: [],
      summary: null,
      started_at: new Date().toISOString(),
    }
    this.records.set(plan.scope_id, record)
    this.controllers.set(plan.scope_id, controller)
    this.opts.onEvent?.({
      type: 'subagent_spawned',
      payload: {
        subagent_id: subagentId,
        role_id: plan.role_id,
        scope_id: plan.scope_id,
        depth: plan.depth,
        budget: plan.budget,
      },
    })
    try {
      const outcome = await (this.opts.gate ?? ((work) => withGlobalGate('branches', work)))(() =>
        this.opts.run(plan, controller.signal),
      )
      const summary = buildSubagentSummary({
        subagent_id: subagentId,
        role_id: plan.role_id,
        scope_id: plan.scope_id,
        depth: plan.depth,
        outcome: controller.signal.aborted ? { ...outcome, status: 'stopped' } : outcome,
      })
      record.summary = summary
      record.status = summary.status
      this.opts.onEvent?.({ type: 'subagent_finished', payload: { ...summary } })
      return {
        ok: summary.status === 'succeeded',
        content: JSON.stringify(summary, null, 2),
        data: { summary },
      }
    } catch (err) {
      const summary = buildSubagentSummary({
        subagent_id: subagentId,
        role_id: plan.role_id,
        scope_id: plan.scope_id,
        depth: plan.depth,
        outcome: { error: (err as Error)?.message ?? String(err), status: 'failed' },
      })
      record.summary = summary
      record.status = 'failed'
      this.opts.onEvent?.({ type: 'subagent_finished', payload: { ...summary } })
      return { ok: false, content: JSON.stringify(summary, null, 2), data: { summary } }
    } finally {
      this.controllers.delete(plan.scope_id)
    }
  }

  async wait(
    scopeIds: string[],
    _timeoutMs?: number,
  ): Promise<{ ok: boolean; content: string; data?: Record<string, unknown> }> {
    // 同步语义下 spawn 已经跑完，这里只是把结果取出来
    const wanted = scopeIds.length > 0 ? scopeIds : [...this.records.keys()]
    const found = wanted
      .map((scopeId) => this.records.get(scopeId))
      .filter((record): record is SubagentRecord => Boolean(record))
    if (found.length === 0) {
      return { ok: false, content: `没有找到这些作用域的子 Agent：${wanted.join(', ')}` }
    }
    const summaries = found.map((record) => record.summary).filter(Boolean) as SubagentSummary[]
    return {
      ok: summaries.every((item) => item.status === 'succeeded'),
      content: JSON.stringify(summaries, null, 2),
      data: { summaries },
    }
  }

  sendMessage(scopeId: string, message: string): { ok: boolean; content: string; data?: Record<string, unknown> } {
    const record = this.records.get(scopeId)
    if (!record) return { ok: false, content: `未知作用域：${scopeId}` }
    record.messages.push({ kind: 'nudge', text: message, created_at: new Date().toISOString() })
    this.opts.onEvent?.({
      type: 'subagent_message',
      payload: { scope_id: scopeId, subagent_id: record.subagent_id, text: message.slice(0, 400) },
    })
    // 同步语义：子 Agent 已经自停 → 消息只能留在 mailbox 里，供同一 scope 的下一次派生读取
    return {
      ok: true,
      content:
        record.status === 'running'
          ? `消息已入队（${scopeId}）`
          : `子 Agent 已 ${record.status}，消息已记录；再次派生同一 scope 时会带上。`,
      data: { scope_id: scopeId, status: record.status },
    }
  }

  stop(scopeId: string): { ok: boolean; content: string; data?: Record<string, unknown> } {
    const controller = this.controllers.get(scopeId)
    const record = this.records.get(scopeId)
    if (!record) return { ok: false, content: `未知作用域：${scopeId}` }
    if (!controller) return { ok: false, content: `子 Agent ${scopeId} 已结束（${record.status}）` }
    controller.abort()
    return { ok: true, content: `已请求停止 ${scopeId}`, data: { scope_id: scopeId } }
  }

  /** 测试 / 宿主审计用：全部记录（不含 transcript，因为根本不保存） */
  recordsSnapshot(): Array<Omit<SubagentRecord, 'messages'>> {
    return [...this.records.values()].map(({ messages: _messages, ...rest }) => rest)
  }
}
