/**
 * Phase 8 · 一键 CLI 诊断快照（`GET /api/v1/system/cli-diagnostics` 的组装层）
 *
 * 端点本身只是 `res.json(buildCliDiagnostics(store))`，所以这里直接测组装函数：
 * 结构完整、会话摘要只带白名单字段、且**序列化后绝不出现令牌 / 上游密钥 / 消息正文**。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CLI_DIAGNOSTICS_MAX_SESSIONS,
  buildCliDiagnostics,
  buildCliRuntimeView,
  resetCliRuntimeCaches,
  type CliRuntimeDataSource,
} from '../cliRuntime'
import { setActiveGateway, startLlmGateway } from '../../llm/gateway'

const SECRET_KEY = 'sk-upstream-key-must-never-appear'
const MESSAGE_BODY = '这是一条绝不该出现在诊断快照里的消息正文'

function fakeSession(index: number, overrides: Record<string, unknown> = {}) {
  return {
    session_id: `ags_${index}`,
    mode: 'standalone',
    runner_kind: index % 2 === 0 ? 'codex' : 'claude_code',
    status: index === 0 ? 'running' : 'idle',
    usage: { input_tokens: 100 + index, output_tokens: 20 + index },
    // 下面这些字段**必须**被丢弃（不在白名单里）
    workspace_path: '/host/abs/workspace',
    container_id: 'ctr_secret',
    ...overrides,
  }
}

function fakeStore(count = 2): CliRuntimeDataSource {
  const rows = Array.from({ length: count }, (_, index) =>
    fakeSession(index, index === 0 ? { content: MESSAGE_BODY, messages: [{ content: MESSAGE_BODY }] } : {}),
  )
  return {
    getRunnerConfigView: () => ({
      default: { kind: 'codex', execution_target: 'in_container', sandbox: 'workspace_write' },
      env_default: 'codex',
    }),
    agentSessions: {
      listSessions: (filter) => {
        const limit = Math.max(1, Math.floor(filter?.limit ?? rows.length))
        return rows.slice(0, limit)
      },
    },
  }
}

test('cliDiagnostics: 结构完整（版本 / 运行时视图 / 会话摘要）', () => {
  resetCliRuntimeCaches()
  const view = buildCliDiagnostics(fakeStore(2))

  assert.match(view.version, /^\d+\.\d+\.\d+/, 'version 应来自 package.json')
  assert.match(view.node_version, /^v\d+\./, 'node_version 应是 process.version')
  assert.ok(['linux', 'darwin', 'win32'].includes(view.platform), `platform 异常：${view.platform}`)
  assert.ok(Number.isFinite(Date.parse(view.generated_at)), 'generated_at 必须是合法时间')

  // cli_runtime 与 `/system/cli-runtime` 同源
  const runtime = buildCliRuntimeView(fakeStore(2))
  assert.equal(view.cli_runtime.runtime_policy.profile_env.length > 0, true)
  assert.equal(
    typeof view.cli_runtime.runtime_policy.mcp_approval_suspends,
    'boolean',
    '必须能直接看出是否处于人工挂起档',
  )
  assert.equal(view.cli_runtime.default_runner.kind, 'codex')
  assert.equal(view.cli_runtime.default_runner.execution_target, 'in_container')
  assert.equal(view.cli_runtime.tooling.container_mount_path, '/opt/pf-tools')
  assert.equal(view.cli_runtime.gateway.running, false, '测试里没有启动网关')
  assert.deepEqual(Object.keys(runtime).sort(), ['default_runner', 'gateway', 'generated_at', 'runtime_policy', 'tooling'])

  // 会话摘要
  const summary = view.active_sessions_summary
  assert.equal(summary.total, 2)
  assert.deepEqual(summary.by_status, { running: 1, idle: 1 })
  assert.deepEqual(summary.by_runner, { codex: 1, claude_code: 1 })
  assert.deepEqual(
    Object.keys(summary.sessions[0] ?? {}).sort(),
    ['input_tokens', 'mode', 'output_tokens', 'runner_kind', 'session_id', 'status'],
    '会话摘要只能有白名单字段',
  )
  assert.equal(summary.sessions[0]?.session_id, 'ags_0')
  assert.equal(summary.sessions[0]?.input_tokens, 100)
  assert.equal(summary.sessions[1]?.output_tokens, 21)
})

test('cliDiagnostics: 会话条数受上限约束，且会话层异常不拖垮整个快照', () => {
  resetCliRuntimeCaches()
  const many = buildCliDiagnostics(fakeStore(CLI_DIAGNOSTICS_MAX_SESSIONS + 15))
  assert.equal(many.active_sessions_summary.total, CLI_DIAGNOSTICS_MAX_SESSIONS)
  assert.equal(many.active_sessions_summary.sessions.length, CLI_DIAGNOSTICS_MAX_SESSIONS)

  const broken: CliRuntimeDataSource = {
    getRunnerConfigView: () => ({ default: { kind: 'codex' }, env_default: null }),
    agentSessions: {
      listSessions: () => {
        throw new Error('registry 挂了')
      },
    },
  }
  const view = buildCliDiagnostics(broken)
  assert.equal(view.active_sessions_summary.total, 0)
  assert.deepEqual(view.active_sessions_summary.sessions, [])
  assert.equal(view.cli_runtime.default_runner.kind, 'codex')
})

test('cliDiagnostics: 序列化后不含 pf_gw_ 令牌 / 上游 api_key / 消息正文', async () => {
  resetCliRuntimeCaches()
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  const previous = undefined
  try {
    setActiveGateway(gateway)
    const handle = gateway.issueSessionToken({
      sessionId: 'ags_secret',
      runId: 'run_secret',
      stepId: 'step_secret',
      profile: {
        provider: 'openai',
        base_url: 'http://127.0.0.1:1',
        api_key: SECRET_KEY,
        model: 'fake-model',
        timeout_sec: 5,
      },
    })
    const view = buildCliDiagnostics(fakeStore(3))
    assert.equal(view.cli_runtime.gateway.running, true)
    assert.equal(view.cli_runtime.gateway.active_tokens, 1, '只回令牌数量')

    const serialized = JSON.stringify(view)
    assert.equal(serialized.includes(handle.token), false, '不得包含 pf_gw_ 令牌原文')
    assert.equal(serialized.includes('pf_gw_'), false, '不得包含任何 pf_gw_ 片段')
    assert.equal(serialized.includes(SECRET_KEY), false, '不得包含上游 api_key')
    assert.equal(serialized.includes(MESSAGE_BODY), false, '不得包含消息正文')
    assert.equal(serialized.includes('/host/abs/workspace'), false, '不得包含会话工作区绝对路径')
    assert.equal(serialized.includes('ctr_secret'), false, '不得包含容器 id')
  } finally {
    setActiveGateway(previous ?? null)
    resetCliRuntimeCaches()
    await gateway.close()
  }
})
