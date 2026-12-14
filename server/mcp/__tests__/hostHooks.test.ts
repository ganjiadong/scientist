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
  sharePull,
  type HostMcpStore,
} from '../hostHooks'
import type { McpContext } from '../server'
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
