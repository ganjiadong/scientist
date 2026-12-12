/**
 * R6（`round-06-agent-console-ui.md`）· Agent 控制台前端不变量（源码级断言）
 *
 * 前端没有测试框架（`frontend/package.json` 只有 typecheck/build），所以这里沿用
 * `workbenchInvariants.test.ts` 的做法：读源码文本断言结构，拦「挂载点被删 / 硬约束被改回去」。
 *
 * 覆盖：
 * 1. `components/AgentConsole/` 下 7 个组件文件存在且各自 `export default`；
 * 2. `PipelinePage.tsx` 挂载了 `AgentConsolePanel`（并给旧对话页签打了 `(旧)` 标记）；
 * 3. `ExperimentWorkbenchPage.tsx` 同时挂载 `InteractiveTerminal` 与 `AgentConsolePanel`；
 * 4. `SessionToolbar` 不出现 `localStorage`（按钮态只认后端 `status` + `allowed_actions`）；
 * 5. 交互细节的硬指标：1.2s 轮询 / 最近 200 条 / 3 条 WS LRU / 按 `last_seq` 补拉 / seq 去重。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

const consoleDir = new URL('../../frontend/src/components/AgentConsole/', import.meta.url)
const componentFiles = [
  'AgentConsolePanel.tsx',
  'SessionList.tsx',
  'SessionDetail.tsx',
  'Transcript.tsx',
  'Composer.tsx',
  'SessionToolbar.tsx',
  'SessionTerminal.tsx',
] as const

const apiPath = new URL('../../frontend/src/api/agentSessions.ts', import.meta.url)
const typesPath = new URL('../../frontend/src/api/types.ts', import.meta.url)
const pipelinePagePath = new URL('../../frontend/src/pages/PipelinePage.tsx', import.meta.url)
const workbenchPagePath = new URL(
  '../../frontend/src/pages/ExperimentWorkbenchPage.tsx',
  import.meta.url,
)

function read(path: URL): string {
  return readFileSync(path, 'utf8')
}

function readComponent(name: (typeof componentFiles)[number]): string {
  return read(new URL(name, consoleDir))
}

test('AgentConsole：7 个组件文件存在且导出默认组件', () => {
  for (const name of componentFiles) {
    const path = new URL(name, consoleDir)
    assert.equal(existsSync(path), true, `${name} 应存在`)
    const src = read(path)
    assert.match(src, /export default [A-Z]/, `${name} 应有 export default 组件`)
  }
})

test('AgentConsole：容器接收 pipelineId / projectId 且左侧列表右侧详情', () => {
  const src = readComponent('AgentConsolePanel.tsx')
  assert.match(src, /pipelineId\?: string/, 'AgentConsolePanel 应接受 pipelineId')
  assert.match(src, /projectId\?: string/, 'AgentConsolePanel 应接受 projectId')
  assert.equal(src.includes('SessionList'), true, '容器应渲染 SessionList')
  assert.equal(src.includes('SessionDetail'), true, '容器应渲染 SessionDetail')
})

test('AgentConsole：列表 1.2s 轮询摘要（不建 WS）', () => {
  const src = readComponent('SessionList.tsx')
  assert.match(src, /SESSION_LIST_POLL_MS = 1200/, '列表轮询间隔应为 1200ms')
  assert.equal(src.includes('listAgentSessions'), true, '列表应走 GET /api/v1/agent-sessions')
  assert.equal(src.includes('new WebSocket'), false, '列表不应建立 WS（WS 只给选中会话）')
  for (const field of ['allowed_actions', 'turn_count', 'usage']) {
    assert.equal(src.includes(field), true, `列表卡片应展示 ${field}`)
  }
})

test('AgentConsole：详情五个页签', () => {
  const src = readComponent('SessionDetail.tsx')
  for (const label of ["'对话'", "'工具'", "'上下文'", "'终端'", "'事件'"]) {
    assert.equal(src.includes(label), true, `SessionDetail 应有 ${label} 页签`)
  }
  assert.equal(src.includes('SessionTerminal'), true, '终端页签应复用 SessionTerminal')
  assert.equal(src.includes('fetchAgentSessionApprovals'), true, '应拉取 GET /:id/approvals')
})

test('AgentConsole：流式不重渲染 + 只渲染最近 200 条', () => {
  const src = readComponent('Transcript.tsx')
  assert.match(src, /TRANSCRIPT_RENDER_LIMIT = 200/, '应只渲染最近 200 条')
  assert.equal(
    src.includes('document.createTextNode'),
    true,
    'assistant_delta 必须直接写 DOM 文本节点（不触发整页重渲染）',
  )
  assert.equal(src.includes('assistant_delta'), true, '应识别 assistant_delta 增量帧')
  assert.equal(src.includes('slice(-TRANSCRIPT_RENDER_LIMIT)'), true, '历史消息应按窗口裁剪')
})

test('AgentConsole：Composer 显示 queued / deferred / started_turn', () => {
  const src = readComponent('Composer.tsx')
  for (const flag of ['queued', 'deferred', 'started_turn', 'drain']) {
    assert.equal(src.includes(flag), true, `Composer 应处理/展示 ${flag}`)
  }
  assert.equal(src.includes('sendAgentSessionInput'), true, 'Composer 应走 POST /:id/input')
})

test('SessionToolbar：按钮态只认后端 status + allowed_actions，且不写 localStorage', () => {
  const src = readComponent('SessionToolbar.tsx')
  assert.equal(src.includes('localStorage'), false, 'SessionToolbar 不得用 localStorage 存状态')
  for (const action of ["'start'", "'resume'", "'pause'", "'stop'", "'restart'"]) {
    assert.equal(src.includes(action), true, `SessionToolbar 应有 ${action} 动作`)
  }
  assert.equal(src.includes('allowed_actions'), true, '按钮可用性应由 allowed_actions 推导')
  assert.equal(src.includes('window.confirm'), true, 'running 时停止应二次确认')
  assert.equal(src.includes('approvals'), true, '应有审批徽标数据来源')
  assert.equal(
    src.includes('AGENT_SESSION_MODE_ENDPOINTS_READY'),
    true,
    'R5 的 mode/profile 下拉应由端点就绪开关控制',
  )
})

test('AgentConsole：会话 WS 至多 3 条（LRU）并按 last_seq 补拉', () => {
  const hub = read(new URL('sessionEventHub.ts', consoleDir))
  assert.match(hub, /MAX_OPEN_SESSION_SOCKETS = 3/, '同时保留的会话 WS 上限应为 3')
  assert.equal(hub.includes('enforceLru'), true, '应有 LRU 回收逻辑')
  assert.equal(hub.includes('lastSeq'), true, '应记录 lastSeq')
  assert.match(hub, /1000 \* 2 \*\* \(attempt - 1\)/, '重连退避应为 1s 起的指数退避')
  assert.match(hub, /MAX_BACKOFF_MS = 10000/, '退避上限应为 10s')
  assert.match(hub, /seq <= entry\.lastSeq/, '应按 seq 去重重复帧')
})

test('API：agentSessions 封装全部端点并自带 ws 地址拼装', () => {
  const src = read(apiPath)
  for (const fn of [
    'listAgentSessions',
    'getAgentSession',
    'fetchAgentSessionMessages',
    'createAgentSession',
    'startAgentSession',
    'pauseAgentSession',
    'resumeAgentSession',
    'stopAgentSession',
    'restartAgentSession',
    'sendAgentSessionInput',
    'patchAgentSessionMode',
    'patchAgentSessionProfile',
    'fetchAgentSessionApprovals',
    'agentSessionEventsSocketUrl',
  ]) {
    assert.equal(src.includes(`export function ${fn}`), true, `api/agentSessions.ts 应导出 ${fn}`)
  }
  assert.equal(src.includes('events/ws?from_seq='), true, 'WS 地址应带 from_seq')
  assert.equal(src.includes("protocol === 'https:' ? 'wss' : 'ws'"), true, 'ws 地址应自行拼 wss/ws')
  assert.equal(src.includes("'/api/v1/agent-sessions'"), true, '端点前缀应为 /api/v1/agent-sessions')
})

test('API：types.ts 补齐会话视图/事件帧类型', () => {
  const src = read(typesPath)
  for (const typeName of [
    'AgentSessionView',
    'AgentSessionListResponse',
    'AgentSessionMessagesResponse',
    'AgentSessionInputResponse',
    'AgentSessionSnapshotFrame',
    'AgentSessionEventFrame',
  ]) {
    assert.equal(src.includes(`interface ${typeName}`), true, `types.ts 应声明 ${typeName}`)
  }
  assert.equal(src.includes('allowed_actions: AgentSessionAction[]'), true, '会话视图应含 allowed_actions')
})

test('PipelinePage：挂载 Agent 控制台并给旧对话页签打 (旧) 标记', () => {
  const src = read(pipelinePagePath)
  assert.equal(src.includes('AgentConsolePanel'), true, 'PipelinePage 应挂载 AgentConsolePanel')
  assert.match(src, /<AgentConsolePanel pipelineId=/, '挂载时应传 pipelineId')
  assert.equal(src.includes('Agent 对话与成果精修 (旧)'), true, '旧对话页签应标注 (旧)')
  assert.equal(src.includes('Agent 控制台'), true, '应有「Agent 控制台」折叠面板标题')
})

test('ExperimentWorkbenchPage：右栏三页签含交互终端与 Agent 控制台', () => {
  const src = read(workbenchPagePath)
  assert.match(src, /type RightTab = 'logs' \| 'terminal' \| 'agent'/, '右栏应为 三页签')
  assert.equal(src.includes('InteractiveTerminal'), true, '右栏应挂载 InteractiveTerminal')
  assert.equal(src.includes('AgentConsolePanel'), true, '右栏应挂载 AgentConsolePanel')
  assert.match(src, /<AgentConsolePanel\s+projectId=/, 'Agent 页签应按 projectId 列会话')
  assert.equal(src.includes('LeftTab'), true, '左栏页签不应被删')
  assert.equal(src.includes('TerminalLogViewer'), true, '任务日志页签不应被删')
})
