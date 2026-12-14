/**
 * Phase 4 · Paper Factory MCP Server（挂在统一网关 `POST /mcp`）
 *
 * 覆盖：
 * 1. JSON-RPC 协议层：`initialize` / `notifications/initialized`（202 无 body）/ `ping` /
 *    `tools/list` / 未知方法 / 未知工具 / 非法 JSON；
 * 2. `pf_submit_result`：合法 payload 原子落盘 + 非法 payload 回**字段级**错误（isError）；
 *    只读角色只做内存确认，不污染工作区；
 * 3. `pf_get_stage_context` / `pf_report_blocked` 走宿主钩子；
 * 4. 网关鉴权：无令牌 401、吊销后 401（令牌即身份，CLI 无法伪造上下文）；
 * 5. CLI 配置脱敏：codex `config.toml` / claude `mcp-config.json` 绝不含真实上游密钥。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  MCP_TOOL_NAMES,
  MCP_PROTOCOL_VERSION,
  handleMcpHttpBody,
  type McpContext,
  type McpHostHooks,
} from '../server'
import { startLlmGateway } from '../../llm/gateway'
import { claudeMcpConfigJson, codexMcpTomlSection, configLeaksSecret } from '../../agent/runners/mcpConfig'
import { registerMcpForRunner as registerMcp } from '../../agent/runners/mcpRegister'

const SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    verdict: { type: 'string', enum: ['Good', 'NeedsImprovement'] },
  },
  required: ['summary', 'verdict'],
  additionalProperties: false,
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function contextOf(overrides: Partial<McpContext> = {}): McpContext {
  return {
    sessionId: 'ags_1',
    runId: 'run_1',
    stepId: 'step_1',
    roleId: 'subset_coder',
    stage: 2,
    workspacePath: null,
    resultPath: null,
    outputSchema: SCHEMA,
    readOnly: false,
    ...overrides,
  }
}

function rpc(id: number | null, method: string, params?: Record<string, unknown>) {
  return JSON.stringify({ jsonrpc: '2.0', ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) })
}

async function callTool(name: string, args: Record<string, unknown>, context: McpContext, hooks?: Partial<McpHostHooks>) {
  const result = await handleMcpHttpBody(rpc(1, 'tools/call', { name, arguments: args }), {
    context,
    ...(hooks ? { hooks } : {}),
  })
  const body = result.body as { result?: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, unknown> } }
  return { status: result.status, payload: body.result }
}

// ---------------------------------------------------------------------------
// 协议层
// ---------------------------------------------------------------------------

test('mcp: initialize 回显受支持的协议版本 + 声明 tools 能力', async () => {
  const res = await handleMcpHttpBody(rpc(1, 'initialize', { protocolVersion: '2024-11-05' }), {
    context: contextOf(),
  })
  assert.equal(res.status, 200)
  const result = (res.body as { result: Record<string, unknown> }).result
  assert.equal(result.protocolVersion, '2024-11-05')
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } })
  assert.equal((result.serverInfo as { name: string }).name, 'paper-factory')

  // 不认识的版本 → 回落到我们最新的支持版本
  const fallback = await handleMcpHttpBody(rpc(2, 'initialize', { protocolVersion: '1999-01-01' }), {
    context: contextOf(),
  })
  assert.equal((fallback.body as { result: { protocolVersion: string } }).result.protocolVersion, MCP_PROTOCOL_VERSION)
})

test('mcp: notifications/initialized 无 id → 202 空 body；ping 有回包', async () => {
  const notification = await handleMcpHttpBody(rpc(null, 'notifications/initialized'), { context: contextOf() })
  assert.equal(notification.status, 202)
  assert.equal(notification.body, null)

  const ping = await handleMcpHttpBody(rpc(7, 'ping'), { context: contextOf() })
  assert.equal(ping.status, 200)
  assert.deepEqual((ping.body as { result: unknown }).result, {})
})

test('mcp: tools/list 暴露 5 个平台工具（含 Phase 6 的 pf_request_approval）', async () => {
  const res = await handleMcpHttpBody(rpc(1, 'tools/list'), { context: contextOf() })
  const tools = (res.body as { result: { tools: Array<{ name: string; inputSchema: { type: string } }> } }).result.tools
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...MCP_TOOL_NAMES],
  )
  assert.equal(tools.length, 5)
  assert.ok(tools.some((tool) => tool.name === 'pf_request_approval'))
  for (const tool of tools) assert.equal(tool.inputSchema.type, 'object')
})

test('mcp: 未知方法 / 未知工具 / 非法 JSON 都有明确错误码', async () => {
  const unknownMethod = await handleMcpHttpBody(rpc(1, 'resources/list'), { context: contextOf() })
  assert.equal((unknownMethod.body as { error: { code: number } }).error.code, -32601)

  const unknownTool = await handleMcpHttpBody(rpc(2, 'tools/call', { name: 'pf_nope' }), {
    context: contextOf(),
  })
  assert.equal((unknownTool.body as { error: { code: number } }).error.code, -32602)

  const broken = await handleMcpHttpBody('{not json', { context: contextOf() })
  assert.equal(broken.status, 400)
  assert.equal((broken.body as { error: { code: number } }).error.code, -32700)
})

// ---------------------------------------------------------------------------
// pf_submit_result
// ---------------------------------------------------------------------------

test('mcp: pf_submit_result 合法 payload → 原子写入 result.json', async () => {
  const dir = tempDir('pf-mcp-ok-')
  const resultPath = path.join(dir, '.pf', 'runs', 'run_1', 'steps', 'k', 'result.json')
  try {
    const { payload } = await callTool(
      'pf_submit_result',
      { payload: { summary: '完成', verdict: 'Good' } },
      contextOf({ resultPath }),
    )
    assert.equal(payload?.isError, undefined)
    assert.deepEqual(payload?.structuredContent, { ok: true, validated: true, stored: 'result_file' })
    const written = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as Record<string, unknown>
    assert.equal(written.verdict, 'Good')
    // 不残留临时文件
    const leftovers = fs.readdirSync(path.dirname(resultPath)).filter((name) => name.includes('.tmp-'))
    assert.deepEqual(leftovers, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('mcp: pf_submit_result 非法 payload → isError + 字段级错误列表（模型当场可改）', async () => {
  const dir = tempDir('pf-mcp-bad-')
  const resultPath = path.join(dir, 'result.json')
  try {
    const { payload } = await callTool(
      'pf_submit_result',
      { payload: { summary: '完成', verdict: '不认识的判决' } },
      contextOf({ resultPath }),
    )
    assert.equal(payload?.isError, true)
    const structured = payload?.structuredContent as { validated: boolean; issues: Array<{ path: string; message: string }> }
    assert.equal(structured.validated, false)
    assert.ok(structured.issues.length > 0, '必须回字段级错误')
    assert.ok(structured.issues.some((issue) => issue.path.includes('verdict')), '错误要指到具体字段')
    assert.equal(fs.existsSync(resultPath), false, '校验失败不得落盘')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('mcp: 只读角色的 pf_submit_result 只在内存确认，不写工作区', async () => {
  const dir = tempDir('pf-mcp-ro-')
  const resultPath = path.join(dir, 'result.json')
  try {
    const { payload } = await callTool(
      'pf_submit_result',
      { payload: { summary: '完成', verdict: 'Good' } },
      contextOf({ resultPath, readOnly: true }),
    )
    assert.equal(payload?.isError, undefined)
    assert.equal((payload?.structuredContent as { stored: string }).stored, 'memory')
    assert.equal(fs.existsSync(resultPath), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('mcp: pf_get_stage_context / pf_report_blocked 走宿主钩子', async () => {
  const seen: string[] = []
  const hooks: Partial<McpHostHooks> = {
    stageContext: (_context, args) => {
      seen.push(`context:${args.section}`)
      return { ok: true, text: '### 目标\n复现基线' }
    },
    reportBlocked: (_context, args) => {
      seen.push(`blocked:${args.reason}`)
      return { ok: true, text: '已登记阻塞，等待人工介入' }
    },
  }

  const context = await callTool('pf_get_stage_context', { section: 'goal' }, contextOf(), hooks)
  assert.equal(context.payload?.isError, undefined)
  assert.match(context.payload?.content[0]?.text ?? '', /复现基线/)

  const blocked = await callTool(
    'pf_report_blocked',
    { reason: 'GPU 显存不足', suggested_action: '换更小 batch' },
    contextOf(),
    hooks,
  )
  assert.equal(blocked.payload?.isError, undefined)
  assert.deepEqual(seen, ['context:goal', 'blocked:GPU 显存不足'])

  // 未接线部署：给出可读的「不可用」而不是炸掉
  const unavailable = await callTool('pf_get_stage_context', {}, contextOf())
  assert.equal(unavailable.payload?.isError, true)
  assert.match(unavailable.payload?.content[0]?.text ?? '', /不可用/)
})

// ---------------------------------------------------------------------------
// 网关鉴权（令牌即身份）
// ---------------------------------------------------------------------------

function postMcp(port: number, body: string, token: string | null): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    request.on('error', reject)
    request.write(body)
    request.end()
  })
}

test('mcp: 网关校验 pf_gw_ 令牌（无令牌 401 / 吊销后 401 / 有效令牌可用）', async () => {
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  try {
    const unauthorized = await postMcp(gateway.port, rpc(1, 'tools/list'), null)
    assert.equal(unauthorized.status, 401)

    const lease = gateway.issueSessionToken({
      sessionId: 'ags_mcp',
      runId: 'run_mcp',
      stepId: 'step_mcp',
      roleId: 'subset_coder',
      profile: {
        provider: 'openai',
        base_url: 'http://127.0.0.1:9',
        model: 'fake',
        api_key: 'sk-real-upstream',
        timeout_sec: 0,
      },
    })

    const ok = await postMcp(gateway.port, rpc(1, 'tools/list'), lease.token)
    assert.equal(ok.status, 200)
    assert.match(ok.text, /pf_submit_result/)

    // 上下文来自租约（CLI 没传任何内部 ID）
    const call = await postMcp(
      gateway.port,
      rpc(2, 'tools/call', { name: 'pf_get_stage_context', arguments: {} }),
      lease.token,
    )
    assert.equal(call.status, 200)
    assert.match(call.text, /不可用/, '未接线 stageContext 时给可读提示')

    lease.revoke()
    const revoked = await postMcp(gateway.port, rpc(3, 'tools/list'), lease.token)
    assert.equal(revoked.status, 401, '吊销后的令牌一律 401')
  } finally {
    await gateway.close()
  }
})

// ---------------------------------------------------------------------------
// CLI 配置生成（脱敏）
// ---------------------------------------------------------------------------

test('mcp: codex config.toml / claude mcp-config.json 指向网关且不含真实密钥', () => {
  const url = 'http://host.docker.internal:18080/mcp'
  const token = 'pf_gw_deadbeefdeadbeefdeadbeef'
  const realKey = 'sk-real-upstream-key-should-never-appear'

  const section = codexMcpTomlSection({ url, token })
  assert.match(section, /\[mcp_servers\.paper_factory\]/)
  assert.match(section, new RegExp(`url = "http://host\\.docker\\.internal:18080/mcp"`))
  assert.match(section, /bearer_token_env_var = "PF_MCP_TOKEN"/)
  assert.equal(section.includes(token), false, 'codex 配置只写变量名，不写令牌本体')
  assert.equal(configLeaksSecret(section, [realKey, token]), false)

  const claude = claudeMcpConfigJson({ url, token })
  const parsed = JSON.parse(claude) as {
    mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }>
  }
  assert.equal(parsed.mcpServers.paper_factory?.type, 'http')
  assert.equal(parsed.mcpServers.paper_factory?.url, url)
  assert.equal(parsed.mcpServers.paper_factory?.headers?.Authorization, `Bearer ${token}`)
  assert.equal(configLeaksSecret(claude, [realKey]), false)
})

test('mcp: registerMcpForRunner 按引擎给出配置 / 环境 / 额外参数', () => {
  const dir = tempDir('pf-mcp-cfg-')
  try {
    const common = {
      gatewayBaseUrl: 'http://host.docker.internal:18080',
      token: 'pf_gw_abc123abc123',
      env: {} as NodeJS.ProcessEnv,
    }
    const codex = registerMcp({ kind: 'codex', cliHomeHostDir: dir, ...common })
    assert.equal(codex.enabled, true)
    assert.equal(codex.env.PF_MCP_URL, 'http://host.docker.internal:18080/mcp')
    assert.match(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'), /\[mcp_servers\.paper_factory\]/)

    const claude = registerMcp({ kind: 'claude_code', cliHomeHostDir: dir, cliHomeCliPath: '/workspace/.pf/x', ...common })
    assert.deepEqual(claude.extraArgs, ['--mcp-config', '/workspace/.pf/x/mcp-config.json'])

    const dsh = registerMcp({ kind: 'dsh', cliHomeHostDir: dir, ...common })
    assert.equal(dsh.env.PF_MCP_TOKEN, 'pf_gw_abc123abc123')
    assert.deepEqual(dsh.extraArgs, [])

    // 关闭开关 / 无网关 / 无令牌 → 不挂
    assert.equal(registerMcp({ kind: 'codex', cliHomeHostDir: dir, ...common, env: { PAPER_FACTORY_MCP_ENABLED: '0' } }).enabled, false)
    assert.equal(registerMcp({ kind: 'codex', cliHomeHostDir: dir, ...common, gatewayBaseUrl: null }).enabled, false)
    assert.equal(registerMcp({ kind: 'codex', cliHomeHostDir: dir, ...common, token: null }).enabled, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
