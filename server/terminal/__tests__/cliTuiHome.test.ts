/**
 * Phase 4 · `prepareCliTuiHome()`：进 TUI 之前把 `cli_home` 备好
 *
 * 补 Phase 3 审查发现的两个隐患：
 * 1. 全新会话第一次接管时 `<workspace>/.pf/sessions/<id>/cli_home/<kind>` 还不存在
 *    （`CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `DSH_HOME` 指空目录 → CLI 冷启动行为不定）；
 * 2. codex 的 `config.toml` 里 `base_url` 是上次网关端口写死的，服务重启后端口变了就连不上。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { cliHomeContainerPath, prepareCliTuiHome } from '../cliTui'

const PF_TOKEN = 'pf_gw_prepare_token_123456'

function tempWorkspace(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pf-tui-home-'))
}

test('prepareCliTuiHome（codex）：建目录 + 按当前网关重写 config.toml + 挂 MCP 段', () => {
  const root = tempWorkspace()
  try {
    const result = prepareCliTuiHome({
      workspacePath: root,
      agentSessionId: 'ags_tui_1',
      kind: 'codex',
      gatewayBaseUrl: 'http://host.docker.internal:18080',
      model: 'gpt-5',
      provider: 'openai',
      token: PF_TOKEN,
      env: {},
    })
    assert.equal(result.kind, 'codex')
    assert.equal(result.wroteConfig, true)
    assert.equal(result.wroteMcp, true)
    assert.equal(result.containerDir, cliHomeContainerPath('ags_tui_1', 'codex'))
    assert.ok(result.hostDir && fs.existsSync(result.hostDir), '宿主侧目录必须存在')

    const toml = fs.readFileSync(path.join(result.hostDir as string, 'config.toml'), 'utf8')
    assert.match(toml, /base_url = "http:\/\/host\.docker\.internal:18080"/)
    assert.match(toml, /wire_api = "chat"/)
    assert.match(toml, /env_key = "OPENAI_API_KEY"/)
    assert.match(toml, /\[mcp_servers\.paper_factory\]/)
    assert.match(toml, /bearer_token_env_var = "PF_MCP_TOKEN"/)
    // 硬约束：配置文件里不得出现令牌本体 / 真实上游 key
    assert.equal(toml.includes(PF_TOKEN), false, 'config.toml 只写变量名，不写令牌')
    assert.equal(toml.includes('sk-real'), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('prepareCliTuiHome（codex）：网关端口变了 → config.toml 被刷新（不残留旧地址）', () => {
  const root = tempWorkspace()
  try {
    const first = prepareCliTuiHome({
      workspacePath: root,
      agentSessionId: 'ags_tui_2',
      kind: 'codex',
      gatewayBaseUrl: 'http://host.docker.internal:11111',
      model: 'gpt-5',
      env: {},
    })
    const second = prepareCliTuiHome({
      workspacePath: root,
      agentSessionId: 'ags_tui_2',
      kind: 'codex',
      gatewayBaseUrl: 'http://host.docker.internal:22222',
      model: 'gpt-5',
      env: {},
    })
    assert.equal(first.hostDir, second.hostDir)
    const toml = fs.readFileSync(path.join(second.hostDir as string, 'config.toml'), 'utf8')
    assert.match(toml, /:22222/)
    assert.equal(toml.includes(':11111'), false, '旧网关端口不得残留（否则一进 TUI 就连不上）')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('prepareCliTuiHome（codex）：MCP 关闭时不写 MCP 段；网关未启动时不写 config.toml', () => {
  const root = tempWorkspace()
  try {
    const noMcp = prepareCliTuiHome({
      workspacePath: root,
      agentSessionId: 'ags_tui_3',
      kind: 'codex',
      gatewayBaseUrl: 'http://host.docker.internal:18080',
      token: PF_TOKEN,
      env: { PAPER_FACTORY_MCP_ENABLED: '0' },
    })
    assert.equal(noMcp.wroteConfig, true)
    assert.equal(noMcp.wroteMcp, false)
    const toml = fs.readFileSync(path.join(noMcp.hostDir as string, 'config.toml'), 'utf8')
    assert.equal(toml.includes('[mcp_servers'), false)

    const noGateway = prepareCliTuiHome({
      workspacePath: root,
      agentSessionId: 'ags_tui_4',
      kind: 'codex',
      gatewayBaseUrl: null,
      env: {},
    })
    assert.equal(noGateway.wroteConfig, false, '网关没起来就别写死空的 base_url')
    assert.equal(fs.existsSync(path.join(noGateway.hostDir as string, 'config.toml')), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('prepareCliTuiHome（claude_code / dsh）：写 mcp-config.json，不碰 config.toml；claude 额外预置 .claude.json', () => {
  const root = tempWorkspace()
  try {
    for (const kind of ['claude_code', 'dsh'] as const) {
      const result = prepareCliTuiHome({
        workspacePath: root,
        agentSessionId: `ags_${kind}`,
        kind,
        gatewayBaseUrl: 'http://host.docker.internal:18080',
        token: PF_TOKEN,
        env: {},
      })
      assert.equal(result.kind, kind)
      assert.equal(result.wroteConfig, kind === 'claude_code', '只有 claude 会写 .claude.json')
      assert.equal(result.wroteMcp, true)
      const file = path.join(result.hostDir as string, 'mcp-config.json')
      assert.ok(fs.existsSync(file), `${kind} 应写出 mcp-config.json`)
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        mcpServers: { paper_factory: { url: string; headers?: Record<string, string> } }
      }
      assert.equal(parsed.mcpServers.paper_factory.url, 'http://host.docker.internal:18080/mcp')
      assert.equal(parsed.mcpServers.paper_factory.headers?.Authorization, `Bearer ${PF_TOKEN}`)

      const onboardingFile = path.join(result.hostDir as string, '.claude.json')
      if (kind === 'claude_code') {
        assert.ok(fs.existsSync(onboardingFile), 'claude_code 应写出 .claude.json')
        const onboarding = JSON.parse(fs.readFileSync(onboardingFile, 'utf8')) as {
          hasCompletedOnboarding?: boolean
          projects?: Record<string, { hasTrustDialogAccepted?: boolean }>
        }
        assert.equal(onboarding.hasCompletedOnboarding, true)
        assert.equal(onboarding.projects?.['/workspace']?.hasTrustDialogAccepted, true)
        assert.equal(fs.readFileSync(onboardingFile, 'utf8').includes(PF_TOKEN), false)
      } else {
        assert.equal(fs.existsSync(onboardingFile), false, 'dsh 不应写 .claude.json')
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('prepareCliTuiHome（claude_code）：幂等 .claude.json，保留用户自定义键与会话历史', () => {
  const root = tempWorkspace()
  try {
    const first = prepareCliTuiHome({
      workspacePath: root,
      agentSessionId: 'ags_tui_claude_merge',
      kind: 'claude_code',
      gatewayBaseUrl: null,
      env: {},
    })
    assert.equal(first.kind, 'claude_code')
    assert.equal(first.wroteConfig, true, '即使没有 MCP / 网关，也要预置 .claude.json')
    assert.equal(first.wroteMcp, false)
    const file = path.join(first.hostDir as string, '.claude.json')
    const base = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    assert.equal(base.hasCompletedOnboarding, true)
    assert.equal(
      (base.projects as Record<string, Record<string, unknown>>)['/workspace'].hasTrustDialogAccepted,
      true,
    )

    // 模拟用户已有的自定义键 / 会话历史 / 其它项目（二次调用必须原样保留）
    base.custom_key = { keep: true }
    const projects = base.projects as Record<string, Record<string, unknown>>
    projects['/workspace'].history = [{ role: 'user', content: 'keep me' }]
    projects['/opt/other-project'] = { hasTrustDialogAccepted: false, custom: 1 }
    fs.writeFileSync(file, JSON.stringify(base), 'utf8')

    const second = prepareCliTuiHome({
      workspacePath: root,
      agentSessionId: 'ags_tui_claude_merge',
      kind: 'claude_code',
      gatewayBaseUrl: null,
      env: {},
    })
    const after = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    assert.equal(second.hostDir, first.hostDir)
    assert.equal(after.hasCompletedOnboarding, true)
    assert.deepEqual(after.custom_key, { keep: true })
    const afterProjects = after.projects as Record<string, Record<string, unknown>>
    assert.deepEqual(afterProjects['/workspace'].history, [{ role: 'user', content: 'keep me' }])
    assert.equal(afterProjects['/workspace'].hasTrustDialogAccepted, true)
    assert.deepEqual(afterProjects['/opt/other-project'], {
      hasTrustDialogAccepted: false,
      custom: 1,
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('prepareCliTuiHome：不支持的引擎 / 空工作区 → 不抛错，给出原因', () => {
  const root = tempWorkspace()
  try {
    const unsupported = prepareCliTuiHome({
      workspacePath: root,
      agentSessionId: 'ags_x',
      kind: 'antigravity',
      gatewayBaseUrl: 'http://host.docker.internal:18080',
    })
    assert.equal(unsupported.kind, null)
    assert.equal(unsupported.hostDir, null)
    assert.equal(unsupported.error, undefined)

    const noWorkspace = prepareCliTuiHome({
      workspacePath: '',
      agentSessionId: 'ags_y',
      kind: 'codex',
      gatewayBaseUrl: null,
    })
    assert.equal(noWorkspace.hostDir, null)
    assert.match(String(noWorkspace.error), /workspacePath/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
