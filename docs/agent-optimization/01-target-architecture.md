# 01 · 目标架构

## 1. 分层

```
前端
 ├─ 实验工作台（R1 后：工作区 / 共享缓存 / 交互终端；无时间线）
 └─ Agent 控制台（R6）：会话列表 ─ 会话详情（对话 / 工具 / 上下文 / 终端）
        │ REST + WS
服务端
 ├─ HTTP 路由层  server.ts（新增 /agent-sessions/*、终端 upgrade 路由）
 ├─ 终端层      server/terminal/{dockerSocket,session}.ts     ← R2，直接对 docker.sock
 ├─ 会话运行时  server/agent/session/{types,registry,runtime,lock}.ts ← R3/R4
 ├─ 编排层      server/pipelineEngine.ts（只做「决定谁该跑」，不再自己做 agent 循环）
 └─ Agent 内核  server/agent/agentLoop.ts（runAgentStep 增加 seed/transcript，保持纯函数性）
持久层 SQLite（node:sqlite）：agent_sessions / agent_messages / agent_inbox / terminal_sessions
```

关键原则：**编排与执行解耦**。`pipelineEngine` 决定「下一步该哪个节点跑」，`AgentSessionRuntime` 负责「这个节点的会话怎么跑」。会话可以脱离编排被单独驱动（standalone），编排也可以等待会话（manual 审阅）。

## 2. AgentSession 定义

一个 `AgentSession` = 一个 `(pipeline_id, node_id, scope_key, attempt/round)` 上下文里，与某个 role 的**一段可持续的对话**。它与 Codex 的一个 session 同构：

- 有身份：`session_id`、`role_id`、`stage`、`node_id`、`scope_key`。
- 有 transcript：`agent_messages`（完整 `ChatMessageInput`，含 tool_calls / tool 结果）。
- 有收件箱：`agent_inbox`（`user_message|system_note|goal_update`，在被消费前一直保留）。
- 有预算：`budget_json` / `usage_json`（token、wall clock、tool 调用数）。
- 有沙箱：绑定的 `container_id` + `workspace_path`（沿用现有分支隔离 `server/agent/branches/isolation.ts`）。
- 有档位：`runtime_profile`（null = 继承 run）、`execution_mode`（null = 继承 run）。
- 有生命周期：状态机见 §3。

### 状态机

| 状态 | 含义 | 允许的出口 |
|---|---|---|
| `created` | 已建记录、未跑过 | `start` → `running`；`stop` → `stopped` |
| `running` | 有 in-flight turn | turn 结束 → `idle` / `awaiting_input` / `failed`；`pause` → `paused`；`stop` → `stopped` |
| `idle` | 上一 turn 正常结束，可继续对话 | `input`/`start` → `running`；`stop` → `stopped` |
| `awaiting_input` | manual 审阅闸门挂起，等人工放行 | `input`/`resume` → `running`；`stop` → `stopped` |
| `paused` | 人工暂停（`pause`）或进程重启后被降级 | `resume` → `running`；`stop` → `stopped` |
| `stopped` | 终态，可 `restart` 派生新会话 | `start`（resume 语义）→ `running` |
| `failed` | 不可恢复错误 | `restart` → `created`（新会话） |

规则：同一 session 同时只允许一个 in-flight turn（session 级互斥锁，`lock.ts`）；`stop` 幂等；`restart` 默认新建 session（旧会话保留为历史，`parent_session_id` 指向旧 id）。

## 3. 数据模型（DDL 草案）

```sql
CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  pipeline_id TEXT,                -- standalone 时为空
  project_id TEXT NOT NULL,
  stage INTEGER NOT NULL,
  role_id TEXT NOT NULL,
  node_id TEXT, scope_key TEXT,     -- 声明式工作流里的位置
  attempt_no INTEGER,
  parent_session_id TEXT,           -- restart 派生链
  mode TEXT NOT NULL DEFAULT 'attached',        -- attached | standalone
  status TEXT NOT NULL DEFAULT 'created',
  execution_mode TEXT,              -- null=继承 run；auto | manual
  runtime_profile TEXT,             -- null=继承 run
  workspace_path TEXT, container_id TEXT,
  budget_json TEXT, usage_json TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_pipeline ON agent_sessions(pipeline_id, status);

CREATE TABLE IF NOT EXISTS agent_messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  role TEXT NOT NULL,               -- system | user | assistant | tool
  kind TEXT,                        -- text | tool_call | tool_result | compaction | review_gate
  content TEXT NOT NULL,            -- ChatMessageInput 的 JSON
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_messages_seq ON agent_messages(session_id, seq);

CREATE TABLE IF NOT EXISTS agent_inbox (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
  kind TEXT NOT NULL, text TEXT NOT NULL,
  consumed_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_inbox_open ON agent_inbox(session_id, consumed_at);

CREATE TABLE IF NOT EXISTS terminal_sessions (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, container_id TEXT NOT NULL, exec_id TEXT,
  client_ip TEXT, cols INTEGER, rows INTEGER,
  bytes_in INTEGER NOT NULL DEFAULT 0, bytes_out INTEGER NOT NULL DEFAULT 0,
  opened_at TEXT NOT NULL, closed_at TEXT, close_reason TEXT
);
```

索引与表名不与现有 `pipeline_steps` / `pipeline_attempts` / `tool_calls` / `timeline_events` 冲突（已核：仓库内无 `agent_session` 任何引用）。迁移要求幂等，`ALTER TABLE` 前用 `pragma_table_info` 判断（沿用 `db.ts` 现有风格）。

## 4. REST 契约

| 方法 | 路径 | 用途 | 轮次 |
|---|---|---|---|
| GET | `/api/v1/agent-sessions?pipeline_id=&project_id=&status=` | 会话列表（摘要，不含 transcript） | R4 |
| GET | `/api/v1/agent-sessions/:id` | 单会话详情（含 usage、当前状态、绑定容器） | R4 |
| GET | `/api/v1/agent-sessions/:id/messages?before_seq=&limit=` | transcript 分页（默认 100，上限 500） | R4 |
| POST | `/api/v1/agent-sessions` | 新建会话；`{pipeline_id?, role_id, stage, scope_key?, mode}` | R4 |
| POST | `/api/v1/agent-sessions/:id/start` | `{resume?:bool}` 启动/续跑 | R4 |
| POST | `/api/v1/agent-sessions/:id/pause` | 暂停（当前 turn 结束后不再取样） | R4 |
| POST | `/api/v1/agent-sessions/:id/resume` | 恢复 | R4 |
| POST | `/api/v1/agent-sessions/:id/stop` | `{kill_container_procs?:bool}` | R4 |
| POST | `/api/v1/agent-sessions/:id/restart` | `{keep_transcript?:bool, clean_workspace?:bool}` | R4 |
| POST | `/api/v1/agent-sessions/:id/input` | `{text, kind}` 多轮/插话；`{queued, drained_at}` | R4 |
| PATCH | `/api/v1/agent-sessions/:id/mode` | `{execution_mode}` | R5 |
| PATCH | `/api/v1/agent-sessions/:id/profile` | `{runtime_profile}` | R5 |
| GET | `/api/v1/agent-sessions/:id/approvals` | 该会话的待审批 | R5 |
| POST | `/api/v1/agent-sessions/:id/approvals/:approvalId/decision` | 放行/拒绝 | R5 |

兼容入口（保留、内部路由到 session）：`POST /pipelines/:runId/input`（`server.ts:725`）、`POST /pipelines/:runId/steps/:stepId/chat`（`server.ts:705`）、`PATCH /pipelines/:runId/mode`（`server.ts:615`）。

## 5. WS 协议

### 5.1 会话事件流 `GET /api/v1/agent-sessions/:id/events/ws?from_seq=`

```
server → client:
  {"type":"snapshot","session":{...},"last_seq":N}
  {"type":"event","seq":N,"event_type":"turn_started|tool_call|tool_result|assistant_delta|turn_finished|awaiting_input|error","payload":{...}}
  {"type":"heartbeat","ts":...}
client → server:
  {"type":"ping"} | {"type":"subscribe","from_seq":N}
```
复用现有 `wss` 与 upgrade 分流（`server.ts:978-1002`），沿用 IP 白名单检查（`:979-985`）。规则：`assistant_delta` 是纯增量文本（不落库，落库的是 turn 结束后的整条 assistant 消息）。

### 5.2 终端 `GET /api/v1/sessions/:sessionId/terminal/ws?cols=&rows=`

```
server → client: {"type":"ready","term_id":"...","shell":"/bin/bash","cols":C,"rows":R}
                 {"type":"data","data":"<raw bytes base64 或 utf8>"}
                 {"type":"exit","code":0} | {"type":"error","message":"..."}
client → server: {"type":"input","data":"..."} | {"type":"resize","cols":C,"rows":R} | {"type":"ping"}
```
开关 `PAPER_FACTORY_TERMINAL_ENABLED`（默认 `0`；关闭时 upgrade 直接 `404` + destroy，不泄露端点存在）。

## 6. 终端通道实现（Docker Engine API over unix socket）

为什么不用 CLI：现有 `execInContainer`（`dockerRuntime.ts:454`）是 `stdio:['ignore','pipe','pipe']` 且无 `-t`，无法注入 stdin；`docker exec -it` 在 stdin 为 pipe 时报 `input device is not a TTY`；`docker attach` 会挂到 keepalive PID1（`dockerRuntime.ts:418`）从而可能连带停容器。

```
POST /containers/{id}/exec   {"AttachStdin":true,"AttachStdout":true,"AttachStderr":true,"Tty":true,"Cmd":["/bin/bash","-l"],"Env":[...]}
   → {"Id":"<execId>"}
POST /exec/{execId}/start    Connection: Upgrade / Upgrade: tcp, body {"Detach":false,"Tty":true}
   → 101 Switching Protocols，socket 即裸字节双向流（Tty=true 时无 8 字节复用帧头）
POST /exec/{execId}/resize?h=<rows>&w=<cols>
GET  /exec/{execId}/json     → {"Running":false,"ExitCode":0}
```

- socket 路径 `PAPER_FACTORY_DOCKER_SOCKET`（默认 `/var/run/docker.sock`）；不可用时**降级路线 B**：`docker exec -i`（无 TTY，纯行模式），并在 UI 明确标注「降级模式：无 TUI」。
- 实现用 `node:http` + `socketPath`（`request()` 的 `upgrade` 事件拿裸 socket），零新依赖（D-03）。
- 每容器最多 5 个并发终端会话；空闲 30 分钟自动关闭；WS 断开即销毁对应 exec（不触碰容器）。
- 审计：`terminal_sessions` 表 + 可选写 `pipeline_events`（`terminal_opened|closed`）。

## 7. 权限与审计模型

| 通道 | 是否过 `execPolicy` | 理由 | 开关 |
|---|---|---|---|
| 模型工具 `exec_command` | 是（`server/policy/index.ts:100`） | 模型自主行为，必须受限 | — |
| REST `POST /sessions/:id/exec` | 否（现状如此，`server.ts:424-441`） | 人工操作 | 建议 R7 加审计 |
| 新增 WS 交互终端 | 否 | 人工操作，与上一条同族 | `PAPER_FACTORY_TERMINAL_ENABLED` |

统一门禁仍是 IP 白名单（`security.ts:196`）；本轮不引入 token。审计要求：终端会话开/关、字节数、客户端 IP 落 `terminal_sessions`；agent 侧每条 user 消息落 `agent_messages`（`role=user`）与 `agent_inbox`（消费后置 `consumed_at`）。

## 8. 与 `pipelineEngine` 的接缝

只动三处，不重写：

1. `runStepV2`（`pipelineEngine.ts:4214`）/`runOneStep`（`:3811`）内「执行节点」的调用改为 `await sessionRuntime.executeNode({run, node, attempt})`。
2. `pendingInput`（`:388`）从 run 单数组改为 `Map<sessionId, TurnInput[]>`；`enqueueTurnInput`（`:1388`）加 `sessionId` 参数；run 级入口解析「当前 active session」。
3. `reviewWaiter`（`:390`）从单句柄改为 `Map<sessionId, ReviewWaiterHandle>`；`waitForReview` 按 session 取。

`run.isExecuting`（`:4215`/`:3812`）语义收窄为「编排器正在推进」，并发许可移到 session 级锁（G12/G13）。

## 9. 与 Codex 的概念对齐

| Codex 概念 | 本系统对应 | 现状 | 目标 |
|---|---|---|---|
| session / rollout | `agent_sessions` + `agent_messages` | 不存在（history 是局部变量） | R3 |
| turn | session 的一次 `runAgentStep` 调用（可多轮采样） | 存在但不可续 | R3 |
| user input / steer | `agent_inbox`（drain 点在工具 batch 边界，`agentLoop.ts:674`） | run 级单队列 | R3/R5 |
| approval_policy | `runtime_profile`（session 可覆盖） | 进程级单例 | R5 |
| sandbox | 容器 + `server/policy` | 已有 | 不变 |
| exec / shell | `exec_command` 工具（模型用）+ 交互终端（人用） | 前者有、后者无 | R2 |
| context compaction | `compactByTokenBudget`（`agentLoop.ts:331`） | 已有 | 不变（需与 transcript 落库协同） |
| subagent | `subagents/runtime.ts`（一次性 spawn） | 有独立上下文/预算 | 本轮不改为持久会话（记 `known-limits`） |
| resume after interruption | checkpoint：`awaiting_input` + transcript 续跑 | 无 | R5 |

## 10. 迁移与兼容

- `PAPER_FACTORY_STATE_SOURCE`（`store.ts:264-267`）本轮不动；session 状态以表为准，不受该开关影响。
- 旧 run 没有 session 记录：`loadFromDb` 时对 `pipeline_attempts` 里 `status='running'` 的节点惰性补建 session（`created` 态），保证 UI 列表不空。
- `pipeline_steps.conversation_json` 继续写（`AgentChatTab` 兼容），同时写 `agent_messages`；R7 再评估是否停写。
