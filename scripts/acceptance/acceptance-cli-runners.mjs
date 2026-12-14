// CLI Runner 一键验收（第 5 步交付物）：探测 / 离线 Mock 端到端 / 真机单步冒烟。
//
// 用法：
//   node scripts/acceptance/acceptance-cli-runners.mjs [--base-url http://127.0.0.1:3000]
//   node scripts/acceptance/acceptance-cli-runners.mjs --mock [--keep]
//   node scripts/acceptance/acceptance-cli-runners.mjs --smoke --runner codex \
//        [--target host_workspace|in_container] [--profile qwen-local] [--keep]
//
// 说明：
// - 探测模式只读接口，不改任何状态；
// - --mock 不依赖真实安装的 codex/claude，也不调用任何外部 LLM：临时项目 + 临时 mock CLI
//   （custom_cli 命令模板）+ 快速原型预算 + step_mode，跑完第一步就断言并清理；
// - --smoke 用真机 CLI 跑第一步，输出耗时 / token 用量 / 结果校验状态，默认结束后清理临时项目。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// --------------------------------------------------------------------------- 参数
function parseArgs(argv) {
  const out = {
    baseUrl: process.env.PF_API ?? 'http://127.0.0.1:3000',
    mock: false,
    smoke: false,
    keep: false,
    runner: null,
    target: 'host_workspace',
    profile: null,
    timeoutMs: 240000,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => argv[++i]
    if (arg === '--mock') out.mock = true
    else if (arg === '--smoke') out.smoke = true
    else if (arg === '--keep') out.keep = true
    else if (arg === '--base-url' || arg === '--base') out.baseUrl = next()
    else if (arg === '--runner') out.runner = next()
    else if (arg === '--target') out.target = next()
    else if (arg === '--profile') out.profile = next()
    else if (arg === '--timeout') out.timeoutMs = Number(next()) * 1000
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg.startsWith('--base-url=')) out.baseUrl = arg.split('=')[1]
    else if (arg.startsWith('--runner=')) out.runner = arg.split('=')[1]
    else if (arg.startsWith('--target=')) out.target = arg.split('=')[1]
    else if (arg.startsWith('--profile=')) out.profile = arg.split('=')[1]
  }
  return out
}

const USAGE = `用法：
  node scripts/acceptance/acceptance-cli-runners.mjs [--base-url URL]                       # 探测（默认）
  node scripts/acceptance/acceptance-cli-runners.mjs --mock [--keep]                        # 离线 mock 端到端
  node scripts/acceptance/acceptance-cli-runners.mjs --smoke --runner codex [--target in_container] \\
       [--profile <LLM 端点名>] [--keep]                                                    # 真机单步冒烟`

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log(USAGE)
  process.exit(0)
}

/** 允许 `--base-url` 传 origin 或已带 /api/v1 的地址 */
const API = (() => {
  const trimmed = String(args.baseUrl).replace(/\/+$/, '')
  return trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`
})()

const TAG = `acc-runners-${Date.now()}`
const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function req(method, pathName, body) {
  const res = await fetch(API + pathName, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text.slice(0, 400) }
  }
  return { status: res.status, json }
}

async function poll(fn, done, timeoutMs, intervalMs = 1500) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await fn()
    if (done(last)) return { ok: true, value: last }
    await sleep(intervalMs)
  }
  return { ok: false, value: last }
}

const pad = (text, width) => String(text ?? '').padEnd(width).slice(0, width)

// --------------------------------------------------------------------------- 探测模式
async function probe() {
  console.log(`BASE=${API}  TAG=${TAG}\n`)
  const runners = await req('GET', '/runners')
  if (runners.status !== 200) {
    record('GET /api/v1/runners', false, `http=${runners.status}`)
    return false
  }
  record('GET /api/v1/runners', true, `kinds=${(runners.json?.kinds ?? []).length}`)

  const items = runners.json?.items ?? []
  console.log('\nRunner 安装状态')
  console.log(
    `${pad('kind', 18)}${pad('display', 26)}${pad('installed', 10)}${pad('version', 14)}binary`,
  )
  console.log('-'.repeat(110))
  for (const item of items) {
    console.log(
      `${pad(item.kind, 18)}${pad(item.display_name, 26)}${pad(item.available ? 'yes' : 'no', 10)}${pad(
        item.version ?? '-',
        14,
      )}${item.binary ?? '-'}`,
    )
    if (item.message) console.log(`  ↳ ${item.message}`)
  }

  console.log('\n支持特性')
  for (const item of items) {
    const f = item.features ?? {}
    const tags = [
      f.host_workspace ? '宿主机' : null,
      f.in_container ? '容器内' : null,
      f.streaming_events ? '流式事件' : null,
      f.structured_output ? '结构化输出' : null,
      f.local_model_env ? '本地模型' : null,
      f.sandbox_control ? '沙箱' : null,
    ].filter(Boolean)
    console.log(`  ${pad(item.kind, 18)}${tags.join(' / ') || '-'}`)
  }

  const cfg = await req('GET', '/config/runners')
  record('GET /api/v1/config/runners', cfg.status === 200, `http=${cfg.status}`)
  if (cfg.status === 200) {
    const state = cfg.json ?? {}
    console.log('\n当前 Runner 绑定')
    console.log(`  默认槽位        ：${state.default?.kind ?? '-'}`)
    console.log(`  分组覆盖        ：${JSON.stringify(state.groups ?? {})}`)
    const roleKeys = Object.keys(state.roles ?? {})
    console.log(`  单角色覆盖      ：${roleKeys.length === 0 ? '（无）' : roleKeys.join(', ')}`)
    console.log(`  PAPER_FACTORY_DEFAULT_RUNNER：${state.env_default ?? '（未设置）'}`)
    console.log('  默认引擎        ：codex（CLI-Only；不再有 PAPER_FACTORY_AGENT_RUNNERS=0 回滚开关）')
  }

  const profiles = await req('GET', '/config/llm-profiles')
  record('GET /api/v1/config/llm-profiles', profiles.status === 200, `http=${profiles.status}`)
  if (profiles.status === 200) {
    const list = profiles.json?.items ?? profiles.json?.profiles ?? []
    console.log('\nLLM 端点')
    if (list.length === 0) console.log('  （没有配置任何端点）')
    for (const item of list) {
      const name = item.name ?? item
      const enabled = item.enabled === false ? '停用' : '启用'
      const model = item.model ?? '-'
      console.log(`  ${pad(name, 24)}${pad(enabled, 6)}${pad(item.provider ?? '-', 12)}${model}`)
    }
  }

  const installed = items.filter((item) => item.available).map((item) => item.kind)
  console.log(`\n可用 Runner：${installed.length > 0 ? installed.join(', ') : '（一个都没装：先运行 ./scripts/setup-tooling.sh）'}`)
  return results.every((item) => item.ok)
}

// --------------------------------------------------------------------------- 临时项目 / 流水线
const BUDGET_QUICK = {
  max_limitation_rounds: 1,
  n_seed: 1,
  n_eng: 1,
  n_0: 1,
  max_evolve_rounds: 1,
  n_k: 1,
  n_e: 1,
  target_good_ideas: 1,
  h_best: 1,
  n_abl: 1,
  review_accept_threshold: 8,
  n_peer: 1,
  n_meta: 1,
  max_total_agent_calls: 80,
  max_cost_usd: 0,
  max_tokens_per_step: 0,
  max_tokens_total: 0,
  max_wall_clock_sec: 0,
}

async function createProject(label) {
  const created = await req('POST', '/projects', {
    name: `${label}-${TAG}`,
    description: 'CLI Runner 验收用临时项目（脚本结束会删除）',
    auto_start: false,
  })
  const project = created.json?.project ?? created.json
  const projectId = project?.id ?? null
  record('创建临时项目', Boolean(projectId), `http=${created.status} id=${projectId}`)
  if (!projectId) throw new Error(`创建项目失败: ${JSON.stringify(created.json).slice(0, 300)}`)
  return projectId
}

async function createPipeline(projectId, payload) {
  const created = await req('POST', `/projects/${projectId}/pipelines`, payload)
  const detail = created.json ?? {}
  record(
    '创建临时流水线（step_mode=true）',
    created.status === 201 || created.status === 200,
    `http=${created.status} run=${detail.id ?? '-'}`,
  )
  const runId = detail.id ?? null
  if (!runId) throw new Error(`创建流水线失败: ${JSON.stringify(created.json).slice(0, 300)}`)
  return runId
}

/** 启动并等到第一步产出（或流水线进入需人工的状态） */
async function runFirstStep(runId, timeoutMs) {
  const started = await req('POST', `/pipelines/${runId}/start`)
  record('启动流水线第一步', started.status === 200, `http=${started.status}`)
  const settled = await poll(
    async () => (await req('GET', `/pipelines/${runId}?events_limit=400`)).json ?? null,
    (detail) =>
      Boolean(detail) &&
      ((detail.steps ?? []).length > 0 ||
        ['failed', 'awaiting_review', 'paused', 'completed'].includes(detail.status)),
    timeoutMs,
  )
  return settled
}

async function cleanup(projectId, runId) {
  if (runId) {
    const cancelled = await req('POST', `/pipelines/${runId}/cancel`)
    record('收尾：取消流水线', cancelled.status === 200 || cancelled.status === 409, `http=${cancelled.status}`)
    const deleted = await req('DELETE', `/pipelines/${runId}`)
    record('收尾：删除流水线', deleted.status === 200 || deleted.status === 404, `http=${deleted.status}`)
  }
  if (projectId) {
    const deleted = await req('DELETE', `/projects/${projectId}`)
    record('收尾：删除临时项目', deleted.status === 200 || deleted.status === 404, `http=${deleted.status}`)
  }
}

function assertRunnerEvent(detail, expectedKind) {
  const events = (detail?.events ?? []).filter((event) => event.event_type === 'runner_selected')
  const hit = events.find((event) => event.payload?.runner_kind === expectedKind)
  record(
    `流水线事件含 runner_selected(${expectedKind})`,
    Boolean(hit),
    hit
      ? `role=${hit.payload?.role_id} source=${hit.payload?.runner_source} model=${hit.payload?.runner_model ?? '-'}`
      : `events=${events.length}`,
  )
  return hit ?? null
}

function assertStep(detail) {
  const step = (detail?.steps ?? [])[0] ?? null
  record('第一步已产出结构化结果', Boolean(step), step ? `role=${step.role_id} verdict=${step.verdict}` : '无步骤')
  if (step) {
    record(
      '步骤结果为真实执行（非 simulation）',
      step.execution_kind === 'live',
      `kind=${step.execution_kind}`,
    )
  }
  return step
}

// --------------------------------------------------------------------------- 离线 Mock
const MOCK_PAYLOAD = {
  // 快速原型的第一步固定是 limitation_extractor（schema 只需 summary + limitations 数组）
  summary: '离线 mock CLI：这是验收脚本生成的假局限',
  limitations: [],
}

function writeMockCli() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-mock-cli-'))
  const script = path.join(dir, 'mock-runner.mjs')
  // 用行数组拼脚本：避免嵌套模板字符串的转义地狱
  const lines = [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    'const argv = process.argv.slice(2)',
    'const pick = (name) => {',
    '  const i = argv.indexOf(name)',
    '  return i >= 0 ? argv[i + 1] : null',
    '}',
    "const promptFile = pick('--prompt')",
    "const outFile = pick('--out')",
    'if (promptFile) {',
    '  try {',
    "    const prompt = fs.readFileSync(promptFile, 'utf8')",
    "    console.log('[mock-runner] prompt bytes=' + prompt.length)",
    '  } catch (err) {',
    "    console.log('[mock-runner] prompt read skipped: ' + err.message)",
    '  }',
    '}',
    'const payload = ' + JSON.stringify(MOCK_PAYLOAD),
    'if (outFile) {',
    '  fs.mkdirSync(path.dirname(outFile), { recursive: true })',
    "  fs.writeFileSync(outFile, JSON.stringify(payload), 'utf8')",
    '}',
    "console.log('[mock-runner] wrote result.json (custom_cli ok)')",
  ]
  fs.writeFileSync(script, lines.join('\n'), 'utf8')
  return { dir, script }
}

async function mockRun() {
  console.log(`BASE=${API}  TAG=${TAG}  MODE=mock\n`)
  const health = await req('GET', '/health')
  record('服务健康检查', health.status === 200, `http=${health.status}`)
  if (health.status !== 200) return false

  const cli = writeMockCli()
  let projectId = null
  let runId = null
  try {
    projectId = await createProject('验收-mock-runner')
    const commandTemplate = `"${process.execPath}" "${cli.script}" --prompt {{prompt_file}} --out {{output_file}}`
    runId = await createPipeline(projectId, {
      title: `mock runner 端到端 ${TAG}`,
      problem_statement: '验证 custom_cli Runner 能把 result.json 写回并落库（离线，不调用真实模型）',
      execution_mode: 'auto',
      step_mode: true,
      budget_config: BUDGET_QUICK,
      // 只覆盖默认槽位：把第一步交给 mock CLI（host_workspace，不需要容器）
      runner_overrides: {
        default: {
          kind: 'custom_cli',
          execution_target: 'host_workspace',
          command_template: commandTemplate,
        },
      },
      container_binding: { mode: 'none' },
    })

    const settled = await runFirstStep(runId, args.timeoutMs)
    record('第一步在超时内完成', settled.ok, settled.ok ? '' : 'timeout')
    const detail = settled.value
    const step = assertStep(detail)
    const event = assertRunnerEvent(detail, 'custom_cli')
    if (event) {
      record(
        'Runner 覆盖来自流水线槽位',
        String(event.payload?.runner_source ?? '').includes('pipeline'),
        `source=${event.payload?.runner_source}`,
      )
    }
    if (step) {
      record(
        '步骤产出摘要非空',
        Boolean(step.output_summary && Object.keys(step.output_summary).length > 0),
        JSON.stringify(step.output_summary ?? {}).slice(0, 120),
      )
    }
  } finally {
    if (args.keep) {
      console.log(`\n--keep：保留临时项目 ${projectId ?? '-'} / 流水线 ${runId ?? '-'} / mock 脚本 ${cli.script}`)
    } else {
      console.log('')
      await cleanup(projectId, runId)
      try {
        fs.rmSync(cli.dir, { recursive: true, force: true })
      } catch {
        /* 清理失败不影响结论 */
      }
    }
  }
  return results.every((item) => item.ok)
}

// --------------------------------------------------------------------------- 真机单步冒烟
async function smokeRun() {
  const runner = args.runner
  if (!runner) {
    console.error(
      '--smoke 需要 --runner <codex|claude_code|dsh|antigravity|custom_cli>（默认引擎 codex，已无 builtin）',
    )
    return false
  }
  if (!['host_workspace', 'in_container'].includes(args.target)) {
    console.error(`--target 只能是 host_workspace 或 in_container（当前 ${args.target}）`)
    return false
  }
  console.log(`BASE=${API}  TAG=${TAG}  MODE=smoke  runner=${runner}  target=${args.target}\n`)
  const health = await req('GET', '/health')
  record('服务健康检查', health.status === 200, `http=${health.status}`)
  if (health.status !== 200) return false

  const runners = await req('GET', '/runners')
  const probeItem = (runners.json?.items ?? []).find((item) => item.kind === runner)
  record(
    `Runner「${runner}」已安装`,
    Boolean(probeItem?.available),
    probeItem ? `${probeItem.binary ?? '-'} ${probeItem.version ?? ''}` : 'unknown',
  )
  if (!probeItem?.available) {
    console.error(
      '该 Runner 未安装：先在宿主机运行 ./scripts/setup-tooling.sh（容器内共享 /opt/pf-tools），或换 --runner <已安装的 CLI>',
    )
    return false
  }

  let projectId = null
  let runId = null
  try {
    projectId = await createProject('验收-真机-runner')
    const runnerOverrides = { default: { kind: runner, execution_target: args.target } }
    // --profile：把这次冒烟的所有角色都指向同一个 LLM 端点（单步只会用到第一个角色）
    let modelOverrides = null
    if (args.profile) {
      const rolesResp = await req('GET', '/agent/roles')
      const roleItems = rolesResp.json?.items ?? []
      const profileItems = (await req('GET', '/config/llm-profiles')).json?.items ?? []
      const known = profileItems.some((item) => (item.name ?? item) === args.profile)
      record(`--profile「${args.profile}」存在`, known, `roles=${roleItems.length}`)
      modelOverrides = {}
      for (const role of roleItems) modelOverrides[role.role_id] = args.profile
    }
    runId = await createPipeline(projectId, {
      title: `真机 ${runner} 单步冒烟 ${TAG}`,
      problem_statement: `验证 ${runner} 在 ${args.target} 下能单步跑通并产出结构化结果`,
      execution_mode: 'auto',
      step_mode: true,
      budget_config: BUDGET_QUICK,
      runner_overrides: runnerOverrides,
      ...(modelOverrides ? { agent_model_overrides: modelOverrides } : {}),
      container_binding: { mode: 'auto_create' },
    })

    const startedAt = Date.now()
    const settled = await runFirstStep(runId, args.timeoutMs)
    const elapsedMs = Date.now() - startedAt
    record('第一步在超时内完成', settled.ok, `elapsed=${(elapsedMs / 1000).toFixed(1)}s`)
    const detail = settled.value
    const step = assertStep(detail)
    assertRunnerEvent(detail, runner)
    if (step) {
      const usage = step.usage ?? {}
      console.log(
        `\n步骤耗时 ${(step.duration_ms / 1000).toFixed(1)}s（含排队 ${(elapsedMs / 1000).toFixed(1)}s）` +
          ` · tokens in=${usage.input_tokens ?? '-'} out=${usage.output_tokens ?? '-'}` +
          ` · model=${step.model ?? '-'} · verdict=${step.verdict || '-'}`,
      )
      record('结果通过 schema 校验（非空输出）', Boolean(step.output && Object.keys(step.output).length > 0))
    }
    if (detail?.error_message) {
      console.log(`\n错误信息：${String(detail.error_message).slice(0, 400)}`)
    }
  } finally {
    if (args.keep) {
      console.log(`\n--keep：保留临时项目 ${projectId ?? '-'} / 流水线 ${runId ?? '-'}`)
    } else {
      console.log('')
      await cleanup(projectId, runId)
    }
  }
  return results.every((item) => item.ok)
}

// --------------------------------------------------------------------------- main
let ok = false
try {
  if (args.mock) ok = await mockRun()
  else if (args.smoke) ok = await smokeRun()
  else ok = await probe()
} catch (err) {
  console.error(`\n[acceptance] 异常终止：${err?.stack ?? err}`)
  ok = false
}

const failed = results.filter((item) => !item.ok)
console.log(`\n==== 结果：${results.length - failed.length}/${results.length} 通过 ====`)
if (failed.length > 0) {
  for (const item of failed) console.log(`  ✗ ${item.name}${item.detail ? ' :: ' + item.detail : ''}`)
}
process.exit(ok ? 0 : 1)
