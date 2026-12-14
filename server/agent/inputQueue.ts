/**
 * 执行中插话队列（steer）的 drain 逻辑
 *
 * 历史：原本在 `agent/agentLoop.ts` 里，作为「工具批之间唯一的 drain 点」。
 * Phase 4 内置循环删除后，会话层仍然需要这套语义：
 * `AgentSessionManager` 把「收件箱 + 内存队列」合并数组注入 turn，turn 结束时把被消费的条目落
 * `consumed_at`；测试夹具（`agent/session/__tests__/harness.ts`）也用它模拟 drain。
 *
 * 所以抽成纯函数模块（不依赖工具注册表 / LLM）。
 */
import type { AgentEvent, ChatMessageInput, TurnInput } from './types'

/** 插话类型 → 注入 history 时的前缀（模型据此区分「用户插话」与「宿主提示」） */
export const TURN_INPUT_PREFIX: Record<TurnInput['kind'], string> = {
  user_message: '[user_message] 用户在你执行过程中插入的指令（最高优先级，请据此调整做法）：',
  system_note: '[system_note] 宿主提示：',
  goal_update: '[goal_update] 目标已更新（宿主标注，权威快照）：',
}

/**
 * 从任意队列里取出未消费条目，渲染成 history 消息，返回消费了几条。
 *
 * 已消费 / 空文本条目直接丢弃（`splice`），消费的条目也会移出队列 ——
 * 这样同一批插话不会被注入两次。
 */
export function drainInputsFromQueue(
  queue: TurnInput[] | undefined,
  history: ChatMessageInput[],
  emit: (event: AgentEvent) => void,
): number {
  if (!queue || queue.length === 0) return 0
  let drained = 0
  let index = 0
  while (index < queue.length) {
    const item = queue[index]
    if (!item || item.consumed || !item.text?.trim()) {
      queue.splice(index, 1)
      continue
    }
    history.push({
      role: 'user',
      content: `${TURN_INPUT_PREFIX[item.kind] ?? TURN_INPUT_PREFIX.system_note}\n${item.text.trim()}`,
    })
    emit({ type: 'user_input_consumed', input_id: item.input_id, kind: item.kind })
    queue.splice(index, 1)
    drained += 1
  }
  return drained
}

/** `drainInputsFromQueue` 的别名（老签名方向相反，保留以免调用点大改） */
export function drainPendingInput(
  history: ChatMessageInput[],
  pendingInput: TurnInput[] | undefined,
  emit: (event: AgentEvent) => void,
): number {
  return drainInputsFromQueue(pendingInput, history, emit)
}
