/**
 * R6（`round-06-agent-console-ui.md`）· Agent 控制台前端不变量（源码级断言）
 *
 * 前端没有测试框架（`frontend/package.json` 只有 typecheck/build），所以这里沿用
 * `workbenchInvariants.test.ts` 的做法：读源码文本断言结构，拦「挂载点被删 / 硬约束被改回去」。
 *
 * 覆盖：
 * 1. `components/AgentConsole/` 下 8 个组件文件存在且各自 `export default`；
 * 2. `PipelinePage.tsx` 挂载了 `AgentConsolePanel`（并给旧对话页签打了 `(旧)` 标记），
 *    右侧「节点审批台」默认展开、可收起；
 * 3. `ExperimentWorkbenchPage.tsx` 同时挂载 `InteractiveTerminal` 与 `AgentConsolePanel`；
 * 4. `SessionToolbar` / `ApprovalControls` 不出现 `localStorage`（按钮态只认后端 `status` +
 *    `allowed_actions`），审批门控只有 `approve` / `reject` 两个动作；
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
  'ApprovalControls.tsx',
] as const

const apiPath = new URL('../../frontend/src/api/agentSessions.ts', import.meta.url)
const typesPath = new URL('../../frontend/src/api/types.ts', import.meta.url)
const pipelinePagePath = new URL('../../frontend/src/pages/PipelinePage.tsx', import.meta.url)
/** 旧对话页签在第四步抽成独立组件，约束不变、只是换了文件 */
const pipelineChatTabPath = new URL(
  '../../frontend/src/pages/pipeline/AgentChatTab.tsx',
  import.meta.url,
)
const workbenchPagePath = new URL(
  '../../frontend/src/pages/ExperimentWorkbenchPage.tsx',
  import.meta.url,
)
const configCenterPagePath = new URL(
  '../../frontend/src/pages/ConfigCenterPage.tsx',
  import.meta.url,
)

function read(path: URL): string {
  return readFileSync(path, 'utf8')
}

function readComponent(name: (typeof componentFiles)[number]): string {
  return read(new URL(name, consoleDir))
}

test('AgentConsole：8 个组件文件存在且导出默认组件', () => {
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

test('AgentConsole：详情 = CLI 原生视口（不再有五页签）', () => {
  const src = readComponent('SessionDetail.tsx')
  assert.equal(src.includes('CliAgentViewport'), true, '详情主体应为 <CliAgentViewport />')
  assert.match(src, /<CliAgentViewport\s+sessionId=/, '视口应接收 sessionId')
  // Phase 3：割裂的「对话 / 工具 / 上下文 / 终端 / 事件」页签已被块级流取代
  for (const label of ["'对话'", "'工具'", "'事件'"]) {
    assert.equal(src.includes(label), false, `Phase 3 起不再保留 ${label} 页签`)
  }
  assert.equal(src.includes('SessionTerminal'), false, '不再有独立的容器 bash 页签')
  assert.equal(src.includes('上下文与诊断'), true, '上下文与原始事件应保留为折叠抽屉（不占主视野）')
  assert.equal(src.includes('fetchAgentSessionApprovals'), true, '应拉取 GET /:id/approvals')
})

test('CliViewport：组件套件齐全（结构化流 / 原生 TUI / 状态条 / 归约）', () => {
  const viewportDir = new URL('../../frontend/src/components/CliViewport/', import.meta.url)
  for (const name of [
    'CliAgentViewport.tsx',
    'CliStreamTimeline.tsx',
    'CliComposer.tsx',
    'CliStatusBar.tsx',
    'CliRawTuiTerminal.tsx',
  ]) {
    const path = new URL(name, viewportDir)
    assert.equal(existsSync(path), true, `${name} 应存在`)
    assert.match(read(path), /export default [A-Z]/, `${name} 应有 export default 组件`)
  }
  // 归约逻辑必须留在框架无关的纯函数里（server/** 单测才能直接跑）
  const reducer = read(new URL('ucipReducer.ts', viewportDir))
  assert.equal(reducer.includes('react'), false, 'ucipReducer 不得 import React')
  assert.equal(reducer.includes('applyUcipEvent'), true, '应有 applyUcipEvent 归约入口')

  // Composer：`/` Slash 命令与 `@` 文件补全 + Esc 中断
  const composer = read(new URL('CliComposer.tsx', viewportDir))
  for (const command of ['/runner', '/sandbox', '/interrupt', '/tui', '/restart', '/help']) {
    assert.equal(composer.includes(command), true, `Composer 应支持 ${command}`)
  }
  assert.equal(composer.includes('detectTrigger'), true, '应识别 `/` 与 `@` 触发补全')
  assert.equal(composer.includes("'Escape'"), true, 'Esc 应触发中断')

  // 原生 TUI 视图连的是 Phase 3 新增的 WebSocket 通道
  const tui = read(new URL('CliRawTuiTerminal.tsx', viewportDir))
  assert.equal(tui.includes('agentSessionTuiSocketUrl'), true, '原生 TUI 应走 /:id/tui/ws')
  assert.equal(tui.includes('FitAddon'), true, '应支持自适应 resize')

  // 双视图切换
  const viewport = read(new URL('CliAgentViewport.tsx', viewportDir))
  assert.equal(viewport.includes('结构化流'), true, '应有「结构化流」视图')
  assert.equal(viewport.includes('原生终端 TUI'), true, '应有「原生终端 TUI」视图')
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

test('节点审批台：ApprovalControls 只有 approve / reject 两个门控动作', () => {
  const src = readComponent('ApprovalControls.tsx')
  assert.equal(src.includes('localStorage'), false, 'ApprovalControls 不得用 localStorage 存状态')
  assert.equal(src.includes('approveAgentSession'), true, '「通过并继续」应走 POST /:id/approve')
  assert.equal(src.includes('rejectAgentSession'), true, '「退回重做」应走 POST /:id/reject')
  assert.equal(src.includes('通过并继续'), true, '应有「通过并继续」主按钮')
  assert.equal(src.includes('退回重做'), true, '应有「退回重做」次按钮')
  assert.equal(src.includes('哪里不满意'), true, '退回应在内联输入框里收附言')
  assert.match(
    src,
    /allowed_actions\.includes\('approve'\)/,
    '按钮出现与否应由 allowed_actions 推导',
  )
  assert.equal(src.includes('not_awaiting_input'), true, '409 应给可读文案')
})

test('节点审批台：工具条与详情横幅都渲染 ApprovalControls', () => {
  const toolbar = readComponent('SessionToolbar.tsx')
  assert.equal(toolbar.includes('ApprovalControls'), true, '生命周期工具条应渲染审批按钮')
  const detail = readComponent('SessionDetail.tsx')
  assert.equal(detail.includes('ApprovalControls'), true, '详情顶部横幅应复用同一套审批按钮')
  assert.equal(
    detail.includes("session.status === 'awaiting_input'"),
    true,
    '待审批横幅应在 awaiting_input 时出现',
  )
  assert.equal(detail.includes('已完成，等待你审批'), true, '横幅文案应含「已完成，等待你审批」')
})

test('节点审批台：容器按 approve/reject 响应切会话并给 toast', () => {
  const src = readComponent('AgentConsolePanel.tsx')
  assert.equal(src.includes('next_session'), true, 'approve 成功后应按 next_session 切会话')
  assert.equal(src.includes('已放行，下一节点已就绪'), true, 'approve 有下一节点时的 toast 文案')
  assert.equal(src.includes('已退回重做'), true, 'reject 成功后的 toast 文案')
  assert.equal(src.includes('onPendingCountChange'), true, '列表数据应驱动收起按钮的待审批计数')
  assert.equal(
    src.includes('当前为自动模式；若要逐个 Agent 审批，请切到手动审阅'),
    true,
    '非 manual 模式应给引导文案',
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
    'approveAgentSession',
    'rejectAgentSession',
  ]) {
    assert.equal(src.includes(`export function ${fn}`), true, `api/agentSessions.ts 应导出 ${fn}`)
  }
  assert.equal(src.includes('events/ws?from_seq='), true, 'WS 地址应带 from_seq')
  assert.equal(src.includes("protocol === 'https:' ? 'wss' : 'ws'"), true, 'ws 地址应自行拼 wss/ws')
  assert.equal(src.includes("'/api/v1/agent-sessions'"), true, '端点前缀应为 /api/v1/agent-sessions')
  assert.equal(
    src.includes('AGENT_SESSION_MODE_ENDPOINTS_READY = true'),
    true,
    'PATCH /:id/mode 与 PATCH /:id/profile 已就绪，开关应为 true',
  )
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
    'AgentSessionApproveResponse',
    'AgentSessionRejectResponse',
  ]) {
    assert.equal(src.includes(`interface ${typeName}`), true, `types.ts 应声明 ${typeName}`)
  }
  assert.equal(src.includes('allowed_actions: AgentSessionAction[]'), true, '会话视图应含 allowed_actions')
  const actionUnion = src.slice(src.indexOf('export type AgentSessionAction ='), src.indexOf('export type AgentSessionInputKind'))
  for (const action of ["'approve'", "'reject'"]) {
    assert.equal(actionUnion.includes(action), true, `AgentSessionAction 应含 ${action} 门控动作`)
  }
})

test('PipelinePage：挂载节点审批台（默认展开）并给旧对话页签打 (旧) 标记', () => {
  const src = read(pipelinePagePath)
  assert.equal(src.includes('AgentConsolePanel'), true, 'PipelinePage 应挂载 AgentConsolePanel')
  assert.match(src, /<AgentConsolePanel\s+pipelineId=/, '挂载时应传 pipelineId')
  assert.equal(src.includes('Agent 对话与成果精修 (旧)'), true, '旧对话页签应标注 (旧)')
  assert.equal(src.includes('Agent 控制台'), true, '应有「Agent 控制台」折叠面板标题')
  assert.match(
    src,
    /const \[agentConsoleOpen, setAgentConsoleOpen\] = useState\(true\)/,
    '右侧「节点审批台」应默认展开（仍保留收起按钮）',
  )
  assert.equal(src.includes("'w-8'"), true, '收起时应只留 8px 竖条')
  assert.equal(src.includes('bg-amber-400'), true, '收起按钮上应有待审批的琥珀色徽标')
})

test('PipelinePage：旧对话页签的放行改为跳转控制台审批', () => {
  // 旧对话页签已抽到 pages/pipeline/AgentChatTab.tsx（第四步瘦身），约束逐一保留
  const tabSrc = read(pipelineChatTabPath)
  assert.equal(tabSrc.includes('去控制台审批该 Agent'), true, '旧页签按钮文案应为「去控制台审批该 Agent」')
  assert.equal(
    tabSrc.includes('onAdvance'),
    false,
    '旧页签不应再直接 onAdvance（放行统一走控制台审批）',
  )
  assert.equal(tabSrc.includes('onOpenConsole'), true, '旧页签应通过 onOpenConsole 打开右侧控制台')
  // 页面仍挂载抽出的页签组件（不是遗留内联实现）
  const pageSrc = read(pipelinePagePath)
  assert.match(pageSrc, /import AgentChatTab from '\.\/pipeline\/AgentChatTab'/, '页面应引用抽出的页签组件')
  assert.match(pageSrc, /<AgentChatTab\s/, '页面应挂载 AgentChatTab')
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

test('配置中心：端点上下文窗口可编辑 + 探测按钮，且不再按角色设置 max_tokens', () => {
  const src = read(configCenterPagePath)
  assert.equal(src.includes('probeLlmProfile'), true, '端点表单应调用探测接口')
  assert.equal(src.includes('contextWindowText'), true, 'context_window 应为可编辑草稿')
  assert.equal(src.includes('已识别：窗口'), true, '探测成功应展示「已识别：窗口 ...」')
  assert.equal(src.includes('out 自动'), true, '未设置 max_tokens 应显示 out 自动')
  assert.equal(src.includes('由角色配置决定'), false, '不应再有「由角色配置决定」的旧文案')
  assert.equal(
    src.includes('输出上限由 LLM 端点决定，不再按角色设置'),
    true,
    '应说明按角色 max_tokens 入口已移除',
  )
  assert.equal(
    src.includes('max_tokens: Number(event.target.value)'),
    false,
    '不应再有按角色的 max_tokens 输入',
  )

  const pipeline = read(pipelinePagePath)
  assert.equal(pipeline.includes('maxTokensDraft'), false, '流水线弹窗不应再覆盖 max_tokens')
  assert.equal(
    pipeline.includes('输出上限由 LLM 端点决定'),
    true,
    '流水线弹窗应提示输出上限由端点决定',
  )
})
