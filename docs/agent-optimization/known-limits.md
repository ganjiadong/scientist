# 已知限制（本轮规划完成后仍然存在）

> 写清「不做什么」比写「做什么」更重要。以下每一条都对应代码事实或明确的取舍。

## 1. 安全边界

- **唯一门禁是 IP 白名单**（`server/security.ts:196`，默认 `enabled:false`）。没有登录态、没有 token、没有 RBAC；`GET /auth/me` 恒返回 `authenticated:true`（`server.ts:88-97`）。任何能访问端口的人都能开交互终端与操控 Agent。
- **交互终端绕过命令策略**：模型工具走 `server/policy/execPolicy.ts`（挂在 `server/policy/index.ts:100`），而 REST `/sessions/:id/exec`（`server.ts:424-441`）与新增终端 WS 都不走。这是刻意取舍（人工通道），代价是「一旦能连上就等于 root 级容器权限」。缓解手段只有开关 + 审计 + IP 白名单。
- 容器基线仍是 `--cap-drop=ALL --pids-limit=512 --security-opt=no-new-privileges`（`dockerRuntime.ts:64-78`），所以终端里 `sudo`/`mount`/改内核参数不可行；但**读写 `/workspace` 与访问网络是完整的**。
- 交互终端不做输入过滤与命令黑白名单；审计只记「谁在何时开了会话、传了多少字节」，不记完整输入流（记全文会引入大量敏感数据）。需要「输入回放」必须单独设计。

## 2. 架构限制

- **单进程**：会话注册表是内存 + SQLite（`store.ts` 同款）。不支持多实例共享，无法水平扩展；`node --test` 也是单进程跑（`--test-concurrency=1`）。
- **一个 project 一个容器**（`store.ts:1165`、`dockerRuntime.ts:325`）。per-agent 的沙箱隔离只到「工作区分支」（`server/agent/branches/isolation.ts`），不是 per-agent 容器。若将来需要真隔离，要改容器模型，不在本轮。
- **子 agent 仍是一次性 spawn**（`server/agent/subagents/runtime.ts:103`）：有独立上下文与预算（≤ 父剩余 50%、depth ≤ 2），但不能跨 turn 继续对话。本轮把**主 Agent** 会话化，子 agent 留待后续。
- `pipelineEngine.ts` 不重写（5000+ 行）。改造是接缝式的：`executeNode` 委托、`pendingInput` 分桶、`reviewWaiter` 分桶。历史遗留的 legacy 路径（`runOneStep:3811`）与 v2 路径（`runStepV2:4214`）都要改，两处必须保持一致，容易漂移。
- `PAPER_FACTORY_STATE_SOURCE`（`store.ts:264-267`）只影响启动加载，不影响运行期；session 状态与人无关，本轮不做事件溯源回放。

## 3. 终端限制

- 依赖宿主机的 `/var/run/docker.sock`。若 docker 走远程 `DOCKER_HOST`，交互终端降级为「无 TUI 的行模式」（`docker exec -i`），`vim`/`top` 不可用。
- 无 TUI 时 `Ctrl-C`、`resize`、颜色协商都不可靠；UI 必须显式标注「降级模式」。
- PTY 流**不可回放**：断线重连会丢失断线期间的输出（对比 `TerminalLogViewer` 的 offset 续传是文件日志语义）。需要「可回看」请用任务日志终端，不是交互终端。
- 交互终端与模型工具共享同一容器的 `--pids-limit 512` 配额；开 5 个终端 + 重负载训练会互相挤压。

## 4. 前端限制

- **没有前端测试框架**（`frontend/package.json` 无测试脚本）。前端正确性靠 `typecheck` + `vite build` + `server/__tests__/*Invariants.test.ts` 的源码级断言 + 手工验收清单。源码断言是脆弱的（改个变量名就可能误报），但它能拦住「删掉的东西又长回来」这类回归。
- 无路由库（`App.tsx:41` 的状态机）。控制台不做深链，刷新即回默认视图；多标签页无法定位到同一会话。
- 流式渲染为性能绕过了 React（直接写 DOM），因此「历史消息」与「流式片段」的边界需要小心处理，否则会出现重复或丢失（验收清单里有对应项）。

## 5. 运维限制

- 重启后 `running` 会话一律降级为 `paused`，**不自动续跑**（与现有 `store.ts:874` 策略一致）。想自动恢复需要额外设计「重启风暴保护」，本轮不做。
- transcript 有上限（默认 2000 条 / 8 MB），超出裁剪最旧 tool 消息；裁剪后模型看到的是摘要，不是原文。
- 会话并发默认 3。想更多需要调 `PAPER_FACTORY_MAX_CONCURRENT_SESSIONS`，但模型配额与 GPU 是真正的瓶颈。
- 没有「会话归档/导出」能力；要留档只能翻 SQLite。

## 6. 兼容性遗留（刻意保留，一个版本周期后评估）

- `POST /pipelines/:runId/input`、`POST /pipelines/:runId/steps/:stepId/chat`、`PATCH /pipelines/:runId/mode` 三个 run 级入口保留，内部路由到 session。语义上是「对当前 active session 操作」，多会话并行时可能产生歧义。
- `pipeline_steps.conversation_json` 继续写（`AgentChatTab` 兼容），与 `agent_messages` 双写，存在不一致风险。
- `AgentChatTab` 与 `GoalCard` 的 steer 输入框保留，与控制台形成三处对话入口。

## 7. 真机验收（192.168.10.11）新增确认的限制

- **standalone 会话没有审阅闸门**：`execution_mode='manual'` 只在 attached（有 pipeline、走 `reviewCheckpoint`）时让会话停在 `awaiting_input`；用 standalone 调试时 manual 模式不生效，turn 结束直接回 `idle`。想要「调试会话也能一步一步放行」，需要 R7 加合成闸门。
- **终端开关默认关闭**：`PAPER_FACTORY_TERMINAL_ENABLED` 未设置即为关，WS 直接 404。部署后要人工在 `.env` 置 1（服务器上验收时已置 1，原 `.env` 备份为 `.env.bak.20261212173035`）。
- **异常会话的关闭码不可判别**：未知 session / 开关关闭都表现为 WebSocket `1006`（底层 destroy），前端无法区分「不存在 / 无权限 / 开关关闭」。R7 应改成 `4404` / `4403`。
- **终端与 exec 共用容器 PID 配额**：真机容器 `--pids-limit 512`，开多个终端并跑训练会互相挤压（未做压力测试）。
- **验收会话留在库里**：`proj_ab0074208c10` 下 4 个 `ags_*` standalone 会话与消息未清理，不影响 pipeline，但会出现在 Agent 控制台列表里。
