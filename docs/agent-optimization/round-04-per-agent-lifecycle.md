# R4 · 单个 Agent 的生命周期与单独调用

## 目标

每个 Agent 会话可以**单独**启动 / 暂停 / 恢复 / 停止 / 重启；可以在任务推进过程中对它多轮对话；也可以脱离 pipeline 单独跑（调试）。这是「每个 Agent 像一个独立 Codex」的主体。

## 现状锚点

- 控制面只有 run 级：`server.ts:743`（`start|pause|resume|step|advance|cancel|retry`）、`server.ts:548`（整条 `restart`）。
- 并发许可是 run 级单飞锁：`pipelineEngine.ts:4215`、`:3812`（`run.isExecuting`）。
- 唯一 steer 入口：`server.ts:725` → `pipelineEngine.ts:4958` → `:1388`。
- 无 session 级端点（仓库内无 `agent-session` 任何注册）。

## 设计

### 1. 端点（完整契约见 `01-target-architecture.md` §4）

全部挂在 `/api/v1/agent-sessions`：`GET /`（列表）、`GET /:id`、`GET /:id/messages`、`POST /`（新建，支持 `mode:'standalone'`）、`POST /:id/{start,pause,resume,stop,restart,input}`、WS `/:id/events/ws`。

语义要点：

- `start`：`{resume:true}` 时用现有 transcript 续跑；否则若 `status='created'` 则按首轮启动。
- `pause`：设置 `pause_requested=true`，**当前 turn 跑完**才真正进入 `paused`（不硬杀，避免半截工具调用）。
- `stop`：立即 abort 当前 turn（复用 `run.abort` 同款 `AbortController`），`status='stopped'`；`{kill_container_procs:true}` 时顺带杀该会话在容器内启动的进程组（复用 `dockerRuntime.ts:495-516` 的 pgid 逻辑，需扩展为按 session 记录 pgid 列表）。
- `restart`：关旧会话（`closed_at`）→ 新建会话，`parent_session_id` 指向旧 id；`{keep_transcript:true}` 复制旧 transcript（预算重置）；`{clean_workspace:true}` 走现有分支隔离重置（`server/agent/branches/isolation.ts`）。
- `input`：写 `agent_inbox`；若 `status ∈ {idle, created}` 立即触发一个 turn；若 `running` 则在下一个 drain 点生效（语义与现有 steer 一致）；若 `awaiting_input` 则等同放行。

### 2. 并发模型（把 run 级锁拆成两层）

| 锁 | 范围 | 语义 |
|---|---|---|
| `run.orchestratorLock` | run | 「编排器正在推进」（替代现在 `run.isExecuting` 的推进含义） |
| `session.lock` | session | 「该会话有 in-flight turn」，每 session 串行 |

规则：
- `scheduleLoop` 只在拿到 orchestratorLock 时推进节点，且**只推进 attached 会话**。
- standalone 会话完全绕过 orchestratorLock（不触碰 `run.status`）——这是「单独调试」的关键。
- 全局并发上限 `PAPER_FACTORY_MAX_CONCURRENT_SESSIONS`（默认 3）：用现有 `server/agent/concurrency.ts` 的 `withGlobalGate('cpu'|'gpu')` 之外再加一层计数信号量；超限时 `input` 返回 `429` 并在响应里给 `retry_after_ms`。

### 3. standalone（脱离 pipeline 的调试会话）

- `POST /agent-sessions` body `{project_id, role_id, stage, mode:'standalone', scope_key?}`。
- 绑定容器与工作区：取 project 的 `container_id` 与 `tasks/<projectId>`；未启动容器时返回 `409`（与 `store.ts:3921-3937` 同守卫）。
- 不推进 `run.status` / `current_stage` / `stage_status`；但**写工作区是真实的**（会改文件）——必须在 UI 上明示「调试会话会改动工作区」，且 `clean_workspace` 默认 `true` 的 `restart` 可用于复位。
- 事件写入独立的 session 事件流（`pipeline_events` 可选加 `agent_session_id` 列，R7 做，本轮先只写 session 事件表）。

### 4. 与 pipeline 的协作（attached）

- 编排器到某节点时：`registry.findOrCreate({run, node})` → 若 `status='paused'|'awaiting_input'|'stopped'` 则**不推进该节点**，`scheduleLoop` 保持等待（并把 run 状态标为 `paused` 或 `awaiting_review` 以复用现有 UI）。
- 用户在控制台对某个 attached 会话 `restart`：视为「这个节点重做」，编排器下一轮会拿到新会话；需要同步重置该节点 attempt（`hooks.onAttemptStarted`）。

## 测试

| 测试文件 | 断言 |
|---|---|
| `server/agent/session/__tests__/lifecycle.test.ts` | 状态迁移矩阵全覆盖（合法边通过、非法边 409）；`stop`/`pause` 幂等 |
| `server/agent/session/__tests__/standalone.test.ts` | standalone 跑完后 `run.status`/`current_stage` 未变；`pipeline_events` 无新增「推进类」事件 |
| `server/agent/session/__tests__/restart.test.ts` | `keep_transcript` 两分支：true 复制消息且 `usage` 归零；false 新会话 `turn_count=0` |
| `server/agent/session/__tests__/concurrency.test.ts` | 同 session 并发 `start` 只跑一个 turn；第 4 个 session 超限返回 429 |
| `server/agent/session/__tests__/inputRouting.test.ts` | idle 时 `input` 立即开 turn；running 时延后到 drain；run 级兼容入口路由到 active session |
| `server/__tests__/agentSessionRoutes.test.ts` | 端点参数校验（400/404/409/422/429）与响应字段 |

## 验收

见 `README.md` §10 第 5–9 条。

## 风险与回滚

| 风险 | 缓解 |
|---|---|
| 拆分锁可能让原本串行的流程并发起来，出现竞态 | 先保持 orchestratorLock 独占（R3 行为），仅 standalone 走旁路；attached 内部仍单节点串行 |
| `restart` 与 attempt 记录对不上 | restart 只在「节点当前非运行态」允许；运行中先 `stop` 再 `restart`，否则 409 |
| 用户在 standalone 里改坏工作区 | `restart{clean_workspace:true}` + 现有 `files/rollback` + UI 明示 |

回滚：所有端点集中在新增 router 文件 `server/routes/agentSessions.ts`（`server.ts` 只加一行挂载），删除挂载即回到 run 级控制面；session 表保留无害。

## 工作量

4 人日（端点 + 锁 + standalone + 测试）。
