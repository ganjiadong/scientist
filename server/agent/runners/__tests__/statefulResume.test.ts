/**
 * Phase 2 · 有状态 CLI 会话（原生 resume + 跨 CLI Handoff）单测。
 *
 * 覆盖：
 * 1. `codex` / `claude_code` / `dsh` 的 `resume` 参数构造与「原生会话 id」捕获；
 * 2. `cli_runner_kind` 归属校验（切了 CLI 就不能复用别人的会话 id）；
 * 3. `Handoff Digest` 生成（目标是 user 首条消息；system 不进摘要）；
 * 4. 会话级持久化 `cli_home` 隔离（`<workspace>/.pf/sessions/<id>/cli_home/<kind>`）；
 * 5. 会话记录 ↔ DB 的 `cli_session_id` 落库 / 切引擎清空；
 * 6. 运行时把会话记录里的 `cli_session_id` 注入 step input，并把捕获值回写。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { makeFakeLlm, makeStepInput, makeTempWorkspace } from '../../__tests__/helpers'
import { buildClaudeArgs } from '../claudeCodeRunner'
import { consumeCodexJsonLine, createCodexAccumulator, buildCodexExecArgs } from '../codexRunner'
import { consumeClaudeJsonLine, createClaudeAccumulator } from '../claudeCodeRunner'
import { looksLikeResumeFailure, requestedCliSessionId } from '../cliOutcome'
import { prepareCliRun } from '../cliRun'
import { buildDshArgs } from '../dshRunner'
import { buildHandoffDigest, handoffMessagesOf } from '../handoff'
import { consumeVendorLine, createVendorAccumulator } from '../vendorStream'
import type { AgentStepInput, AgentStepResult } from '../../types'
import type { AgentRunnerConfig } from '../types'
import {
  makeBuild,
  makeRegistry,
  makeRuntime,
  makeSessionDb,
  turnInput,
} from '../../session/__tests__/harness'

// ---------------------------------------------------------------------------
// 1) resume 参数构造
// ---------------------------------------------------------------------------

test('resume: codex exec resume <thread_id> 插在子命令位置', () => {
  const argv = buildCodexExecArgs({
    cwd: '/workspace',
    sandbox: 'workspace_write',
    resumeThreadId: 'th_abc',
    model: 'gpt-5',
  })
  assert.deepEqual(argv.slice(0, 3), ['exec', 'resume', 'th_abc'])
  assert.ok(argv.includes('--json'))
  assert.equal(argv[argv.length - 1], '-')
  // 没有 resume 时不插入子命令
  const fresh = buildCodexExecArgs({ cwd: '/workspace', sandbox: 'workspace_write' })
  assert.deepEqual(fresh.slice(0, 2), ['exec', '--json'])
})

test('resume: claude --resume <session_id>', () => {
  const argv = buildClaudeArgs({ readOnly: false, resumeSessionId: 'sess_42' })
  const index = argv.indexOf('--resume')
  assert.ok(index >= 0)
  assert.equal(argv[index + 1], 'sess_42')
  assert.ok(!buildClaudeArgs({ readOnly: false }).includes('--resume'))
})

test('resume: dsh --resume <session_id>', () => {
  const argv = buildDshArgs({ promptPath: '/w/p.md', resultPath: '/w/r.json', resumeSessionId: 'dsh_7' })
  const index = argv.indexOf('--resume')
  assert.equal(argv[index + 1], 'dsh_7')
  assert.ok(!buildDshArgs({ promptPath: '/w/p.md', resultPath: '/w/r.json' }).includes('--resume'))
})

// ---------------------------------------------------------------------------
// 2) 归属校验 + 续接失败识别
// ---------------------------------------------------------------------------

test('resume: cli_runner_kind 不匹配时忽略旧会话 id（跨 CLI 不复用）', () => {
  assert.equal(requestedCliSessionId({ cli_session_id: 'th_1', cli_runner_kind: 'codex' }, 'codex'), 'th_1')
  assert.equal(requestedCliSessionId({ cli_session_id: 'th_1', cli_runner_kind: 'codex' }, 'claude_code'), null)
  assert.equal(requestedCliSessionId({ cli_session_id: 'th_1' }, 'dsh'), 'th_1')
  assert.equal(requestedCliSessionId({}, 'codex'), null)
  assert.equal(requestedCliSessionId({ cli_session_id: '   ' }, 'codex'), null)
})

test('resume: 续接失败的特征串能识别（用于自动降级新会话）', () => {
  assert.equal(looksLikeResumeFailure('error: no such thread: th_1'), true)
  assert.equal(looksLikeResumeFailure('No conversation found with session ID: abc'), true)
  assert.equal(looksLikeResumeFailure('failed to resume session'), true)
  assert.equal(looksLikeResumeFailure('模型正常输出了一段结果'), false)
  assert.equal(looksLikeResumeFailure(''), false)
})

// ---------------------------------------------------------------------------
// 3) 原生会话 id 捕获
// ---------------------------------------------------------------------------

test('resume: codex thread.started / session.created 捕获 thread_id', () => {
  const acc = createCodexAccumulator()
  consumeCodexJsonLine('{"type":"thread.started","thread_id":"th_777"}', acc, {})
  assert.equal(acc.cliSessionId, 'th_777')

  const acc2 = createCodexAccumulator()
  consumeCodexJsonLine('{"type":"session.created","session":{"id":"sess_888"}}', acc2, {})
  assert.equal(acc2.cliSessionId, 'sess_888')
})

test('resume: claude system / result 帧捕获 session_id', () => {
  const acc = createClaudeAccumulator()
  consumeClaudeJsonLine('{"type":"system","subtype":"init","session_id":"cl_1"}', acc, {})
  assert.equal(acc.cliSessionId, 'cl_1')
  consumeClaudeJsonLine('{"type":"result","result":"done","session_id":"cl_2"}', acc, {})
  assert.equal(acc.cliSessionId, 'cl_2')
})

test('resume: dsh/vendor 帧捕获 session_id（顶层或 session 子对象）', () => {
  const acc = createVendorAccumulator()
  consumeVendorLine('{"type":"session","session_id":"dsh_1"}', acc, {})
  assert.equal(acc.cliSessionId, 'dsh_1')
  consumeVendorLine('{"type":"init","session":{"id":"dsh_2"}}', acc, {})
  assert.equal(acc.cliSessionId, 'dsh_2')
})

// ---------------------------------------------------------------------------
// 4) Handoff Digest
// ---------------------------------------------------------------------------

test('handoff: 摘要含目标 / 引擎切换 / 最近对话，且不含 system', () => {
  const messages = handoffMessagesOf([
    { role: 'system', content: '你是编码 Agent。' },
    { role: 'user', content: '实现一个 torch 训练脚本并跑通 1 个 epoch。' },
    { role: 'assistant', content: '已完成 train.py，AUC=0.81。' },
  ])
  assert.equal(messages.length, 2, 'system 不进摘要')

  const digest = buildHandoffDigest({
    sessionId: 'ags_1',
    fromKind: 'codex',
    toKind: 'claude_code',
    roleId: 'subset_coder',
    messages,
    workspaceRoot: null,
    now: () => '2024-01-01T00:00:00.000Z',
  })
  assert.match(digest.digest, /Handoff Digest/)
  assert.match(digest.digest, /`codex`/)
  assert.match(digest.digest, /`claude_code`/)
  assert.match(digest.goal, /torch 训练脚本/)
  assert.match(digest.digest, /AUC=0\.81/)
  assert.equal(digest.recent_count, 2)
  assert.equal(digest.git_status, '', '没有工作区时跳过 git 段')
})

// ---------------------------------------------------------------------------
// 5) 会话级持久化 cli_home 隔离
// ---------------------------------------------------------------------------

function cliInput(temp: ReturnType<typeof makeTempWorkspace>, extra: Partial<AgentStepInput> = {}): AgentStepInput {
  return makeStepInput(temp, makeFakeLlm([{ text: 'unused' }]), extra)
}

const HOST_CONFIG: AgentRunnerConfig = { kind: 'codex', execution_target: 'host_workspace' }

test('cli_home: 有 sessionId 时落在 <workspace>/.pf/sessions/<id>/cli_home/<kind>', () => {
  const temp = makeTempWorkspace()
  try {
    const input = cliInput(temp, { sessionId: 'ags_abc' })
    const ctx = prepareCliRun(input, HOST_CONFIG, 'step_1')
    const home = ctx.sessionHome('codex')
    assert.ok(home)
    const rel = path.relative(temp.workspace.rootDir, home!.hostDir).replace(/\\/g, '/')
    assert.equal(rel, '.pf/sessions/ags_abc/cli_home/codex')
    // claude / dsh 各自独立目录（互不污染原生会话文件）
    assert.notEqual(ctx.sessionHome('claude_code')!.hostDir, home!.hostDir)
    ctx.cleanup()
  } finally {
    temp.cleanup()
  }
})

test('cli_home: 没有 sessionId → null（回落临时目录，跑完即删）', () => {
  const temp = makeTempWorkspace()
  try {
    const ctx = prepareCliRun(cliInput(temp), HOST_CONFIG, 'step_1')
    assert.equal(ctx.sessionHome('codex'), null)
    ctx.cleanup()
  } finally {
    temp.cleanup()
  }
})

test('cli_home: in_container 时 CLI 视角是 /workspace 路径', () => {
  const temp = makeTempWorkspace()
  try {
    const input = cliInput(temp, {
      sessionId: 'ags_container',
      run: {
        run_id: 'run_test',
        project_id: 'proj_test',
        session_id: 'sess_test',
        stage: 2,
        container_ref: 'pf-proj-1',
      },
    })
    const ctx = prepareCliRun(input, { kind: 'codex', execution_target: 'in_container' }, 'step_1')
    const home = ctx.sessionHome('codex')
    assert.ok(home)
    assert.equal(home!.cliDir.startsWith('/workspace/.pf/sessions/'), true)
    ctx.cleanup()
  } finally {
    temp.cleanup()
  }
})

// ---------------------------------------------------------------------------
// 6) 会话记录 ↔ DB
// ---------------------------------------------------------------------------

test('registry: cli_session_id 落库，切引擎时清空', () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    const session = registry.create({ projectId: 'proj', roleId: 'subset_coder', stage: 2, mode: 'standalone' })
    assert.equal(session.cli_session_id, null)

    registry.setCliSession(session.id, { cliSessionId: 'th_1', cliRunnerKind: 'codex' })
    const reloaded = registry.load(session.id)
    assert.equal(reloaded?.cli_session_id, 'th_1')
    assert.equal(reloaded?.cli_runner_kind, 'codex')

    // 切引擎：清空原生会话 id（别人的 thread id 拿给新 CLI 没有意义）
    registry.setRunnerConfig(session.id, { kind: 'claude_code' }, { clearCliSession: true })
    const switched = registry.load(session.id)
    assert.equal(switched?.cli_session_id, null)
    assert.equal(switched?.cli_runner_kind, null)
    assert.equal(switched?.runner_config?.kind, 'claude_code')
  } finally {
    temp.cleanup()
  }
})

test('runtime: 会话记录的 cli_session_id 注入 step input，并把捕获值回写', async () => {
  const temp = makeSessionDb()
  try {
    const registry = makeRegistry(temp.db)
    const session = registry.create({ projectId: 'proj', roleId: 'subset_coder', stage: 2, mode: 'standalone' })
    registry.setCliSession(session.id, { cliSessionId: 'th_old', cliRunnerKind: 'codex' })

    const seen: Array<string | null | undefined> = []
    const { runtime } = makeRuntime(registry, {
      runStep: async (input: AgentStepInput): Promise<AgentStepResult> => {
        seen.push(input.cli_session_id)
        assert.equal(input.cli_runner_kind, 'codex')
        return {
          finished: true,
          finalPayload: null,
          toolCalls: [],
          usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 },
          turns: 1,
          finish_reason: 'self_stop',
          transcript: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: input.instruction },
            { role: 'assistant', content: 'ok' },
          ],
          usageDelta: { input_tokens: 1, output_tokens: 1, tool_calls: 0, wall_ms: 1 },
          nextState: 'idle',
          // CLI 本轮捕获到的（新）原生会话 id：runtime 必须回写
          cli_session_id: 'th_new',
          cli_runner_kind: 'codex',
        }
      },
    })

    const result = await runtime.executeTurn(session.id, {
      memoryQueue: [turnInput('in_1', '继续')],
      build: makeBuild({ instruction: '继续' }),
    })
    assert.equal(seen[0], 'th_old', '上一轮的 cli_session_id 应注入本步')
    assert.equal(result.status, 'idle')
    const reloaded = registry.load(session.id)
    assert.equal(reloaded?.cli_session_id, 'th_new', '本步捕获的 id 应回写会话记录')
    assert.equal(reloaded?.cli_runner_kind, 'codex')
  } finally {
    temp.cleanup()
  }
})
