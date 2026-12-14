/**
 * Phase 4 · 测试用**脚本化 Stub Runner**（替代已删除的内置 Agent 循环）
 *
 * 背景：Phase 1–3 的编排 / 闸门 / 台账测试以前用 `runStepWithRunner: (input) => runAgentStep(input)`
 * 把「假 LLM 的工具循环」当成假 CLI 用。Phase 4 删除了内置循环，这里提供一个**只服务于测试**的
 * 轻量替身：它按脚本消费假 LLM 的响应，认识 `submit_result` / `finish` / `report_blocked`
 * 三个收尾工具，其余工具名只记录不执行（编排层测试不关心真实副作用）。
 *
 * 它不是生产代码，也不模拟 CLI 的进程 / 网络行为——CLI 本身的行为由
 * `server/agent/runners/**` 的用例单独覆盖。
 */
import { extractLastJsonObject } from '../runners/promptContract'
import type { ChatMessageInput } from '../../llm/types'
import type { AgentStepInput, AgentStepResult, ToolCallRecord } from '../types'
import type { FakeLlm } from './helpers'

/** 收尾工具名（命中即结束本步） */
const SUBMIT = 'submit_result'
const FINISH = 'finish'
const BLOCKED = 'report_blocked'

/** 把 step input 摊成「CLI 会看到的两条消息」（system = 角色准则 + 上下文层；user = 指令 + 历史） */
export function stubMessagesOf(input: AgentStepInput): ChatMessageInput[] {
  const layers = (input.context?.layers ?? []).map((layer) => `[layer:${layer.id}]\n${layer.content}`)
  const sections = (input.context?.sections ?? []).map((section) => `### ${section.title}\n${section.body}`)
  const digest = input.context?.digest ? [input.context.digest] : []
  const system = [input.role?.system_prompt ?? '', ...layers].filter(Boolean).join('\n\n')
  const user = [
    ...(input.historySeed ?? []).map((message) => `[${message.role}] ${message.content}`),
    ...digest,
    ...sections,
    input.instruction ?? '',
  ]
    .filter(Boolean)
    .join('\n\n')
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ]
}

/**
 * 造一个脚本化 Runner：`(input) => AgentStepResult`。
 *
 * 每个 turn 调一次假 LLM：
 * - 响应里有收尾工具 → 用其参数当 `finalPayload`（`finish` 读 `deliver`）；
 * - 响应没有工具调用 → 从文本里抽最后一个 JSON 对象当 `finalPayload`（等价 CLI 输出 JSON 代码块）；
 * - 其它工具调用 → 只记进 `toolCalls`，回一条 `[tool_error]`（测试替身不执行真实副作用）。
 */
export function makeStubRunner(llm: FakeLlm, options: { maxTurns?: number } = {}) {
  const maxTurns = options.maxTurns ?? 8
  return async (input: AgentStepInput): Promise<AgentStepResult> => {
    const messages = stubMessagesOf(input)
    const toolCalls: ToolCallRecord[] = []
    const usage = { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 }
    let turns = 0
    let lastText = ''
    let payload: Record<string, unknown> | null = null
    let blocked: { reason: string; needs: string } | null = null

    for (let turn = 1; turn <= maxTurns; turn += 1) {
      turns = turn
      const result = await llm.call(input.cfg, messages, {})
      usage.input_tokens += Number(result.usage?.input_tokens ?? 0)
      usage.output_tokens += Number(result.usage?.output_tokens ?? 0)
      usage.cached_input_tokens += Number(result.usage?.cached_input_tokens ?? 0)
      const text = String(result.text ?? '')
      if (text) lastText = text
      const calls = (result.tool_calls ?? []) as Array<{
        id?: string
        call_id?: string
        name?: string
        arguments?: Record<string, unknown>
      }>
      if (calls.length === 0) {
        payload = extractLastJsonObject(text) ?? (text.trim() ? { summary: text.trim() } : {})
        break
      }
      let finishing = false
      for (const call of calls) {
        const name = String(call.name ?? '')
        const args = (call.arguments ?? {}) as Record<string, unknown>
        toolCalls.push({
          call_id: String(call.call_id ?? call.id ?? `call_${toolCalls.length + 1}`),
          name,
          arguments: args,
          ok: true,
          duration_ms: 1,
          turn,
        })
        if (name === SUBMIT) {
          payload = args
          finishing = true
        } else if (name === FINISH) {
          payload = (args.deliver as Record<string, unknown> | undefined) ?? {}
          finishing = true
        } else if (name === BLOCKED) {
          blocked = {
            reason: String(args.reason ?? '未说明'),
            needs: String(args.needs ?? '用户补充输入'),
          }
          finishing = true
        }
      }
      if (finishing) break
      messages.push({ role: 'assistant', content: text })
      messages.push({
        role: 'user',
        content: '[tool_error] 测试替身不执行真实工具，请直接给出结构化结果。',
      })
    }

    if (blocked) {
      return {
        finished: true,
        finalPayload: { summary: `阻塞：${blocked.reason}` },
        toolCalls,
        usage,
        turns,
        finish_reason: 'report_blocked',
        blocked_request: blocked,
        last_text: lastText,
        transcript: messages,
        usageDelta: {
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          tool_calls: toolCalls.length,
          wall_ms: 1,
        },
        nextState: 'idle',
      }
    }

    return {
      finished: true,
      finalPayload: payload ?? {},
      toolCalls,
      usage,
      turns,
      finish_reason: 'submit_result',
      last_text: lastText,
      transcript: messages,
      usageDelta: {
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        tool_calls: toolCalls.length,
        wall_ms: 1,
      },
      nextState: 'idle',
    }
  }
}
