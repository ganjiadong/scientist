# R9 · 交互体验与稳定性（下一轮实施规划）

> 状态：**规划稿，未实施**。本文按「可直接派给子智能体」的粒度写：每个子任务都有明确的可写路径、契约、验收与禁止事项。上一轮（逐 Agent 审批）已交付并在真机跑通，基线：`npm run test` 464 → 本规划开始时应为 **470**（含 256k/clamp 相关 6 条）。

## 1. 目标

把「逐 Agent 审批」从「能用」推到「好用」：对话要有打字感、节点要有进度感、异常要有可判别的原因、长跑要能被重启打断而不丢上下文。

## 2. 现状与差距

| 编号 | 差距 | 证据 |
|---|---|---|
| U1 | 对话不是流式：只在 turn 结束后补拉 `agent_messages`，打字过程无输出 | 服务端会话事件只有 `turn_started/turn_finished/user_input_queued/session_status/awaiting_input/session_approved/session_rejected`；`agentLoop` 已有 `onToken`/事件出口但没接到 `wsEvents` |
| U2 | 没有「第 N/M 个节点」进度，用户不知道还剩多少 Agent | `AgentSessionView` 无序号字段；`workflow.ts` 有 `NODE_ORDER`（26 个节点）但没投影到会话 |
| U3 | `reject` 未在真机验证过 | 单测 6 条覆盖，真机只有 approve 跑通 |
| U4 | standalone 调试会话在 manual 模式下不产生闸门 | `manualGateFor` 只在编排节点处生效；standalone 没有 pipeline 节点 |
| U5 | 异常关闭码不可判别：未知会话 / 开关关闭 / 超并发都是 `1006` | `handleTerminalSocket`、`wsEvents` 的 `socket.destroy()` 路径 |
| U6 | 进程重启后会话停在 `running`，UI 显示「运行中」但没人推进 | `AgentSessionManager` 无启动对账；`runStartupReconcile` 只管 run |
| U7 | `kill_container_procs` 是空实现（skip + warn） | `agent_sessions` 没记该会话派生的 exec task id；pgid 逻辑存在但按 task id 索引（`dockerRuntime.ts:465/504`） |
| U8 | 终端无启动探测、孤儿行不闭合 | 只配 `DOCKER_HOST` 时 `open()` 才报错；`terminal_sessions.closed_at IS NULL` 无对账 |
| U9 | `/metrics` 没有会话/终端维度 | 现有指标只有 run 级 |
| U10 | transcript 无上限、无 spill | 长跑会撑爆 DB |
| U11 | 六个开关没进 `.env.example` | `PAPER_FACTORY_AGENT_SESSIONS` / `MAX_CONCURRENT_SESSIONS` / `PER_SESSION_GATE` / `TERMINAL_ENABLED` / `DOCKER_SOCKET` / `STATE_SOURCE` / `DEFAULT_CONTEXT_WINDOW` |

## 3. 子任务与任务书

依赖关系：

```
S1（流式）      ─┐
S2（进度）      ─┼→ 可并行（互不重叠文件）
S5（稳定性）    ─┘
S3（reject 真机）→ 依赖 S1 完成（要观察流式事件）
S4（standalone 闸门）→ 依赖 S5（复用状态对账）
S6（可观测/配额）→ 依赖 S5
```

---

### S1 · 流式输出（assistant_delta / tool_call / tool_result）

**目标**：turn 进行中，前端能看到逐段文本与逐条工具调用。

**可写路径**：`server/agent/agentLoop.ts`、`server/agent/session/{runtime,manager,events,types}.ts`、`server/agent/session/wsEvents.ts`、`server/agent/types.ts`、`server/__tests__/`（新测试）。

**契约**：
- 事件帧（会话事件流）：`{type:'event', event_type:'assistant_delta'|'tool_call'|'tool_result', payload:{...}}`
  - `assistant_delta`: `{ text: string }`（增量；**不落库**）
  - `tool_call`: `{ tool: string, args_digest: string, call_id: string }`
  - `tool_result`: `{ call_id: string, ok: boolean, summary: string }`
- `agentLoop` 已具备 `onToken` 与工具批事件；本任务只做「把增量转成会话事件」：runtime 注入回调 → `AgentSessionEventBus.publish(sessionId, …)` → `wsEvents` 透传。
- 落库仍以 `turn_finished` 后的整条 assistant 消息为准（避免每 token 写库）。
- 节流：`assistant_delta` 合并 50ms 或 256 字符再发，避免帧爆炸。

**验收**：
- 真机跑一次 standalone 会话，WS 上能在 `turn_finished` **之前**收到 ≥3 个 `assistant_delta`。
- 前端 `Transcript` 不需要改（已按 seq 去重 + 直写 DOM）。
- `npm run test` 新增 ≥4 条：增量顺序、节流合并、不落库、`turn_finished` 后不重复追加。

**禁止**：不要改 `frontend/**`（若必须，另开子任务）；不要在流式路径里做 DB 写。

---

### S2 · 节点进度与待审批队列

**目标**：控制台显示「当前第 N / 共 M 个节点」、待审批数量、以及「下一个将运行的是谁」。

**可写路径**：`server/agent/session/{manager,types}.ts`、`server/pipeline/workflow.ts`（只读用它）、`frontend/src/components/AgentConsole/**`、`frontend/src/api/types.ts`、`server/__tests__/`。

**契约**：
- 会话视图新增：`node_index: number | null`（在 `NODE_ORDER` 中的序号，1 基）、`node_total: number`、`stage_label: string`。
- `GET /api/v1/agent-sessions` 响应新增 `progress: { current: number, total: number, awaiting: number }`（按 pipeline 聚合）。
- 前端：`SessionList` 每张卡显示 `S{stage} · {node_index}/{node_total} · {role}`；`AgentConsoleAside` 收起徽标显示 `awaiting` 数；审批后横幅提示「下一个：{role}」。

**验收**：真机 manual 流水线，第一个节点停靠时 UI 显示 `S1 · 1/26 · limitation_extractor`；approve 后显示 `2/26`。

**禁止**：不要用「已跑过的步数」凑 N（必须来自 `NODE_ORDER` 的稳定序号）。

---

### S3 · reject 真机闭环与边界

**目标**：把「退回重做」在真机上跑通，并补齐三个边界。

**可写路径**：`server/agent/session/manager.ts`、`server/pipelineEngine.ts`、`scripts/acceptance/acceptance-approve-loop.mjs`、`server/__tests__/`。

**要验证的行为**：
1. reject 后旧会话 `status='stopped'`、新会话 `parent_session_id=旧 id`、transcript 复制、附言在**新会话** transcript 里。
2. run 侧该节点 `attempt` 标 `interrupted`、`node_status[node]='pending'`，下一次调度会重跑（真机观察日志出现第二次「启动子 Agent」）。
3. 旧会话再 `approve` 返回 409 `not_awaiting_input`。
4. 附言超长（>2000）被截断而不是 422。

**验收脚本**：扩展现有 `acceptance-approve-loop.mjs`：把 `reject` 分支从「跳过」改为「强制等待第二个节点停靠（超时 600s）再执行」。

---

### S4 · standalone 会话的合成闸门

**目标**：调试会话在 manual 模式下，每个 turn 结束都停在 `awaiting_input`，可以「输入 → 看结果 → 再输入 / 放行」。

**可写路径**：`server/agent/session/{runtime,manager,lifecycle}.ts`、`server/routes/agentSessions.ts`、`server/__tests__/`。

**契约**：
- `executeTurn` 结束时：若 `mode==='standalone'` 且 `effective_execution_mode==='manual'` 且 `nextState==='idle'` → 状态置 `awaiting_input`（并广播 `awaiting_input` 事件，payload 带 `source:'standalone_gate'`）。
- `allowed_actions` 里 standalone 在 `awaiting_input` 时也应出现 `approve`/`reject` 的**替代动作**：`resume`（继续）+ `input`；`approve` 对 standalone 返回 409（没有 pipeline 可推进）——保持现状即可，但前端要隐藏 approve 只留 resume。
- 新增测试：standalone + manual 下连续两轮 `input`，断言每轮结束都是 `awaiting_input`、`resume` 后进入 `running`。

---

### S5 · 稳定性（恢复 / 清理 / 关闭码）

**目标**：进程被杀、WS 异常、终端开关三类故障都能自愈或给出可判别原因。

**可写路径**：`server/agent/session/{manager,registry}.ts`、`server/store.ts`、`server/terminal/{session,upgrade}.ts`、`server.ts`（仅 upgrade 分支）、`server/agent/session/wsEvents.ts`、`server/__tests__/`。

**要做的四件事**：
1. **会话启动对账**：`loadFromDb` 后把 `status='running'` 的会话降级为 `paused`，写事件 `session_recovered`；**不自动续跑**（与 `runStartupReconcile` 一致）。
2. **pgid 台账**：`agent_sessions.usage_json` 里维护 `task_ids: string[]`（runtime 在 `execCommand` 拿到 `task_id` 时登记）；`stop{kill_container_procs:true}` 挨个 `store.killTask(taskId)`。
3. **终端启动探测 + 孤儿行对账**：启动时 `terminalDocker.isAvailable()`，失败打一条 warn 并把终端视为不可用；把 `terminal_sessions.closed_at IS NULL` 置 `close_reason='server_restart'`。
4. **标准关闭码**：WS 拒绝路径从 `destroy()` 改为 `close(code, reason)`：`4404` 会话/任务不存在、`4403` 开关关闭或 IP 拒绝、`4429` 超并发、`4408` 空闲超时。前端按码给文案。

**验收**：单测覆盖四类码；真机 `kill -9` 后重启，`GET /agent-sessions` 里原 `running` 变 `paused`，`resume` 能继续。

---

### S6 · 可观测与配额

**可写路径**：`server.ts`（`/metrics`）、`server/agent/session/manager.ts`、`server/db.ts`、`server/telemetry/**`、`.env.example`、`server/__tests__/`。

**要做的四件事**：
1. `/metrics` 增加：`agent_sessions_total{status}`、`agent_sessions_active`、`agent_turn_duration_seconds`（histogram，role 维度）、`terminal_sessions_active`、`terminal_bytes_total{direction}`。
2. `pipeline_events` 加 `agent_session_id` 列（幂等 `ALTER`），`pushEvent` 带上当前会话。
3. transcript 保留：单会话 2000 条 / 8MB 上限，裁剪只删 tool 消息正文并保留摘要；单条 >256KB spill 到 `artifacts`。
4. `.env.example` 补齐七个开关（含 `PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW`，默认 128000；模型真有 256k 窗口时设为 262144）。

---

## 4. 波次编排建议

| 波次 | 子任务 | 并行性 | 说明 |
|---|---|---|---|
| W1 | S1 + S2 | 可并行 | 文件不重叠（S1 在 agent/session + wsEvents，S2 在 manager types + 前端） |
| W2 | S5 | 单跑 | 触及启动对账与关闭码，风险最高 |
| W3 | S4 + S6 | 可并行 | S4 在 session 状态机，S6 在 metrics/db/env |
| W4 | S3 | 单跑 | 需要真机流水线，建议最后做（此时 S1 的流式可用来观察） |

每个子任务派给子代理时，**必须**在任务书里带上：

- 允许修改的路径清单（越界即回滚）；
- 统一质量门：`node node_modules/typescript/bin/tsc --noEmit -p tsconfig.server.json` / `-p frontend/tsconfig.json` / `npm.cmd run test`（≥ 起点数 + 新增）/ `npm.cmd run build`；
- 禁止事项：不加依赖、不改测试脚本、不削弱既有断言、不用 PowerShell 改文件、不 `git commit`；
- 报告模板：改动清单（文件:行）、与契约的偏差、四条命令的真实输出尾部、遗留与风险。

## 5. 全局风险

| 风险 | 缓解 |
|---|---|
| 流式事件风暴 | 50ms/256 字符节流；`assistant_delta` 不落库；WS 端 1MB 帧上限 |
| 启动对账把正常在跑的会话误降级（多实例场景） | 本轮单进程；文档明确「单实例才有对账」 |
| pgid 台账写进 `usage_json` 污染用量统计 | 用独立键 `task_ids`，`usage` 只读既有字段 |
| 关闭码改动影响既有 WS 客户端 | 前端同时兼容 `1006`（旧）与新码；测试两套 |

## 6. 需要用户确认

1. **256k 的语义**：现在角色 `max_tokens=262144`，但模型窗口 128k，客户端会把请求收敛到「窗口 - prompt - 256」。若模型真实支持 256k，请把 `PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW=262144`（否则一直是 ~125k 上限）。要不要我直接把它写进服务器 `.env`？
2. **S2 的「M」**：用 `NODE_ORDER` 的 26 个节点（固定），还是要按 workflow v2 的**动态可达节点**算？前者稳定、后者更准但复杂。
3. **S3 的真机跑法**：允许再建一次性项目跑一次完整 reject 流程（约 10 分钟，消耗 1–2 次模型调用）吗？
