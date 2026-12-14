/**
 * 第 1 步审查修复项回归（Step 2 一）：
 * 1. 只读角色的 Prompt 契约不再要求写 `result.json`，改为回复末尾 ```json 代码块；
 * 2. Codex JSONL 事件按 call_id 去重（started 只发一次、file_change 只在 done 时收尾）；
 * 3. 墙钟超时的 `budget_stop.limit` 取真实预算而不是 0；
 * 4. 流水线级 `runner_overrides` 能通过 HTTP 入口（store 层同一实现）设置与清空。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ScientistStore } from '../../../store'
import type { AgentEvent } from '../../types'
import { makeFakeLlm, makeStepInput, makeTempWorkspace } from '../../__tests__/helpers'
import { buildCliStepResult, emptyUsage } from '../cliOutcome'
import { codexRunner, consumeCodexJsonLine, createCodexAccumulator } from '../codexRunner'
import { renderCliPrompt, stepArtifactPaths } from '../promptContract'
import type { ChildRunResult } from '../childProcess'

const SCHEMA = {
  type: 'object',
  additionalProperties: true,
  required: ['summary'],
  properties: { summary: { type: 'string' } },
}

function makeRoleManifest(overrides: Record<string, unknown> = {}) {
  return {
    role_id: 'subset_critic',
    group: 'review' as const,
    system_prompt: '你是只读评审。',
    output_schema: SCHEMA,
    temperature: 0,
    ...overrides,
  }
}

function makeReadOnlyInput(root: string, overrides: Parameters<typeof makeStepInput>[2] = {}) {
  const temp = { root } as never
  const llm = makeFakeLlm([{ text: 'unused' }])
  return makeStepInput(temp, llm, {
    role: makeRoleManifest(),
    ...overrides,
  })
}

test('fix1: 只读 Prompt 明确禁止写文件，改要求回复末尾的 ```json 代码块', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-fix-readonly-'))
  try {
    const input = makeReadOnlyInput(root)
    const paths = stepArtifactPaths(root, 'run_fix', 'subset_critic__s4__a1__run')
    const readOnlyPrompt = renderCliPrompt(input, paths, { readOnly: true })
    assert.match(readOnlyPrompt, /只读角色/)
    assert.match(readOnlyPrompt, /禁止创建或修改任何文件/)
    assert.match(readOnlyPrompt, /```json/)
    assert.equal(readOnlyPrompt.includes('最终结构化结果**必须写入文件**'), false)
    assert.equal(readOnlyPrompt.includes('把结构化结果写入 result.json'), false)

    // 写角色仍然是「必须写入文件」
    const writablePrompt = renderCliPrompt(
      { ...input, role: { ...input.role, role_id: 'subset_coder', group: 'coding' } },
      paths,
      { readOnly: false },
    )
    assert.match(writablePrompt, /必须写入文件/)
    assert.equal(writablePrompt.includes('只读角色'), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('fix1: codexRunner 对只读角色把 readOnly 传给 Prompt（端到端）', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = path.join(temp.root, 'mock-codex.cjs')
    fs.writeFileSync(
      script,
      [
        "const fs = require('node:fs')",
        "const path = require('node:path')",
        "const cwd = process.cwd()",
        'let stdin = ""',
        'process.stdin.on("data", (c) => { stdin += c })',
        'process.stdin.on("end", () => {',
        '  fs.writeFileSync(path.join(cwd, "captured-prompt.md"), stdin, "utf8")',
        '  process.stdout.write("```json\\n{\\"summary\\":\\"只读结论\\"}\\n```\\n")',
        '})',
      ].join('\n'),
      'utf8',
    )
    const input = makeStepInput(temp, makeFakeLlm([{ text: 'unused' }]), {
      role: makeRoleManifest(),
    })
    const result = await codexRunner.run(input, {
      kind: 'codex',
      execution_target: 'host_workspace',
      binary: `"${process.execPath}" "${script}"`,
    })
    assert.equal(result.finished, true, `只读角色应能用 stdout JSON 交付（error=${result.error?.message ?? 'none'}）`)
    assert.equal(result.finalPayload?.summary, '只读结论')
    const captured = fs.readFileSync(path.join(temp.root, 'captured-prompt.md'), 'utf8')
    assert.match(captured, /只读角色/)
    assert.match(captured, /```json/)
  } finally {
    temp.cleanup()
  }
})

test('fix2: Codex 同一 call_id 多次 item.updated 只发一次 tool_call_started；file_change 只在 done 收尾', () => {
  const acc = createCodexAccumulator()
  const events: AgentEvent[] = []
  const hooks = { onEvent: (event: AgentEvent) => events.push(event) }

  const command = {
    type: 'item.updated',
    item: { id: 'item_1', type: 'command_execution', command: ['bash', '-lc', 'ls'], status: 'in_progress' },
  }
  consumeCodexJsonLine(JSON.stringify(command), acc, hooks)
  consumeCodexJsonLine(JSON.stringify(command), acc, hooks)
  consumeCodexJsonLine(JSON.stringify(command), acc, hooks)
  const started = events.filter((event) => event.type === 'tool_call_started')
  assert.equal(started.length, 1, 'started 必须按 call_id 去重')
  assert.equal(acc.toolCalls.length, 0, '未完成前不落 toolCalls')

  consumeCodexJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_1', type: 'command_execution', command: ['bash', '-lc', 'ls'], status: 'completed', exit_code: 0 },
    }),
    acc,
    hooks,
  )
  consumeCodexJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_1', type: 'command_execution', command: ['bash', '-lc', 'ls'], status: 'completed', exit_code: 0 },
    }),
    acc,
    hooks,
  )
  const finished = events.filter((event) => event.type === 'tool_call_finished')
  assert.equal(finished.length, 1, 'finished 也必须去重')
  assert.equal(acc.toolCalls.length, 1)

  // file_change：updated 只开不结，completed 才收尾
  const change = {
    type: 'item.updated',
    item: { id: 'item_2', type: 'file_change', path: 'workspace/train.py', status: 'in_progress' },
  }
  consumeCodexJsonLine(JSON.stringify(change), acc, hooks)
  consumeCodexJsonLine(JSON.stringify(change), acc, hooks)
  assert.equal(acc.toolCalls.filter((call) => call.name === 'edit').length, 0)
  consumeCodexJsonLine(
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_2', type: 'file_change', path: 'workspace/train.py', status: 'completed' },
    }),
    acc,
    hooks,
  )
  assert.equal(acc.toolCalls.filter((call) => call.name === 'edit').length, 1)
  assert.equal(acc.startedCallIds.size, 2)
})

test('fix3: 墙钟超时的 budget_stop.limit 取本次步骤的真实预算', () => {
  const temp = makeTempWorkspace()
  try {
    const input = makeStepInput(temp, makeFakeLlm([{ text: 'unused' }]), {
      budget: {
        maxTurns: 1,
        maxToolCalls: 1,
        maxWallClockMs: 90_000,
        maxToolOutputBytes: 1024,
        maxConsecutiveFailures: 1,
        continuationMax: 0,
        goalContinuationMax: 0,
      },
    })
    const child: ChildRunResult = {
      ok: false,
      exit_code: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: '',
      timed_out: true,
      aborted: false,
      duration_ms: 91_000,
    }
    const result = buildCliStepResult({
      input,
      runnerKind: 'codex',
      paths: stepArtifactPaths(temp.root, input.run.run_id, 'step'),
      prompt: 'p',
      child,
      extraction: { ok: false, payload: null, source: 'none', file_present: false, error: 'timeout' },
      finalText: '',
      toolCalls: [],
      usage: emptyUsage(),
      turns: 1,
    })
    assert.equal(result.error?.kind, 'budget')
    assert.equal(result.error?.budget_stop?.key, 'wall_clock')
    assert.equal(result.error?.budget_stop?.limit, 90, 'limit 必须是 90000ms → 90s，而不是 0')
    assert.equal(result.error?.budget_stop?.current, 91)
  } finally {
    temp.cleanup()
  }
})

test('fix4: 流水线级 runner_overrides —— 写入 / 清空 / 校验 / 持久化', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-fix-pipeline-runner-'))
  const prevRoot = process.env.PAPER_FACTORY_ROOT_DIR
  process.env.PAPER_FACTORY_ROOT_DIR = root
  delete process.env.PAPER_FACTORY_DEFAULT_RUNNER
  delete process.env.PAPER_FACTORY_AGENT_RUNNERS
  try {
    const store = new ScientistStore(path.join(root, 'data'))
    const project = await store.createProject({ name: 'fix4-project', auto_start: false })
    const run = store.pipelines.create({
      project_id: project.id,
      title: 'fix4',
      problem_statement: 'x',
      execution_mode: 'auto',
      step_mode: false,
      linked_session_id: null,
      budget_config: null,
      agent_model_overrides: null,
      prompt_overrides: null,
      stub_script: null,
      runner_overrides: store.normalizePipelineRunnerOverrides({
        roles: { subset_coder: { kind: 'codex', binary: '/opt/codex' } },
        groups: { review: { kind: 'claude_code' } },
      }),
    })
    assert.deepEqual(run.runner_overrides?.roles?.subset_coder, {
      kind: 'codex',
      binary: '/opt/codex',
      execution_target: 'in_container',
    })
    assert.deepEqual(run.runner_overrides?.groups?.review, {
      kind: 'claude_code',
      execution_target: 'in_container',
    })

    // PATCH 路径：清空覆盖（null → {}）
    store.updatePipeline(run.id, { runner_overrides: null })
    assert.deepEqual(store.pipelines.get(run.id)?.runner_overrides, {})

    // PATCH 路径：整组替换
    store.updatePipeline(run.id, {
      runner_overrides: { roles: { subset_critic: { kind: 'antigravity' } } },
    })
    assert.deepEqual(store.pipelines.get(run.id)?.runner_overrides, {
      roles: { subset_critic: { kind: 'antigravity', execution_target: 'in_container' } },
    })

    // 非法配置：未知 kind / 未知分组 / 未知角色
    assert.throws(
      () => store.normalizePipelineRunnerOverrides({ roles: { subset_coder: { kind: 'nope' } } }),
      /未知 Runner/,
    )
    assert.throws(
      () => store.normalizePipelineRunnerOverrides({ groups: { nope: { kind: 'codex' } } }),
      /未知角色分组/,
    )
    assert.throws(
      () => store.normalizePipelineRunnerOverrides({ roles: { nope: { kind: 'codex' } } }),
      /未注册的子 Agent 角色/,
    )
    assert.equal(store.normalizePipelineRunnerOverrides(undefined), null, 'undefined = 不改动')

    // 覆盖会参与路由：pipeline[role] 优先于全局默认
    const route = store.resolveRunnerRouteFor({
      roleId: 'subset_critic',
      group: 'review',
      pipeline: store.pipelines.get(run.id)?.runner_overrides ?? null,
    })
    assert.equal(route.source, 'pipeline_role')
    assert.equal(route.config.kind, 'antigravity')
  } finally {
    if (prevRoot === undefined) delete process.env.PAPER_FACTORY_ROOT_DIR
    else process.env.PAPER_FACTORY_ROOT_DIR = prevRoot
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* Windows 上 sqlite 句柄可能还占着 */
    }
  }
})
