/**
 * R1 前端不变量守卫（源码级断言）
 *
 * 前端没有测试框架（frontend/package.json 无 test 脚本），这里用源码文本断言防两件事：
 * 1. 「执行时间线」被删掉后又长回来；
 * 2. 顺手把右栏的日志终端 / 左栏文件浏览器删掉。
 *
 * 这类断言确实脆弱（重命名变量可能误报），但它拦的是「回归」而不是「重构」，
 * 误报时改这里即可，成本可控。
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { test } from 'node:test'

const workbenchPath = new URL('../../frontend/src/pages/ExperimentWorkbenchPage.tsx', import.meta.url)
const fileExplorerPath = new URL('../../frontend/src/components/FileExplorer.tsx', import.meta.url)
const logViewerPath = new URL('../../frontend/src/components/TerminalLogViewer.tsx', import.meta.url)

test('工作台：执行时间线的数据与渲染已全部移除', () => {
  const src = readFileSync(workbenchPath, 'utf8')
  // 数据请求与渲染函数
  assert.equal(src.includes('listTimeline('), false, '工作台不应再请求项目时间线')
  assert.equal(src.includes('renderEvent('), false, '工作台不应再有时间线条目渲染函数')
  assert.equal(src.includes('TimelineEventView'), false, '工作台不应再引用时间线事件类型')
  assert.equal(src.includes('TIMELINE_PAGE'), false, '工作台不应再有时间线分页常量')
  // 文案与 tab 键
  assert.equal(src.includes('执行时间线'), false, '工作台不应再出现「执行时间线」字样')
  assert.equal(src.includes("'timeline'"), false, 'LeftTab 不应再包含 timeline')
  // 时间线独占的派生状态
  for (const symbol of ['chronological', 'timelineTotal', 'timelineLimit', 'sourceFilter']) {
    assert.equal(src.includes(symbol), false, `时间线独占的派生状态 ${symbol} 应已删除`)
  }
})

test('工作台：左栏两个 tab 与默认选中项', () => {
  const src = readFileSync(workbenchPath, 'utf8')
  assert.match(src, /type LeftTab = 'files' \| 'share'/, 'LeftTab 应为 files | share')
  assert.match(src, /useState<LeftTab>\('files'\)/, '默认左栏 tab 应为 files')
})

test('工作台：右栏日志终端与左栏文件浏览器仍然挂载', () => {
  const src = readFileSync(workbenchPath, 'utf8')
  assert.equal(src.includes('FileExplorer'), true, '左栏应仍挂载 FileExplorer')
  assert.equal(src.includes('TerminalLogViewer'), true, '右栏应仍挂载 TerminalLogViewer')
})

test('文件浏览器：回滚入口已迁移（D1-b）', () => {
  assert.equal(existsSync(fileExplorerPath), true)
  const src = readFileSync(fileExplorerPath, 'utf8')
  assert.equal(src.includes('onRollback'), true, 'FileExplorer 应接受 onRollback 回调')
  assert.equal(src.includes('回滚'), true, 'FileExplorer 应有回滚入口文案')
})

test('日志终端：空态文案不再指向时间线', () => {
  const src = readFileSync(logViewerPath, 'utf8')
  assert.equal(src.includes('在左侧时间线选择命令'), false, '空态文案不应再引导用户去看时间线')
})
