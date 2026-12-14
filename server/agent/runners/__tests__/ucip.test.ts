/**
 * Phase 2 · UCIP（Unified CLI Interaction Protocol）单测。
 *
 * 覆盖：
 * 1. 三个 CLI（codex / claude_code / dsh）的原始输出帧 → UCIP 事件映射
 *    （thinking / plan / exec 增量输出 / 文件 diff / assistant delta / usage / completed）；
 * 2. `ucipIsTransient`（高频增量不落回放缓冲）；
 * 3. 会话级优雅中断（`SIGINT` → `child.interrupted === true`），且登记表用完即清。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  UcipChannel,
  ucipIsTransient,
  ucipPayload,
  fileDiffFromClaudeTool,
  fileDiffFromCodexItem,
  planFromClaudeTodoWrite,
  planFromCodexItem,
  thinkingFromClaudeBlock,
  thinkingFromCodexItem,
  type UcipEvent,
} from '../ucip'
import { consumeCodexJsonLine, createCodexAccumulator } from '../codexRunner'
import { consumeClaudeJsonLine, createClaudeAccumulator } from '../claudeCodeRunner'
import { consumeVendorLine, createVendorAccumulator } from '../vendorStream'
import {
  interruptChild,
  listInterruptibles,
  runChildProcess,
} from '../childProcess'

/** 收集事件的通道 */
function channel(): { events: UcipEvent[]; ucip: UcipChannel } {
  const events: UcipEvent[] = []
  return { events, ucip: new UcipChannel((event) => events.push(event)) }
}

function types(events: UcipEvent[]): string[] {
  return events.map((event) => event.type)
}

test('ucip: 高频增量事件被标记为 transient（不进断线回放）', () => {
  assert.equal(ucipIsTransient('cli.assistant.delta'), true)
  assert.equal(ucipIsTransient('cli.thinking.delta'), true)
  assert.equal(ucipIsTransient('cli.tool.exec.output'), true)
  assert.equal(ucipIsTransient('cli.tool.exec.finished'), false)
  assert.equal(ucipIsTransient('cli.file.diff'), false)
  assert.equal(ucipIsTransient('cli.plan.updated'), false)
  assert.equal(ucipIsTransient('cli.turn.usage'), false)
})

test('ucip: 通道载荷带结构字段与 at 时间戳', () => {
  const { events, ucip } = channel()
  ucip.turnStarted({ turn: 1, runnerKind: 'codex', model: 'gpt-5', cliSessionId: 'th_1' })
  ucip.execStarted({ callId: 'c1', command: 'pytest -q' })
  ucip.usage({ inputTokens: 10, outputTokens: 4, cachedInputTokens: 2, source: 'gateway' })
  ucip.completed({ ok: true, cliSessionId: 'th_1', durationMs: 1200 })

  assert.deepEqual(types(events), [
    'cli.turn.started',
    'cli.tool.exec.started',
    'cli.turn.usage',
    'cli.turn.completed',
  ])
  const started = events[0] as Extract<UcipEvent, { type: 'cli.turn.started' }>
  assert.equal(started.runner_kind, 'codex')
  assert.equal(started.cli_session_id, 'th_1')
  const usage = events[2] as Extract<UcipEvent, { type: 'cli.turn.usage' }>
  assert.equal(usage.source, 'gateway')
  assert.equal(usage.cached_input_tokens, 2)
  const payload = ucipPayload(events[3] as UcipEvent)
  assert.equal(typeof payload.at, 'string')
  assert.equal(payload.type, undefined, '载荷里去掉 type（帧的 event_type 已有）')
})

test('ucip: codex 帧 → thinking / plan / exec（含增量输出）/ diff / assistant delta', () => {
  const acc = createCodexAccumulator()
  const { events, ucip } = channel()
  const push = (line: string) => consumeCodexJsonLine(line, acc, { ucip })

  push('{"type":"thread.started","thread_id":"th_1"}')
  push('{"type":"item.updated","item":{"type":"reasoning","text":"先看工作区"}}')
  push('{"type":"item.completed","item":{"type":"plan","steps":[{"id":"s1","text":"跑训练","status":"in_progress"}]}}')
  push('{"type":"item.started","item":{"type":"command_execution","id":"c1","command":["pytest","-q"]}}')
  push('{"type":"item.updated","item":{"type":"command_execution","id":"c1","command":["pytest","-q"],"aggregated_output":"running tests\\n"}}')
  push('{"type":"item.updated","item":{"type":"command_execution","id":"c1","aggregated_output":"running tests\\n3 passed\\n"}}')
  push('{"type":"item.completed","item":{"type":"command_execution","id":"c1","command":["pytest","-q"],"status":"completed","exit_code":0,"aggregated_output":"running tests\\n3 passed\\n"}}')
  push('{"type":"item.completed","item":{"type":"file_change","id":"f1","kind":"update","path":"train.py","patch":"-a\\n+b"}}')
  push('{"type":"item.completed","item":{"type":"agent_message","text":"完成"}}')

  const list = types(events)
  assert.ok(list.includes('cli.thinking.delta'))
  assert.ok(list.includes('cli.plan.updated'))
  assert.ok(list.includes('cli.tool.exec.started'))
  assert.ok(list.includes('cli.tool.exec.finished'))
  assert.ok(list.includes('cli.file.diff'))
  assert.ok(list.includes('cli.assistant.delta'))

  // 增量输出只发 delta（第二次只补 3 passed，不重复整段）
  const outputs = events.filter(
    (event): event is Extract<UcipEvent, { type: 'cli.tool.exec.output' }> =>
      event.type === 'cli.tool.exec.output',
  )
  assert.deepEqual(
    outputs.map((event) => event.chunk),
    ['running tests\n', '3 passed\n'],
  )
  const finished = events.find(
    (event): event is Extract<UcipEvent, { type: 'cli.tool.exec.finished' }> =>
      event.type === 'cli.tool.exec.finished',
  )
  assert.equal(finished?.exit_code, 0)
  assert.equal(finished?.ok, true)
  const diff = events.find(
    (event): event is Extract<UcipEvent, { type: 'cli.file.diff' }> => event.type === 'cli.file.diff',
  )
  assert.equal(diff?.path, 'train.py')
  assert.equal(diff?.action, 'modify')
  assert.equal(acc.cliSessionId, 'th_1')
})

test('ucip: claude 帧 → thinking / TodoWrite→plan / Bash→exec / Edit→diff', () => {
  const acc = createClaudeAccumulator()
  const { events, ucip } = channel()
  const push = (line: string) => consumeClaudeJsonLine(line, acc, { ucip })

  push(
    JSON.stringify({
      type: 'assistant',
      session_id: 'cl_1',
      message: {
        content: [
          { type: 'thinking', thinking: '考虑用 pytest' },
          { type: 'text', text: '开始执行' },
          { type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ content: '跑测试', status: 'in_progress' }] } },
          { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pytest -q' } },
          { type: 'tool_use', id: 't3', name: 'Edit', input: { file_path: 'train.py', old_string: 'a', new_string: 'b' } },
        ],
      },
    }),
  )
  push(
    JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: '3 passed' }] }],
      },
    }),
  )

  const list = types(events)
  assert.ok(list.includes('cli.thinking.delta'))
  assert.ok(list.includes('cli.plan.updated'))
  assert.ok(list.includes('cli.file.diff'))
  const execStarted = events.find(
    (event): event is Extract<UcipEvent, { type: 'cli.tool.exec.started' }> =>
      event.type === 'cli.tool.exec.started',
  )
  assert.equal(execStarted?.command, 'pytest -q')
  const execOutput = events.find(
    (event): event is Extract<UcipEvent, { type: 'cli.tool.exec.output' }> =>
      event.type === 'cli.tool.exec.output',
  )
  assert.equal(execOutput?.chunk, '3 passed')
  const execFinished = events.find(
    (event): event is Extract<UcipEvent, { type: 'cli.tool.exec.finished' }> =>
      event.type === 'cli.tool.exec.finished',
  )
  assert.equal(execFinished?.ok, true)
  assert.equal(acc.cliSessionId, 'cl_1')
})

test('ucip: dsh/vendor 帧 → assistant delta / exec started+finished', () => {
  const acc = createVendorAccumulator()
  const { events, ucip } = channel()
  const push = (line: string) => consumeVendorLine(line, acc, { ucip })

  push('{"type":"session","session_id":"dsh_1"}')
  push('{"type":"delta","text":"正在跑测试"}')
  push('{"type":"tool_call","id":"c1","name":"bash","input":{"command":"pytest -q"},"status":"running"}')
  push('{"type":"tool_call","id":"c1","name":"bash","output":"3 passed","ok":true}')

  const list = types(events)
  assert.ok(list.includes('cli.assistant.delta'))
  assert.ok(list.includes('cli.tool.exec.started'))
  assert.ok(list.includes('cli.tool.exec.finished'))
  assert.equal(acc.cliSessionId, 'dsh_1')
})

test('ucip: 纯函数映射（plan / diff / thinking）兜住各种字段别名', () => {
  assert.deepEqual(planFromCodexItem({ steps: [{ id: 'a', text: '跑实验', status: 'done' }] }), [
    { id: 'a', text: '跑实验', status: 'completed' },
  ])
  assert.deepEqual(planFromClaudeTodoWrite({ todos: [{ content: '写论文', status: 'pending' }] }), [
    { id: 'todo_0', text: '写论文', status: 'pending' },
  ])
  assert.equal(thinkingFromCodexItem({ summary: [{ text: '想一想' }] }), '想一想')
  assert.equal(thinkingFromClaudeBlock({ type: 'thinking', thinking: '嗯' }), '嗯')
  assert.deepEqual(fileDiffFromClaudeTool('Write', { file_path: 'a.py', content: 'print(1)' }), {
    path: 'a.py',
    action: 'create',
    diff: '+print(1)',
  })
  assert.equal(fileDiffFromCodexItem({ path: 'b.py', kind: 'delete' })?.action, 'delete')
  assert.equal(fileDiffFromClaudeTool('Read', { file_path: 'a.py' }), null)
})

// ---------------------------------------------------------------------------
// 会话级优雅中断
// ---------------------------------------------------------------------------

test('interrupt: SIGINT 打断运行中的子进程并标记 interrupted', async () => {
  const script = 'setInterval(() => {}, 1000)'
  const pending = runChildProcess({
    argv: [process.execPath, '-e', script],
    cwd: process.cwd(),
    env: process.env,
    interruptKey: 'ags_interrupt_test',
    interruptGraceMs: 500,
  })
  // 等子进程起来并完成登记
  for (let index = 0; index < 50 && !listInterruptibles().includes('ags_interrupt_test'); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(listInterruptibles().includes('ags_interrupt_test'), true, '子进程应已登记为可中断')
  assert.equal(interruptChild('ags_interrupt_test'), true)

  const result = await pending
  assert.equal(result.interrupted, true)
  assert.equal(result.ok, false)
  assert.equal(listInterruptibles().includes('ags_interrupt_test'), false, '结束后应自动注销')
})

test('interrupt: 未登记 / 已结束的 key 返回 false（幂等）', () => {
  assert.equal(interruptChild('nope'), false)
  assert.equal(interruptChild(''), false)
})
