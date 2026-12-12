# R6 · Agent 控制台（前端）

## 目标

在浏览器里对每个 Agent 会话：看它在做什么（流式对话 + 工具调用）、跟它说话（多轮/插话）、控制它的生命周期、在它的容器里开终端。它是 R2 与 R4 的门面。

## 现状锚点

- 现有对话 UI 只有 `AgentChatTab`（`frontend/src/pages/PipelinePage.tsx:423-824`），走 `chatPipelineStep`（`:2107-2122` → `POST /pipelines/:id/steps/:stepId/chat`），是**对已产出 step 提问**，非实时会话。
- run 级 steer 输入框在 `GoalCard`（`:346-368`），`handleSubmitInput`（`:2124-2145`）。
- 页面轮询：`POLL_MS=1200`（`:98`、`:2060-2066`）。
- WS 用法参考 `LiveLogsTab`（`:829-902`）+ `TerminalLogViewer.tsx:162-235`。
- 无路由库：`App.tsx:41` 用 `useState<ViewKey>`；`ViewKey` 见 `AppHeader.tsx:16`。

## 设计

### 组件（新增 `frontend/src/components/AgentConsole/`）

| 文件 | 职责 |
|---|---|
| `AgentConsolePanel.tsx` | 容器：左列表右详情；接收 `runId` 或 `projectId` |
| `SessionList.tsx` | 按 stage 分组的会话卡片（状态点、role、node/scope、tokens、当前 turn），1.2s 轮询摘要 |
| `SessionDetail.tsx` | Tab：`对话 / 工具调用 / 上下文 / 终端 / 事件` |
| `Transcript.tsx` | 消息流（user/assistant/tool 折叠），WS 增量追加，支持回滚到历史位置（分页） |
| `Composer.tsx` | 输入框：`发送`（多轮）、`插话`（运行中 steer，等价 `kind:'user_message'`）、`快捷指令` |
| `SessionToolbar.tsx` | 启动/暂停/恢复/停止/重启 + 档位与模式下拉 + 审批徽标 |
| `SessionTerminal.tsx` | 复用 R2 的 `InteractiveTerminal`，`sessionId` 取当前会话绑定的容器 |

### 数据流

- 列表：`GET /api/v1/agent-sessions?pipeline_id=`，1.2s 轮询（与 `PipelinePage` 一致）。
- 详情 + transcript：首次 `GET /:id` + `GET /:id/messages?limit=100`，之后 WS `/:id/events/ws` 增量（`assistant_delta` / `tool_call` / `tool_result` / `turn_finished` / `awaiting_input`）。
- 发送：`POST /:id/input`；响应 `{queued, turn_started}` 决定是否立即刷新。
- 生命周期：`POST /:id/{start|pause|resume|stop|restart}`；按钮态严格按 `status` 推导（禁止本地乐观更新状态，避免与后端不一致）。
- 审批：`GET /:id/approvals`，在 `SessionToolbar` 上显示徽标；点击弹出既有审批组件（复用 `PipelinePage` 里的审批 UI 逻辑）。

### 挂载点

- `PipelinePage`：在右侧栏加一个「Agent 控制台」折叠面板（与现有 `AgentChatTab` 并列）。`AgentChatTab` 保留一个版本周期，标题加 `(旧)`，并提示改用控制台。
- `ExperimentWorkbenchPage`：右栏 tab 加 `[任务日志 | 交互终端 | Agent]`（Agent 显示该 project 下所有 session，含 standalone）。

### 交互细节（必须实现，否则「像 Codex」不成立）

- 会话切换不中断 WS（每个打开过的会话保留一个轻连接，最多 3 个，超出 LRU 关闭）。
- 流式文本不触发整页重渲染：直接写 DOM（参考 `TerminalLogViewer.tsx:33-38` 的做法）。
- 发送后立即把 user 消息插入本地列表（乐观），但以 WS `event` 返回的 `seq` 对齐去重。
- 停止按钮在 `running` 时二次确认（会 abort 当前 turn）。
- 断线重连：指数退避 1s→10s（复用 `TerminalLogViewer.tsx:205-234`），重连后按 `last_seq` 补拉。

## 测试

- `server/__tests__/agentConsoleInvariants.test.ts`（源码级）：
  - `AgentConsole/` 下每个组件文件存在且导出默认组件；
  - `PipelinePage.tsx` 中出现 `AgentConsolePanel`；
  - `SessionToolbar` 不出现 `localStorage` 保存状态（防状态漂移）。
- `npm.cmd run typecheck` + `build` 必过。
- 手工验收清单（写进 PR 描述）：两会话同时对话、断线重连、停止/重启按钮态、终端标签共存、审批徽标。

## 验收

见 `README.md` §10 第 5、7、9 条；外加：控制台里能看到同一 run 下 ≥2 个会话并行对话且互不干扰。

## 风险与回滚

| 风险 | 缓解 |
|---|---|
| 三套对话 UI 并存（GoalCard steer / AgentChatTab / 控制台）造成认知混乱 | 控制台上线后给另两处加「旧」标记；R7 决定下线顺序 |
| WS 连接数膨胀 | 每页最多 3 条会话 WS（LRU），列表用轮询 |
| 大 transcript 渲染卡顿 | 虚拟列表（只渲染可视区 + 最近 200 条） |

回滚：组件全部新增，挂载点各 1 行；删挂载即回退。`AgentChatTab` 未删，功能不退化。

## 工作量

4 人日。
