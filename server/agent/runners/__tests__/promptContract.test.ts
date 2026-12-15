/**
 * Runner 层 · 外部 CLI 任务包与结构化结果契约
 *
 * 覆盖：
 * - Prompt 渲染：包含角色准则 / 任务 / schema / 交付文件路径，且**不出现**自研工具名；
 * - `prompt.md` 落在 `.pf/runs/<run_id>/steps/<step_key>/`；
 * - `result.json` 优先、stdout JSON 兜底、schema 不过要报错。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AgentStepInput } from '../../types'
import { makeBudget, makeRole } from '../../__tests__/helpers'
import { allowAllPolicy } from '../../policy'
import {
  extractAndValidateCliResult,
  extractLastJsonObject,
  isStandaloneRun,
  neutralizeBuiltinToolMentions,
  renderCliPrompt,
  stepArtifactPaths,
  stepKeyFor,
  writeCliPrompt,
} from '../promptContract'

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary'],
  properties: {
    summary: { type: 'string' },
    ok: { type: 'boolean' },
  },
}

function makeInput(root: string, overrides: Partial<AgentStepInput> = {}): AgentStepInput {
  const workspace = {
    rootDir: root,
    viewFile: () => ({ path: 'x', content: '', total_lines: 0, start_line: 1, end_line: 0, truncated: false }),
    findFiles: () => ({ root: '.', pattern: '*', entries: [], truncated: false, total: 0 }),
    grepFiles: () => ({ pattern: '', matches: [], truncated: false, total: 0 }),
    applyPatch: () => ({ ok: true, path: 'x', applied: true, created: false, start_line: 1, end_line: 1 }),
  } as unknown as AgentStepInput['workspace']
  return {
    run: { run_id: 'run_contract', project_id: 'proj_1', session_id: 'sess_1', stage: 2 },
    role: {
      ...makeRole({ role_id: 'subset_coder', group: 'coding' }),
      output_schema: SCHEMA,
      output_schema_hint: '{"summary":"一句话结论","ok":true}',
      system_prompt: '你是编码 Agent：先用 apply_patch 改代码，再用 exec_command 跑测试。',
    },
    instruction: '修复 train.py：改完用 apply_patch 提交，最后用 submit_result 交付；上下文余量用 get_context_remaining 查。',
    context: {
      digest: 'digest 兜底文本',
      goal_context: '目标是让 val_score > 0.8',
      layers: [
        { id: 'references', tokens: 12, priority: 1, content: '仓库结构：workspace/train.py' },
        { id: 'instruction', tokens: 3, priority: 0, content: '（这一层应该被跳过）' },
      ],
    },
    historySeed: [
      { role: 'system', content: '（system 不应进历史段）' },
      { role: 'user', content: '上一轮：先看代码' },
      { role: 'assistant', content: '上一轮：已定位到 loss 计算' },
    ],
    budget: makeBudget(),
    signal: new AbortController().signal,
    policy: allowAllPolicy,
    cfg: { provider: 'openai', base_url: 'http://127.0.0.1:8000/v1', api_key: '', model: 'local-model', timeout_sec: 60 },
    workspace,
    ...overrides,
  }
}

function tmpDir(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-prompt-contract-'))
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('promptContract: 自研工具名被中性化（外部 CLI 不会去找不存在的工具）', () => {
  const text = neutralizeBuiltinToolMentions(
    '用 apply_patch 改文件，用 submit_result 交付，用 get_context_remaining 查余量。',
  )
  for (const tool of ['apply_patch', 'submit_result', 'get_context_remaining']) {
    assert.equal(text.includes(tool), false, `不应出现 ${tool}`)
  }
  assert.match(text, /直接编辑目标文件/)
  assert.match(text, /把结构化结果写入 result\.json/)
})

test('promptContract: Prompt 渲染包含角色/任务/schema/交付路径，且不含自研工具名', () => {
  const tmp = tmpDir()
  try {
    const input = makeInput(tmp.dir)
    const paths = stepArtifactPaths(tmp.dir, input.run.run_id, 'subset_coder__s2__a1__run')
    const prompt = renderCliPrompt(input, paths, {
      runnerKind: 'codex',
      model: 'local-model',
      baseUrl: 'http://127.0.0.1:8000/v1',
      cwd: tmp.dir,
    })

    assert.match(prompt, /# Paper Factory · 外部 Agent 任务包/)
    assert.match(prompt, /role_id=subset_coder/)
    assert.match(prompt, /## 角色准则/)
    assert.match(prompt, /## 本次任务/)
    assert.match(prompt, /修复 train\.py/)
    assert.match(prompt, /目标是让 val_score > 0\.8/)
    assert.match(prompt, /仓库结构：workspace\/train\.py/)
    assert.match(prompt, /"summary"/)
    assert.match(prompt, /一句话结论/)
    assert.equal(prompt.includes(paths.relativeResultPath), true, 'Prompt 必须给出相对工作区的交付路径')
    assert.match(prompt, /result\.json/)
    assert.match(prompt, /执行通道：codex/)
    // 历史：system 不进、前序消息进
    assert.match(prompt, /\[assistant\] 上一轮：已定位到 loss 计算/)
    assert.equal(prompt.includes('（system 不应进历史段）'), false)
    // `instruction` 层由「本次任务」承载，不重复
    assert.equal(prompt.includes('（这一层应该被跳过）'), false)

    for (const tool of ['apply_patch', 'submit_result', 'get_context_remaining']) {
      assert.equal(prompt.includes(tool), false, `Prompt 里不应出现自研工具名 ${tool}`)
    }
  } finally {
    tmp.cleanup()
  }
})

test('promptContract: prompt.md 落在 .pf/runs/<run_id>/steps/<step_key>/ 下', () => {
  const tmp = tmpDir()
  try {
    const input = makeInput(tmp.dir)
    const stepKey = stepKeyFor({ roleId: 'subset_coder', stage: 2, attemptNo: 3, scopeKey: 'idea_a' })
    assert.equal(stepKey, 'subset_coder__s2__a3__idea_a')
    const written = writeCliPrompt(input, {
      workspaceRoot: tmp.dir,
      runId: input.run.run_id,
      stepKey,
    })
    const expected = path.join(tmp.dir, '.pf', 'runs', 'run_contract', 'steps', stepKey, 'prompt.md')
    assert.equal(written.paths.promptPath, expected)
    assert.ok(fs.existsSync(expected))
    assert.equal(fs.readFileSync(expected, 'utf8'), written.prompt)
    assert.equal(written.paths.relativePromptPath, `.pf/runs/run_contract/steps/${stepKey}/prompt.md`)
    assert.equal(written.paths.relativeResultPath, `.pf/runs/run_contract/steps/${stepKey}/result.json`)
  } finally {
    tmp.cleanup()
  }
})

test('promptContract: container 视图打印 /workspace 与 /share（host 视图不硬编码共享路径）', () => {
  const tmp = tmpDir()
  try {
    const input = makeInput(tmp.dir)
    const stepKey = stepKeyFor({ roleId: 'subset_coder', stage: 2, attemptNo: 1, scopeKey: 'run' })
    const container = writeCliPrompt(input, {
      workspaceRoot: tmp.dir,
      runId: input.run.run_id,
      stepKey,
      view: 'container',
    })
    assert.ok(container.prompt.includes('工作区根目录：`/workspace`'))
    assert.ok(container.prompt.includes('跨任务共享目录：`/share`'))
    const host = writeCliPrompt(input, {
      workspaceRoot: tmp.dir,
      runId: input.run.run_id,
      stepKey,
    })
    assert.ok(host.prompt.includes(`工作区根目录：\`${tmp.dir}\``))
    assert.equal(host.prompt.includes('跨任务共享目录'), false)
  } finally {
    tmp.cleanup()
  }
})

test('promptContract: result.json 优先读取并通过 schema 校验', () => {
  const tmp = tmpDir()
  try {
    const resultPath = path.join(tmp.dir, 'result.json')
    fs.writeFileSync(resultPath, JSON.stringify({ summary: '来自文件', ok: true }), 'utf8')
    const extraction = extractAndValidateCliResult({
      resultFilePath: resultPath,
      rawFinalText: '```json\n{"summary":"来自 stdout"}\n```',
      role: { role_id: 'subset_coder', output_schema: SCHEMA },
    })
    assert.equal(extraction.ok, true)
    assert.equal(extraction.source, 'result_file')
    assert.equal(extraction.payload?.summary, '来自文件')
    assert.equal(extraction.file_present, true)
  } finally {
    tmp.cleanup()
  }
})

test('promptContract: 没有 result.json 时从 stdout 的最后一个 JSON 块兜底', () => {
  const tmp = tmpDir()
  try {
    const resultPath = path.join(tmp.dir, 'result.json')
    const raw = [
      '先说明一下我的思路……',
      '```json',
      '{"summary":"第一个块"}',
      '```',
      '然后再总结：',
      '{"summary":"最后一个块","ok":false}',
    ].join('\n')
    const extraction = extractAndValidateCliResult({
      resultFilePath: resultPath,
      rawFinalText: raw,
      role: { role_id: 'subset_coder', output_schema: SCHEMA },
    })
    assert.equal(extraction.ok, true)
    assert.equal(extraction.source, 'stdout_json')
    assert.equal(extraction.payload?.summary, '最后一个块')
    assert.equal(extraction.file_present, false)
  } finally {
    tmp.cleanup()
  }
})

test('promptContract: schema 校验失败要给出可读错误（供日志或单次纠错）', () => {
  const tmp = tmpDir()
  try {
    const resultPath = path.join(tmp.dir, 'result.json')
    fs.writeFileSync(resultPath, JSON.stringify({ ok: true }), 'utf8')
    const missing = extractAndValidateCliResult({
      resultFilePath: resultPath,
      role: { role_id: 'subset_coder', output_schema: SCHEMA },
    })
    assert.equal(missing.ok, false)
    assert.equal(missing.payload, null)
    assert.equal(missing.source, 'result_file')
    assert.match(String(missing.error), /schema/)
    assert.match(String(missing.issues), /summary/)

    fs.writeFileSync(resultPath, 'not-json-at-all', 'utf8')
    const broken = extractAndValidateCliResult({
      resultFilePath: resultPath,
      role: { role_id: 'subset_coder', output_schema: SCHEMA },
    })
    assert.equal(broken.ok, false)
    assert.match(String(broken.error), /result\.json/)

    const none = extractAndValidateCliResult({
      resultFilePath: path.join(tmp.dir, 'missing.json'),
      rawFinalText: '我什么都没想到',
      role: { role_id: 'subset_coder', output_schema: SCHEMA },
    })
    assert.equal(none.ok, false)
    assert.equal(none.source, 'none')
    assert.match(String(none.error), /既没有/)
  } finally {
    tmp.cleanup()
  }
})

test('promptContract: 裸 JSON 提取取最后一个配平对象（字符串里的花括号不干扰）', () => {
  const raw = 'a {"x":1} b {"note":"含 } 花括号","y":{"z":2}} tail'
  const parsed = extractLastJsonObject(raw)
  assert.deepEqual(parsed, { note: '含 } 花括号', y: { z: 2 } })
  assert.equal(extractLastJsonObject('没有 JSON'), null)
})

test('promptContract: standalone 会话渲染自由协作契约（不要求 result.json / 不贴 schema）', () => {
  const tmp = tmpDir()
  try {
    const standaloneInput = {
      ...makeInput(tmp.dir),
      run: { run_id: 'standalone:ags_1', project_id: 'proj_1', session_id: 'sess_1', stage: 2 },
    } satisfies AgentStepInput
    assert.equal(isStandaloneRun(standaloneInput), true)
    assert.equal(isStandaloneRun(makeInput(tmp.dir)), false)

    const paths = stepArtifactPaths(tmp.dir, 'standalone:ags_1', 'subset_coder_s2')
    const prompt = renderCliPrompt(standaloneInput, paths, { runnerKind: 'codex' })

    // 自由协作契约：不再要求写 result.json，也不贴流水线 JSON Schema
    assert.match(prompt, /交互式调试会话/)
    assert.match(prompt, /调试会话契约（自由协作）/)
    assert.doesNotMatch(prompt, /必须写入文件/)
    assert.doesNotMatch(prompt, /结果 JSON Schema/)
    assert.doesNotMatch(prompt, /```json/)
    // 但角色准则 / 任务 / 历史照旧（上下文没丢）
    assert.match(prompt, /你是编码 Agent/)
    assert.match(prompt, /修复 train\.py/)

    // 流水线节点仍保留硬性交付契约（零破坏）
    const pipelinePaths = stepArtifactPaths(tmp.dir, 'run_contract', 'subset_coder_s2')
    const pipelinePrompt = renderCliPrompt(makeInput(tmp.dir), pipelinePaths, {})
    assert.match(pipelinePrompt, /必须写入文件/)
    assert.match(pipelinePrompt, /结果 JSON Schema/)

    // writeCliPrompt 自动按 run_id 前缀切换（调用方不需要额外传参）
    const written = writeCliPrompt(standaloneInput, {
      workspaceRoot: tmp.dir,
      runId: 'standalone:ags_1',
      stepKey: 'subset_coder_s2',
      options: { runnerKind: 'custom_cli' },
    })
    assert.match(written.prompt, /调试会话契约（自由协作）/)
  } finally {
    tmp.cleanup()
  }
})
