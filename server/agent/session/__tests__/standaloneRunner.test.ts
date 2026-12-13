/**
 * Runner 层 · 独立（`standalone`）Agent 会话接外部 CLI —— 离线端到端
 *
 * 锁死的语义：
 * 1. `POST /agent-sessions` 可显式绑定 `runner`，落库到 `agent_sessions.runner_config_json`，
 *    并在 `SessionView` 透出 `runner_kind` / `execution_target`；
 * 2. 生效 Runner 非 `builtin` 时，turn 交给 `runStepWithRunner`（这里用 `custom_cli` 冒充外部 CLI：
 *    真子进程 + 真 `result.json`），transcript 与 usage 照旧落库；
 * 3. 没绑 Runner（也没有全局路由）时仍是 `builtin`，走注入的旧内核，行为与改造前一致。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { makeTempWorkspace } from '../../__tests__/helpers'
import type { AgentRunnerConfig } from '../../runners/types'
import type { AgentStepInput } from '../../types'
import type { SessionStepBuilder } from '../manager'
import { makeSessionDb, makeSessionManager } from './harness'

/** 冒充外部 CLI：读 prompt、写 result.json、往 stdout 打一行完成语 */
const MOCK_CLI = String.raw`
const fs = require('node:fs')
const promptFile = process.argv[2]
const outputFile = process.argv[3]
const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf8') : ''
fs.writeFileSync(outputFile, JSON.stringify({ summary: '来自 standalone 的 custom_cli', prompt_chars: prompt.length }))
console.log('mock custom cli 完成')
`

/** 真工作区（CLI 需要可写的 `<root>/.pf/runs/...`），角色 schema 宽松到"任意对象" */
function makeCliBuildStep(rootDir: string): SessionStepBuilder {
  return (ctx) => {
    const derived = ctx.pendingInput
      .map((item) => String(item.text ?? '').trim())
      .filter((text) => text.length > 0)
      .join('\n\n')
    return {
      run: { run_id: 'run_test', project_id: 'proj_test', session_id: ctx.session.id, stage: 2 },
      role: {
        role_id: ctx.session.role_id,
        group: 'coding',
        system_prompt: '你是 Paper Factory 的编码 Agent。',
        output_schema: { type: 'object', additionalProperties: true },
      },
      instruction: derived || '调试会话：先看一遍工作区。',
      context: { digest: '' },
      budget: {
        maxTurns: 8,
        maxToolCalls: 20,
        maxWallClockMs: 60_000,
        maxToolOutputBytes: 4096,
        maxConsecutiveFailures: 5,
        continuationMax: 1,
        goalContinuationMax: 1,
      },
      signal: ctx.signal,
      policy: { check: () => ({ decision: 'allow' }) },
      cfg: {
        provider: 'openai',
        base_url: 'http://127.0.0.1:9/v1',
        api_key: 'test-key',
        model: 'fake-model',
        timeout_sec: 5,
      },
      workspace: { rootDir } as unknown as AgentStepInput['workspace'],
      historySeed: ctx.historySeed,
      pendingInput: ctx.pendingInput,
      sessionId: ctx.session.id,
    }
  }
}

function writeMockCli(rootDir: string): string {
  const scriptPath = path.join(rootDir, 'mock-cli.cjs')
  fs.writeFileSync(scriptPath, MOCK_CLI, 'utf8')
  return scriptPath
}

function customCliConfig(scriptPath: string): AgentRunnerConfig {
  return {
    kind: 'custom_cli',
    execution_target: 'host_workspace',
    command_template: `"${process.execPath}" "${scriptPath}" {{prompt_file}} {{output_file}}`,
  }
}

/** 递归找 CLI 写出的 result.json */
function findResultJson(rootDir: string): string[] {
  const found: string[] = []
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.name === 'result.json') found.push(abs)
    }
  }
  walk(path.join(rootDir, '.pf', 'runs'))
  return found
}

test('standalone 会话显式绑定 custom_cli：turn 走外部 CLI，transcript / payload 落库', async () => {
  const tempDb = makeSessionDb('pf-standalone-runner-')
  const temp = makeTempWorkspace()
  try {
    const scriptPath = writeMockCli(temp.root)
    const { manager, fake } = makeSessionManager(tempDb.db, {
      buildStep: makeCliBuildStep(temp.root),
    })
    const session = await manager.createSession({
      projectId: 'proj_test',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
      runnerConfig: customCliConfig(scriptPath),
    })

    // 1. 会话记录与视图都透出 Runner
    const row = tempDb.db.loadAgentSession(session.id)
    assert.ok(row?.runner_config_json?.includes('custom_cli'), 'runner 必须落库到 agent_sessions')
    const beforeView = manager.sessionView(manager.requireSession(session.id))
    assert.equal(beforeView.runner_kind, 'custom_cli')
    assert.equal(beforeView.execution_target, 'host_workspace')

    // 2. 真跑一轮：外部 CLI（子进程）而不是内置循环
    manager.sendInput(session.id, { text: '把 workspace/train.py 的优化器换成 AdamW' })
    await manager.waitForIdle(session.id)

    const reloaded = manager.requireSession(session.id)
    assert.equal(reloaded.status, 'idle')
    assert.equal(reloaded.turn_count, 1)
    assert.equal(fake.calls.length, 0, '生效 Runner 非 builtin 时不得再调内置内核')

    // 3. transcript 落库（含 CLI 的 stdout 尾巴），语义与 builtin 一致
    const messages = tempDb.db.listAgentMessages(session.id, { limit: 100 })
    assert.ok(messages.length > 0, 'agent_messages 应当有本轮增量')
    assert.ok(
      messages.every((message) => message.role !== 'system'),
      'system 不落库（与 builtin 一致）',
    )
    const joined = messages.map((message) => message.content).join('\n')
    assert.match(joined, /mock custom cli 完成/)

    // 4. usage 字段照旧落库（custom_cli 不解析 token → 0，但结构必须是数字）
    assert.equal(typeof reloaded.usage.input_tokens, 'number')
    assert.equal(typeof reloaded.usage.output_tokens, 'number')

    // 5. CLI 契约：result.json 真的写出来了，且内容是合法结构化交付
    const results = findResultJson(temp.root)
    assert.ok(results.length > 0, 'custom_cli 应当把结果写到 .pf/runs/.../result.json')
    const payload = JSON.parse(fs.readFileSync(results[0]!, 'utf8')) as Record<string, unknown>
    assert.equal(payload.summary, '来自 standalone 的 custom_cli')
  } finally {
    temp.cleanup()
    tempDb.cleanup()
  }
})

test('standalone 未绑定 Runner：仍是 builtin（旧内核，与改造前一致）', async () => {
  const tempDb = makeSessionDb('pf-standalone-builtin-')
  try {
    const { manager, fake } = makeSessionManager(tempDb.db)
    const session = await manager.createSession({
      projectId: 'proj_test',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })

    const view = manager.sessionView(manager.requireSession(session.id))
    assert.equal(view.runner_kind, 'builtin')
    assert.equal(view.execution_target, 'host_workspace')
    assert.equal(tempDb.db.loadAgentSession(session.id)?.runner_config_json ?? null, null)

    manager.sendInput(session.id, { text: '先看一遍工作区' })
    await manager.waitForIdle(session.id)

    assert.equal(fake.calls.length, 1, 'builtin 路径必须走注入的内置内核')
    const reloaded = manager.requireSession(session.id)
    assert.equal(reloaded.status, 'idle')
    assert.equal(reloaded.turn_count, 1)
  } finally {
    tempDb.cleanup()
  }
})

test('standalone 未显式绑定但全局路由解析出 codex：视图透出 runner_kind=codex', async () => {
  const tempDb = makeSessionDb('pf-standalone-route-')
  try {
    const { manager } = makeSessionManager(tempDb.db, {
      deps: {
        resolveSessionRunner: () => ({ kind: 'codex', execution_target: 'in_container' }),
      },
    })
    const session = await manager.createSession({
      projectId: 'proj_test',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })

    const view = manager.sessionView(manager.requireSession(session.id))
    assert.equal(view.runner_kind, 'codex')
    assert.equal(view.execution_target, 'in_container')
    // 显式绑定优先：路由只是兜底，不该反写会话记录
    assert.equal(tempDb.db.loadAgentSession(session.id)?.runner_config_json ?? null, null)
  } finally {
    tempDb.cleanup()
  }
})
