/**
 * Runner 层 · 独立（`standalone`）Agent 会话接外部 CLI —— 离线端到端
 *
 * 锁死的语义：
 * 1. `POST /agent-sessions` 可显式绑定 `runner`，落库到 `agent_sessions.runner_config_json`，
 *    并在 `SessionView` 透出 `runner_kind` / `execution_target`；
 * 2. **CLI-Only**：每个 turn 都交给 `runStepWithRunner`（这里用 `custom_cli` 冒充外部 CLI：
 *    真子进程 + 真 `result.json`），transcript 与 usage 照旧落库；
 * 3. 没绑 Runner 时用默认引擎 `claude_code` + `in_container`；没有容器就**显式失败**，
 *    绝不偷偷回落到进程内循环（该循环已随 builtin Runner 一起移除）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { FAKE_CFG, makeTempWorkspace } from '../../__tests__/helpers'
import { containerRefFromMountSession } from '../../../pipeline/runnerIntegration'
import type { AgentRunnerConfig } from '../../runners/types'
import type { AgentStepInput } from '../../types'
import type { SessionStepBuilder } from '../manager'
import { ScientistStore, type StoredSession } from '../../../store'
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
function makeCliBuildStep(
  rootDir: string,
  options: { llmCall?: AgentStepInput['llmCall']; runId?: string } = {},
): SessionStepBuilder {
  return (ctx) => {
    const derived = ctx.pendingInput
      .map((item) => String(item.text ?? '').trim())
      .filter((text) => text.length > 0)
      .join('\n\n')
    return {
      // 真实宿主用 `standalone:<session_id>` 作 run_id（Prompt/收口据此判定"自由对话"）
      run: {
        run_id: options.runId ?? `standalone:${ctx.session.id}`,
        project_id: 'proj_test',
        session_id: ctx.session.id,
        stage: 2,
      },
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
      ...(options.llmCall ? { llmCall: options.llmCall } : {}),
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
      runnerExec: 'real',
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
    assert.equal(fake.calls.length, 0, 'CLI-Only：本 turn 必须走外部 CLI，不得调用注入的内核替身')

    // 3. transcript 落库（含 CLI 的 stdout 尾巴），语义与内置循环时期一致
    const messages = tempDb.db.listAgentMessages(session.id, { limit: 100 })
    assert.ok(messages.length > 0, 'agent_messages 应当有本轮增量')
    assert.ok(
      messages.every((message) => message.role !== 'system'),
      'system 不落库',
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

test('standalone 未绑定 Runner：默认引擎 claude_code + in_container，没有容器时显式失败（不再走内置内核）', async () => {
  const tempDb = makeSessionDb('pf-standalone-default-')
  try {
    // `runnerExec: 'real'` = 真的走 runStepWithRunner（默认引擎 claude_code + in_container，没有容器 → 显式失败）
    const { manager, fake } = makeSessionManager(tempDb.db, { runnerExec: 'real' })
    const session = await manager.createSession({
      projectId: 'proj_test',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })

    const view = manager.sessionView(manager.requireSession(session.id))
    assert.equal(view.runner_kind, 'claude_code', '缺省引擎是 claude_code（CLI-Only）')
    assert.equal(view.execution_target, 'in_container', '缺省执行位置是项目容器内')
    assert.equal(tempDb.db.loadAgentSession(session.id)?.runner_config_json ?? null, null)

    manager.sendInput(session.id, { text: '先看一遍工作区' })
    await manager.waitForIdle(session.id)

    assert.equal(fake.calls.length, 0, 'CLI-Only：不得回落到进程内循环')
    const reloaded = manager.requireSession(session.id)
    assert.equal(reloaded.turn_count, 1)
    // 没有关联容器 → Runner 显式失败（绝不静默降级到宿主机 / 内置循环）
    assert.equal(reloaded.status, 'failed')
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

// ---------------------------------------------------------------------------
// 容器引用回归：`sess_...` 必须被解析成真实 Docker 容器名/ID
// ---------------------------------------------------------------------------

test('容器引用解析：挂载会话 `sess_...` → 真实容器名（不是 `sess_...`）', () => {
  const ref = containerRefFromMountSession({
    id: 'sess_123',
    status: 'running',
    container_id: 'docker_9f1c',
    effective_config: { container_name: 'pf_proj_1' },
  })
  assert.ok(ref, '运行中的挂载会话必须解析出容器引用')
  assert.equal(ref?.ref, 'pf_proj_1', '名字优先')
  assert.notEqual(ref?.ref, 'sess_123', '`sess_...` 不是 Docker 引用')
  assert.equal(ref?.container_name, 'pf_proj_1')
  assert.equal(ref?.container_id, 'docker_9f1c')

  // 只有 Docker ID 时退回 ID
  assert.equal(
    containerRefFromMountSession({ id: 'sess_9', status: 'running', container_id: 'docker_abc' })?.ref,
    'docker_abc',
  )
  // 未运行且没有 Docker 引用 → null（由 Runner 显式报错，绝不降级到宿主机）
  assert.equal(
    containerRefFromMountSession({ id: 'sess_9', status: 'stopped', container_id: null }),
    null,
  )
  assert.equal(containerRefFromMountSession(null), null)
})

test('standalone：`agent_sessions.container_id = sess_123` 时，run.container_ref 是容器名而非 sess_123', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-standalone-ref-'))
  const previous = process.env.PAPER_FACTORY_ROOT_DIR
  process.env.PAPER_FACTORY_ROOT_DIR = dir
  let store: ScientistStore | null = null
  try {
    store = new ScientistStore(dir)
    const project = await store.createProject({ name: '容器引用回归', auto_start: false } as never)
    // 挂载会话（store 内部用 `sess_...` 标识；真实容器名在 effective_config 里）
    store.sessions.set('sess_123', {
      id: 'sess_123',
      project_id: project.id,
      source_proposal_id: null,
      parent_exp_id: null,
      pipeline_run_id: null,
      container_id: 'docker_9f1c',
      status: 'running',
      workspace_path: dir,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      effective_config: { container_name: 'pf_proj_1' },
      gpu_ids: [],
      allow_shell: true,
      workspace: { listRawFiles: () => [] },
    } as unknown as StoredSession)

    // 端点配置不在本测试范围内：只桩掉角色解析
    const stubbed = store as unknown as {
      resolveRoleExecution: () => unknown
      buildStandaloneStepInput: (ctx: unknown) => AgentStepInput
    }
    stubbed.resolveRoleExecution = () => ({
      binding: {
        role_id: 'subset_coder',
        display_name: 'Subset Coder',
        stage: 2,
        group: 'coding',
        llm_profile_name: 'fake',
        model: 'fake-model',
        provider: 'openai',
        has_api_key: true,
        source: 'global_default',
        system_prompt: '你是 Paper Factory 的编码 Agent。',
        temperature: 0,
        max_tokens: 1024,
        prompt_overridden: false,
      },
      llmConfig: FAKE_CFG,
      fallbacks: [],
    })

    const makeCtx = (containerId: string | null) => ({
      session: {
        id: 'ags_standalone_1',
        project_id: project.id,
        pipeline_id: null,
        role_id: 'subset_coder',
        stage: 2,
        container_id: containerId,
        workspace_path: dir,
        status: 'idle',
        turn_count: 0,
        budget: null,
        usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 },
      },
      historySeed: [],
      pendingInput: [],
      signal: new AbortController().signal,
    })

    const input = stubbed.buildStandaloneStepInput(makeCtx('sess_123'))
    assert.equal(input.run.run_id, 'standalone:ags_standalone_1')
    assert.equal(input.run.container_ref, 'pf_proj_1', '`container_ref` 必须是真实容器名')
    assert.notEqual(input.run.container_ref, 'sess_123', '不能把 `sess_...` 当 Docker 引用')
    assert.equal(input.run.container_name, 'pf_proj_1')
    assert.equal(input.run.container_id, 'docker_9f1c')

    // 挂载会话不存在 → 不填容器引用（Runner 会显式报错，而不是偷偷跑在宿主机）
    const missing = stubbed.buildStandaloneStepInput(makeCtx('sess_does_not_exist'))
    assert.equal(missing.run.container_ref, undefined)
    assert.equal(missing.run.container_name, undefined)
  } finally {
    try {
      store?.close()
    } catch {
      /* ignore */
    }
    if (previous === undefined) delete process.env.PAPER_FACTORY_ROOT_DIR
    else process.env.PAPER_FACTORY_ROOT_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 自由对话收口：standalone 不需要 JSON 交付物，也不该触发结构化纠错
// ---------------------------------------------------------------------------

/** 只打印纯文本、既不写 result.json 也不输出 JSON 的 CLI */
const PLAIN_TEXT_CLI = String.raw`
console.log('已把 train.py 的优化器改成 AdamW，并跑通了 3 个 epoch（val_score=0.81）。')
`

test('standalone 纯文本（无 JSON）：正常收口 + 不触发 payloadRepair', async () => {
  const tempDb = makeSessionDb('pf-standalone-freeform-')
  const temp = makeTempWorkspace()
  try {
    const scriptPath = path.join(temp.root, 'plain-cli.cjs')
    fs.writeFileSync(scriptPath, PLAIN_TEXT_CLI, 'utf8')
    let llmCalls = 0
    const countingLlmCall = (async () => {
      llmCalls += 1
      return {
        text: '{"summary":"不该被调用"}',
        tool_calls: [],
        usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 },
        finish_reason: 'stop',
        model: 'fake-model',
        truncated: false,
        usage_known: true,
      }
    }) as unknown as AgentStepInput['llmCall']

    const { manager } = makeSessionManager(tempDb.db, {
      buildStep: makeCliBuildStep(temp.root, { llmCall: countingLlmCall }),
      runnerExec: 'real',
    })
    const session = await manager.createSession({
      projectId: 'proj_test',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
      runnerConfig: customCliConfig(scriptPath),
    })

    manager.sendInput(session.id, { text: '把优化器换成 AdamW 并跑一遍' })
    await manager.waitForIdle(session.id)

    const reloaded = manager.requireSession(session.id)
    assert.equal(reloaded.status, 'idle', '纯文本终端输出也必须正常收口（不能 failed）')
    assert.equal(reloaded.turn_count, 1)
    assert.equal(llmCalls, 0, 'standalone 不得为"修 JSON"再发模型请求')

    const messages = tempDb.db.listAgentMessages(session.id, { limit: 100 })
    const joined = messages.map((message) => message.content).join('\n')
    assert.match(joined, /AdamW/)

    // 没有 result.json 也一样：standalone 走自由对话契约
    assert.equal(findResultJson(temp.root).length, 0, '纯文本 CLI 不该写 result.json')
  } finally {
    temp.cleanup()
    tempDb.cleanup()
  }
})
