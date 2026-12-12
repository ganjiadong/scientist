# 实施台账

> 当前状态：**规划完成，代码未动**。每完成一个 round，把对应行改成「✅ 已完成」并填 commit、测试数、异常记录。

## 状态总表

| 轮次 | 主题 | 状态 | commit | 测试数 | 备注 |
|---|---|---|---|---|---|
| R1 | 删除工作台执行时间线 | ✅ 已完成 | `def1a04` | 349（344+5） | D1-b 已做（回滚迁到 FileExplorer，+76 行） |
| R2 | 容器交互终端 | ✅ 已完成 | `6ac056c` | 372（349+23） | 路线 A 已实现；路线 B（降级）与 UI 挂载留到后续 |
| R3 | AgentSession 运行时 | ✅ 已完成 | `5b6ab6e` | 383（372+11） | 默认走旧路径（靠 hook 接线），R4 接上 |
| R4 | per-agent 生命周期 | ✅ 已完成 | `ff52917` | 421（383+38） | 会话运行时默认生效；kill_container_procs 暂 skipped |
| R5 | 审阅模式按 agent | ✅ 已完成 | `16c89b3` | 452（421+19+12） | 闸门下沉 + checkpoint；types.ts 用接缝实现 |
| R6 | Agent 控制台 UI | ✅ 已完成 | `001626d` | （含在 452 内） | 7 组件 + WS hub + 终端挂载 |
| R7 | 硬化与验收 | ⬜ 未开始 | — | — | 见文末「R7 待办清单」 |

## 每轮必须记录的内容

1. **前置探测结果**（R2.0 的 docker socket / bash 探测、R3 的旧库迁移 dry-run）。
2. **实际改动文件清单**：与规划里「改动清单」的差异要逐条说明原因。
3. **测试**：新增测试文件与用例数；`npm.cmd run test` 的实际 pass 数。
4. **质量门**：`typecheck` / `test` / `build` 三条的实际退出码。
5. **手工验收**：`README.md` §10 里对应的条目逐条打勾或写明失败现象。
6. **偏差与遗留**：计划外的取舍、临时开关、留给下一轮的问题。
7. **回滚演练**：至少记录一次「关掉本轮开关后系统仍可用」的验证结果。

## 规划期的调研记录（已完成）

| 项 | 结论 |
|---|---|
| 工作台时间线归属 | 是**项目事件时间线**（`GET /projects/:id/timeline`），不是 pipeline 时间线；后端有 3 个其他消费者，不能下线 |
| S1–S6 是否可独立启停 | 否。只有 run 级 7 个动作 + 整条 restart；`current_stage` 是单游标，`stage_status` 是派生视图 |
| Agent 调用边界 | `runAgentStep` 一次性函数，history 局部变量，无 transcript 表 |
| steer 现状 | run 级单队列，drain 点在工具 batch 边界（`agentLoop.ts:674`），4 条语义被 `steer.test.ts` 锁定 |
| 审阅闸门 | run 级单句柄 + 进程级档位；`reviewGate` 在函数内 `continue` 挂起，跨请求无法恢复 |
| 容器 exec | CLI 一次性、无 TTY、stdin 关闭；容器常驻（keepalive PID1） |
| WS 基建 | 已有 `WebSocketServer({noServer:true})` + upgrade 分流 + IP 过滤，可复用 |
| 前端依赖 | 已有 `ws` / `@xterm/xterm` / `@xterm/addon-fit`；无 node-pty / dockerode |
| 前端测试 | 无测试框架，只有 typecheck / build |
| 不可动清单 | 见 `00-baseline-and-gap.md` §C（6 条） |

## R1 / R2 实施记录

### R1（`def1a04`）

- 实际改动：工作台 882 → 665 行；`LeftTab` 收成 `files | share`；`renderEvent` 与四个事件分支整体删除；`focusTask` 改名 `focusTaskPanel`（仍被任务下拉用于滚动到日志终端，避免 `noUnusedLocals`）。
- D1-b 做了：`FileExplorer` 新增 `onRollback` + 「回滚到某 commit」卡片 + 最近保存快照的 `DiffCard`，复用既有 `containerRollback`（`api/index.ts:291-295` → `POST /sessions/:id/files/rollback`），**无后端改动**。代价 +76 行，略超「>60 行就停」的软阈值，选择做完而不是半做。
- 质量门：`frontend tsc --noEmit` 0 错；`server/__tests__/workbenchInvariants.test.ts` 5/5 pass。
- 注意：该测试文件由主控补写（子代理的写权限边界导致新目录无法通过校验）。

### R2（`6ac056c`）

- 实际改动：`server/terminal/{dockerSocket,session,upgrade}.ts` 共 1015 行；`server.ts` +206（upgrade 分流、`handleTerminalSocket`、shutdown 钩子）；`server/db.ts` +104（`terminal_sessions` 表 + 3 个方法）；前端 `api/terminal.ts` 66 行 + `InteractiveTerminal.tsx` 508 行（未挂载）。
- 与规格书的 4 处偏差（已接受）：① `ready` 帧多一个可选 `tty` 字段，作为路线 B 的降级信号；② `data` 用 `StringDecoder` 编 utf8 而非 base64（避免劈开多字节字符）；③ 补了 15s `heartbeat`（与 `handleTaskLogSocket` 一致）；④ `resize` 用 `?w=&h=`（Docker 两者都接受）。
- 主控修的一个测试 bug：`dockerSocket.test.ts` 对 header 大小写敏感（`Upgrade` vs `upgrade`），改为统一小写比对。
- 质量门：server tsc 0 错；frontend tsc 0 错；`npm run test` 372/372 pass。

### 留给后续 round 的遗留

| 项 | 说明 | 归属 |
|---|---|---|
| 路线 B 降级实现 | 目前只有 `ready.tty=false` 语义与前端标识，`docker exec -i` 通道未实现 | R7 或按需 |
| 启动期 socket 探测 | `terminalDocker.isAvailable()` 未在启动时调用，只配 `DOCKER_HOST` 时会在 `open()` 才报错 | R7 |
| 容器存活校验走 CLI | 复用 `store.dockerRuntime.isContainerRunning()`（spawn `docker inspect`），每次开终端多一次进程 | R7 |
| `closed_at IS NULL` 的孤儿审计行 | 进程异常退出会留下未闭合记录，`listOpenTerminalSessions()` 已就绪但未接对账 | R7 |
| `terminal_opened/closed` 事件 | 未写入 `pipeline_events`（规格书标为可选） | R7 |
| 终端 UI 挂载 | `InteractiveTerminal` 尚未挂到任何页面 | R6 |
| 真实 TTY 手工验收 | `vim` / `tput cols` 需在服务器上人工验证 | R7 |

### R3（`5b6ab6e`）

- 实际改动：`server/db.ts` +307（三表 + 11 方法）；`server/agent/{types,agentLoop}.ts` +92；`server/agent/session/` 新增 1465 行（types 171 / lock 35 / registry 352 / runtime 249 / 测试 4 个 + harness 166）；`server/pipelineEngine.ts` +250/-9。
- 接缝：`findOrCreate` 的 key = `(pipeline_id, node_id, scope_key, attempt_no)`，`node_id = roleId`；transcript 在 turn 结束一次性写增量（前缀比对），`usage_json` 累加，`consumeInputs` 置 `consumed_at`。
- 兼容手法：`PipelineRecord.pendingInput` 用 `Object.defineProperty(enumerable:false)` 换成 getter，返回「当前 active session 队列 / run 级兜底队列」的**数组本体**，所以 `run.pendingInput.length`、`[0]`、`.map()` 与序列化排除列表全都不用改。
- 关键约束（R4/R5 必须遵守）：`pendingInput` 必须是调用方队列的同一数组引用（否则 turn 内插话要等下一轮）；`executeNode` 内必须用 `attemptSlot.current.attempt_no` 不能重算（否则会话分裂）；`registry` 内存缓存不得存 system 消息。
- 与规格书的偏差：① 会话运行时默认未生效（`store.ts` 属禁改），改用可选 hook + `PAPER_FACTORY_AGENT_SESSIONS_DB` 自举 + `PAPER_FACTORY_AGENT_SESSIONS=0` 回滚；② `reviewPanel` 扇出不走会话（互相不可见，会污染 seed）；③ `updateAgentSession` 整行写；④ `budget`/`aborted` 归 `idle` 而非 `failed`（可续跑）。
- 质量门：server tsc 0 错；frontend tsc 0 错；`npm run test` 383/383（372 + session 11）；U+FFFD 0。主控独立复跑同样结果。

## R4–R6 实施记录
### R4（`ff52917`）

- 实际改动：新增 `server/agent/session/{lifecycle,semaphore,events,manager,wsEvents}.ts` 1396 行 + `server/routes/agentSessions.ts` 282 行；`server/store.ts` +183（构造 manager 并注入 `getAgentSessions` hook）、`server/pipelineEngine.ts` +186（节点闸门、activeSessionIdFor、redoNodeForSession、submitSessionInput）、`server.ts` +21（挂载 router、upgrade 分流）、`server/agent/concurrency.ts` +76（带超时的信号量）。
- 关键：会话运行时**默认生效**；`PAPER_FACTORY_AGENT_SESSIONS=0` 仍可回滚（standalone.test 用真 runOneStep 验证两条路径）。
- 契约偏差（已接受）：`input` 用 `started_turn`/`deferred` 表达而非 `drained_at`；列表多返回 `concurrency`；会话视图多 `pause_requested`/`in_flight`/`last_event_seq`/`allowed_actions`；未知动作 404。
- 质量门：server tsc 0；frontend tsc 0；`npm run test` 421/421。

### R5（`16c89b3`）

- 实际改动：`server/pipelineEngine.ts` +501/-82（reviewWaiters map、checkpoint、manualGateFor、advance 收窄）、`server/agent/agentLoop.ts` +74（awaitingReviewCheckpoint）、`server/agent/runtime/policy.ts` +180（resolveSessionRuntimeProfile 逐维收紧）、`server/agent/session/manager.ts` +276、`server/db.ts` +57（approvals.agent_session_id 幂等迁移）、`server/store.ts` +108、`server/routes/agentSessions.ts` +90。
- 档位规则：sandbox 只能更严、approval 只能更严、granular 子项只有 true→false 算收紧；任一维放宽 → 该维保留 base + `warning:'profile_cannot_be_loosened'`。
- 遗留接缝：`server/agent/types.ts` 不在写权限内，`finish_reason='awaiting_review'` 与 `AgentStepInput.reviewCheckpoint` 用 agentLoop 导出的显式接缝 + 两处带注释的断言；后续应并入类型定义并删断言。
- 质量门：server tsc 0；frontend tsc 0；`npm run build` 0；`npm run test` 452/452。

### R6（`001626d`）

- 实际改动：`frontend/src/components/AgentConsole/` 7 组件 + `sessionEventHub.ts`（LRU 3 条 WS）；`api/agentSessions.ts` 199 行（14 端点 + WS URL）；`api/types.ts` 只增类型；`PipelinePage` +52（控制台折叠面板、旧页签改名）、`ExperimentWorkbenchPage` +61（右栏 `[任务日志|交互终端|Agent]`）。
- 实现要点：`assistant_delta` 用 `createTextNode` 直写 DOM；只渲染最近 200 条 + `before_seq` 分页；`seq<=lastSeq` 去重；重连恒带 `from_seq`。
- 待打开开关：`AGENT_SESSION_MODE_ENDPOINTS_READY=false`（R5 已补 `PATCH mode/profile`，前端可直接打开）。
- 质量门：frontend tsc 0；`agentConsoleInvariants` 12/12；`workbenchInvariants` 5/5 未回归。

## R7 待办清单（唯一未完成的 round）

| 项 | 说明 | 依据 |
|---|---|---|
| 崩溃恢复 | 启动时 `agent_sessions.status='running'` → `paused` 并写 `session_recovered` 事件；**不自动续跑** | round-07 §2 |
| transcript 保留策略 | 2000 条 / 8 MB 上限，裁剪只删 tool 消息正文并保留摘要；单条 256 KB spill | round-07 §3 |
| `kill_container_procs` | pgid 清理逻辑其实存在，但按 **exec task id** 索引（`dockerRuntime.ts:465/504/512`，`/tmp/.pf_task_<taskId>.pid`）；`agent_sessions` 没记它派生的 task id，需要先加台账再接线 | 本文件 R4 遗留 |
| 终端启动探测 | 启动时 `terminalDocker.isAvailable()` 打 warn（现在只在 `open()` 才报错） | round-07 / R2 遗留 |
| 终端孤儿行对账 | 启动时把 `terminal_sessions.closed_at IS NULL` 置 `close_reason='server_restart'` | round-07 §2 |
| metrics | `/metrics` 加 `agent_sessions_total{status}`、`agent_sessions_active`、`agent_turn_duration_seconds`、`terminal_sessions_active`、`terminal_bytes_total` | round-07 §4 |
| `pipeline_events.agent_session_id` | 事件补列，`pushEvent` 带上当前会话 | round-07 §4 |
| 验收脚本 | `scripts/acceptance-agent-sessions.mjs` 七步（三会话并发无串味、stop/start、双终端隔离、metrics 回落、开关关闭 404） | round-07 §5 |
| 文档 | `.env.example` 补 `PAPER_FACTORY_AGENT_SESSIONS`、`PAPER_FACTORY_MAX_CONCURRENT_SESSIONS`、`PAPER_FACTORY_PER_SESSION_GATE`、`PAPER_FACTORY_TERMINAL_ENABLED`、`PAPER_FACTORY_DOCKER_SOCKET`、`PAPER_FACTORY_STATE_SOURCE` | round-07 §4 |
| 真实环境验收 | 服务器上开终端跑 `vim`/`tput cols`、三会话并发对话、manual 双闸门 | README §10 |

## 变更历史

- 规划 v1：清空上一轮 14 份文档（可从 `5b5674a` 取回），建立本轮 12 份文档（README + 00 + 01 + 7 个 round + known-limits + 本文件）。
- 实施：R1 `def1a04` → R2 `6ac056c` → R3 `5b6ab6e` → R4 `ff52917` → R6 `001626d` → R5 `16c89b3`（R5 与 R6 并行开发，按依赖顺序提交）。测试 344 → 452。
