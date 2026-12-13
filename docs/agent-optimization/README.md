# Agent 独立化 + 容器交互终端（新一轮修改规划）

> 状态：**规划稿（未实施）**。代码改动为零，本轮只定契约、改动面、测试与验收。
> 上一轮 8 个 round 的文档已按要求清空，可从 git 取回：`git show 5b5674a:docs/agent-optimization/README.md`。

## 1. 一句话目标

把 S1–S6 里每一次 Agent 调用从「流水线内部的一次性函数调用」升级为**拥有独立身份、独立上下文、独立生命周期、独立对话通道的会话对象**，并让用户在浏览器里直接对任务容器开**实时交互式 bash**，从而可以像调试一个独立 Codex 那样，单独启动/暂停/停止/重启某个 Agent，并在任务推进过程中持续与它对话。

## 2. 三条硬需求到轮次的映射

| 需求 | 目标形态 | 轮次 |
|---|---|---|
| A. 实验工作台不要「执行时间线」 | 该 tab 与渲染逻辑整体移除；项目事件时间线（ProjectsPage）与审计写入保留 | R1 |
| B. 远程在任务容器内实时交互 bash | 浏览器 Web Terminal，多会话、支持 resize、可跑 `vim`/`top`，绑定到 `sessions/:id` 的容器 | R2（UI 挂载在 R6） |
| C. 每个 Agent 可单独调用、独立生命周期、持续对话 | `AgentSession`（= micro-Codex）：独立 transcript、独立 inbox、独立锁、独立预算、独立档位 | R3 → R4 → R5 |
| D. 理想态：每个 Agent 像一个独立 Codex | 概念对齐表见 `01-target-architecture.md` §9 | R3–R6 合力达成 |

## 3. 现状核对（三处与「印象」不同，规划以实测为准）

1. **没有「S1–S6 单阶段启动/停止/重启」这个能力。** 现有控制面只有 run 级：`POST /api/v1/pipelines/:runId/:action`（`server.ts:743`，白名单 `start|pause|resume|step|advance|cancel|retry`）+ `POST /pipelines/:runId/restart`（`server.ts:548`，重置整条 run）。阶段只是 `run.current_stage` 这一个游标 + 派生视图 `state.stage_status`（`interpreter.ts:499/507`），不是可独立调度的实体。本轮要新建的正是这一层。
2. **Agent 调用的边界是一次性函数**：`runAgentStep(input)`（`server/agent/agentLoop.ts:513`）内部 `const history: ChatMessageInput[]`（`:536`）函数返回即销毁，没有 transcript 表，进程重启无法续跑。已有的是 run 级 steer（`run.pendingInput`，`pipelineEngine.ts:388`）与「对某个已产出 step 提问」（`chatWithStep`，`pipelineEngine.ts:5005`）。因此「多轮持续对话」在**同一次调用内**成立，**跨调用不成立**。
3. **审阅模式是进程级/整轮级**：`PAPER_FACTORY_RUNTIME_PROFILE` 在 `PipelineEngine` 构造函数读一次（`pipelineEngine.ts:605`），`toDetail` 只暴露一个 `runtime_profile`（`:1191-1195`），没有任何按 agent 设档位的字段或端点。

这三条不是反驳，而是把「要建什么」钉死：C 需求不是「打开一个开关」，而是要新增会话实体、状态机、持久化与端点。

## 4. 范围与非目标

**本轮做**

- 删除工作台的执行时间线（前端）与其独占的 state/渲染函数。
- 新增容器交互终端（后端 Docker Engine API over unix socket + WS + 前端 xterm）。
- 新增 `AgentSession` 数据模型、运行时、状态机、REST/WS 端点。
- 把 `runAgentStep` 会话化（seed history 入参 / transcript 出参 / 可恢复 checkpoint）。
- 把 run 级 steer 队列与审阅闸门下沉到 session 级（保留 run 级兼容入口）。
- 前端「Agent 控制台」：会话列表 + 对话流 + 内嵌终端 + 生命周期按钮。
- 硬化：并发上限、重启恢复、审计、metrics、验收脚本。

**本轮不做（明确写进 `known-limits.md`）**

- 多用户 / RBAC / 登录态。鉴权仍是 IP 白名单（`server/security.ts:196`，默认 `enabled:false`）。
- 分布式部署：会话注册表仍是单进程内存 + SQLite，不支持多实例共享。
- 多租户容器隔离强化（仍是一个 project 一个容器，`dockerRuntime.ts:325`）。
- 不再新增前端测试框架；前端改动由 typecheck + build + 少量源码不变量断言守护（见 §7）。
- 不重写 `pipelineEngine.ts`（5000+ 行）；只做**收口式**改造：把「执行一个节点」这个动作抽出来交给 session 运行时。

## 5. 轮次总览

| 轮 | 主题 | 主要产出 | 依赖 | 风险 |
|---|---|---|---|---|
| R1 | 工作台清场 | 删时间线 tab / `renderEvent` / 相关 state；回滚入口迁移 | 无 | 低 |
| R2 | 容器交互终端 | `server/terminal/*`、WS 路由、`InteractiveTerminal.tsx`、审计表 | 无（R6 复用） | 中（docker socket 可用性、TTY 语义） |
| R3 | 会话运行时 | `agent_sessions/agent_messages/agent_inbox` 表、`AgentSessionRegistry`、loop 会话化 | R1 | 高（触及核心执行链路） |
| R4 | 生命周期与单独调用 | start/pause/resume/stop/restart/input 端点、standalone 模式、session 级锁 | R3 | 高 |
| R5 | 审阅模式按 agent | 闸门下沉、`awaiting_input` checkpoint、审批归属、per-agent 档位 | R4 | 中高 |
| R6 | Agent 控制台 UI | 会话列表/对话流/内嵌终端/工具栏 | R2+R4 | 中 |
| R7 | 硬化与验收 | 并发上限、重启恢复、限流、metrics、验收脚本 | R4+R5 | 中 |

执行顺序建议：R1 可立即做（独立、当天可交付）；R2 与 R3 可并行（一个碰 docker/WS，一个碰 agent 内核）；R4 依赖 R3 的模型稳定后再动。

## 6. 关键决策（ADR 摘要）

| 编号 | 决策 | 理由 | 备选与否决原因 |
|---|---|---|---|
| D-01 | 只删**工作台**里的执行时间线，后端 `timeline_events` 与 `GET /projects/:id/timeline` 保留 | `ProjectsPage.tsx:516` 的「最近事件」、`share_pull/share_push` 审计（`store.ts:2009/2062`）都在用；`replay.test.ts` 依赖 `listPipelineTimeline` | 全量下线会连带破坏审计链与既有测试 |
| D-02 | 交互终端走 **Docker Engine API over `/var/run/docker.sock`**，不自研 PTY 于 `docker exec` | 现有 `execInContainer`（`dockerRuntime.ts:454`）是 `stdio:['ignore','pipe','pipe']`、无 `-t`，无法注入 stdin；`docker exec -it` 在 stdin 为 pipe 时报 "input device is not a TTY"；`docker attach` 会打到 keepalive PID1（`dockerRuntime.ts:418`） | 方案 B：新增 `node-pty` + `docker exec -it`（需原生编译，服务器上不可控）；方案 C：只读日志上叠输入（无 TUI，`vim` 不可用） |
| D-03 | 终端零新依赖：`node:http` + `net` + 手写 UDS HTTP | `ws`、`@xterm/xterm`、`@xterm/addon-fit` 已是现有依赖（`package.json:18-25`） | 引 `dockerode` 可行但为一个功能引入新依赖，先不引；若手写实现超 400 行再重新评估 |
| D-04 | 会话 transcript 落 `agent_messages` 表，不复用 `pipeline_steps.conversation_json` | 后者只存 UI 气泡（`db.ts:320`），没有 tool_calls 结构，无法作为模型续跑输入 | 复用会导致「对话能看不能续」 |
| D-05 | `AgentSession` 是**新实体**，不借用 `pipeline_attempts` | attempt 是「节点第几次尝试」（`db.ts:413`），生命周期由节点语义驱动；session 是「与某个 Agent 的一段会话」，可跨 attempt、可 standalone | 混用会让「重启会话」变成「伪造一次 attempt」 |
| D-06 | run 级 steer（`POST /pipelines/:runId/input`）保留为**兼容入口**，内部路由到当前 active session | 前端 `PipelinePage.tsx:2124-2145` 在用，且 `steer.test.ts` 锁定了 4 条语义 | 直接删除会破坏既有测试与 UI |
| D-07 | 前端不加测试框架，改用 `server/__tests__/*Invariants.test.ts` 做源码级断言 | `package.json:test` 只匹配 `server/**/*.test.ts`；`frontend/package.json` 无测试脚本 | 引入 vitest 是另一个工程，超出本轮范围；源码断言脆弱但能防「删了又长回来」 |

## 7. 质量门（每轮必须全绿）

```bash
npm.cmd run typecheck     # 前后端一起
npm.cmd run test          # 344 个基线测试（node --test --test-concurrency=1 "server/**/*.test.ts"）
npm.cmd run build         # tsc + vite build（注意：deploy.sh:225 已改用 -p tsconfig.server.json）
```

约束：

- 不得削弱/跳过既有断言；新增行为必须新增测试，不改旧断言。
- 数据库迁移必须幂等（`db.ts` 里 `CREATE TABLE IF NOT EXISTS` 风格 + `ALTER TABLE` 前查 `pragma_table_info`）。
- 每个 round 结束时 `npm.cmd run test` 的通过数只增不减（基线 344）。
- 前端改动额外要求 `/` 与 `/metrics` 在本地 `npm.cmd run dev` 下 200。

## 8. 待确认问题（已给默认取值，未回复则按默认实施）

| # | 问题 | 默认取值 |
|---|---|---|
| Q1 | 任务镜像里是否保证有 `bash`？ | 运行时探测 `command -v bash`，无则回退 `/bin/sh` |
| Q2 | 交互终端是否允许任意命令（绕过 `server/policy/execPolicy.ts:542` 的命令策略）？ | 允许（这是人工通道，非模型通道），但**默认关闭**开关 `PAPER_FACTORY_TERMINAL_ENABLED=0`，且全部输入落审计表 |
| Q3 | 是否允许「脱离 pipeline 单独跑一个 Agent」？ | 允许，但仅 `standalone` 模式且不推进 `run.status`；写工作区仍受 policy 约束 |
| Q4 | transcript 保留上限？ | 单 session 保留最近 2000 条消息或 8 MB（先到为准），超出丢弃最旧的 tool 消息（保留 user/assistant 摘要） |
| Q5 | 多 Agent 同时对话的并发上限？ | `PAPER_FACTORY_MAX_CONCURRENT_SESSIONS=3`（与现有 `concurrency.ts` 的 CPU/GPU 门共用配额） |

## 9. 文档索引

| 文件 | 内容 |
|---|---|
| `00-baseline-and-gap.md` | 现状事实（带锚点）+ 差距台账 G01–G26 + 不可动清单 |
| `01-target-architecture.md` | 目标架构、数据模型 DDL、REST/WS 契约、终端通道、与 Codex 概念对齐 |
| `round-01-workbench-cleanup.md` | 删除工作台执行时间线 |
| `round-02-container-terminal.md` | 容器内交互式 bash（WS + Docker API） |
| `round-03-agent-session-runtime.md` | AgentSession 数据模型与 loop 会话化 |
| `round-04-per-agent-lifecycle.md` | 单 Agent 启动/暂停/停止/重启 + 单独调用 + 多轮对话 |
| `round-05-review-mode-per-agent.md` | 审阅模式按 agent 生效 + 跨请求 checkpoint + 审批归属 |
| `round-06-agent-console-ui.md` | Agent 控制台前端 |
| `round-07-hardening-and-acceptance.md` | 并发/恢复/审计/metrics/验收脚本 |
| `known-limits.md` | 本轮之后仍然存在的限制 |
| `execution-log.md` | 实施台账（当前全部 pending） |
| `round-09-interaction-ux-and-hardening.md` | **下一轮**（流式 / 节点进度 / reject 真机 / standalone 闸门 / 稳定性 / 可观测）的子任务任务书 |

## 10. 验收总清单（全部可判定）

- [ ] 工作台左栏只剩「工作区 / 共享缓存（+ 终端）」，源码中不再出现 `执行时间线`、`listTimeline(`、`renderEvent(`。
- [ ] 打开工作台，右栏可开交互终端，`ls -la` 有颜色、`vim` 能进能退、窗口改变后 `tput cols` 跟随。
- [ ] 同容器开 2 个终端互不影响；关闭一个不影响另一个与任务本身的 exec。
- [ ] 关闭 `PAPER_FACTORY_TERMINAL_ENABLED` 后该 WS 路由返回 404。
- [ ] `GET /api/v1/agent-sessions?pipeline_id=X` 能列出该 run 下每个节点的会话（stage/role/node/scope/status/budget）。
- [ ] 对任一 session `POST /input` 传一句话后，该 session 的 transcript 出现该 user 消息，且**其他 session 的 transcript 不变**。
- [ ] 对同一 session 连续 3 轮对话，每轮都能看到工具调用与最终答复，`usage` 单调递增。
- [ ] `stop` 后 `status=stopped`，容器内该 session 的子进程组被清理；`start` 能续跑（transcript 完整）。
- [ ] `restart {keep_transcript:false}` 产生新 session、旧 session 保留为历史；`{keep_transcript:true}` 保留历史但预算重置。
- [ ] manual 模式下两个 session 同时进入审阅挂起，各自独立放行互不覆盖。
- [ ] 进程重启后 `running` 的 session 变为 `paused`（不自动续跑），人工 `resume` 后 transcript 完整。
- [ ] 3 个 session 并发对话 5 轮，无消息串味、无锁死、无内存泄漏（`/metrics` 会话计数回落）。
- [ ] `npm.cmd run typecheck && npm.cmd run test && npm.cmd run build` 全绿，测试数 ≥ 344 + 本轮新增。
