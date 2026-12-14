/**
 * Phase 3 · 前端 UCIP 块级归约纯函数单测
 *
 * 为什么放在 `server/**` 下：`npm test` 的 runner glob 只收 `server/**\/*.test.ts`，
 * 而被测的 `ucipReducer.ts` 本身不 import React / DOM（框架无关的纯函数），
 * 所以可以在这里直接 import 前端源码来跑归约断言。
 *
 * 覆盖 13 类 `cli.*` 事件：高频 delta 合并、tool exec 按 call_id 匹配、
 * plan 整体覆盖、diff 去重归档、审批就地回填、usage 更新、turn 收口，
 * 以及 `runner_switched` / `session_interrupted` 等会话帧。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import type {
  AgentSessionEventFrame,
  AgentSessionMessageView,
  UcipEvent,
  UcipPlanItem,
} from '../../../../frontend/src/api/types'
import {
  MAX_BLOCKS,
  UCIP_EVENT_TYPES,
  applySessionFrame,
  applyUcipEvent,
  emptyCliStreamState,
  formatTokens,
  historyBlocksOf,
  isUcipEventType,
  planProgress,
  withHistory,
  type CliApprovalBlock,
  type CliBlockedBlock,
  type CliAssistantBlock,
  type CliDiffBlock,
  type CliExecBlock,
  type CliStreamState,
  type CliThinkingBlock,
} from '../../../../frontend/src/components/CliViewport/ucipReducer'

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function feed(events: readonly UcipEvent[], initial?: CliStreamState): CliStreamState {
  let state = initial ?? emptyCliStreamState()
  for (const event of events) state = applyUcipEvent(state, event)
  return state
}

function frame(eventType: string, payload: Record<string, unknown> = {}, seq = 1): AgentSessionEventFrame {
  return { type: 'event', seq, event_type: eventType, payload, at: '2026-01-01T00:00:00.000Z' }
}

function execBlocks(state: CliStreamState): CliExecBlock[] {
  return state.blocks.filter((block): block is CliExecBlock => block.kind === 'exec')
}

function message(seq: number, role: string, content: string): AgentSessionMessageView {
  return {
    message_id: `msg_${seq}`,
    seq,
    role,
    kind: 'text',
    content,
    created_at: '2026-01-01T00:00:00.000Z',
  }
}

// ---------------------------------------------------------------------------
// 事件类型清单与 14 类覆盖面（Phase 6 新增 `cli.blocked`）
// ---------------------------------------------------------------------------

test('ucipReducer: 事件清单与 14 类 cli.* 一致', () => {
  assert.equal(UCIP_EVENT_TYPES.size, 14)
  assert.equal(isUcipEventType('cli.tool.exec.output'), true)
  assert.equal(isUcipEventType('turn_finished'), false)
})

// ---------------------------------------------------------------------------
// turn.started / thinking
// ---------------------------------------------------------------------------

test('ucipReducer: cli.turn.started 记录引擎/模型/原生会话并置 running', () => {
  const state = feed([
    { type: 'cli.turn.started', turn: 1, runner_kind: 'codex', model: 'gpt-5', cli_session_id: null },
    { type: 'cli.turn.started', turn: 2, runner_kind: 'claude_code', model: 'claude-sonnet-4', cli_session_id: 'th_abc' },
  ])
  assert.equal(state.status, 'running')
  assert.equal(state.runnerKind, 'claude_code')
  assert.equal(state.model, 'claude-sonnet-4')
  assert.equal(state.cliSessionId, 'th_abc')
  assert.equal(state.turn, 2)
})

test('ucipReducer: 高频 thinking delta 合并进同一个块', () => {
  const state = feed([
    { type: 'cli.thinking.delta', delta: '先看目录', elapsed_ms: 120 },
    { type: 'cli.thinking.delta', delta: '，再跑测试', elapsed_ms: 3400 },
  ])
  const thinkings = state.blocks.filter(
    (block): block is CliThinkingBlock => block.kind === 'thinking',
  )
  assert.equal(thinkings.length, 1, '两个 delta 必须合并成一个 thinking 块')
  assert.equal(thinkings[0]?.text, '先看目录，再跑测试')
  assert.equal(thinkings[0]?.elapsedMs, 3400)
  assert.equal(thinkings[0]?.streaming, true)
})

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

test('ucipReducer: cli.plan.updated 全量覆盖（不做事后合并）', () => {
  const first: UcipPlanItem[] = [
    { id: 'p1', text: '读代码', status: 'in_progress' },
    { id: 'p2', text: '跑测试', status: 'pending' },
  ]
  const second: UcipPlanItem[] = [
    { id: 'p1', text: '读代码', status: 'completed' },
    { id: 'p2', text: '跑测试', status: 'completed' },
    { id: 'p3', text: '写报告', status: 'pending' },
  ]
  const state = feed([
    { type: 'cli.plan.updated', items: first },
    { type: 'cli.plan.updated', items: second },
  ])
  assert.equal(state.plan.length, 3, 'plan 必须被后一条事件整体替换')
  assert.equal(state.plan[2]?.id, 'p3')

  const progress = planProgress(state.plan)
  assert.equal(progress.done, 2)
  assert.equal(progress.total, 3)
  assert.equal(progress.inProgress, 0)
  assert.equal(progress.percent, 67)
  assert.equal(planProgress([]).percent, 0)
})

// ---------------------------------------------------------------------------
// tool exec
// ---------------------------------------------------------------------------

test('ucipReducer: exec started/output/finished 按 call_id 聚合到同一块', () => {
  const state = feed([
    { type: 'cli.tool.exec.started', call_id: 'c1', command: 'pytest -q', cwd: '/workspace' },
    { type: 'cli.tool.exec.output', call_id: 'c1', stream: 'stdout', chunk: 'running ' },
    { type: 'cli.tool.exec.output', call_id: 'c1', stream: 'stdout', chunk: 'tests…' },
    { type: 'cli.tool.exec.output', call_id: 'c1', stream: 'stderr', chunk: 'warn: x' },
    { type: 'cli.tool.exec.finished', call_id: 'c1', exit_code: 0, ok: true, duration_ms: 1234 },
  ])
  const blocks = execBlocks(state)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]?.command, 'pytest -q')
  assert.equal(blocks[0]?.cwd, '/workspace')
  assert.equal(blocks[0]?.stdout, 'running tests…')
  assert.equal(blocks[0]?.stderr, 'warn: x')
  assert.equal(blocks[0]?.exitCode, 0)
  assert.equal(blocks[0]?.ok, true)
  assert.equal(blocks[0]?.durationMs, 1234)
})

test('ucipReducer: 重复的 exec.started 不产生重复块；非 0 退出码可渲染为失败', () => {
  const state = feed([
    { type: 'cli.tool.exec.started', call_id: 'c9', command: 'false' },
    { type: 'cli.tool.exec.started', call_id: 'c9', command: 'false' },
    { type: 'cli.tool.exec.finished', call_id: 'c9', exit_code: 2, ok: false, duration_ms: 15 },
  ])
  const blocks = execBlocks(state)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]?.ok, false)
  assert.equal(blocks[0]?.exitCode, 2)
})

test('ucipReducer: 断线重连后只有 output 也能补出 exec 块（不丢输出）', () => {
  const state = feed([
    { type: 'cli.tool.exec.output', call_id: 'c_late', stream: 'stdout', chunk: 'late output' },
  ])
  const blocks = execBlocks(state)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]?.command, '')
  assert.equal(blocks[0]?.stdout, 'late output')
  // 没有对应块的 finished 是空操作，不能炸
  const after = applyUcipEvent(state, {
    type: 'cli.tool.exec.finished',
    call_id: 'nope',
    exit_code: 0,
    ok: true,
    duration_ms: 1,
  })
  assert.equal(after, state)
})

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

test('ucipReducer: cli.file.diff 归档为 diff 块并按 call_id+path 去重', () => {
  const state = feed([
    { type: 'cli.file.diff', call_id: 'f1', path: 'train.py', action: 'modify', diff: '-a\n+b' },
    { type: 'cli.file.diff', call_id: 'f1', path: 'train.py', action: 'modify', diff: '-a\n+b' },
    { type: 'cli.file.diff', call_id: 'f2', path: 'eval.py', action: 'create' },
  ])
  const diffs = state.blocks.filter((block): block is CliDiffBlock => block.kind === 'diff')
  assert.equal(diffs.length, 2)
  assert.equal(diffs[0]?.path, 'train.py')
  assert.equal(diffs[0]?.action, 'modify')
  assert.equal(diffs[0]?.diff, '-a\n+b')
  assert.equal(diffs[1]?.action, 'create')
  assert.equal(diffs[1]?.diff, undefined)
})

// ---------------------------------------------------------------------------
// 审批
// ---------------------------------------------------------------------------

test('ucipReducer: 审批 requested/resolved 就地回填决定', () => {
  const requested = feed([
    { type: 'cli.approval.requested', approval_id: 'ap_1', kind: 'shell', summary: 'npm test' },
  ])
  const before = requested.blocks.find(
    (block): block is CliApprovalBlock => block.kind === 'approval',
  )
  assert.equal(before?.approvalId, 'ap_1')
  assert.equal(before?.approvalKind, 'shell')
  assert.equal(before?.decision, undefined)

  const resolved = applyUcipEvent(requested, {
    type: 'cli.approval.resolved',
    approval_id: 'ap_1',
    kind: 'shell',
    summary: 'npm test',
    decision: 'deny',
    feedback: '别跑全量，先跑单测',
  })
  const approvals = resolved.blocks.filter(
    (block): block is CliApprovalBlock => block.kind === 'approval',
  )
  assert.equal(approvals.length, 1, 'resolved 必须就地回填，不能新增审批块')
  assert.equal(approvals[0]?.decision, 'deny')
  assert.equal(approvals[0]?.feedback, '别跑全量，先跑单测')

  // 找不到对应审批时是空操作
  const orphan = applyUcipEvent(resolved, {
    type: 'cli.approval.resolved',
    approval_id: 'ap_missing',
    kind: 'file',
    summary: 'write',
    decision: 'allow_once',
  })
  assert.equal(orphan, resolved)
})

// ---------------------------------------------------------------------------
// Phase 6 · cli.blocked（阻塞卡片）
// ---------------------------------------------------------------------------

test('ucipReducer: cli.blocked 归约为阻塞块（原因 / 分类 / 建议 / 时间戳），重复上报去重', () => {
  // 会话 WS 帧进来（不走 UCIP 的 type 字段，而是靠 event_type 路由）
  const state = applySessionFrame(emptyCliStreamState(), {
    type: 'event',
    seq: 7,
    event_type: 'cli.blocked',
    payload: {
      reason: '缺少 val split 的标注文件',
      category: 'missing_input',
      suggested_action: '把 annotations/val.jsonl 放进 /workspace/data',
      role_id: 'data_steward',
      stage: 2,
    },
    at: '2026-01-01T00:00:00.000Z',
  })
  const blocked = state.blocks.filter((block): block is CliBlockedBlock => block.kind === 'blocked')
  assert.equal(blocked.length, 1)
  assert.equal(blocked[0]?.reason, '缺少 val split 的标注文件')
  assert.equal(blocked[0]?.category, 'missing_input')
  assert.equal(blocked[0]?.suggestedAction, '把 annotations/val.jsonl 放进 /workspace/data')
  assert.equal(blocked[0]?.roleId, 'data_steward')
  assert.equal(blocked[0]?.stage, 2)
  assert.ok(blocked[0]?.at, '阻塞块必须带时间戳（卡片右上角要显示）')

  // 同一条阻塞重复上报（CLI 重试 / 断线重放）只保留一条
  const repeated = applyUcipEvent(state, {
    type: 'cli.blocked',
    reason: '缺少 val split 的标注文件',
    category: 'missing_input',
  } as UcipEvent)
  assert.equal(repeated, state, '连续重复的阻塞事件不改状态')

  // 不同原因的阻塞是新块（保留上下文里的排查历史）
  const second = applyUcipEvent(state, {
    type: 'cli.blocked',
    reason: 'torch 版本与容器不符',
    category: 'environment',
  } as UcipEvent)
  assert.equal(
    second.blocks.filter((block): block is CliBlockedBlock => block.kind === 'blocked').length,
    2,
  )
})

// ---------------------------------------------------------------------------
// assistant
// ---------------------------------------------------------------------------

test('ucipReducer: assistant delta 合并、completed 以最终文本收口', () => {
  const streamed = feed([
    { type: 'cli.assistant.delta', text: '已' },
    { type: 'cli.assistant.delta', text: '修复' },
  ])
  const assistants = streamed.blocks.filter(
    (block): block is CliAssistantBlock => block.kind === 'assistant',
  )
  assert.equal(assistants.length, 1)
  assert.equal(assistants[0]?.text, '已修复')
  assert.equal(assistants[0]?.streaming, true)

  const done = applyUcipEvent(streamed, { type: 'cli.assistant.completed', text: '已修复并跑通单测' })
  const finished = done.blocks.filter(
    (block): block is CliAssistantBlock => block.kind === 'assistant',
  )
  assert.equal(finished.length, 1)
  assert.equal(finished[0]?.text, '已修复并跑通单测')
  assert.equal(finished[0]?.streaming, false)

  // 没有流式块时，completed 直接落一个终态块
  const cold = applyUcipEvent(emptyCliStreamState(), {
    type: 'cli.assistant.completed',
    text: '直接给结论',
  })
  const coldBlock = cold.blocks[0]
  assert.equal(coldBlock?.kind, 'assistant')
  assert.equal((coldBlock as CliAssistantBlock).streaming, false)
})

// ---------------------------------------------------------------------------
// usage / turn completed
// ---------------------------------------------------------------------------

test('ucipReducer: cli.turn.usage 覆盖用量与来源，context_window 可继承', () => {
  const state = feed([
    { type: 'cli.turn.usage', input_tokens: 38_200, output_tokens: 900, context_window: 128_000, source: 'gateway' },
    { type: 'cli.turn.usage', input_tokens: 40_000, cached_input_tokens: 12_000, output_tokens: 1_200, source: 'cli' },
  ])
  assert.equal(state.usage.inputTokens, 40_000)
  assert.equal(state.usage.outputTokens, 1_200)
  assert.equal(state.usage.cachedInputTokens, 12_000)
  assert.equal(state.usage.contextWindow, 128_000, '缺省 context_window 时沿用上一次的值')
  assert.equal(state.usage.source, 'cli')
  assert.equal(formatTokens(state.usage.inputTokens), '40k')
})

test('ucipReducer: cli.turn.completed 收口状态并关闭所有流式块', () => {
  const state = feed([
    { type: 'cli.turn.started', turn: 1, runner_kind: 'codex', model: 'gpt-5', cli_session_id: null },
    { type: 'cli.thinking.delta', delta: '思考' },
    { type: 'cli.assistant.delta', text: '结论' },
    { type: 'cli.turn.completed', ok: true, cli_session_id: 'th_done', duration_ms: 800 },
  ])
  assert.equal(state.status, 'completed')
  assert.equal(state.cliSessionId, 'th_done')
  assert.equal(
    state.blocks.some(
      (block) =>
        (block.kind === 'assistant' || block.kind === 'thinking') && block.streaming,
    ),
    false,
    'turn 收口后不应残留 streaming 块',
  )

  const failed = applyUcipEvent(emptyCliStreamState(), {
    type: 'cli.turn.completed',
    ok: false,
    cli_session_id: null,
    duration_ms: 10,
    error: 'boom',
  })
  assert.equal(failed.status, 'failed')
})

// ---------------------------------------------------------------------------
// 会话帧（WS 层）
// ---------------------------------------------------------------------------

test('ucipReducer: WS 帧里的 cli.* 事件透传给块级归约', () => {
  const state = applySessionFrame(
    emptyCliStreamState(),
    frame('cli.tool.exec.started', { call_id: 'c1', command: 'ls -al' }, 7),
  )
  const blocks = execBlocks(state)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0]?.command, 'ls -al')
})

test('ucipReducer: runner_switched 插入交接分割线并更新当前引擎', () => {
  const state = applySessionFrame(
    emptyCliStreamState(),
    frame('runner_switched', { from: 'codex', to: 'claude_code' }),
  )
  const divider = state.blocks.find((block) => block.kind === 'divider')
  assert.equal(divider?.kind, 'divider')
  assert.match((divider as { text: string }).text, /已从 codex 切换至 claude_code · 上下文已自动交接/)
  assert.equal(state.runnerKind, 'claude_code')
})

test('ucipReducer: turn_started / turn_finished / session_interrupted 驱动状态机', () => {
  const running = applySessionFrame(emptyCliStreamState(), frame('turn_started'))
  assert.equal(running.status, 'running')
  assert.equal(running.turn, 1)

  const finished = applySessionFrame(
    applyUcipEvent(running, { type: 'cli.assistant.delta', text: 'hi' }),
    frame('turn_finished'),
  )
  assert.equal(finished.status, 'completed')
  assert.equal(
    finished.blocks.some((block) => block.kind === 'assistant' && block.streaming),
    false,
  )

  const interrupted = applySessionFrame(running, frame('session_interrupted'))
  assert.equal(interrupted.status, 'idle')
  const tail = interrupted.blocks[interrupted.blocks.length - 1]
  assert.equal(tail?.kind, 'divider')
  assert.match((tail as { text: string }).text, /已中断当前 turn（SIGINT）/)

  // 不认识的事件原样返回（引用不变，避免无谓重渲）
  assert.equal(applySessionFrame(running, frame('whatever')), running)
})

// ---------------------------------------------------------------------------
// 历史铺底 / 上限
// ---------------------------------------------------------------------------

test('ucipReducer: withHistory 只替换历史块，保留实时块', () => {
  const live = feed([{ type: 'cli.assistant.delta', text: '实时回复' }])
  const state = withHistory(live, [
    message(1, 'system', '系统提示'),
    message(2, 'user', '帮我修 bug'),
    message(3, 'assistant', '好的'),
  ])
  const histories = state.blocks.filter((block) => block.kind === 'history')
  assert.equal(histories.length, 2, 'system 消息不进时间线')
  assert.equal(state.blocks[0]?.kind, 'history')
  assert.equal(state.blocks[state.blocks.length - 1]?.kind, 'assistant')

  // 再来一次要替换而不是追加
  const again = withHistory(state, [message(4, 'user', '再来')])
  assert.equal(again.blocks.filter((block) => block.kind === 'history').length, 1)
  assert.equal(historyBlocksOf([]).length, 0)
})

test('ucipReducer: 块数量受 MAX_BLOCKS 限制', () => {
  const events: UcipEvent[] = []
  for (let index = 0; index < MAX_BLOCKS + 25; index += 1) {
    events.push({ type: 'cli.tool.exec.started', call_id: `c${index}`, command: `echo ${index}` })
  }
  const state = feed(events)
  assert.equal(state.blocks.length, MAX_BLOCKS)
  // 保留的是尾部（最新的块）
  const last = state.blocks[state.blocks.length - 1] as CliExecBlock
  assert.equal(last.command, `echo ${MAX_BLOCKS + 24}`)
})

test('ucipReducer: 归约是纯函数（输入状态不被修改）', () => {
  const initial = emptyCliStreamState()
  const next = applyUcipEvent(initial, { type: 'cli.assistant.delta', text: 'x' })
  assert.equal(initial.blocks.length, 0)
  assert.equal(next.blocks.length, 1)
  assert.notEqual(next, initial)
})
