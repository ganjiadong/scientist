/**
 * 「Agent 流程」页重构（4 页签 / 主区 Agent 控制台 / 真 PTY 终端）的结构不变式。
 *
 * 纯源码断言（与 `agentConsoleInvariants` 同一风格）：不启动服务、不依赖 DOM。
 * 拦的是「旧模块回流 / 4 页签被改回 / 终端又变回 docker exec 记录 / 输入框不清空」。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const read = (relPath: string): string =>
  fs.readFileSync(new URL(`../../frontend/src/pages/${relPath}`, import.meta.url), 'utf8')

const readFile = (relPath: string): string =>
  fs.readFileSync(new URL(`../../${relPath}`, import.meta.url), 'utf8')

test('ActionNeededBanner：running + 有待审批时也显示横幅（跳到当前阶段 Agent）', () => {
  const src = read('pipeline/ActionNeededBanner.tsx')
  // 无流程态告警的分支里，必须有 approvalsPending 判定与当前阶段 Agent 入口
  const noModeBranch = src.slice(src.indexOf('if (!mode) {'), src.indexOf('const style = MODE_STYLE[mode]'))
  assert.ok(noModeBranch.length > 0, '应存在「无流程态告警」的独立分支')
  assert.match(noModeBranch, /approvalsPending <= 0\) return null/, '没有待审批时仍要隐藏横幅')
  assert.equal(noModeBranch.includes('待处理审批'), true, '应提示待审批条数')
  assert.equal(noModeBranch.includes('onFocusAgent'), true, '应能一键切回「当前阶段 Agent」页签')
  assert.equal(noModeBranch.includes('前往当前阶段 Agent'), true, '按钮文案应明确')
  assert.equal(noModeBranch.includes('onOpenPolicy'), false, '不应再跳转已移除的「策略」页签')
  assert.equal(noModeBranch.includes('前往策略与审批'), false, '不应再出现旧策略入口')
})

test('PipelinePage：4 个平级页签 + 主区挂载 AgentConsolePanel（不回流巨石文件）', () => {
  const page = read('PipelinePage.tsx')
  // 页签类型与默认值
  assert.match(page, /type CenterTab = 'agent' \| 'workspace' \| 'share' \| 'terminal'/, '应为 4 页签类型')
  assert.match(page, /useState<CenterTab>\('agent'\)/, '默认页签应为「当前阶段 Agent」')
  // 4 个页签文案都在
  for (const label of ['当前阶段 Agent', '任务工作目录', '任务共享目录', '绑定容器终端']) {
    assert.equal(page.includes(label), true, `页面应有「${label}」页签`)
  }
  // 主区直接挂载 Agent 控制台（全宽，不再有右侧常驻栏）
  assert.match(page, /<AgentConsolePanel[\s\S]{0,120}pipelineId=/, '主区应挂载 AgentConsolePanel 并传 pipelineId')
  assert.match(page, /containerSessionId=\{detail\.linked_session_id\}/, '应传容器会话 id')
  assert.equal(page.includes('AgentConsoleAside'), false, '不应再有窄栏 AgentConsoleAside')
  assert.equal(page.includes('ModelAndPromptPanel'), false, '不应再有常驻模型面板（已收纳为弹窗）')
  assert.equal(page.includes('AgentChatTab'), false, '不应再挂载旧对话页签')
  assert.equal(page.includes('LiveLogsTab'), false, '不应再挂载实时日志页签')
  assert.equal(page.includes('CoeAuditTab'), false, '不应再挂载 CoE 审计页签')
  assert.equal(page.includes('PolicyTab'), false, '不应再挂载策略页签')
  assert.equal(page.includes('WorkflowBoard'), false, '不应再挂载 R4 看板')
  assert.equal(page.includes('Agent 对话与成果精修 (旧)'), false, '旧对话页签文案应消失')
  // 抽出的子组件仍从 pages/pipeline/ 引用
  for (const moduleName of [
    'ContainerStatusBar',
    'PipelineCreateModal',
    'PipelineRunnerModal',
    'ActionNeededBanner',
    'LinkedContainerTab',
    'StageBar',
    'GoalModal',
    'ModelPromptModal',
  ]) {
    assert.match(
      page,
      new RegExp(`import ${moduleName} from '\\./pipeline/${moduleName}'`),
      `PipelinePage 应引用抽出的 ${moduleName}`,
    )
    assert.match(page, new RegExp(`<${moduleName}\\s`), `PipelinePage 应挂载 ${moduleName}`)
  }
  const lines = page.split('\n').length
  assert.ok(lines < 1600, `PipelinePage 行数应保持在合理范围（实际 ${lines}）`)
})

test('PipelinePage：目录页签映射到正确 API，共享目录只读', () => {
  const page = read('PipelinePage.tsx')
  // 任务工作目录：pipeline files API
  for (const fn of ['pipelineFindFiles', 'pipelineViewFile', 'pipelinePatchFile', 'pipelineGrep']) {
    assert.equal(page.includes(fn), true, `任务工作目录应使用 ${fn}`)
  }
  // 任务共享目录：/api/v1/storage/share/files/* + readOnly
  assert.equal(page.includes('findShareFiles'), true, '共享目录应使用 findShareFiles')
  assert.equal(page.includes('viewShareFile'), true, '共享目录应使用 viewShareFile')
  assert.match(page, /readOnly\s*\n\s*rootLabel="\/share/, '共享目录 FileExplorer 应为 readOnly')
  assert.equal(page.includes('/share（跨任务共享目录）'), true, '共享目录应显示 /share 根标签')
  // 终端页签挂载抽出的 LinkedContainerTab
  assert.match(page, /<LinkedContainerTab\s+detail=\{detail\}/, '终端页签应挂载 LinkedContainerTab')
  // 顶部状态感知主按钮与更多菜单
  for (const label of ['启动任务', '暂停', '重试当前步骤', '继续', '确认并继续']) {
    assert.equal(page.includes(label), true, `主按钮应根据状态显示「${label}」`)
  }
  for (const label of ['单步执行', '重启任务', '编辑任务', '模型与 Prompt 设置', 'Runner 覆盖', '查看任务目标', '取消任务', '删除任务']) {
    assert.equal(page.includes(label), true, `「更多操作」应收纳「${label}」`)
  }
})

test('LinkedContainerTab：真 PTY 终端 + 快捷命令，无 docker exec 记录', () => {
  const src = read('pipeline/LinkedContainerTab.tsx')
  assert.equal(src.includes('InteractiveTerminal'), true, '应挂载 InteractiveTerminal')
  assert.match(src, /<InteractiveTerminal[\s\S]*?sessionId=\{sess\.id\}/, '终端应绑定容器会话 id')
  assert.equal(src.includes('containerReady={running}'), true, '容器运行中才建立终端连接')
  // 旧实现必须消失
  for (const legacy of ['docker exec', 'listSessionTasks', 'TerminalLogViewer', 'execCommand']) {
    assert.equal(src.includes(legacy), false, `不应再包含旧实现：${legacy}`)
  }
  // 输入框初始为空 + 仅在发送成功时清空
  assert.match(src, /useState\(''\)/, '快捷命令输入框初始值必须为空字符串')
  assert.equal(src.includes("python train.py --mode smoke --epochs 1"), false, '不应再写死示例命令')
  assert.match(
    src,
    /sendCommand\(cmd, \{ focusTerminal: false \}\)/,
    '提交应通过 sendCommand 写入 PTY 且不抢输入框焦点',
  )
  assert.match(src, /const sent = .*sendCommand/, '应读取 sendCommand 的布尔返回值')
  assert.match(src, /if \(!sent\) return\s*\n\s*setCmdInput\(''\)/, '仅在发送成功时清空输入框')
  assert.match(
    src,
    /sendCommand\(cmd, \{ focusTerminal: true \}\)/,
    '快捷命令应把焦点交给终端',
  )
  assert.equal(src.includes('CornerDownLeft'), false, '底部说明行应已移除（信息进 placeholder）')
  // 常用一键快捷命令
  for (const command of ['nvidia-smi', 'ls -la /workspace', 'df -h']) {
    assert.equal(src.includes(command), true, `应提供快捷命令「${command}」`)
  }
  const lines = src.split('\n').length
  assert.ok(lines < 320, `LinkedContainerTab 行数应保持精简（实际 ${lines}）`)
})

test('PipelinePage：终端页签首次打开后保活，切换任务重置挂载', () => {
  const page = read('PipelinePage.tsx')
  assert.equal(page.includes('terminalMountId'), true, '应记录已挂载终端的任务 id')
  assert.match(
    page,
    /centerTab !== 'terminal' && 'hidden'/,
    '切走终端页签时应隐藏而不是卸载',
  )
  assert.match(page, /terminalMountId === detail\.id/, '仅当前任务挂载终端')
  assert.match(page, /<AgentConsolePanel[\s\S]{0,80}key=\{detail\.id\}/, 'AgentConsolePanel 应以任务 id 为 key')
})

test('ContainerStatusBar：容器动作成功后通知父组件刷新详情', () => {
  const bar = read('pipeline/ContainerStatusBar.tsx')
  assert.match(bar, /onContainerChanged\?: \(\) => void/, '应提供 onContainerChanged 回调')
  assert.match(bar, /if \(!result\.error\) onContainerChanged\?\.\(\)/, '动作成功后应触发回调')
  const page = read('PipelinePage.tsx')
  assert.match(page, /onContainerChanged=\{\(\) => \{[\s\S]*?loadDetail\(runId\)/, '页面应刷新流水线详情')
})

test('FileExplorer：readOnly 向后兼容（onSave 可选，只读时隐藏写入口）', () => {
  const src = readFile('frontend/src/components/FileExplorer.tsx')
  assert.match(src, /onSave\?: \(payload: PatchPayload\)/, 'onSave 应为可选属性')
  assert.match(src, /readOnly\?: boolean/, '应新增 readOnly 可选属性')
  assert.equal(src.includes('只读预览'), true, '只读模式应有清晰徽标')
  assert.match(src, /!readOnly && onSave/, '只读时应隐藏保存按钮')
  assert.match(src, /createOpen && !readOnly/, '只读时应隐藏新建文件表单')
  assert.match(src, /onRollback && !readOnly/, '只读时应隐藏回滚入口')
  assert.match(src, /readOnly=\{!view \|\| previewOnly\}/, '内容区在只读模式下应不可编辑')
  assert.equal(src.includes('目录（默认 .）'), true, '目录输入框应有中文 placeholder')
  assert.equal(src.includes('筛选（如 *.py）'), true, '通配符输入框应有中文 placeholder')
  // 隐藏文件/目录（.pf / .git / .env 等）不出现在文件清单
  assert.match(src, /segment\.startsWith\('\.'\)/, '应过滤以 . 开头的路径段')
  assert.equal(src.includes('visibleEntries'), true, '文件清单应使用过滤后的可见条目')
  assert.equal(src.includes('visibleGrepMatches'), true, '全文检索结果也应过滤隐藏文件')
  // 目录应导航而不是按文件打开
  assert.match(src, /openEntry\(entry\)/, '文件树点击应走 openEntry')
  assert.match(src, /if \(entry\.is_dir\)/, '应区分目录与文件')
  assert.equal(src.includes('返回上级目录'), true, '应提供返回上级目录入口')
  // 目录 / 筛选输入框回车即刷新
  assert.equal(src.includes('void refresh()'), true, '回车应直接触发 refresh')
  assert.match(src, /event\.key === 'Enter'/, '应监听 Enter 键')
})

test('StageBar：点击阶段跳转到对应 Agent 会话', () => {
  const stageBar = read('pipeline/StageBar.tsx')
  assert.match(stageBar, /onSelectStage\?: \(stage: number\) => void/, '应支持阶段点击回调')
  assert.match(stageBar, /selectedStage\?: number \| null/, '应支持高亮当前阶段')
  assert.equal(stageBar.includes('点击查看该阶段 Agent'), true, 'tooltip 应提示可点击')
  const page = read('PipelinePage.tsx')
  assert.equal(page.includes('focusStage'), true, '页面应维护 focusStage')
  assert.match(page, /<StageBar[\s\S]{0,160}onSelectStage=/, 'StageBar 应接入点击回调')
  assert.match(page, /<AgentConsolePanel[\s\S]{0,600}focusStage=\{focusStage\}/, '应把阶段聚焦传给 Agent 面板')
})

test('遗留旧组件已删除且不再被页面引用', () => {
  for (const rel of [
    'components/PolicyTab.tsx',
    'pages/pipeline/AgentChatTab.tsx',
    'pages/pipeline/WorkflowBoard.tsx',
    'pages/pipeline/AttemptTable.tsx',
    'pages/pipeline/ContextCostCard.tsx',
    'pages/pipeline/EvidencePanel.tsx',
  ]) {
    assert.equal(
      fs.existsSync(new URL(`../../frontend/src/${rel}`, import.meta.url)),
      false,
      `${rel} 应已删除`,
    )
  }
})

test('InteractiveTerminal：forwardRef 暴露可返回成功状态的 sendCommand', () => {
  const src = readFile('frontend/src/components/InteractiveTerminal.tsx')
  assert.equal(src.includes('forwardRef'), true, '应使用 forwardRef 暴露命令能力')
  assert.equal(src.includes('useImperativeHandle'), true, '应使用 useImperativeHandle')
  assert.match(
    src,
    /sendCommand: \(cmd: string, options\?: \{ focusTerminal\?: boolean \}\) => boolean/,
    'sendCommand 应返回 boolean 并支持 focusTerminal 选项',
  )
  assert.match(src, /sendCommand\(cmd: string, options\?: \{ focusTerminal\?: boolean \}\)/, '实现签名应一致')
  assert.match(src, /data: `\$\{text\}\\r`/, 'sendCommand 应自动补回车')
  assert.match(src, /options\?\.focusTerminal !== false/, '仅在未显式禁用时聚焦终端')
  assert.match(src, /return false/, '未连接/发送失败应返回 false')
  assert.match(src, /return true/, '发送成功应返回 true')
  assert.match(src, /\[notify\]/, 'useImperativeHandle 依赖应包含 notify')
  assert.match(src, /fontSize: 14/, 'xterm 字号应提升到 14')
  assert.match(src, /lineHeight: 1\.35/, 'xterm 行高应提升到 1.35')
})

test('Modal / Drawer：Esc 与点击遮罩均可关闭', () => {
  const modal = readFile('frontend/src/components/Modal.tsx')
  assert.match(modal, /event\.key === 'Escape'/, 'Esc 应关闭弹窗')
  assert.match(modal, /onClick=\{onClose\}/, '点击遮罩应关闭弹窗')
  const stops = modal.match(/event\.stopPropagation\(\)/g) ?? []
  assert.ok(stops.length >= 2, 'Modal 与 Drawer 内部点击都应阻止冒泡')
})

test('文件枚举：findFiles 跳过隐藏文件/目录，避免 .pf 占满结果上限', () => {
  const fileStore = readFile('server/fileStore.ts')
  assert.match(
    fileStore,
    /if \(entry\.name\.startsWith\('\.'\)\) continue/,
    'findFiles 应跳过以 . 开头的条目',
  )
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
