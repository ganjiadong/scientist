/**
 * Runner 层 · DeepSeek Harness / Antigravity（离线 mock 脚本端到端）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import type { AgentEvent } from '../../types'
import { makeFakeLlm, makeStepInput, makeTempWorkspace, type TempWorkspace } from '../../__tests__/helpers'
import { antigravityRunner, buildAntigravityArgs } from '../antigravityRunner'
import { buildDshArgs, dshRunner } from '../dshRunner'

const SCHEMA = {
  type: 'object',
  additionalProperties: true,
  required: ['summary'],
  properties: { summary: { type: 'string' } },
}

/** 冒充厂商 CLI：`node mock-vendor.cjs <mode> --prompt-file ... --output-file ...` */
const MOCK_SCRIPT = String.raw`
const fs = require('node:fs')
const path = require('node:path')

const mode = process.argv[2] || 'json'
const argv = process.argv.slice(3)
const cwd = process.cwd()

function argValue(name) {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : ''
}

const outputFile = argValue('--output-file')
fs.writeFileSync(path.join(cwd, 'mock-argv.json'), JSON.stringify({ mode, argv }), 'utf8')
fs.writeFileSync(path.join(cwd, 'mock-env.json'), JSON.stringify(process.env), 'utf8')

let stdin = ''
process.stdin.on('data', (chunk) => { stdin += chunk })
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(cwd, 'mock-prompt.md'), stdin, 'utf8')
  if (mode === 'json') {
    fs.writeFileSync(outputFile, JSON.stringify({ summary: '来自 mock vendor cli' }), 'utf8')
    const lines = [
      { type: 'message', text: '我先看一下仓库' },
      { type: 'tool_call', id: 't1', name: 'read_file', status: 'completed', input: { path: 'train.py' } },
      { type: 'usage', input_tokens: 100, output_tokens: 20 },
      { type: 'done', text: '完成' },
    ]
    process.stdout.write(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
    return
  }
  // plain：只往 stdout 打一段 json 代码块（不写文件），验证兜底解析
  const fence = String.fromCharCode(96).repeat(3)
  process.stdout.write('这是我的结论：\n')
  process.stdout.write(fence + 'json\n{"summary":"来自 stdout 代码块"}\n' + fence + '\n')
})
`

function writeMockScript(root: string): string {
  const file = path.join(root, 'mock-vendor.cjs')
  fs.writeFileSync(file, MOCK_SCRIPT, 'utf8')
  return file
}

function mockBinary(scriptPath: string, mode: string): string {
  return `"${process.execPath}" "${scriptPath}" ${mode}`
}

function makeInput(temp: TempWorkspace, overrides: Parameters<typeof makeStepInput>[2] = {}) {
  const llm = makeFakeLlm([{ text: 'should-not-be-called' }])
  return makeStepInput(temp, llm, {
    role: {
      role_id: 'subset_coder',
      group: 'coding',
      system_prompt: '你是编码 Agent。',
      output_schema: SCHEMA,
      temperature: 0,
    },
    cfg: {
      provider: 'openai',
      base_url: 'http://127.0.0.1:8000/v1',
      api_key: '',
      model: 'local-model',
      timeout_sec: 60,
    },
    ...overrides,
  })
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
}

test('vendorRunners: 参数表（--prompt-file / --output-file / --model）', () => {
  assert.deepEqual(buildDshArgs({ promptPath: '/p/prompt.md', resultPath: '/p/result.json', model: 'm' }), [
    '--prompt-file',
    '/p/prompt.md',
    '--output-file',
    '/p/result.json',
    '--model',
    'm',
  ])
  assert.deepEqual(
    buildAntigravityArgs({
      promptPath: '/p/prompt.md',
      resultPath: '/p/result.json',
      extraArgs: ['--verbose'],
    }),
    ['run', '--prompt-file', '/p/prompt.md', '--output-file', '/p/result.json', '--verbose'],
  )
})

test('vendorRunners: DeepSeek Harness JSONL 事件流 + DEEPSEEK_* 环境注入 + result.json 交付', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const events: AgentEvent[] = []
    const input = makeInput(temp, { onEvent: (event) => events.push(event) })
    const result = await dshRunner.run(input, {
      kind: 'dsh',
      execution_target: 'host_workspace',
      binary: mockBinary(script, 'json'),
    })

    assert.equal(result.finished, true, `应成功交付（error=${result.error?.message ?? 'none'}）`)
    assert.equal(result.finalPayload?.summary, '来自 mock vendor cli')
    assert.equal(result.usage.input_tokens, 100)
    assert.equal(result.usage.output_tokens, 20)
    assert.equal(result.toolCalls.length, 1)
    assert.equal(result.toolCalls[0].name, 'read_file')
    assert.ok(events.some((event) => event.type === 'tool_call_started'))
    assert.ok(events.some((event) => event.type === 'tool_call_finished'))

    const env = readJson(path.join(temp.root, 'mock-env.json'))
    assert.equal(env.DEEPSEEK_BASE_URL, 'http://127.0.0.1:8000/v1')
    assert.equal(env.DEEPSEEK_MODEL, 'local-model')
    assert.equal(env.DEEPSEEK_API_KEY, 'local-no-key', '空 key 必须兜底占位值')
    assert.equal(env.OPENAI_BASE_URL, 'http://127.0.0.1:8000/v1')
    assert.equal(env.PF_LLM_MODEL, 'local-model')

    const argv = (readJson(path.join(temp.root, 'mock-argv.json')).argv as string[]) ?? []
    assert.ok(argv.includes('--prompt-file'))
    assert.ok(argv.includes('--output-file'))
    const prompt = fs.readFileSync(path.join(temp.root, 'mock-prompt.md'), 'utf8')
    assert.match(prompt, /# Paper Factory · 外部 Agent 任务包/)
  } finally {
    temp.cleanup()
  }
})

test('vendorRunners: Antigravity JSONL + ANTIGRAVITY_* 注入；无 result.json 时从 stdout 兜底', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const jsonInput = makeInput(temp)
    const jsonResult = await antigravityRunner.run(jsonInput, {
      kind: 'antigravity',
      execution_target: 'host_workspace',
      binary: mockBinary(script, 'json'),
    })
    assert.equal(jsonResult.finished, true, `应成功交付（error=${jsonResult.error?.message ?? 'none'}）`)
    assert.equal(jsonResult.finalPayload?.summary, '来自 mock vendor cli')

    const env = readJson(path.join(temp.root, 'mock-env.json'))
    assert.equal(env.ANTIGRAVITY_BASE_URL, 'http://127.0.0.1:8000/v1')
    assert.equal(env.ANTIGRAVITY_MODEL, 'local-model')
    assert.equal(env.ANTIGRAVITY_API_KEY, 'local-no-key')
    assert.equal(env.OPENAI_API_KEY, 'local-no-key')

    // 纯文本 + ```json 代码块（不写 result.json）→ stdout 兜底
    const plainInput = makeInput(temp)
    const plainResult = await antigravityRunner.run(plainInput, {
      kind: 'antigravity',
      execution_target: 'host_workspace',
      binary: mockBinary(script, 'plain'),
    })
    assert.equal(plainResult.finished, true, `应成功交付（error=${plainResult.error?.message ?? 'none'}）`)
    assert.equal(plainResult.finalPayload?.summary, '来自 stdout 代码块')
  } finally {
    temp.cleanup()
  }
})

test('vendorRunners: 有 api_key 时注入真实值（日志/错误消息不外泄）', async () => {
  const temp = makeTempWorkspace()
  try {
    const script = writeMockScript(temp.root)
    const input = makeInput(temp, {
      cfg: {
        provider: 'openai',
        base_url: 'http://127.0.0.1:8000/v1',
        api_key: 'sk-vendor-secret',
        model: 'local-model',
        timeout_sec: 60,
      },
    })
    const result = await dshRunner.run(input, {
      kind: 'dsh',
      execution_target: 'host_workspace',
      binary: mockBinary(script, 'json'),
    })
    assert.equal(result.finished, true)
    const env = readJson(path.join(temp.root, 'mock-env.json'))
    assert.equal(env.DEEPSEEK_API_KEY, 'sk-vendor-secret')
    assert.equal(String(result.error?.message ?? '').includes('sk-vendor-secret'), false)
  } finally {
    temp.cleanup()
  }
})
