# R3 · AgentSession 数据模型与 loop 会话化

## 目标

让「一次 Agent 调用」变成「一段会话的一个 turn」：transcript 落库、可续跑、多会话互不串味。本 round 只做**地基**（表 + 运行时 + 内核改造）与**内部接线**，对外端点留到 R4。

## 现状锚点

- `runAgentStep(input)`：`server/agent/agentLoop.ts:513`；`history` 局部变量 `:536`；返回即销毁。
- `AgentStepInput`：`server/agent/types.ts:471-524`；`pendingInput?` `:497`；`reviewGate?` `:501`；`onTurnUsage?` `:523`。
- run 级 steer 队列 `run.pendingInput`：`pipelineEngine.ts:388`；入队 `enqueueTurnInput:1388`；注入点 `:2660`；drain `agentLoop.ts:167/674`。
- 上下文压缩已有 `compactByTokenBudget`：`agentLoop.ts:331`。
- 只有 UI 气泡存储：`pipeline_steps.conversation_json`（`db.ts:320`）。

## 设计

### 1. 内核改造（保持纯函数性）

`AgentStepInput` 增加：

```ts
historySeed?: ChatMessageInput[]        // 上一 turn 的 transcript（不含 system/user 首条）
sessionId?: string                      // 仅用于事件归因与日志
```

`AgentStepResult` 增加：

```ts
transcript: ChatMessageInput[]          // 本 turn 结束时的完整 history（含 system/user/assistant/tool）
usageDelta: { input_tokens: number; output_tokens: number; tool_calls: number; wall_ms: number }
nextState: 'idle' | 'awaiting_input' | 'failed'
```

`history` 构造改为 `[systemMessage, ...(historySeed ?? []), userMessage]`；system 每 turn 重建（prompt / 工具表可能变），`historySeed` 不得包含 system。`compactByTokenBudget` 在 seed 超预算时先压缩再拼接。

`drainPendingInput`（`:167`）保留纯函数签名；新增 `drainInputsFromQueue(queue: TurnInput[], ...)` 供 session 运行时使用，避免破坏 `steer.test.ts`。

### 2. 会话运行时（新增 `server/agent/session/`）

- `types.ts`：`AgentSessionRecord`、`SessionStatus`、`SessionMode`、`SessionTurnInput`。
- `lock.ts`：`withSessionLock(sessionId, fn)` —— 每 session 一个 Promise 链；同 session 并发 start 只跑一个，其余等待。
- `registry.ts`：`AgentSessionRegistry`
  - `create({run?, role, stage, node?, scope?, mode})` → 建记录（`status='created'`），绑定 `workspace_path`/`container_id`（取自 run 的 `linked_session_id`）。
  - `load(id)` / `list({pipelineId?, projectId?, status?})`。
  - `appendMessage(id, msg)` → 分配 `seq`、写 `agent_messages`、递增内存缓存。
  - `openInputs(id)` / `markConsumed(id, ids)`。
  - `updateUsage(id, delta)` / `setStatus(id, status)`。
  - 内存只缓存近 N=200 条消息；更早的走 DB 分页。
- `runtime.ts`：`AgentSessionRuntime`
  - `executeTurn(session, {instruction?, extraInputs?})`：锁 → 取 `historySeed`（DB 分页 + 内存）→ 组装 `AgentStepInput`（复用现有 `assembleContext`、policy、exec、subagents 能力）→ `runAgentStep` → 写 transcript（assistant/tool 增量）→ 更新 usage/status → 发事件。
  - `executeNode(...)`：给 `pipelineEngine` 用的入口，负责「找到或创建该节点的 session，然后 executeTurn」。

### 3. `pipelineEngine` 接缝（三处，见 `01-target-architecture.md` §8）

| 位置 | 改动 |
|---|---|
| `pipelineEngine.ts:4214`（`runStepV2`）、`:3811`（`runOneStep`） | 节点执行改为 `await this.sessions.executeNode({run, node, attempt})` |
| `:388` `pendingInput: TurnInput[]` | 改为 `pendingInputBySession: Map<string, TurnInput[]>`；保留 getter `pendingInput` 返回「当前 active session 的队列」以兼容旧代码与序列化排除逻辑（`:403-413`） |
| `:1388` `enqueueTurnInput(run, kind, text)` | 加 `sessionId`；未指定时解析当前 active session（无则落到 run 级兜底队列并打 warn） |
| `:2660`（`pendingInput: run.pendingInput`） | 改为 `pendingInput: this.sessions.openInputs(sessionId)`（DB 未消费项 + 内存） |
| `:390` `reviewWaiter` | R5 处理，本轮先保持单句柄 |

`run.isExecuting`（`:4215`/`:3812`）本轮**不改语义**（仍是编排锁），但新增 session 锁并存 —— R4 再把并发许可下放。

### 4. 落库时机

- turn 开始：`status='running'`、`turn_count+1`、写 `turn_started` 事件。
- turn 中：assistant/tool 消息**批量**写（每批工具结束后写一次，避免每 token 落库）。
- turn 结束：`status = nextState`、`usage_json` 更新、写 `turn_finished` 事件。
- 崩溃恢复：`status='running'` 的 session 在进程启动时降级为 `paused`（对齐 `store.ts:874` 的既有策略），transcript 完整可续。

## 测试

| 测试文件 | 断言 |
|---|---|
| `server/agent/session/__tests__/transcript.test.ts` | `historySeed` 续跑：第 2 turn 的 LLM 请求里能看到第 1 turn 的 assistant 与 tool 消息；system 只有一条 |
| `server/agent/session/__tests__/isolation.test.ts` | 两个 session 各自的 inbox 与 transcript 不串；`executeTurn` 并发时互不影响 |
| `server/agent/session/__tests__/lock.test.ts` | 同 session 连续两次 `executeTurn` 串行（用可控 promise 断言顺序） |
| `server/agent/session/__tests__/compaction.test.ts` | seed 超预算时先压缩；压缩后仍能续跑 |
| `server/agent/session/__tests__/dbMigrate.test.ts` | 迁移在空库 / 已有库上各跑两次结果一致（幂等）；旧库无 `agent_sessions` 时可创建 |
| `server/agent/__tests__/steer.test.ts`（既有） | 必须保持 344 全绿：run 级入口语义不变 |

## 验收

- `GET` 层面未变（端点留到 R4），但可在测试里直接构造 registry 验证：同一节点跑两次 `executeTurn`，`agent_messages` 有两条 user、两条 assistant、以及中间的工具消息。
- `npm.cmd run test` 通过数 ≥ 344 + 6。
- `pipeline_steps.conversation_json` 仍照旧写（`AgentChatTab` 不受影响）。

## 风险与回滚

| 风险 | 缓解 |
|---|---|
| 触及核心执行链路，可能让既有 344 个测试失败 | 先跑通「不改语义」的接线（getter 兼容），每个子步骤跑一次全量测试 |
| transcript 写库拖慢 turn | 批量写（工具批结束后），单条消息上限 256 KB，超出 spill 到 `artifacts`（复用现有 spill 机制） |
| 内存缓存与 DB 不一致 | 只缓存只读视图；写入一律走 DB，缓存失效即重读 |
| `historySeed` 与 system prompt 版本不一致 | system 每 turn 重建；`agent_messages` 里 system 消息不参与 seed |

回滚：R3 全部是新增表与新增目录 + `pipelineEngine` 三处接缝；`PAPER_FACTORY_AGENT_SESSIONS=0` 开关可退回「节点直接调 `runAgentStep`」的旧路径，双路径并存一个版本周期。

## 工作量

5 人日（含测试与迁移）。
