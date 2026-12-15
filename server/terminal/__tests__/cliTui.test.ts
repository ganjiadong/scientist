/**
 * Phase 3 · CLI 原生 TUI 接管通道（`server/terminal/cliTui.ts`）离线单测。
 *
 * 锁死的语义：
 * 1. 路径只认 `/api/v1/agent-sessions/:id/tui/ws`；
 * 2. 拒绝分支：开关关闭 / 会话不存在 / 无容器 → 404（且**不泄露**端点）；
 * 3. 命令构造：`codex resume <id>` / `claude --resume <id>` / `dsh --resume <id>`，
 *    无 `cli_session_id` 时是干净的新会话；
 * 4. 环境：容器内**只有 `pf_gw_` 令牌**（真实上游 key 永不出现），CLI Home 指向
 *    `/workspace/.pf/sessions/<id>/cli_home/<kind>`，PATH 只追加不覆盖；
 * 5. 不支持的引擎（`antigravity` / `custom_cli`）明确拒绝（`buildCliTuiPlan → null`）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CLI_TUI_CONTAINER_WORKSPACE,
  buildCliTuiPlan,
  cliHomeContainerPath,
  cliTuiEnv,
  cliTuiRawCommand,
  decideCliTuiUpgrade,
  handleCliTuiUpgrade,
  matchCliTuiPath,
  prepareCliTuiHome,
  type CliTuiSessionLike,
} from '../cliTui'

const PF_TOKEN = 'pf_gw_test_token_123456'

function session(overrides: Partial<CliTuiSessionLike> = {}): CliTuiSessionLike {
  return {
    agentSessionId: 'ags_abc',
    runnerKind: 'codex',
    cliSessionId: null,
    model: 'gpt-5',
    provider: 'openai',
    sandbox: 'workspace_write',
    ...overrides,
  }
}

test('cliTui: 只匹配 `/api/v1/agent-sessions/:id/tui/ws`', () => {
  assert.equal(matchCliTuiPath('/api/v1/agent-sessions/ags_1/tui/ws'), 'ags_1')
  assert.equal(matchCliTuiPath('/api/v1/agent-sessions/ags%2F1/tui/ws'), 'ags/1')
  assert.equal(matchCliTuiPath('/api/v1/sessions/sess_1/terminal/ws'), null)
  assert.equal(matchCliTuiPath('/api/v1/agent-sessions/ags_1/events/ws'), null)
  assert.equal(matchCliTuiPath('/api/v1/agent-sessions/ags_1/tui/ws/extra'), null)
})

test('cliTui: 拒绝分支 —— 开关关闭 / 无容器 / 路径不匹配', () => {
  const base = { pathname: '/api/v1/agent-sessions/ags_1/tui/ws', enabled: true }
  assert.deepEqual(decideCliTuiUpgrade({ ...base, resolveTarget: () => 'pf-proj-1' }), {
    kind: 'accepted',
    agentSessionId: 'ags_1',
    containerRef: 'pf-proj-1',
  })
  assert.deepEqual(decideCliTuiUpgrade({ ...base, enabled: false, resolveTarget: () => 'pf-proj-1' }), {
    kind: 'rejected',
    status: 404,
    reason: 'terminal_disabled',
  })
  assert.deepEqual(decideCliTuiUpgrade({ ...base, resolveTarget: () => null }), {
    kind: 'rejected',
    status: 404,
    reason: 'agent_session_container_missing',
  })
  assert.deepEqual(
    decideCliTuiUpgrade({ pathname: '/api/v1/health', enabled: true, resolveTarget: () => 'x' }),
    { kind: 'not_cli_tui' },
  )
})

test('cliTui: upgrade 入口写 404 并销毁 socket（拒绝时绝不 accept）', () => {
  const writes: string[] = []
  let destroyed = false
  let accepted = 0
  const handled = handleCliTuiUpgrade({
    pathname: '/api/v1/agent-sessions/ags_1/tui/ws',
    enabled: false,
    socket: {
      write: (chunk: string) => {
        writes.push(chunk)
        return true
      },
      destroy: () => {
        destroyed = true
      },
    },
    resolveTarget: () => 'pf-proj-1',
    accept: () => {
      accepted += 1
    },
  })
  assert.equal(handled, true)
  assert.equal(accepted, 0)
  assert.equal(destroyed, true)
  assert.match(writes.join(''), /404 Not Found/)

  // 路径不匹配时返回 false，交给后续 WS 路由
  const untouched = handleCliTuiUpgrade({
    pathname: '/api/v1/agent-sessions/ags_1/events/ws',
    enabled: true,
    socket: { write: () => true, destroy: () => undefined },
    resolveTarget: () => 'pf-cli',
    accept: () => undefined,
  })
  assert.equal(untouched, false)
})

test('cliTui: codex 命令（新会话 / resume，含沙箱与模型）', () => {
  const fresh = cliTuiRawCommand(session())
  assert.deepEqual(fresh?.argv, ['codex', '--sandbox', 'workspace-write', '--model', 'gpt-5'])

  const resumed = cliTuiRawCommand(session({ cliSessionId: 'th_777' }))
  assert.deepEqual(resumed?.argv, ['codex', 'resume', 'th_777', '--sandbox', 'workspace-write', '--model', 'gpt-5'])
  assert.equal(resumed?.label, 'codex resume')

  const readonly = cliTuiRawCommand(session({ sandbox: 'read_only' }))
  assert.equal(readonly?.argv.includes('read-only'), true)
})

test('cliTui: claude / dsh 命令（resume 与新会话）', () => {
  assert.deepEqual(cliTuiRawCommand(session({ runnerKind: 'claude_code' }))?.argv, ['claude', '--model', 'gpt-5'])
  assert.deepEqual(
    cliTuiRawCommand(session({ runnerKind: 'claude_code', cliSessionId: 'cl_1' }))?.argv,
    ['claude', '--resume', 'cl_1', '--model', 'gpt-5'],
  )
  assert.deepEqual(cliTuiRawCommand(session({ runnerKind: 'dsh' }))?.argv, ['dsh', '--model', 'gpt-5'])
  assert.deepEqual(cliTuiRawCommand(session({ runnerKind: 'dsh', cliSessionId: 'dsh_9' }))?.argv, [
    'dsh',
    '--resume',
    'dsh_9',
    '--model',
    'gpt-5',
  ])
})

test('cliTui: claude_code 带 mcpConfigPath → 追加 --mcp-config（含 / 不含 --resume）', () => {
  const mcpPath = '/workspace/.pf/sessions/ags_abc/cli_home/claude_code/mcp-config.json'
  assert.deepEqual(cliTuiRawCommand(session({ runnerKind: 'claude_code' }), mcpPath)?.argv, [
    'claude',
    '--mcp-config',
    mcpPath,
    '--model',
    'gpt-5',
  ])
  assert.deepEqual(
    cliTuiRawCommand(session({ runnerKind: 'claude_code', cliSessionId: 'cl_1' }), mcpPath)?.argv,
    ['claude', '--resume', 'cl_1', '--mcp-config', mcpPath, '--model', 'gpt-5'],
  )
  // 其它引擎不受该参数影响
  assert.deepEqual(cliTuiRawCommand(session(), mcpPath)?.argv, [
    'codex',
    '--sandbox',
    'workspace-write',
    '--model',
    'gpt-5',
  ])

  // 最终交给 docker exec 的 argv（PATH 包装之后）也要带上 --mcp-config
  const plan = buildCliTuiPlan({
    session: session({ runnerKind: 'claude_code' }),
    gatewayBaseUrl: null,
    token: null,
    mcpConfigPath: mcpPath,
  })
  assert.ok(plan)
  assert.deepEqual(plan!.cmd.slice(3), ['claude', '--mcp-config', mcpPath, '--model', 'gpt-5'])
})

test('cliTui: 不支持的引擎 → null（不跑出一个空终端）', () => {
  assert.equal(cliTuiRawCommand(session({ runnerKind: 'antigravity' })), null)
  assert.equal(cliTuiRawCommand(session({ runnerKind: 'custom_cli' })), null)
  assert.equal(
    buildCliTuiPlan({ session: session({ runnerKind: 'custom_cli' }), gatewayBaseUrl: null, token: null }),
    null,
  )
})

test('cliTui: 环境只有 pf_gw_ 令牌 + 网关地址 + 持久化 CLI Home', () => {
  const codexEnv = cliTuiEnv({
    kind: 'codex',
    agentSessionId: 'ags_abc',
    model: 'gpt-5',
    provider: 'openai',
    gatewayBaseUrl: 'http://host.docker.internal:18080',
    token: PF_TOKEN,
  })
  assert.equal(codexEnv.CODEX_HOME, '/workspace/.pf/sessions/ags_abc/cli_home/codex')
  assert.equal(codexEnv.OPENAI_BASE_URL, 'http://host.docker.internal:18080')
  assert.equal(codexEnv.OPENAI_API_KEY, PF_TOKEN)
  assert.equal(codexEnv.PF_LLM_API_KEY, PF_TOKEN)
  // 真实上游 key 永远不会出现在这里（调用方只传 token）
  assert.equal(JSON.stringify(codexEnv).includes('sk-real'), false)

  const claudeEnv = cliTuiEnv({
    kind: 'claude_code',
    agentSessionId: 'ags_abc',
    model: 'claude-x',
    provider: 'anthropic',
    gatewayBaseUrl: 'http://host.docker.internal:18080',
    token: PF_TOKEN,
  })
  assert.equal(claudeEnv.CLAUDE_CONFIG_DIR, '/workspace/.pf/sessions/ags_abc/cli_home/claude_code')
  assert.equal(claudeEnv.ANTHROPIC_BASE_URL, 'http://host.docker.internal:18080')
  assert.equal(claudeEnv.ANTHROPIC_AUTH_TOKEN, PF_TOKEN)
  assert.equal(claudeEnv.ANTHROPIC_MODEL, 'claude-x')
  assert.equal(claudeEnv.IS_SANDBOX, '1', 'root 容器需要 IS_SANDBOX=1 才能用 bypassPermissions')
  assert.equal(claudeEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1', '内网环境必须关闭遥测/更新检查')

  const dshEnv = cliTuiEnv({
    kind: 'dsh',
    agentSessionId: 'ags_abc',
    model: 'deepseek-v3',
    provider: 'deepseek',
    gatewayBaseUrl: 'http://host.docker.internal:18080',
    token: PF_TOKEN,
  })
  assert.equal(dshEnv.DSH_HOME, '/workspace/.pf/sessions/ags_abc/cli_home/dsh')
  assert.equal(dshEnv.DEEPSEEK_API_KEY, PF_TOKEN)
  assert.equal(dshEnv.DEEPSEEK_BASE_URL, 'http://host.docker.internal:18080')
})

test('cliTui: 网关未启动时用占位 key（本地模型照样能跑）', () => {
  const env = cliTuiEnv({
    kind: 'codex',
    agentSessionId: 'ags_abc',
    gatewayBaseUrl: null,
    token: null,
  })
  assert.equal(env.OPENAI_API_KEY, 'local-no-key')
  assert.equal(env.OPENAI_BASE_URL, '')
})

test('cliTui: 计划里的 argv 追加工具链 PATH（不覆盖镜像 PATH）', () => {
  const plan = buildCliTuiPlan({
    session: session({ cliSessionId: 'th_777' }),
    gatewayBaseUrl: 'http://host.docker.internal:18080',
    token: PF_TOKEN,
    extraEnv: { PF_CUSTOM: 'yes' },
  })
  assert.ok(plan)
  // `sh -c '<export PATH="$PATH:..."; exec "$0" "$@">' codex resume th_777 ...`
  assert.equal(plan!.cmd[0], 'sh')
  assert.equal(plan!.cmd[1], '-c')
  assert.match(plan!.cmd[2]!, /export PATH="\$PATH:\/opt\/pf-tools\/bin:\/opt\/pf-tools\/node\/bin"/)
  assert.equal(plan!.cmd.slice(3)[0], 'codex')
  assert.equal(plan!.resume, true)
  assert.equal(plan!.env.PF_CUSTOM, 'yes')
  assert.equal(plan!.label, 'codex resume')
})

test('cliTui: extraEnv 显式覆盖 Claude 的 IS_SANDBOX / 遥测开关（用户优先）', () => {
  const plan = buildCliTuiPlan({
    session: session({ runnerKind: 'claude_code' }),
    gatewayBaseUrl: null,
    token: null,
    extraEnv: { IS_SANDBOX: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' },
  })
  assert.ok(plan)
  assert.equal(plan!.env.IS_SANDBOX, '0')
  assert.equal(plan!.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '0')
})

test('cliTui: CLI Home 路径按会话隔离（会话 id 会被安全化）', () => {
  assert.equal(
    cliHomeContainerPath('ags_abc', 'codex'),
    `${CLI_TUI_CONTAINER_WORKSPACE}/.pf/sessions/ags_abc/cli_home/codex`,
  )
  // 非法字符替换成 `_`，防目录穿越
  assert.equal(
    cliHomeContainerPath('../evil/../x', 'claude_code'),
    `${CLI_TUI_CONTAINER_WORKSPACE}/.pf/sessions/.._evil_.._x/cli_home/claude_code`,
  )
})
