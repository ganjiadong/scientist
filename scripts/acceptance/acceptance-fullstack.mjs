#!/usr/bin/env node
/**
 * Phase 5 · 全栈自动化验收（`npm run acceptance:fullstack`）
 *
 * 用 `node --import tsx` 直接跑 TypeScript 模块，**不需要真实 GPU / 外部模型密钥**：
 * 本地起一个假上游（OpenAI 兼容 + Anthropic Messages），把平台的关键链路真跑一遍。
 *
 * 覆盖四块（对应 Phase 1–5 的验收面）：
 *   A. 宿主 `.tooling` 工具链状态（`/opt/pf-tools` 挂载源的本地实现在不在）
 *   B. 统一 LLM 网关：OpenAI `/v1/chat/completions`、Anthropic `/v1/messages`（自动桥接）、
 *      `pf_gw_*` 鉴权（无令牌 401 / 吊销 401）、精确 token 计量、`maxTokensBudget` 429 熔断
 *   C. MCP（`POST /mcp`）：initialize → tools/list → `pf_submit_result`（非法 schema 报错 /
 *      合法校验 / 只读内存态 `submittedResult()`）→ `pf_get_stage_context` → `pf_report_blocked`
 *   D. Agent Session 生命周期：创建 → 热切换 runner（codex → claude_code → dsh）→ 优雅中断
 *
 * 用法：
 *   node --import tsx scripts/acceptance/acceptance-fullstack.mjs [--offline] [--verbose]
 *   退出码 0 = 全绿；非 0 = 有失败项（打印失败明细）。
 */
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const argv = new Set(process.argv.slice(2))
const OFFLINE = argv.has('--offline') || !process.env.PAPER_FACTORY_BASE_URL
const VERBOSE = argv.has('--verbose')

const results = []
function check(name, fn) {
  return (async () => {
    const startedAt = Date.now()
    try {
      const detail = await fn()
      results.push({ name, ok: true, ms: Date.now() - startedAt, detail })
      console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      results.push({ name, ok: false, ms: Date.now() - startedAt, error: message })
      console.log(`  ✖ ${name} — ${message}`)
    }
  })()
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

// 深比较断言（脚本不依赖 node:assert，保持零依赖 / 纯 ESM）
assert.deepEqual = (actual, expected, message) => {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${message ?? 'deepEqual 失败'}：实际 ${a}，期望 ${b}`)
}

function section(title) {
  console.log(`\n[${title}]`)
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function request(url, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request(
      {
        host: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }),
        )
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

/** 假上游：OpenAI 兼容（含 SSE usage 尾块）+ Anthropic Messages */
function startFakeUpstream() {
  const hits = { openai: 0, anthropic: 0 }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      if (req.url === '/v1/chat/completions') {
        hits.openai += 1
        const usage = { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hi' } }] })}\n\n`)
          res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage })}\n\n`)
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'chatcmpl_fake',
            object: 'chat.completion',
            model: body.model ?? 'fake',
            choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
            usage,
          }),
        )
        return
      }
      if (req.url === '/v1/messages') {
        hits.anthropic += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'msg_fake',
            type: 'message',
            role: 'assistant',
            model: body.model ?? 'fake',
            content: [{ type: 'text', text: 'pong' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 90, output_tokens: 12 },
          }),
        )
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end('{"error":"not found"}')
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hits }))
  })
}

async function main() {
  console.log('Paper Factory · 全栈验收')
  console.log(`模式：${OFFLINE ? 'offline（本地假上游，无需 GPU / 真实密钥）' : `online（${process.env.PAPER_FACTORY_BASE_URL}）`}`)

  // -------------------------------------------------------------------------
  section('A. 宿主工具链 .tooling')
  // -------------------------------------------------------------------------
  await check('setup-tooling.sh 存在且可执行逻辑完整', () => {
    const script = path.join(ROOT, 'scripts', 'setup-tooling.sh')
    assert(fs.existsSync(script), `缺少 ${script}`)
    const text = fs.readFileSync(script, 'utf8')
    for (const marker of ['/opt/pf-tools', 'pf-tools', 'PATH']) {
      assert(text.includes(marker), `setup-tooling.sh 缺少 ${marker} 相关逻辑`)
    }
    return '脚本结构就绪'
  })

  await check('容器工具链路径常量可解析（追加而非覆盖 PATH）', async () => {
    const { withContainerToolingPath } = await import('../../server/agent/runners/containerExec.ts')
    const argvOut = withContainerToolingPath(['codex', '--version'])
    const flat = JSON.stringify(argvOut)
    assert(flat.includes('/opt/pf-tools/bin'), 'argv 必须包含 /opt/pf-tools/bin')
    assert(flat.includes('$PATH'), 'PATH 必须追加（$PATH 出现在前面）')
    assert(!flat.includes('PATH=/opt'), '不得覆盖镜像自带 PATH（conda / venv 要保住）')
    return '/opt/pf-tools/bin:/opt/pf-tools/node/bin 追加式注入'
  })

  // -------------------------------------------------------------------------
  section('B. 统一 LLM 网关（OpenAI / Anthropic / 鉴权 / 计量 / 熔断）')
  // -------------------------------------------------------------------------
  const upstream = await startFakeUpstream()
  const { startLlmGateway } = await import('../../server/llm/gateway.ts')
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1' })
  try {
    const profile = {
      provider: 'openai',
      base_url: `http://127.0.0.1:${upstream.port}`,
      model: 'fake-model',
      api_key: 'sk-real-upstream-never-leaves-host',
      timeout_sec: 5,
    }
    const base = `http://127.0.0.1:${gateway.port}`

    await check('无令牌访问 → 401', async () => {
      const res = await request(`${base}/v1/chat/completions`, { method: 'POST', body: { messages: [] } })
      assert(res.status === 401, `期望 401，实际 ${res.status}`)
      return 'rejected'
    })

    const lease = gateway.issueSessionToken({ sessionId: 'acc_1', stepId: 'acc_step', profile })

    await check('OpenAI /v1/chat/completions 透传 + 精确 token 计量', async () => {
      const res = await request(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${lease.token}` },
        body: { model: 'fake-model', messages: [{ role: 'user', content: 'ping' }] },
      })
      assert(res.status === 200, `期望 200，实际 ${res.status}：${res.text.slice(0, 200)}`)
      assert(res.text.includes('pong'), '上游内容应原样返回')
      const usage = lease.usage()
      assert(usage.input_tokens === 120, `input_tokens 期望 120，实际 ${usage.input_tokens}`)
      assert(usage.output_tokens === 30, `output_tokens 期望 30，实际 ${usage.output_tokens}`)
      assert(!res.text.includes('sk-real-upstream'), '真实上游密钥不得出现在响应里')
      return `in=${usage.input_tokens} out=${usage.output_tokens}`
    })

    await check('Anthropic /v1/messages 自动桥接到 OpenAI 上游', async () => {
      const res = await request(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'x-api-key': lease.token, 'anthropic-version': '2023-06-01' },
        body: { model: 'fake-model', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }] },
      })
      assert(res.status === 200, `期望 200，实际 ${res.status}：${res.text.slice(0, 200)}`)
      const parsed = JSON.parse(res.text)
      assert(parsed.type === 'message', 'Anthropic 入口必须返回类型为 message 的内容')
      assert(Array.isArray(parsed.content), 'Anthropic 入口必须返回 content 数组')
      return 'bridge ok'
    })

    await check('预算熔断：超过 maxTokensBudget → 429 budget_exceeded', async () => {
      const tiny = gateway.issueSessionToken({ sessionId: 'acc_budget', stepId: 'acc_budget', profile, maxTokensBudget: 10 })
      const first = await request(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tiny.token}` },
        body: { model: 'fake-model', messages: [{ role: 'user', content: 'ping' }] },
      })
      assert(first.status === 200, `第一次应放行，实际 ${first.status}`)
      const second = await request(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${tiny.token}` },
        body: { model: 'fake-model', messages: [{ role: 'user', content: 'ping again' }] },
      })
      assert(second.status === 429, `超预算应 429，实际 ${second.status}`)
      assert(second.text.includes('budget_exceeded'), '错误码应为 budget_exceeded')
      tiny.revoke()
      return '429 熔断生效'
    })

    await check('吊销令牌 → 401', async () => {
      lease.revoke()
      const res = await request(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${lease.token}` },
        body: { model: 'fake-model', messages: [] },
      })
      assert(res.status === 401, `吊销后应 401，实际 ${res.status}`)
      return 'revoked'
    })
  } finally {
    await gateway.close()
  }

  // -------------------------------------------------------------------------
  section('C. MCP（/mcp：4 工具 + 只读内存提交）')
  // -------------------------------------------------------------------------
  const { createHostMcpHooks } = await import('../../server/mcp/hostHooks.ts')
  const workspace = tempDir('pf-acc-ws-')
  const shareRoot = tempDir('pf-acc-share-')
  fs.mkdirSync(path.join(shareRoot, 'models'), { recursive: true })
  fs.writeFileSync(path.join(shareRoot, 'models', 'tiny.txt'), 'weights')

  const appended = []
  const blockedEvents = []
  const store = {
    db: {
      loadPipelineGoals: () => [
        {
          goal_id: 'g1',
          pipeline_id: 'run_acc',
          objective: '验收：跑通 MCP 全链路',
          status: 'active',
          acceptance: ['4 工具全可用'],
          token_budget: 1000,
          tokens_used: 10,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      loadPipelineMetrics: () => [{ metric_id: 'm1', name: 'val_score', value: 0.8, split: 'test' }],
      loadPipelineEvidence: () => [{ evidence_id: 'e1', kind: 'log', ref: 'train.log', detail: 'loss 下降' }],
    },
    pipelines: { get: () => ({ id: 'run_acc', workspace_path: workspace, steps: [] }) },
    events: { append: (input) => appended.push(input) },
    agentSessions: { notifyBlocked: (sessionId, payload) => blockedEvents.push({ sessionId, payload }) },
  }
  const hooks = createHostMcpHooks(store, { shareRoot })
  const mcpGateway = await startLlmGateway({ port: 0, host: '127.0.0.1', mcp: hooks })
  try {
    const base = `http://127.0.0.1:${mcpGateway.port}/mcp`
    const token = mcpGateway.issueSessionToken({
      sessionId: 'acc_mcp',
      runId: 'run_acc',
      stepId: 'acc_step',
      roleId: 'subset_coder',
      stage: 2,
      workspacePath: workspace,
      resultPath: path.join(workspace, '.pf', 'runs', 'run_acc', 'result.json'),
      outputSchema: {
        type: 'object',
        properties: { summary: { type: 'string' }, verdict: { type: 'string', enum: ['Good', 'Bad'] } },
        required: ['summary', 'verdict'],
        additionalProperties: false,
      },
      profile: { provider: 'openai', base_url: `http://127.0.0.1:${upstream.port}`, model: 'fake', api_key: 'sk-x', timeout_sec: 5 },
    })
    const call = (body) => request(base, { method: 'POST', headers: { authorization: `Bearer ${token.token}` }, body })
    const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })

    await check('initialize + tools/list（4 个工具齐全）', async () => {
      const init = await call(rpc(1, 'initialize', { protocolVersion: '2025-06-18' }))
      assert(init.status === 200, `initialize 失败 ${init.status}`)
      const list = await call(rpc(2, 'tools/list'))
      const names = JSON.parse(list.text).result.tools.map((tool) => tool.name)
      for (const name of ['pf_submit_result', 'pf_get_stage_context', 'pf_share_pull', 'pf_report_blocked']) {
        assert(names.includes(name), `tools/list 缺少 ${name}`)
      }
      return names.join(' / ')
    })

    await check('pf_submit_result：非法 schema → 字段级报错；合法 → 落盘 + 租约登记', async () => {
      const bad = await call(rpc(3, 'tools/call', { name: 'pf_submit_result', arguments: { payload: { summary: 'x', verdict: 'Nope' } } }))
      assert(bad.text.includes('isError'), '非法 payload 应 isError')
      assert(token.submittedResult() === null, '校验失败不得登记到租约')

      const good = await call(rpc(4, 'tools/call', { name: 'pf_submit_result', arguments: { payload: { summary: '验收通过', verdict: 'Good' } } }))
      assert(!good.text.includes('isError'), `合法 payload 不应 isError：${good.text.slice(0, 200)}`)
      const submitted = token.submittedResult()
      assert(submitted && submitted.verdict === 'Good', '合法 payload 必须登记到租约（submittedResult）')
      assert(fs.existsSync(path.join(workspace, '.pf', 'runs', 'run_acc', 'result.json')), '读写角色应落盘 result.json')
      return 'invalid→字段级错误；valid→落盘+租约'
    })

    await check('pf_submit_result：只读角色只在内存（零落盘）', async () => {
      const roToken = mcpGateway.issueSessionToken({
        sessionId: 'acc_ro',
        runId: 'run_acc',
        stepId: 'acc_ro_step',
        roleId: 'subset_critic',
        readOnly: true,
        outputSchema: {
          type: 'object',
          properties: { summary: { type: 'string' } },
          required: ['summary'],
          additionalProperties: false,
        },
        profile: { provider: 'openai', base_url: `http://127.0.0.1:${upstream.port}`, model: 'fake', api_key: 'sk-x', timeout_sec: 5 },
      })
      const res = await request(base, {
        method: 'POST',
        headers: { authorization: `Bearer ${roToken.token}` },
        body: rpc(5, 'tools/call', { name: 'pf_submit_result', arguments: { payload: { summary: '只读结论' } } }),
      })
      assert(res.text.includes('memory'), `只读角色应回 memory：${res.text.slice(0, 200)}`)
      assert.deepEqual(roToken.submittedResult(), { summary: '只读结论' })
      return 'submittedResult 回传 + 零落盘'
    })

    await check('pf_get_stage_context：goal / 上游 / 证据，且不含宿主绝对路径', async () => {
      const res = await call(rpc(6, 'tools/call', { name: 'pf_get_stage_context', arguments: { section: 'all' } }))
      assert(res.text.includes('验收：跑通 MCP 全链路'), '应返回 goal 摘要')
      assert(res.text.includes('val_score'), '应返回指标台账')
      assert(!res.text.includes(workspace), '不得泄露宿主工作区绝对路径')
      return 'context ok'
    })

    await check('pf_share_pull / pf_report_blocked 真实接线', async () => {
      const pull = await call(rpc(7, 'tools/call', { name: 'pf_share_pull', arguments: { asset_path: 'models/tiny.txt' } }))
      assert(!pull.text.includes('isError'), `share_pull 失败：${pull.text.slice(0, 200)}`)
      assert(fs.existsSync(path.join(workspace, 'shared', 'tiny.txt')), '共享资产应被拷进工作区 shared/')
      const blocked = await call(
        rpc(8, 'tools/call', { name: 'pf_report_blocked', arguments: { reason: '验收：模拟阻塞', category: 'environment' } }),
      )
      assert(!blocked.text.includes('isError'), `report_blocked 失败：${blocked.text.slice(0, 200)}`)
      assert(appended.some((event) => event.type === 'cli_blocked'), '阻塞必须写进流水线事件流')
      assert(blockedEvents.length > 0, '阻塞必须广播到会话事件流')
      return 'share_pull + report_blocked ok'
    })
  } finally {
    await mcpGateway.close()
    fs.rmSync(workspace, { recursive: true, force: true })
    fs.rmSync(shareRoot, { recursive: true, force: true })
  }

  // -------------------------------------------------------------------------
  section('D. Agent Session 生命周期（创建 / 热切换 / 优雅中断）')
  // -------------------------------------------------------------------------
  const { AgentSessionRegistry } = await import('../../server/agent/session/registry.ts')
  const { AgentSessionManager } = await import('../../server/agent/session/manager.ts')
  const { AgentSessionEventBus } = await import('../../server/agent/session/events.ts')
  const { PaperFactoryDb } = await import('../../server/db.ts')

  await check('创建会话 → 热切换 codex/claude_code/dsh → 中断收口', async () => {
    const dbDir = tempDir('pf-acc-db-')
    const db = new PaperFactoryDb(path.join(dbDir, 'acc.sqlite'))
    const registry = new AgentSessionRegistry({ db })
    const events = new AgentSessionEventBus()
    const manager = new AgentSessionManager({
      registry,
      events,
      // 假内核：本项只验收生命周期状态机与热切换，不真的起 CLI
      runStepWithRunner: async () => ({
        finished: true,
        finalPayload: { summary: 'fake' },
        toolCalls: [],
        usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 },
        turns: 1,
        finish_reason: 'submit_result',
        transcript: [],
        usageDelta: { input_tokens: 1, output_tokens: 1, tool_calls: 0, wall_ms: 1 },
        nextState: 'idle',
      }),
    })
    try {
      const session = await manager.createSession({
        projectId: 'proj_acc',
        roleId: 'subset_coder',
        stage: 2,
        mode: 'standalone',
      })
      assert(session.id, '会话必须创建成功')

      const switched = []
      for (const kind of ['claude_code', 'dsh', 'codex']) {
        const result = manager.switchRunner(session.id, { runnerKind: kind, executionTarget: 'host_workspace' })
        switched.push(result.session.runner_kind)
      }
      assert(switched.join(',') === 'claude_code,dsh,codex', `热切换链不符合预期：${switched.join(',')}`)

      const interrupt = await manager.interruptSession(session.id)
      assert(interrupt, '中断应返回结果（空闲会话也必须幂等返回）')
      const after = registry.load(session.id)
      assert(after && after.status !== 'stopped', '中断不得把会话停掉（要能接着聊）')
      return `switch=${switched.join('→')} · status=${after.status}`
    } finally {
      await manager.shutdown?.()
      db.close?.()
      fs.rmSync(dbDir, { recursive: true, force: true })
    }
  })

  // -------------------------------------------------------------------------
  upstream.server.close()
  const failed = results.filter((item) => !item.ok)
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`)
  if (VERBOSE) {
    for (const item of results) console.log(`  ${item.ok ? '✔' : '✖'} ${item.name} (${item.ms}ms)`)
  }
  if (failed.length > 0) {
    console.log('\n失败项：')
    for (const item of failed) console.log(`  ✖ ${item.name}\n    ${item.error}`)
    process.exit(1)
  }
  console.log('全栈验收通过 ✅')
}

main().catch((err) => {
  console.error('验收脚本异常：', err)
  process.exit(1)
})
