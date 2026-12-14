/**
 * Phase 5 · MCP 宿主钩子接线 + 只读角色内存提交闭环
 *
 * 覆盖两件事：
 * 1. `createHostMcpHooks()` 把 `pf_get_stage_context` / `pf_share_pull` / `pf_report_blocked`
 *    真正接到 store（goal / 上游步骤 / 证据台账、共享目录、事件流），且**不泄露宿主绝对路径**；
 * 2. 只读角色的 `pf_submit_result` 经网关租约 `submittedResult()` → `finalizeCliStep`
 *    零落盘收口（`source='mcp_memory'`、不触发 `payloadRepair`、不写任何文件）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createHostMcpHooks,
  getStageContext,
  reportBlocked,
  requestApproval,
  sharePull,
  type HostMcpStore,
} from '../hostHooks'
import { callMcpTool, type McpContext, type RequestApprovalArgs } from '../server'
import { ApprovalStore } from '../../policy/approvals'
import { startLlmGateway } from '../../llm/gateway'
import { finalizeCliStep } from '../../agent/runners/cliFinalize'
import type { ChildRunResult } from '../../agent/runners/childProcess'
import { makeFakeLlm, makeStepInput, makeTempWorkspace } from '../../agent/__tests__/helpers'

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

const CHILD: ChildRunResult = {
  ok: true,
  exit_code: 0,
  stdout: '',
  stderr: '',
  signal: null,
  timed_out: false,
  aborted: false,
  duration_ms: 5,
}

interface FakeStore extends HostMcpStore {
  appended: Array<{ pipeline_id: string; type: string; payload: Record<string, unknown> }>
  blocked: Array<{ sessionId: string; payload: Record<string, unknown> }>
}

function makeStore(options: { workspacePath?: string } = {}): FakeStore {
  const appended: FakeStore['appended'] = []
  const blocked: FakeStore['blocked'] = []
  const store: FakeStore = {
    appended,
    blocked,
    db: {
      loadPipelineGoals: () => [
        {
          goal_id: 'goal_1',
          pipeline_id: 'run_1',
          objective: '复现 DR-BSA 基线并在子集上验证',
          status: 'active',
          acceptance: ['子集 val_score ≥ 0.80'],
          token_budget: 100000,
          tokens_used: 1200,
          time_budget_sec: null,
          time_used_seconds: 0,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      ] as never,
      loadPipelineMetrics: () =>
        [
          { metric_id: 'm1', name: 'val_score', value: 0.8123, split: 'test' },
        ] as never,
      loadPipelineEvidence: () =>
        [
          { evidence_id: 'e1', kind: 'log', ref: 'runs/train.log', detail: 'loss 收敛' },
        ] as never,
    },
    pipelines: {
      get: () =>
        ({
          id: 'run_1',
          workspace_path: options.workspacePath ?? null,
          steps: [
            {
              step_id: 's0',
              stage: 1,
              role_id: 'problem_analyst',
              verdict: 'Good',
              output_summary: '已确认问题边界',
            },
          ],
        }) as never,
    },
    events: {
      append: (input) => {
        appended.push(input)
        return input
      },
    },
    agentSessions: {
      notifyBlocked: (sessionId, payload) => {
        blocked.push({ sessionId, payload })
      },
    },
  }
  return store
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

// ---------------------------------------------------------------------------
// pf_get_stage_context
// ---------------------------------------------------------------------------

test('hostHooks: getStageContext 按 section 返回 goal / 上游 / 证据，且不含宿主绝对路径', () => {
  const store = makeStore({ workspacePath: '/host/abs/path/workspace' })
  const options = { shareRoot: '/host/abs/share' }

  const all = getStageContext(store, contextOf(), { section: 'all' }, options)
  assert.equal(all.ok, true)
  assert.match(all.text, /复现 DR-BSA 基线/)
  assert.match(all.text, /problem_analyst/)
  assert.match(all.text, /val_score = 0\.8123/)
  assert.match(all.text, /证据台账：1 条/)
  // 绝不泄露宿主绝对路径（goal / 步骤 / 证据都只给相对信息）
  assert.equal(all.text.includes('/host/abs'), false)
  assert.equal(JSON.stringify(all.structured).includes('/host/abs'), false)

  const goalOnly = getStageContext(store, contextOf(), { section: 'goal' }, options)
  assert.match(goalOnly.text, /验收条件/)
  assert.equal(goalOnly.text.includes('上游阶段产出摘要'), false)

  const upstreamOnly = getStageContext(store, contextOf(), { section: 'upstream' }, options)
  assert.match(upstreamOnly.text, /上游阶段产出摘要/)
  assert.equal(upstreamOnly.text.includes('目标（goal）'), false)

  // 未知 section 回落 all；没有 run 时也不炸
  const fallback = getStageContext(store, contextOf(), { section: 'nonsense' }, options)
  assert.equal(fallback.ok, true)
  const noRun = getStageContext(store, contextOf({ runId: null }), { section: 'all' }, options)
  assert.match(noRun.text, /没有登记 goal/)
})

// ---------------------------------------------------------------------------
// pf_share_pull
// ---------------------------------------------------------------------------

test('hostHooks: sharePull 受控拷贝共享资产并记事件；路径穿越被拒绝', () => {
  const shareRoot = tempDir('pf-share-')
  const workspaceRoot = tempDir('pf-ws-')
  const store = makeStore({ workspacePath: workspaceRoot })
  try {
    fs.mkdirSync(path.join(shareRoot, 'models', 'bert'), { recursive: true })
    fs.writeFileSync(path.join(shareRoot, 'models', 'bert', 'config.json'), '{"hidden":768}')

    const ok = sharePull(
      store,
      contextOf({ workspacePath: workspaceRoot }),
      { assetPath: 'models/bert', targetSubdir: 'weights' },
      { shareRoot },
    )
    assert.equal(ok.ok, true)
    assert.match(ok.text, /已从共享目录拉取/)
    assert.ok(fs.existsSync(path.join(workspaceRoot, 'weights', 'bert', 'config.json')))
    assert.equal(store.appended.at(-1)?.type, 'mcp.share_pull')
    assert.equal(store.appended.at(-1)?.payload.local_path, 'weights/bert')

    // 路径穿越必须被挡（不会写到工作区之外）
    const escaped = sharePull(
      store,
      contextOf({ workspacePath: workspaceRoot }),
      { assetPath: '../etc/passwd', targetSubdir: null },
      { shareRoot },
    )
    assert.equal(escaped.ok, false)

    // 没有工作区上下文 → 可读拒绝
    const noWorkspace = sharePull(store, contextOf(), { assetPath: 'models/bert', targetSubdir: null }, { shareRoot })
    assert.equal(noWorkspace.ok, false)
    assert.match(noWorkspace.text, /没有绑定工作区/)
  } finally {
    fs.rmSync(shareRoot, { recursive: true, force: true })
    fs.rmSync(workspaceRoot, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// pf_report_blocked
// ---------------------------------------------------------------------------

test('hostHooks: reportBlocked 写 cli_blocked 事件并广播到会话事件流', () => {
  const store = makeStore()
  const outcome = reportBlocked(
    store,
    contextOf(),
    { reason: 'GPU 显存不足（OOM）', category: 'environment', suggestedAction: '换更小 batch' },
    { shareRoot: '/tmp/share' },
  )
  assert.equal(outcome.ok, true)
  assert.equal(store.appended.at(-1)?.type, 'cli_blocked')
  assert.equal(store.appended.at(-1)?.payload.reason, 'GPU 显存不足（OOM）')
  assert.equal(store.appended.at(-1)?.payload.category, 'environment')
  assert.equal(store.blocked.at(-1)?.sessionId, 'ags_1')
  assert.match(outcome.text, /已登记阻塞/)
})

test('hostHooks: createHostMcpHooks 暴露三个工具并转发宿主日志', () => {
  const store = makeStore()
  const logs: string[] = []
  const hooks = createHostMcpHooks(store, { shareRoot: '/tmp/share', log: (m) => logs.push(m) })
  assert.equal(typeof hooks.stageContext, 'function')
  assert.equal(typeof hooks.sharePull, 'function')
  assert.equal(typeof hooks.reportBlocked, 'function')
  hooks.onResultSubmitted?.(contextOf(), { summary: 'x', verdict: 'Good' }, {
    stored: 'memory',
    resultPath: null,
  })
  assert.match(logs.at(-1) ?? '', /结构化结果已提交/)
})

// ---------------------------------------------------------------------------
// 只读角色：pf_submit_result → submittedResult() → finalizeCliStep 零落盘
// ---------------------------------------------------------------------------

function postMcp(port: number, body: string, token: string): Promise<{ status: number; text: string }> {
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
          authorization: `Bearer ${token}`,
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

test('hostHooks: 只读角色 pf_submit_result → 租约 submittedResult() → finalizeCliStep 收口且零落盘', async () => {
  const temp = makeTempWorkspace()
  const store = makeStore({ workspacePath: temp.root })
  const hooks = createHostMcpHooks(store, { shareRoot: '/tmp/share' })
  const gateway = await startLlmGateway({ port: 0, host: '127.0.0.1', mcp: hooks })
  try {
    const handle = gateway.issueSessionToken({
      sessionId: 'ags_ro',
      runId: 'run_1',
      stepId: 'step_ro',
      roleId: 'subset_critic',
      stage: 2,
      workspacePath: temp.root,
      resultPath: null,
      outputSchema: SCHEMA,
      readOnly: true,
      profile: { provider: 'openai', base_url: 'http://127.0.0.1:9', model: 'fake', api_key: 'sk-x', timeout_sec: 0 },
    })

    // 1) 非法 payload：字段级报错，且不登记到租约
    const bad = await postMcp(
      gateway.port,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'pf_submit_result', arguments: { payload: { summary: 'ok', verdict: 'nope' } } },
      }),
      handle.token,
    )
    assert.equal(bad.status, 200)
    assert.match(bad.text, /isError/)
    assert.equal(handle.submittedResult(), null, '校验失败不得登记')

    // 2) 合法 payload：登记到租约（内存态，只读角色不落盘）
    const good = await postMcp(
      gateway.port,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'pf_submit_result', arguments: { payload: { summary: '结论', verdict: 'Good' } } },
      }),
      handle.token,
    )
    assert.equal(good.status, 200)
    assert.match(good.text, /memory/)
    assert.deepEqual(handle.submittedResult(), { summary: '结论', verdict: 'Good' })

    // 3) finalizeCliStep 优先采信内存提交：不再触发 payloadRepair（假 LLM 不该被调用）
    const llm = makeFakeLlm([{ text: '{"summary":"不该走到这里","verdict":"Good"}' }])
    const input = makeStepInput(temp, llm, {})
    const finalized = await finalizeCliStep({
      input,
      child: CHILD,
      // 故意让「首次提取」失败：走 MCP 优先级时必须直接收口、不去纠错
      extraction: {
        ok: false,
        payload: null,
        source: 'none',
        file_present: false,
        error: '既没有 result.json，也没有可解析的 JSON 输出',
      },
      finalText: '',
      resultFilePath: path.join(temp.root, '.pf', 'runs', 'run_1', 'steps', 'k', 'result.json'),
      readOnly: true,
      notes: [],
      usage: { input_tokens: 3, output_tokens: 1, cached_input_tokens: 0 },
      mcpSubmittedPayload: handle.submittedResult(),
    })
    assert.equal(finalized.extraction.ok, true)
    assert.equal(finalized.extraction.source, 'mcp_memory')
    assert.deepEqual(finalized.extraction.payload, { summary: '结论', verdict: 'Good' })
    assert.equal(llm.requests.length, 0, '命中 MCP 内存提交时不得再调 payloadRepair')
    assert.ok(finalized.notes.includes('result_source=mcp_memory'))
    assert.equal(finalized.usage.input_tokens, 3, 'usage 不得被纠错叠加')
    // 零落盘：只读角色任何文件都没写
    assert.equal(
      fs.existsSync(path.join(temp.root, '.pf', 'runs', 'run_1', 'steps', 'k', 'result.json')),
      false,
    )
  } finally {
    temp.cleanup()
    await gateway.close()
  }
})

// ---------------------------------------------------------------------------
// Phase 6 · pf_request_approval（挂起 → 唤醒 → 决定回传 CLI）
// ---------------------------------------------------------------------------

/** 假 store + 真实的 `ApprovalStore`（等待者 / 会话级放行缓存都是生产实现） */
function approvalFixture(options: {
  approvalPolicy?: () => string | null
  approvalTimeoutMs?: number
} = {}) {
  const approvals = new ApprovalStore({ timeout_ms: 60_000 })
  const store = Object.assign(makeStore(), { approvals })
  const events: Array<{ phase: string; payload: Record<string, unknown> }> = []
  store.agentSessions!.notifyCliApproval = (_sessionId, phase, payload) => {
    events.push({ phase, payload })
  }
  return {
    store,
    approvals,
    events,
    options: {
      shareRoot: path.join(os.tmpdir(), 'pf-share'),
      approvalPolicy: options.approvalPolicy ?? (() => 'on_request'),
      ...(options.approvalTimeoutMs !== undefined ? { approvalTimeoutMs: options.approvalTimeoutMs } : {}),
    },
  }
}

function approvalArgs(overrides: Partial<RequestApprovalArgs> = {}): RequestApprovalArgs {
  return {
    kind: 'shell',
    summary: '在容器里重装 torch 2.4（会覆盖镜像自带版本）',
    detail: '需要 torch 2.4 才能跑通 DR-BSA 的 baseline',
    command: 'pip install torch==2.4.0',
    path: null,
    ...overrides,
  }
}

test('hostHooks: pf_request_approval 挂起 → 用户 allow_once → 唤醒并回传 allow_once', async () => {
  const { store, approvals, events, options } = approvalFixture()

  const pending = requestApproval(store, contextOf(), approvalArgs(), options)
  // `ApprovalStore.request()` 是同步登记的，所以此刻一定有 pending 项
  const waiting = approvals.pending('run_1')
  assert.equal(waiting.length, 1, '必须落一条 pending 审批')
  assert.equal(events.filter((item) => item.phase === 'requested').length, 1, '必须广播 cli.approval.requested')
  assert.equal(events[0]?.payload.kind, 'shell')
  assert.match(String(events[0]?.payload.summary), /重装 torch/)
  assert.equal(store.appended.filter((item) => item.type === 'cli_approval_requested').length, 1)

  // 用户在前端点 [Y]（走的是既有 REST 的同一条路径：ApprovalStore.resolveByUser）
  const decided = approvals.resolveByUser(waiting[0]!.approval_id, 'allow_once')
  assert.equal(decided.ok, true)

  const outcome = await pending
  assert.equal(outcome.ok, true)
  assert.equal(outcome.structured?.approved, true)
  assert.equal(outcome.structured?.decision, 'allow_once')
  assert.match(outcome.text, /人工已放行/)
  const resolved = events.find((item) => item.phase === 'resolved')
  assert.equal(resolved?.payload.decision, 'allow_once')
})

test('hostHooks: allow_session（allow_for_run）后同类操作秒回，不再挂起', async () => {
  const { store, approvals, options } = approvalFixture()

  const first = requestApproval(store, contextOf(), approvalArgs(), options)
  const waiting = approvals.pending('run_1')
  assert.equal(waiting.length, 1)
  approvals.resolveByUser(waiting[0]!.approval_id, 'allow_for_run')
  const firstOutcome = await first
  assert.equal(firstOutcome.structured?.decision, 'allow_session')

  // 第二条同签名的请求：直接命中会话缓存（若挂起，下面的 await 会一直不返回 → 测试超时）
  const second = await requestApproval(store, contextOf(), approvalArgs(), options)
  assert.equal(second.ok, true)
  assert.equal(second.structured?.approved, true)
  assert.equal(second.structured?.bypass, 'session_cache')
  assert.equal(approvals.pending('run_1').length, 0, '不得再落一条 pending')
})

test('hostHooks: pf_request_approval 被拒绝 → approved=false / decision=deny', async () => {
  const { store, approvals, events, options } = approvalFixture()

  const pending = requestApproval(store, contextOf(), approvalArgs(), options)
  const waiting = approvals.pending('run_1')
  approvals.resolveByUser(waiting[0]!.approval_id, 'deny')

  const outcome = await pending
  assert.equal(outcome.ok, true, '被拒绝是正常结论，不是工具执行错误')
  assert.equal(outcome.structured?.approved, false)
  assert.equal(outcome.structured?.decision, 'deny')
  assert.match(outcome.text, /人工已拒绝/)
  assert.match(outcome.text, /不要重复提交同一操作/)
  assert.equal(events.find((item) => item.phase === 'resolved')?.payload.decision, 'deny')
  // 拒绝不写进「会话放行」缓存：下一次同类操作仍然要问
  assert.equal(approvals.lookup({ run_id: 'run_1', signature: String(outcome.structured?.signature) }), null)
})

test('hostHooks: pf_request_approval 超时 → 自动 deny（不让 CLI 永久挂住）', async () => {
  const { store, events, options } = approvalFixture({ approvalTimeoutMs: 30 })

  const startedAt = Date.now()
  const outcome = await requestApproval(store, contextOf(), approvalArgs(), options)
  const elapsed = Date.now() - startedAt

  assert.equal(outcome.ok, true)
  assert.equal(outcome.structured?.approved, false)
  assert.equal(outcome.structured?.decision, 'deny')
  assert.match(String(outcome.structured?.feedback), /超时/)
  assert.ok(elapsed >= 25, `应按 approvalTimeoutMs 超时（实际 ${elapsed}ms）`)
  assert.equal(events.find((item) => item.phase === 'resolved')?.payload.decision, 'deny')
})

test('hostHooks: yolo（非人工档位）秒回放行，不落审批行', async () => {
  const { store, approvals, options } = approvalFixture({ approvalPolicy: () => 'never' })

  const outcome = await requestApproval(store, contextOf(), approvalArgs(), options)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.structured?.approved, true)
  assert.equal(outcome.structured?.bypass, 'policy')
  assert.equal(approvals.list().length, 0, 'yolo 档不得落库')
})

test('mcp: tools/call pf_request_approval 走宿主钩子并回结构化结论', async () => {
  const calls: RequestApprovalArgs[] = []
  const result = await callMcpTool(
    'pf_request_approval',
    { kind: 'file', summary: '覆盖 /workspace/train.py', path: 'train.py' },
    contextOf(),
    {
      requestApproval: (_context, args) => {
        calls.push(args)
        return { ok: true, text: '人工已放行', structured: { approved: true, decision: 'allow_once' } }
      },
    },
  )
  assert.equal(result.ok, true)
  assert.equal(result.structured?.approved, true)
  assert.deepEqual(calls, [
    { kind: 'file', summary: '覆盖 /workspace/train.py', detail: null, command: null, path: 'train.py' },
  ])

  // 缺 summary → 明确的参数错误（不是静默挂起）
  const missing = await callMcpTool('pf_request_approval', { kind: 'shell' }, contextOf(), {})
  assert.equal(missing.ok, false)
  assert.match(missing.text, /summary/)
})
