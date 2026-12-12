# 00 · 基线与差距台账

> 所有行号对应当前工作区（`master` = `6a9614a`）。文件路径相对 `scientist/`。

## A. 现状事实

### A1. 实验工作台与「执行时间线」

| 事实 | 锚点 |
|---|---|
| 工作台是单文件页面，时间线没有组件边界，JSX 内联在左栏 | `frontend/src/pages/ExperimentWorkbenchPage.tsx:486-530` |
| 条目渲染函数 `renderEvent(event, taskById, focusTask, rollback, busy)` | 同文件 `:755-880` |
| 左栏 tab 联合类型含 `'timeline'`，默认值也是 `'timeline'` | `:71`、`:101` |
| 数据来自**项目事件时间线**而非 pipeline 时间线：`listTimeline(projectId, {sessionId, limit})` → `GET /api/v1/projects/:id/timeline` | `:164`、`frontend/src/api/index.ts:166-176`、`server.ts:343-359` |
| 后端写入 `store.addTimeline()`（内存 `unshift` 上限 600 + 落库） | `server/store.ts:2085-2109`、`server/db.ts:1198-1212` |
| 同一数据源的其他消费者：`ProjectsPage` 的「最近事件」 | `frontend/src/pages/ProjectsPage.tsx:516-527`、`:1423-1427` |
| 审计用途写入方：`file_patched`、`exec_started/finished`、`file_pulled_from_share`、`file_pushed_to_share` | `server/store.ts:1632`、`:3940`、`:3974`、`:2009`、`:2062` |
| 工作台时间线的独占派生：来源筛选 `SourceFilter`、`chronological`、`timelineTotal`、`timelineLimit`、`focusTask`（仅 `exec_started` 用）、`rollback`（仅 `file_patched` 用） | `:99`、`:228-240`、`:96-98`、`:309-321`、`:323-326` |

### A2. 阶段与生命周期

| 事实 | 锚点 |
|---|---|
| 阶段标签权威表 `STAGE_LABELS`，共 6 条；`ALL_STAGES=[1..6]` | `server/roles.ts:25-32`、`:34` |
| 阶段 ↔ 节点绑定在声明式工作流 `NODES`（26 个 `node(role_id, stage, scope, gate)`） | `server/pipeline/workflow.ts:201-265` |
| 阶段状态是**派生视图** `stage_status: Record<stage, pending\|running\|completed\|skipped>` | `server/pipeline/interpreter.ts:499`、`:507` |
| run 状态机：`pending\|running\|awaiting_review\|paused\|completed\|failed\|cancelled\|no_improvement\|blocked\|budget_exhausted` | `pipelineEngine.ts:365`、`frontend/src/api/types.ts:616-628` |
| 唯一控制入口是 run 级：`POST /pipelines/:runId/:action`，白名单 7 个 | `server.ts:743-754` |
| 动作实现：`control()` 内 switch | `pipelineEngine.ts:4685`（cancel `4694`、retry `4710`、start `4768`、pause `4789`、advance `4806`、resume `4875`、step `4891`） |
| `restart` 只重置整条 run（清 steps/events/logs/attempts/pendingInput） | `pipelineEngine.ts:971-1005` |
| 推进器：`scheduleLoop` 220ms 轮询 + `run.status==='running'` | `pipelineEngine.ts:4672` |
| 单飞锁 `run.isExecuting` 保护整条 run | `pipelineEngine.ts:4215`、`:3812` |
| 一次「节点运行」= `beginAttempt` + `executeNode` | `pipelineEngine.ts:4247`、`:4267`（legacy 路径 `runOneStep:3811`） |

**结论：S1–S6 不是可独立调度的实体，没有单阶段启停能力。**

### A3. Agent 执行链路

| 事实 | 锚点 |
|---|---|
| 唯一入口 `runAgentStep(input): Promise<AgentStepResult>` | `server/agent/agentLoop.ts:513` |
| history 是函数局部变量，返回即销毁 | `:536` |
| 输入类型 `AgentStepInput`（含 `pendingInput?: TurnInput[]`、`reviewGate?`、`onTurnUsage?`） | `server/agent/types.ts:471-524`、`:497`、`:501` |
| steer 通道：`POST /pipelines/:id/input` → `engine.submitPipelineInput` → `enqueueTurnInput` → `run.pendingInput` → `drainPendingInput` | `server.ts:725`、`pipelineEngine.ts:4958`、`:1388`、`:388`、`agentLoop.ts:167` |
| drain 点是「每轮 LLM 调用前」 | `agentLoop.ts:674` |
| run 级单队列 + run 级单审阅闸门 | `pipelineEngine.ts:388`、`:390`（`ReviewWaiterHandle`） |
| 跨请求恢复：不存在；`SerializedPipelineRecord` 显式排除 `pendingInput/reviewWaiter` | `pipelineEngine.ts:403-413` |
| 已有 UI 气泡存储 `pipeline_steps.conversation_json`（无 tool_calls 结构） | `server/db.ts:320`、`pipelineEngine.ts:5033/5054` |
| 子 agent 一次性 spawn，消息只能留给「下次派生同 scope」 | `server/agent/subagents/runtime.ts:103/198/206-212` |
| 子 agent 有独立上下文与预算（≤ 父剩余 50%、depth ≤ 2） | `pipelineEngine.ts:3285-3355`、`subagents/budget.ts:46` |

### A4. 容器与执行通道

| 事实 | 锚点 |
|---|---|
| 纯 `child_process` 调 docker CLI，**无 dockerode** | `server/dockerRuntime.ts:1`、`:8` |
| 容器常驻：keepalive `sh -c "trap 'exit 0' TERM INT; while true; do sleep 3600 & wait $!; done"` | `dockerRuntime.ts:414-419` |
| 一个 project 一个容器，名字 `pf_<projectId>`，label `paperfactory.managed` | `store.ts:1165`、`dockerRuntime.ts:356-361` |
| 挂载：host `tasks/<projectId>` → `/workspace:rw`；`share` → `/share:ro\|rw` | `dockerRuntime.ts:364-367` |
| 安全基线：`--init --security-opt=no-new-privileges --cap-drop=ALL --pids-limit=512` | `dockerRuntime.ts:64-78` |
| exec 一次性、单向、无 TTY：`stdio:['ignore','pipe','pipe']`（`:488`） | `dockerRuntime.ts:454`、`:488` |
| 「执行任意命令」REST 已存在且绕过命令策略 | `server.ts:424-441` → `store.ts:3997`/`3914`；策略只挂在 agent 工具循环 `server/policy/index.ts:100` |
| WS 基建已存在（`noServer` + upgrade 分流 + IP 过滤） | `server.ts:978-1002` |
| 两条 WS：task 日志、pipeline 日志 | `server.ts:1077-1129`、`:1131-1163` |
| 前端 xterm 已是只读终端 | `frontend/src/components/TerminalLogViewer.tsx:92-93`（`disableStdin:true`） |
| 依赖：`ws@^8.18.0`、`@xterm/xterm@^5.5.0`、`@xterm/addon-fit@^0.10.0`；**无 node-pty / socket.io / dockerode** | `package.json:18-25` |
| 鉴权：只有 IP 白名单（默认关闭），无 token | `server/security.ts:196`、`server.ts:922-946`、`server.ts:979-985` |

### A5. 审阅档位

| 事实 | 锚点 |
|---|---|
| 档位枚举 `RuntimeProfileName = yolo\|strict\|legacy\|readonly`；审批策略 `never\|granular\|untrusted\|on_request` | `server/agent/runtime/policy.ts:25`、`:40`、`:93-101` |
| 进程级单例：构造函数读一次 env | `pipelineEngine.ts:605`、`policy.ts:149-156` |
| 按角色收紧只硬编码 6 个只读角色，只能更严 | `policy.ts:123-133`、`runtimeProfileForRole`（`pipelineEngine.ts:2536/3255/3355`） |
| `toDetail` 只暴露一个 run 级 `runtime_profile` | `pipelineEngine.ts:1191-1195` |
| run 级审阅闸门 `execution_mode='auto'\|'manual'` | `server.ts:615`、`pipelineEngine.ts:4938` |
| 前端只读展示档位，无修改端点 | `PipelinePage.tsx:293-297` |

## B. 差距台账

| 编号 | 差距 | 证据 | 影响 | 轮次 |
|---|---|---|---|---|
| G01 | 工作台有明确的执行时间线 tab，占左栏主位 | A1 | 与本轮目标冲突 | R1 |
| G02 | 时间线的回滚入口是唯一 UI 入口 | `ExperimentWorkbenchPage.tsx:309-321`、`:838` | 删掉后无法从 UI 回滚文件 | R1（迁移） |
| G03 | 「在左侧时间线选择命令」的空态文案 | `TerminalLogViewer.tsx:409` | 删后显示误导 | R1 |
| G04 | 无交互终端：exec 无 stdin、无 TTY | A4 | 无法 `vim`/`top`/带颜色交互 | R2 |
| G05 | 无法向已启动 exec 注入输入 | `dockerRuntime.ts:454-489` | 只能一次性命令 | R2 |
| G06 | 无 resize 通道 | 同上 | 窗口变化后 TUI 错乱 | R2 |
| G07 | 无终端审计与开关 | `server.ts:424-441` 直接执行 | 安全上不可控 | R2/R7 |
| G08 | 阶段不可独立调度（无 stage 级 start/stop/restart） | A2 | 无法单阶段调试 | R3/R4 |
| G09 | Agent 执行是一次性函数，无 transcript | A3 | 无法多轮续跑、重启即失 | R3 |
| G10 | steer 队列是 run 级单队列 | `pipelineEngine.ts:388` | 多 agent 并行会串味 | R3 |
| G11 | 审阅闸门是 run 级单句柄 | `:390` | 两个 agent 同时等审阅会互相覆盖 | R5 |
| G12 | run 级单飞锁 `isExecuting` | `:4215`、`:3812` | 无法并行驱动两个 session | R3/R4 |
| G13 | 无 session 级锁 | 同上 | 并发 start 同一会话会双跑 | R4 |
| G14 | 无 per-agent 端点（start/pause/stop/restart/input） | A2 | 只能整条 run 控制 | R4 |
| G15 | 无 standalone 调试模式 | — | 必须跑整条 pipeline 才能试一个角色 | R4 |
| G16 | `reviewGate` 在函数内 `continue` 挂起，跨请求无法恢复 | `agentLoop.ts:744-767` | 中断即丢上下文 | R5 |
| G17 | 档位是进程级单例，无 per-agent 覆盖 | A5 | 无法「只对某个 agent 用 strict」 | R5 |
| G18 | 审批无 session 归属 | `db.ts:448` | 无法定位是哪个 agent 要审批 | R5 |
| G19 | 前端无 agent 级控制台（只有「对 step 提问」） | `PipelinePage.tsx:423-824` | 无法观察/介入单个 agent | R6 |
| G20 | 前端对话是 REST 请求-响应，无流式 | `PipelinePage.tsx:2107-2122` | 长 turn 看不到进度 | R6 |
| G21 | 无 agent 事件流端点 | `server.ts:979-1002` 只有两条 WS | 无法订阅单会话事件 | R4 |
| G22 | 无并发上限（session 维度） | `concurrency.ts` 只有 CPU/GPU 门 | 3+ 会话可能打爆模型配额 | R7 |
| G23 | 重启策略是「running → paused 且禁止自动续跑」 | `store.ts:874`、`server.ts:913-917` | session 恢复需同样语义 | R7 |
| G24 | transcript 无大小上限与脱敏 | — | 长期运行会撑爆 DB | R7 |
| G25 | 无 session 维度 metrics | `/metrics` 现状 | 无法观测泄漏与堆积 | R7 |
| G26 | `PAPER_FACTORY_STATE_SOURCE` 未文档化 | 仅 `store.ts:264-267`、`:1298-1306` | 运维不知道这个开关 | R7 |

## C. 不可动清单（删/改会连带破坏）

1. `timeline_events` 表、`store.addTimeline()`、`GET /api/v1/projects/:id/timeline`：`ProjectsPage`、share 审计、`replay.test.ts` 在用。
2. `GET /api/v1/pipelines/:runId/timeline` 与 `store.listPipelineTimeline()`：`server/telemetry/__tests__/replay.test.ts:188-193` 断言其 `synthetic` 行为。
3. `pipeline_steps.conversation_json`：`AgentChatTab` 现状数据源，迁移到 session 前不能停写。
4. `POST /pipelines/:runId/input` 与 `steer.test.ts` 的 4 条语义（自动模式不暂停、manual 重开同 attempt、`chatWithStep` 委托、goal blocked 恢复）。
5. `deploy.sh:225` 的 `npx tsc --noEmit -p tsconfig.server.json`（上一轮修的假报错来源，勿回退）。
6. `runAgentStep` 的既有常量语义：`MAX_SELF_STOP_CORRECTIONS=2`、`MAX_CLAIM_FAILURES=2`、`NO_PROGRESS_REPEAT_LIMIT=3`、`MAX_HISTORY_MESSAGES=16`。

## D. 基线质量门

- `npm.cmd run test`：**344 pass / 0 fail**（`node --import tsx --test --test-concurrency=1 "server/**/*.test.ts"`）。
- `npm.cmd run typecheck`：0 错（前后端一起）。
- `npm.cmd run build`：vite 1596 modules，`dist/assets/index-*.js` 约 667 kB。
- 任何 round 完成后，测试数只增不减。
