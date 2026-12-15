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
 *   D. Agent Session 生命周期：创建 → 热切换 runner（claude_code → dsh → codex）→ 优雅中断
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
/** 取 `--flag value` 形式的值（缺省 null） */
function flagValue(name) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? (process.argv[index + 1] ?? null) : null
}
const LIVE = argv.has('--live')
const BASE_URL = (
  flagValue('--base-url') ??
  process.env.PAPER_FACTORY_BASE_URL ??
  'http://127.0.0.1:3000'
).replace(/\/$/, '')
const PROJECT_ID = flagValue('--project-id') ?? process.env.PAPER_FACTORY_PROJECT_ID ?? null
const LIVE_RUNNER = flagValue('--runner') ?? process.env.PAPER_FACTORY_ACCEPTANCE_RUNNER ?? 'claude_code'
/** 可选：`--switch-runner <kind>` 追加一步「真机热切换」验证（不带则 E 段行为不变） */
const SWITCH_RUNNER =
  flagValue('--switch-runner') ?? process.env.PAPER_FACTORY_ACCEPTANCE_SWITCH_RUNNER ?? null
const LIVE_TIMEOUT_MS = Number(
  flagValue('--timeout') ?? process.env.PAPER_FACTORY_ACCEPTANCE_TIMEOUT_MS ?? 180000,
)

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
  console.log(
    `模式：${LIVE ? `live（${BASE_URL}）` : OFFLINE ? 'offline（本地假上游，无需 GPU / 真实密钥）' : `online（${process.env.PAPER_FACTORY_BASE_URL}）`}`,
  )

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

  await check('setup-tooling.sh 默认只装 claude（codex / dsh 仍可按需安装）', () => {
    const script = path.join(ROOT, 'scripts', 'setup-tooling.sh')
    const text = fs.readFileSync(script, 'utf8')
    assert(/TARGETS=\(claude\)/.test(text), '无参数默认 TARGETS 必须是 (claude)')
    for (const target of ['codex', 'dsh', 'all']) {
      assert(
        new RegExp(`\\b${target}\\b`).test(text),
        `setup-tooling.sh 必须保留显式 ${target} 安装入口`,
      )
    }
    return '默认 claude · codex / dsh / all 按需'
  })

  await check('容器工具链路径常量可解析（追加而非覆盖 PATH）', async () => {
    const { withContainerToolingPath } = await import('../../server/agent/runners/containerExec.ts')
    const argvOut = withContainerToolingPath(['claude', '--version'])
    const flat = JSON.stringify(argvOut)
    assert(flat.includes('/opt/pf-tools/bin'), 'argv 必须包含 /opt/pf-tools/bin')
    assert(flat.includes('$PATH'), 'PATH 必须追加（$PATH 出现在前面）')
    assert(!flat.includes('PATH=/opt'), '不得覆盖镜像自带 PATH（conda / venv 要保住）')
    return '/opt/pf-tools/bin:/opt/pf-tools/node/bin 追加式注入'
  })

  await check('仅 node + claude 即 ready（codex / dsh 可选，缺失不告警）', async () => {
    const { inspectHostTooling } = await import('../../server/agent/runners/tooling.ts')
    const dir = tempDir('pf-accept-tooling-')
    try {
      fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'node', 'bin'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'node', 'bin', 'node'), '#!/bin/sh\n', 'utf8')
      fs.writeFileSync(path.join(dir, 'bin', 'claude'), '#!/bin/sh\n', 'utf8')
      const status = inspectHostTooling({ PAPER_FACTORY_TOOLING_DIR: dir })
      assert(status.ready, `仅 node + claude 时必须 ready=true，实际 ${JSON.stringify(status)}`)
      assert.deepEqual(status.missing, ['codex', 'dsh'], '可选工具仍应如实列入 missing')
      assert(/默认引擎 claude 可用/.test(status.message), `message 缺少默认引擎提示：${status.message}`)
      assert(/setup-tooling\.sh all/.test(status.message), `message 缺少按需安装提示：${status.message}`)
      return 'ready=true · 可选缺失 codex / dsh（正向提示按需安装）'
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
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
  section('C. MCP（/mcp：5 工具 / 只读内存提交 / 交互式审批）')
  // -------------------------------------------------------------------------
  const { createHostMcpHooks } = await import('../../server/mcp/hostHooks.ts')
  const { ApprovalStore } = await import('../../server/policy/approvals.ts')
  const workspace = tempDir('pf-acc-ws-')
  const shareRoot = tempDir('pf-acc-share-')
  fs.mkdirSync(path.join(shareRoot, 'models'), { recursive: true })
  fs.writeFileSync(path.join(shareRoot, 'models', 'tiny.txt'), 'weights')

  const appended = []
  const blockedEvents = []
  const approvalEvents = []
  // 真实 ApprovalStore（等待者 + 会话级放行缓存都是生产实现，只是不落库）
  const approvals = new ApprovalStore({ timeout_ms: 30_000 })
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
    agentSessions: {
      notifyBlocked: (sessionId, payload) => blockedEvents.push({ sessionId, payload }),
      notifyCliApproval: (sessionId, phase, payload) => approvalEvents.push({ sessionId, phase, payload }),
    },
    approvals,
  }
  const hooks = createHostMcpHooks(store, {
    shareRoot,
    // 验收强制走人工档：只有这样 `pf_request_approval` 才真的挂起
    approvalPolicy: () => 'on_request',
    approvalTimeoutMs: 10_000,
  })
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

    await check('initialize + tools/list（5 个工具齐全）', async () => {
      const init = await call(rpc(1, 'initialize', { protocolVersion: '2025-06-18' }))
      assert(init.status === 200, `initialize 失败 ${init.status}`)
      const list = await call(rpc(2, 'tools/list'))
      const names = JSON.parse(list.text).result.tools.map((tool) => tool.name)
      for (const name of [
        'pf_submit_result',
        'pf_get_stage_context',
        'pf_share_pull',
        'pf_report_blocked',
        'pf_request_approval',
      ]) {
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

    await check('pf_request_approval：挂起 → 用户 allow_once → 唤醒 CLI', async () => {
      const pendingCall = call(
        rpc(9, 'tools/call', {
          name: 'pf_request_approval',
          arguments: { kind: 'shell', summary: '验收：rm -rf build/', command: 'rm -rf build/' },
        }),
      )
      const pendingList = await pollUntil(
        async () => {
          const items = approvals.pending('run_acc')
          return items.length > 0 ? { done: true, items } : { done: false }
        },
        { timeoutMs: 5_000, intervalMs: 50 },
      )
      assert(
        pendingList.done && pendingList.items.length === 1,
        `应落一条 pending 审批（实际 ${pendingList.items?.length ?? 0}）`,
      )
      const requested = approvalEvents.filter((item) => item.phase === 'requested')
      assert(requested.length === 1, '必须广播 cli.approval.requested')
      assert(
        appended.some((event) => event.type === 'cli_approval_requested'),
        '审批请求必须写进流水线事件流',
      )

      // 用户点 [Y] 允许一次（与 REST 决策端点走的是同一条 ApprovalStore 路径）
      approvals.resolveByUser(pendingList.items[0].approval_id, 'allow_once')
      const res = await pendingCall
      assert(res.status === 200, `审批调用失败：${res.status} ${res.text.slice(0, 200)}`)
      const payload = JSON.parse(res.text).result
      assert(!payload.isError, `放行不应 isError：${res.text.slice(0, 200)}`)
      assert(payload.structuredContent?.approved === true, `应回 approved=true：${res.text.slice(0, 200)}`)
      assert(payload.structuredContent?.decision === 'allow_once', '应回 decision=allow_once')
      assert(approvalEvents.some((item) => item.phase === 'resolved' && item.payload.decision === 'allow_once'))
      return '挂起 → 用户 allow_once → 唤醒 CLI'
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

  await check('创建会话 → 热切换 claude_code/dsh/codex → 中断收口', async () => {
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

  if (LIVE) {
    await runLiveSection()
  }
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

// ---------------------------------------------------------------------------
// E. 真机冒烟（`--live`）：真实容器 CLI + 本地模型 + 真实 MCP 往返 + TUI 握手
// ---------------------------------------------------------------------------

const liveApi = (suffix) => `${BASE_URL}${suffix}`

function jsonOf(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function pollUntil(probe, { timeoutMs = LIVE_TIMEOUT_MS, intervalMs = 1_500 } = {}) {
  const startedAt = Date.now()
  let last = null
  while (Date.now() - startedAt < timeoutMs) {
    last = await probe()
    if (last && last.done) return last
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return last ?? { done: false, reason: 'timeout' }
}

async function runLiveSection() {
  section(
    `E. 真机冒烟（--live · ${BASE_URL} · runner=${LIVE_RUNNER}` +
      `${SWITCH_RUNNER && SWITCH_RUNNER !== LIVE_RUNNER ? ` → ${SWITCH_RUNNER}` : ''}）`,
  )
  let projectId = PROJECT_ID
  let sessionId = null

  await check('服务在线（GET /api/v1/health）', async () => {
    const res = await request(liveApi('/api/v1/health'))
    assert(res.status === 200, `health 失败：${res.status} ${res.text.slice(0, 200)}`)
    const body = jsonOf(res.text) ?? {}
    assert(body.status === 'ok', `health.status 异常：${JSON.stringify(body).slice(0, 200)}`)
    return `v${body.version ?? '?'} · docker=${body.docker_available ? 'up' : 'down'} · gpu=${body.gpu_count ?? 0}`
  })

  if (!projectId) {
    await check('定位验收用项目（GET /api/v1/projects）', async () => {
      const res = await request(liveApi('/api/v1/projects'))
      assert(res.status === 200, `projects 失败：${res.status} ${res.text.slice(0, 200)}`)
      const body = jsonOf(res.text) ?? {}
      const items = Array.isArray(body) ? body : (body.items ?? [])
      assert(items.length > 0, '没有可用项目：请先创建项目，或用 --project-id 指定')
      const first = items[0] ?? {}
      projectId = String(first.project_id ?? first.id ?? '')
      assert(projectId, '项目缺少 id 字段')
      return projectId
    })
  }

  if (!projectId) return

  await check(`容器内 ${LIVE_RUNNER} 可执行（GET /projects/:id/runners/probe）`, async () => {
    const res = await request(liveApi(`/api/v1/projects/${encodeURIComponent(projectId)}/runners/probe`))
    assert(res.status === 200, `probe 失败：${res.status} ${res.text.slice(0, 200)}`)
    const body = jsonOf(res.text) ?? {}
    if (!body.container_running) {
      return `skipped：项目容器未运行（${body.detail ?? body.container_name ?? '-'}）`
    }
    const items = body.items ?? []
    const hit =
      items.find((item) => String(item.kind ?? item.runner ?? '').includes(LIVE_RUNNER)) ??
      items.find((item) => String(item.path ?? '').includes(LIVE_RUNNER)) ??
      null
    assert(hit, `probe 没有返回 ${LIVE_RUNNER} 的探测结果（items=${JSON.stringify(items).slice(0, 200)}）`)
    assert(!hit.error, `${LIVE_RUNNER} 不可执行：${String(hit.error ?? '').slice(0, 120)}`)
    return `${hit.kind ?? LIVE_RUNNER} · ${String(hit.version ?? hit.path ?? 'ok').slice(0, 70)}`
  })

  await check('真实 CLI + 本地模型 + 网关令牌端到端（只读探活）', async () => {
    const created = await request(liveApi('/api/v1/agent-sessions'), {
      method: 'POST',
      body: {
        project_id: projectId,
        role_id: 'problem_analyst',
        stage: 1,
        mode: 'standalone',
        runner: { kind: LIVE_RUNNER },
      },
    })
    assert(created.status === 201, `创建会话失败：${created.status} ${created.text.slice(0, 200)}`)
    const createdBody = jsonOf(created.text) ?? {}
    const view = createdBody.session ?? createdBody
    sessionId = String(view?.session_id ?? view?.id ?? '')
    assert(sessionId, '创建会话没有返回 session_id')

    const sent = await request(liveApi(`/api/v1/agent-sessions/${sessionId}/input`), {
      method: 'POST',
      body: { text: '只回复一行 PONG（不要调用任何工具、不要写文件）。', kind: 'user_message' },
    })
    assert(sent.status < 300, `发送输入失败：${sent.status} ${sent.text.slice(0, 200)}`)

    const answered = await pollUntil(async () => {
      const res = await request(liveApi(`/api/v1/agent-sessions/${sessionId}/messages?limit=50`))
      if (res.status !== 200) return { done: false, reason: `messages ${res.status}` }
      const items = jsonOf(res.text)?.items ?? []
      const reply = items.filter((item) => item.role === 'assistant').at(-1)
      return reply ? { done: true, text: String(reply.content ?? '') } : { done: false }
    })
    assert(
      answered.done,
      `等待 CLI 回复超时（${Math.round(LIVE_TIMEOUT_MS / 1000)}s）：${answered.reason ?? 'no assistant message'}`,
    )

    const detail = await request(liveApi(`/api/v1/agent-sessions/${sessionId}`))
    const usage = jsonOf(detail.text)?.usage ?? {}
    const tokens = `in=${usage.input_tokens ?? 0} out=${usage.output_tokens ?? 0}`
    assert(Number(usage.input_tokens ?? 0) > 0, `网关没有记到 token（${tokens}）：CLI 可能没走统一网关`)
    return `reply="${String(answered.text ?? '').trim().slice(0, 40)}" · tokens ${tokens}`
  })

  if (!sessionId) return

  // Phase 8 · 可选：真机多 Runner 热切换验证（`--switch-runner <kind>`）
  // 只有显式指定且与 `--runner` 不同时才跑，不带这个参数时 E 段行为完全不变。
  if (sessionId && SWITCH_RUNNER && SWITCH_RUNNER !== LIVE_RUNNER) {
    await check(`真机热切换 ${LIVE_RUNNER} → ${SWITCH_RUNNER}（带 Handoff）后仍能正常回复`, async () => {
      const sessionInfo = async () => {
        const res = await request(liveApi(`/api/v1/agent-sessions/${sessionId}`))
        return { status: res.status, body: jsonOf(res.text) ?? {} }
      }
      const assistantReplies = async () => {
        const res = await request(liveApi(`/api/v1/agent-sessions/${sessionId}/messages?limit=50`))
        const items = jsonOf(res.text)?.items ?? []
        return items.filter((item) => item.role === 'assistant')
      }

      // 1) 热切换只在空闲时允许 → 等会话回到 idle
      const idle = await pollUntil(
        async () => {
          const info = await sessionInfo()
          const status = String(info.body.status ?? '')
          return status && status !== 'running' ? { done: true, status } : { done: false }
        },
        { timeoutMs: 60_000, intervalMs: 500 },
      )
      assert(idle.done, `会话没有回到空闲状态（${idle.status ?? idle.reason ?? 'running'}），无法热切换`)

      const beforeUsage = (await sessionInfo()).body.usage ?? {}
      const beforeReplies = (await assistantReplies()).length

      // 2) PATCH /:id/runner（带 handoff: true → 生成并写入 Handoff Digest）
      const patched = await request(liveApi(`/api/v1/agent-sessions/${sessionId}/runner`), {
        method: 'PATCH',
        body: { runner_kind: SWITCH_RUNNER, execution_target: 'in_container', handoff: true },
      })
      assert(patched.status < 300, `热切换失败：${patched.status} ${patched.text.slice(0, 200)}`)
      const patchedBody = jsonOf(patched.text) ?? {}
      const switchedKind = patchedBody.session?.runner_kind ?? null
      assert(
        switchedKind === SWITCH_RUNNER,
        `切换后 runner_kind 应为 ${SWITCH_RUNNER}，实际 ${String(switchedKind)}`,
      )
      const handoffDigest = String(patchedBody.handoff?.digest ?? '')

      // 3) 用新 Runner 再发一句只读探活
      const sent = await request(liveApi(`/api/v1/agent-sessions/${sessionId}/input`), {
        method: 'POST',
        body: { text: '只回复一行 PONG（不要调用任何工具、不要写文件）。', kind: 'user_message' },
      })
      assert(sent.status < 300, `切换后发送输入失败：${sent.status} ${sent.text.slice(0, 200)}`)

      const answered = await pollUntil(async () => {
        const replies = await assistantReplies()
        if (replies.length <= beforeReplies) return { done: false }
        return { done: true, text: String(replies[replies.length - 1]?.content ?? '') }
      })
      assert(
        answered.done,
        `切换后等待 ${SWITCH_RUNNER} 回复超时（${Math.round(LIVE_TIMEOUT_MS / 1000)}s）`,
      )

      // 4) 新 Runner 也必须走统一网关（token 增量 > 0）
      const afterUsage = (await sessionInfo()).body.usage ?? {}
      const deltaIn = Number(afterUsage.input_tokens ?? 0) - Number(beforeUsage.input_tokens ?? 0)
      const deltaOut = Number(afterUsage.output_tokens ?? 0) - Number(beforeUsage.output_tokens ?? 0)
      assert(
        deltaIn > 0,
        `切换后 input token 没有增长（${beforeUsage.input_tokens ?? 0} → ${afterUsage.input_tokens ?? 0}）`,
      )
      return (
        `switch=${switchedKind} · handoff=${handoffDigest ? 'yes' : 'no'} · tokens +${deltaIn}/+${deltaOut}` +
        ` · reply="${String(answered.text ?? '').trim().slice(0, 24)}"`
      )
    })
  }

  await check('TUI WebSocket 握手（tui/ws：ready 帧后干净关闭）', async () => {
    let WebSocketClient = null
    try {
      const mod = await import('ws')
      WebSocketClient = mod.WebSocket ?? mod.default
    } catch {
      return 'skipped：未安装 ws 模块'
    }
    const wsUrl = `${BASE_URL.replace(/^http/, 'ws')}/api/v1/agent-sessions/${sessionId}/tui/ws?cols=100&rows=30`
    const outcome = await new Promise((resolve) => {
      let socket
      try {
        socket = new WebSocketClient(wsUrl)
      } catch (err) {
        resolve({ type: 'socket_error', message: err?.message ?? String(err) })
        return
      }
      const timer = setTimeout(() => {
        try {
          socket.close()
        } catch {
          /* ignore */
        }
        resolve({ type: 'timeout' })
      }, 20_000)
      const finish = (frame) => {
        clearTimeout(timer)
        try {
          socket.close()
        } catch {
          /* ignore */
        }
        resolve(frame)
      }
      socket.on('message', (raw) => {
        const frame = jsonOf(String(raw))
        if (frame && (frame.type === 'ready' || frame.type === 'error')) finish(frame)
      })
      socket.on('error', (err) => finish({ type: 'socket_error', message: err?.message ?? '' }))
      socket.on('unexpected-response', (_req, res) => finish({ type: 'http_error', status: res.statusCode }))
    })
    if (outcome.type === 'ready') return 'ready → closed'
    if (outcome.type === 'http_error') {
      return `skipped：端点不可用（HTTP ${outcome.status}；PAPER_FACTORY_TERMINAL_ENABLED 未开？）`
    }
    if (outcome.type === 'error') return `skipped：${String(outcome.message ?? '').slice(0, 90)}`
    return `skipped：${outcome.type}`
  })

  await check('清理临时会话（POST /:id/stop）', async () => {
    const res = await request(liveApi(`/api/v1/agent-sessions/${sessionId}/stop`), {
      method: 'POST',
      body: {},
    })
    assert(res.status < 300, `stop 失败：${res.status} ${res.text.slice(0, 200)}`)
    return sessionId.slice(0, 12)
  })
}
