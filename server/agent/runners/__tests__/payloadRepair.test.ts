/**
 * Runner 层 · 结构化结果**单次自动纠错**（`payloadRepair.ts`，全离线）
 *
 * 锁死的语义：
 * 1. 只对「子进程正常退出 + 提取/校验失败」纠错，且默认只试 1 次；
 * 2. 修复结果必须**再过一遍** `validateRolePayload`，通过才写回 `result.json` 并累加 usage；
 * 3. 修不好/关掉开关/超时/中止 → 原样失败，原始错误保留（绝不伪造数据）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { makeFakeLlm, makeStepInput, makeTempWorkspace } from '../../__tests__/helpers'
import type { ChildRunResult } from '../childProcess'
import { CLI_REPAIR_ENV, cliRepairRetries, repairCliPayload } from '../payloadRepair'
import type { CliResultExtraction } from '../promptContract'

/** 子进程正常退出（`ok=true`、未超时、未中止） */
function okChild(overrides: Partial<ChildRunResult> = {}): ChildRunResult {
  return {
    ok: true,
    exit_code: 0,
    signal: null,
    stdout: 'CLI 最终文本：verdict = Good',
    stderr: '',
    timed_out: false,
    aborted: false,
    duration_ms: 1234,
    ...overrides,
  }
}

const ISSUES = 'summary: 必填字段缺失'

/** 提取失败（schema 不过，但 CLI 跑完了） */
function failedExtraction(overrides: Partial<CliResultExtraction> = {}): CliResultExtraction {
  return {
    ok: false,
    payload: null,
    source: 'result_file',
    file_present: true,
    issues: ISSUES,
    error: `result.json 未通过 schema 校验：${ISSUES}`,
    ...overrides,
  }
}

/** 残缺的 result.json（漏引号 + 缺 summary）—— 纠错的原始材料 */
const BROKEN_JSON = '{"verdict":"Good","score":8'

function makeCase(): { temp: ReturnType<typeof makeTempWorkspace>; resultPath: string } {
  const temp = makeTempWorkspace()
  const resultPath = path.join(temp.root, '.pf', 'runs', 'run_test', 'steps', 'step_1', 'result.json')
  fs.mkdirSync(path.dirname(resultPath), { recursive: true })
  fs.writeFileSync(resultPath, BROKEN_JSON, 'utf8')
  return { temp, resultPath }
}

test('缺必填字段 + 残缺 JSON：1 次修复后通过校验、写回 result.json 并累加 usage', async () => {
  const { temp, resultPath } = makeCase()
  try {
    const llm = makeFakeLlm([{ text: '```json\n{"summary":"子集实验通过","verdict":"Good","score":8}\n```' }])
    const input = makeStepInput(temp, llm)
    const outcome = await repairCliPayload({
      input,
      child: okChild(),
      extraction: failedExtraction(),
      finalText: 'CLI 输出：verdict Good, score 8',
      resultFilePath: resultPath,
      writeBack: true,
      env: {},
    })

    assert.equal(outcome.repaired, true)
    assert.equal(outcome.extraction.ok, true)
    assert.equal(outcome.extraction.payload?.summary, '子集实验通过')
    assert.deepEqual(
      outcome.notes.filter((note) => note.startsWith('repaired=')),
      ['repaired=1'],
    )
    // 修复用量叠加（假 LLM 固定 100/50）
    assert.equal(outcome.usage.input_tokens, 100)
    assert.equal(outcome.usage.output_tokens, 50)

    // 只有 1 次 LLM 请求，且提示词里带上了 schema 与校验报错
    assert.equal(llm.requests.length, 1)
    const promptText = llm.requests[0]!.map((message) => message.content).join('\n')
    assert.match(promptText, /output_schema|目标 JSON Schema/i)
    assert.match(promptText, /summary/)
    assert.match(promptText, new RegExp(ISSUES))
    assert.match(promptText, /verdict/)

    // 写回：文件现在是合法 JSON（供 pipelineEngine / 人工复核）
    const written = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as Record<string, unknown>
    assert.equal(written.verdict, 'Good')
    assert.equal(written.score, 8)
  } finally {
    temp.cleanup()
  }
})

test(`只读角色（writeBack=false）：修复成功但不写文件`, async () => {
  const { temp, resultPath } = makeCase()
  try {
    const llm = makeFakeLlm([{ text: '{"summary":"评审通过","verdict":"Good"}' }])
    const outcome = await repairCliPayload({
      input: makeStepInput(temp, llm),
      child: okChild(),
      extraction: failedExtraction({ source: 'stdout_json' }),
      finalText: '评审通过',
      resultFilePath: resultPath,
      writeBack: false,
      env: {},
    })

    assert.equal(outcome.repaired, true)
    assert.equal(outcome.extraction.ok, true)
    assert.equal(fs.readFileSync(resultPath, 'utf8'), BROKEN_JSON, '只读角色不得被纠错写文件')
  } finally {
    temp.cleanup()
  }
})

test(`${CLI_REPAIR_ENV}=0 完全关闭纠错（不产生任何 LLM 请求）`, async () => {
  const { temp, resultPath } = makeCase()
  try {
    const llm = makeFakeLlm([{ text: '{"summary":"不该被调用"}' }])
    const outcome = await repairCliPayload({
      input: makeStepInput(temp, llm),
      child: okChild(),
      extraction: failedExtraction(),
      finalText: 'CLI 输出',
      resultFilePath: resultPath,
      writeBack: true,
      env: { [CLI_REPAIR_ENV]: '0' },
    })

    assert.equal(outcome.repaired, false)
    assert.equal(llm.requests.length, 0)
    assert.equal(outcome.extraction.ok, false)
    assert.equal(outcome.extraction.error, failedExtraction().error, '原始错误不得被改写')
    assert.deepEqual(outcome.notes, [])
    assert.equal(outcome.usage.input_tokens, 0)
  } finally {
    temp.cleanup()
  }
})

test('修复后仍不合 schema → 严格失败（保留原始错误 + 追加纠错原因，不伪造数据）', async () => {
  const { temp, resultPath } = makeCase()
  try {
    const llm = makeFakeLlm([{ text: '{"verdict":"Good"}' }]) // 仍然缺 summary
    const outcome = await repairCliPayload({
      input: makeStepInput(temp, llm),
      child: okChild(),
      extraction: failedExtraction(),
      finalText: 'CLI 输出',
      resultFilePath: resultPath,
      writeBack: true,
      env: {},
    })

    assert.equal(outcome.repaired, false)
    assert.equal(outcome.extraction.ok, false)
    assert.equal(outcome.extraction.payload, null)
    const error = outcome.extraction.error ?? ''
    assert.match(error, /自动纠错失败/)
    assert.match(error, /summary/, '纠错失败原因里要能看出还缺哪个字段')
    assert.ok(
      outcome.notes.some((note) => note.startsWith('repair_failed=')),
      '失败也要留一条可诊断的 notes',
    )
    assert.equal(fs.readFileSync(resultPath, 'utf8'), BROKEN_JSON, '失败时不得把半成品写回文件')
  } finally {
    temp.cleanup()
  }
})

test('超时 / 中止 / 非零退出 / spawn 失败：一律不触发纠错', async () => {
  const cases: Array<{ name: string; child: ChildRunResult }> = [
    { name: '超时', child: okChild({ ok: false, timed_out: true, exit_code: null }) },
    { name: '中止', child: okChild({ ok: false, aborted: true, exit_code: null }) },
    { name: '非零退出', child: okChild({ ok: false, exit_code: 2 }) },
    { name: 'spawn 失败', child: okChild({ ok: false, exit_code: null, error: 'ENOENT codex' }), },
  ]
  for (const item of cases) {
    const { temp, resultPath } = makeCase()
    try {
      const llm = makeFakeLlm([{ text: '{"summary":"不该被调用"}' }])
      const outcome = await repairCliPayload({
        input: makeStepInput(temp, llm),
        child: item.child,
        extraction: failedExtraction(),
        finalText: '',
        resultFilePath: resultPath,
        writeBack: true,
        env: {},
      })
      assert.equal(llm.requests.length, 0, `${item.name}：不应发起修复请求`)
      assert.equal(outcome.repaired, false)
      assert.equal(outcome.extraction.ok, false)
    } finally {
      temp.cleanup()
    }
  }
})

test('已经提取成功（ok=true）的步骤不会被二次纠错', async () => {
  const { temp, resultPath } = makeCase()
  try {
    const llm = makeFakeLlm([{ text: '{"summary":"不该被调用"}' }])
    const extraction = failedExtraction({ ok: true, payload: { summary: '已有结果' }, issues: undefined })
    const outcome = await repairCliPayload({
      input: makeStepInput(temp, llm),
      child: okChild(),
      extraction,
      finalText: '',
      resultFilePath: resultPath,
      writeBack: true,
      env: {},
    })
    assert.equal(llm.requests.length, 0)
    assert.deepEqual(outcome.extraction, extraction)
  } finally {
    temp.cleanup()
  }
})

test(`cliRepairRetries：默认 1 / 0 关闭 / 上限 3 / 非法值回落默认`, () => {
  assert.equal(cliRepairRetries({}), 1)
  assert.equal(cliRepairRetries({ [CLI_REPAIR_ENV]: '' }), 1)
  assert.equal(cliRepairRetries({ [CLI_REPAIR_ENV]: '0' }), 0)
  assert.equal(cliRepairRetries({ [CLI_REPAIR_ENV]: '2' }), 2)
  assert.equal(cliRepairRetries({ [CLI_REPAIR_ENV]: '9' }), 3)
  assert.equal(cliRepairRetries({ [CLI_REPAIR_ENV]: 'abc' }), 1)
  assert.equal(cliRepairRetries({ [CLI_REPAIR_ENV]: '-1' }), 1)
})
