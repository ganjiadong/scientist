/**
 * 第 5 步（收口优化轮）的结构不变式：
 * - 审批横幅在「没有流程态告警但有未处理审批」时仍要出现（running 时不漏看）；
 * - `pipelineEngine` / `store` 瘦身后仍导出既有公共符号，且页面不再把子组件写回大文件。
 *
 * 纯源码断言（与 `agentConsoleInvariants` 同一风格）：不启动服务、不依赖 DOM。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const read = (relPath: string): string =>
  fs.readFileSync(new URL(`../../frontend/src/pages/${relPath}`, import.meta.url), 'utf8')

const readFile = (relPath: string): string =>
  fs.readFileSync(new URL(`../../${relPath}`, import.meta.url), 'utf8')

test('ActionNeededBanner：running + 有待审批时也显示横幅（跳到策略与审批）', () => {
  const src = read('pipeline/ActionNeededBanner.tsx')
  // 无流程态告警的分支里，必须有 approvalsPending 判定与策略页入口
  const noModeBranch = src.slice(src.indexOf('if (!mode) {'), src.indexOf('const style = MODE_STYLE[mode]'))
  assert.ok(noModeBranch.length > 0, '应存在「无流程态告警」的独立分支')
  assert.match(noModeBranch, /approvalsPending <= 0\) return null/, '没有待审批时仍要隐藏横幅')
  assert.equal(noModeBranch.includes('待处理审批'), true, '应提示待审批条数')
  assert.equal(noModeBranch.includes('onOpenPolicy'), true, '应能一键跳到策略与审批页签')
  assert.equal(noModeBranch.includes('前往策略与审批'), true, '按钮文案应明确')
})

test('PipelinePage：子组件仍在 pages/pipeline/ 下被引用（不回流成巨石文件）', () => {
  const page = read('PipelinePage.tsx')
  for (const moduleName of [
    'ContainerStatusBar',
    'PipelineCreateModal',
    'PipelineRunnerModal',
    'ActionNeededBanner',
    'AgentChatTab',
  ]) {
    assert.match(
      page,
      new RegExp(`import ${moduleName} from '\\./pipeline/${moduleName}'`),
      `PipelinePage 应引用抽出的 ${moduleName}`,
    )
    assert.match(page, new RegExp(`<${moduleName}\\s`), `PipelinePage 应挂载 ${moduleName}`)
  }
  const lines = page.split('\n').length
  assert.ok(lines < 2600, `PipelinePage 行数应保持在合理范围（实际 ${lines}）`)
})

test('后端瘦身：pipelineEngine / store 仍导出既有公共符号', () => {
  const engine = readFile('server/pipelineEngine.ts')
  const store = readFile('server/store.ts')
  // 引擎：类、类型与角色清单构造器仍从原路径导出
  assert.match(engine, /export class PipelineEngine/, 'PipelineEngine 仍从 pipelineEngine 导出')
  assert.match(engine, /export interface PipelineRecord/, 'PipelineRecord 仍导出')
  assert.match(engine, /export \{ buildRoleManifest \}/, 'buildRoleManifest 仍从原路径导出（store 依赖）')
  // Store：Runner 配置中心的方法与 scope_key 前缀保持不变
  assert.match(store, /normalizePipelineRunnerOverrides\(raw: unknown\): RunnerScopeConfig \| null/)
  assert.match(store, /updateRunnerConfig\(payload: AgentRunnerConfigUpdate\): AgentRunnerConfigResponse/)
  assert.match(store, /getRunnerConfigView\(\): AgentRunnerConfigResponse/)
  assert.match(store, /export \{ RUNNER_GROUP_PREFIX, RUNNER_ROLE_PREFIX \}/)
  // 逻辑已搬到 stubs：Getter 只做委托（不再自己拼视图）
  assert.equal(
    store.includes('SECRET_ENV_KEY_PATTERN'),
    false,
    '视图脱敏逻辑应已搬到 stores/runnerConfigStore',
  )
})

test('验收脚本：package.json 暴露 acceptance:runners 且脚本三种模式齐全', () => {
  const pkg = JSON.parse(readFile('package.json')) as { scripts: Record<string, string> }
  assert.equal(
    pkg.scripts['acceptance:runners'],
    'node scripts/acceptance/acceptance-cli-runners.mjs',
    'package.json 应提供 acceptance:runners',
  )
  const script = readFile('scripts/acceptance/acceptance-cli-runners.mjs')
  assert.equal(script.includes('--mock'), true, '应有离线 mock 模式')
  assert.equal(script.includes('--smoke'), true, '应有真机冒烟模式')
  assert.equal(script.includes("'/runners'"), true, '探测模式应请求 /api/v1/runners')
  assert.equal(script.includes("'/config/runners'"), true, '探测模式应请求 /api/v1/config/runners')
  assert.equal(script.includes("'/config/llm-profiles'"), true, '探测模式应请求 LLM 端点列表')
})
