/**
 * Runner 层 · 外部 CLI 端到端（离线）
 *
 * 用**临时 node 脚本**冒充 codex / claude / 任意 CLI（不要求真机安装），验证：
 * - Codex：`--json` JSONL 流 → onEvent / onToken / tool_calls / usage，并从 `result.json` 收结果；
 * - Claude Code：`stream-json` → usage 提取 + 最终文本；
 * - Custom CLI：`command_template` 占位符替换 + 流式 stdout/stderr；
 * - 只读角色的沙箱 / 工具白名单参数；
 * - `AbortSignal` 取消（SIGTERM → 退出）与墙钟超时。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { AgentEvent } from '../../types'
import { makeFakeLlm, makeStepInput, makeTempWorkspace, type TempWorkspace } from '../../__tests__/helpers'
import { buildClaudeArgs } from '../claudeCodeRunner'
import { buildCodexExecArgs, codexRunner } from '../codexRunner'
import { claudeCodeRunner } from '../claudeCodeRunner'
import { renderCommandTemplate, customCliRunner } from '../customCliRunner'

const SCHEMA = {
  type: 'object',
  additionalProperties: true,
  required: ['summary'],
  properties: { summary: { type: 'string' } },
}

/** 冒充 CLI 的脚本：`node mock-cli.cjs <mode> [真实 argv...]` */
const MOCK_SCRIPT = String.raw`
const fs = require('node:fs')
const path = require('node:path')

const mode = process.argv[2] || 'codex'
const argv = process.argv.slice(3)
const cwd = process.cwd()

function findResultPath() {
  const runsDir = path.join(cwd, '.pf', 'runs')
  const runId = fs.readdirSync(runsDir)[0]
  const stepsDir = path.join(runsDir, runId, 'steps')
  const stepKey = fs.readdirSync(stepsDir)[0]
  return path.join(stepsDir, stepKey, 'result.json')
}

function writeResult(payload) {
  const target = findResultPath()
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, JSON.stringify(payload), 'utf8')
}

function recordArgv() {
  fs.writeFileSync(path.join(cwd, 'mock-argv.json'), JSON.stringify({ mode, argv }), 'utf8')
}

let stdin = ''
process.stdin.on('data', (chunk) => { stdin += chunk })
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(cwd, 'mock-prompt.md'), stdin, 'utf8')
  if (mode === 'codex') {
    recordArgv()
    writeResult({ summary: '来自 mock codex' })
    const lines = [
      { type: 'thread.started' },
      { type: 'turn.started' },
      {
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'command_execution',
          command: ['bash', '-lc', 'ls'],
          aggregated_output: 'workspace',
          exit_code: 0,
          status: 'completed',
        },
      },
      { type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: '已完成，结果写在 result.json' } },
      { type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 5 } },
    ]
    process.stdout.write(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    return
  }
  if (mode === 'claude') {
    recordArgv()
    writeResult({ summary: '来自 mock claude' })
    const lines = [
      { type: 'system', subtype: 'init', session_id: 'mock' },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '我先读一下代码。' },
            { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'train.py' } },
          ],
          usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 3 },
        },
      },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } },
      {
        type: 'result',
        subtype: 'success',
        result: '已完成，结果写在 result.json',
        usage: { input_tokens: 11, output_tokens: 7 },
      },
    ]
    process.stdout.write(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    return
  }
  if (mode === 'custom') {
    recordArgv()
    const outFile = process.env.PF_OUTPUT_FILE
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify({ summary: '来自 mock custom cli' }), 'utf8')
    process.stdout.write('自定义 CLI 正在处理…\n')
    process.stderr.write('自定义 CLI 的诊断输出\n')
    return
  }
  if (mode === 'sleep') {
    recordArgv()
    process.stdout.write('started\n')
    setInterval(() => {}, 1000)
    return
  }
})
`

function writeMockScript(root: string): string {
  const file = path.join(root, 'mock-cli.cjs')
  fs.writeFileSync(file, MOCK_SCRIPT, 'utf8')
  return file
}

/** 用 `node <script> <mode>` 作为 `binary`（runners 支持带参数前缀的 binary） */
function mockBinary(scriptPath: string, mode: string): string {
  return `"${process.execPath}" "${scriptPath}" ${mode}`
}

function makeInput(temp: TempWorkspace, overrides: Parameters<typeof makeStepInput>[2] = {}) {
  const llm = makeFakeLlm([{ text: 'should-not-be-called' }])
  return makeStepInput(temp, llm, {
    role: {
      role_id: 'subset_coder',
      group: 'coding',
      system_prompt: '你是编码 Agent。',
      output_schema: SCHEMA,
      temperature: 0,
    },
    cfg: { provider: 'openai', base_url: 'http://127.0.0.1:8000/v1', api_key: '', model: 'local-model', timeout_sec: 60 },
    ...overrides,
  })
}

function readArgv(temp: TempWorkspace): string[] {
  const file = path.join(temp.root, 'mock-argv.json')
  if (!fs.existsSync(file)) return []
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { argv: string[] }).argv
}

test('cliRunners: Codex JSONL 流 → 事件 / tool_calls / usage + result.json 收结果', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const events: AgentEvent[] = []
    const tokens: string[] = []
    const input = makeInput(temp, {
      onEvent: (event) => events.push(event),
      onToken: (chunk) => tokens.push(chunk),
    })
    const result = await codexRunner.run(input, { kind: 'codex', execution_target: 'host_workspace', binary: mockBinary(script, 'codex') })

    assert.equal(result.finished, true, `应成功交付（error=${result.error?.message ?? 'none'}）`)
    assert.equal(result.finalPayload?.summary, '来自 mock codex')
    assert.equal(result.finish_reason, 'submit_result')
    assert.equal(result.nextState, 'idle')
    assert.equal(result.usage.input_tokens, 120)
    assert.equal(result.usage.output_tokens, 30)
    assert.equal(result.usage.cached_input_tokens, 5)
    assert.equal(result.toolCalls.length, 1)
    assert.equal(result.toolCalls[0].name, 'shell')
    assert.ok(events.some((event) => event.type === 'tool_call_started'))
    assert.ok(events.some((event) => event.type === 'tool_call_finished'))
    assert.ok(tokens.join('').includes('已完成'))
    assert.match(result.last_text ?? '', /result\.json/)

    // Prompt 走 stdin，且 argv 带上非交互参数
    const prompt = fs.readFileSync(path.join(temp.root, 'mock-prompt.md'), 'utf8')
    assert.match(prompt, /# Paper Factory · 外部 Agent 任务包/)
    const argv = readArgv(temp)
    assert.deepEqual(argv.slice(0, 2), ['exec', '--json'])
    assert.ok(argv.includes('--cd'))
    assert.ok(argv.includes('--ask-for-approval'))
    assert.equal(argv[argv.indexOf('--ask-for-approval') + 1], 'never')
    assert.equal(argv[argv.indexOf('--sandbox') + 1], 'workspace-write', '写角色默认 workspace-write')
    assert.equal(argv[argv.length - 1], '-', 'Prompt 从 stdin 读')
    // 写入关系：transcript 含 user/assistant 两条（会话层能落库）
    assert.equal(result.transcript.length, 2)
    assert.equal(result.transcript[0].role, 'user')
  } finally {
    temp.cleanup()
  }
})

test('cliRunners: 只读角色 → Codex --sandbox read-only / Claude --allowedTools Read,Grep,Glob', async () => {
  const codexArgs = buildCodexExecArgs({ cwd: '/tmp/ws', sandbox: 'read_only', model: 'm' })
  assert.equal(codexArgs[codexArgs.indexOf('--sandbox') + 1], 'read-only')

  const claudeReadOnly = buildClaudeArgs({ readOnly: true })
  assert.ok(claudeReadOnly.includes('--allowedTools'))
  assert.equal(claudeReadOnly[claudeReadOnly.indexOf('--allowedTools') + 1], 'Read,Grep,Glob')
  assert.equal(claudeReadOnly.includes('--permission-mode'), false)

  // 带 MCP 配置时：内置只读工具 + 平台只读 MCP 工具合并，且不含会写工作区的 pf_share_pull
  const mcpConfigPath = '/workspace/.pf/sessions/ags_1/cli_home/claude_code/mcp-config.json'
  const claudeReadOnlyMcp = buildClaudeArgs({ readOnly: true, mcpConfigPath })
  const allowed = claudeReadOnlyMcp[claudeReadOnlyMcp.indexOf('--allowedTools') + 1]
  assert.equal(claudeReadOnlyMcp[claudeReadOnlyMcp.indexOf('--mcp-config') + 1], mcpConfigPath)
  assert.ok(allowed.startsWith('Read,Grep,Glob,'))
  for (const tool of [
    'mcp__paper_factory__pf_submit_result',
    'mcp__paper_factory__pf_get_stage_context',
    'mcp__paper_factory__pf_report_blocked',
  ]) {
    assert.ok(allowed.split(',').includes(tool), `--allowedTools 缺少 ${tool}：${allowed}`)
  }
  assert.equal(allowed.includes('pf_share_pull'), false, '只读白名单不得放行 pf_share_pull')
  assert.equal(claudeReadOnlyMcp.includes('--permission-mode'), false)

  const claudeWrite = buildClaudeArgs({ readOnly: false, model: 'sonnet' })
  assert.equal(claudeWrite[claudeWrite.indexOf('--permission-mode') + 1], 'bypassPermissions')
  assert.ok(claudeWrite.includes('--output-format'))
  assert.equal(claudeWrite[claudeWrite.indexOf('--output-format') + 1], 'stream-json')

  // 端到端确认只读角色的实际 argv（role=subset_critic 是 read_only 档）
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const input = makeInput(temp, {
      role: {
        role_id: 'subset_critic',
        group: 'review',
        system_prompt: '你是只读评审。',
        output_schema: SCHEMA,
      },
    })
    const result = await codexRunner.run(input, { kind: 'codex', execution_target: 'host_workspace', binary: mockBinary(script, 'codex') })
    assert.equal(result.finished, true)
    const argv = readArgv(temp)
    assert.equal(argv[argv.indexOf('--sandbox') + 1], 'read-only')
  } finally {
    temp.cleanup()
  }
})

test('cliRunners: Claude Code stream-json → usage 提取 + 最终文本 + tool 事件', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const events: AgentEvent[] = []
    const input = makeInput(temp, { onEvent: (event) => events.push(event), sessionId: 'ags_claude_home' })
    const result = await claudeCodeRunner.run(input, {
      kind: 'claude_code',
      execution_target: 'host_workspace',
      binary: mockBinary(script, 'claude'),
    })

    assert.equal(result.finished, true, `应成功交付（error=${result.error?.message ?? 'none'}）`)
    assert.equal(result.finalPayload?.summary, '来自 mock claude')
    assert.equal(result.usage.input_tokens, 22, 'assistant + result 两次 usage 累加')
    assert.equal(result.usage.output_tokens, 14)
    assert.equal(result.usage.cached_input_tokens, 3)
    assert.equal(result.toolCalls.length, 1)
    assert.equal(result.toolCalls[0].name, 'Read')
    assert.ok(events.some((event) => event.type === 'tool_call_finished'))
    assert.match(result.last_text ?? '', /result\.json/)

    const argv = readArgv(temp)
    assert.equal(argv[0], '-p')
    assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'bypassPermissions')

    // 非交互首次调用也必须预置 .claude.json（跳过 onboarding / 目录信任确认）
    const onboardingPath = path.join(
      temp.root,
      '.pf',
      'sessions',
      'ags_claude_home',
      'cli_home',
      'claude_code',
      '.claude.json',
    )
    assert.ok(fs.existsSync(onboardingPath), '持久化 cli_home 应写入 .claude.json')
    const onboarding = JSON.parse(fs.readFileSync(onboardingPath, 'utf8')) as {
      hasCompletedOnboarding?: boolean
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>
    }
    assert.equal(onboarding.hasCompletedOnboarding, true)
    assert.equal(onboarding.projects?.['/workspace']?.hasTrustDialogAccepted, true)
    assert.equal(fs.readFileSync(onboardingPath, 'utf8').includes('pf_gw_'), false, '不得写入令牌')
  } finally {
    temp.cleanup()
  }
})

test('cliRunners: Custom CLI 命令模板占位符 + 流式 stdout/stderr', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const tokens: string[] = []
    const input = makeInput(temp, { onToken: (chunk) => tokens.push(chunk) })
    const template = `"${process.execPath}" "${script}" custom --prompt {{prompt_file}} --out {{output_file}} --model {{model}}`
    const rendered = renderCommandTemplate(template, {
      prompt_file: '/ws/.pf/runs/r1/steps/s1/prompt.md',
      output_file: '/ws/.pf/runs/r1/steps/s1/result.json',
      model: 'local-model',
    })
    assert.match(rendered, /--out \/ws\/\.pf\/runs\/r1\/steps\/s1\/result\.json/)
    // 含空格的路径必须自动加引号（否则 shell 会拆成两个参数）
    const spaced = renderCommandTemplate('run --out {{output_file}}', {
      output_file: '/ws/my workspace/.pf/runs/r1/result.json',
    })
    assert.equal(spaced, 'run --out "/ws/my workspace/.pf/runs/r1/result.json"')
    assert.equal(rendered.includes('{{'), false)

    const result = await customCliRunner.run(input, {
      kind: 'custom_cli',
      execution_target: 'host_workspace',
      command_template: template,
    })
    assert.equal(result.finished, true, `应成功交付（error=${result.error?.message ?? 'none'}）`)
    assert.equal(result.finalPayload?.summary, '来自 mock custom cli')
    assert.ok(tokens.join('').includes('自定义 CLI 正在处理'))
    assert.ok(tokens.join('').includes('诊断输出'), 'stderr 也要实时转发')
    const argv = readArgv(temp)
    assert.ok(argv.includes('--prompt'))
    assert.ok(argv.includes('--out'))
    assert.ok(argv[argv.indexOf('--model') + 1] === 'local-model')
  } finally {
    temp.cleanup()
  }
})

test('cliRunners: AbortSignal 取消 → 优雅终止并返回 aborted', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const controller = new AbortController()
    const input = makeInput(temp, { signal: controller.signal })
    const started = Date.now()
    const pending = codexRunner.run(input, { kind: 'codex', execution_target: 'host_workspace', binary: mockBinary(script, 'sleep') })
    setTimeout(() => controller.abort(), 200)
    const result = await pending
    const elapsed = Date.now() - started
    assert.equal(result.finished, false)
    assert.equal(result.nextState, 'failed')
    assert.equal(result.error?.kind, 'aborted')
    assert.ok(elapsed < 15_000, `应在中止后迅速返回（实际 ${elapsed}ms）`)
  } finally {
    temp.cleanup()
  }
})

test('cliRunners: 墙钟超时 → budget / wall_clock（与内置循环的预算语义一致）', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const input = makeInput(temp, {
      budget: {
        maxTurns: 1,
        maxToolCalls: 1,
        maxWallClockMs: 300,
        maxToolOutputBytes: 1024,
        maxConsecutiveFailures: 1,
        continuationMax: 0,
        goalContinuationMax: 0,
      },
    })
    const result = await codexRunner.run(input, { kind: 'codex', execution_target: 'host_workspace', binary: mockBinary(script, 'sleep') })
    assert.equal(result.finished, false)
    assert.equal(result.error?.kind, 'budget')
    assert.equal(result.error?.budget_stop?.key, 'wall_clock')
  } finally {
    temp.cleanup()
  }
})

test('cliRunners: 二进制不存在 → 标准失败结果（不抛异常）', async () => {
  const temp = makeTempWorkspace()
  try {
    const input = makeInput(temp)
    const result = await codexRunner.run(input, {
      kind: 'codex',
      execution_target: 'host_workspace',
      binary: path.join(temp.root, 'definitely-not-here.sh'),
    })
    assert.equal(result.finished, false)
    assert.equal(result.nextState, 'failed')
    assert.equal(result.error?.kind, 'llm')
    assert.ok(String(result.error?.message ?? '').length > 0)
  } finally {
    temp.cleanup()
  }
})
