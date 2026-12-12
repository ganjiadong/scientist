# R5 · 审阅模式按 Agent 生效

## 目标

审阅模式（人工放行）从「整条 run 一个闸门」变成「每个 Agent 会话一个闸门」：任意两个 agent 可以同时挂在审阅上互不覆盖；每个 agent 可以单独设档位；审批单能定位到具体会话；中断后能从 checkpoint 续跑。

## 现状锚点

| 事实 | 锚点 |
|---|---|
| 档位是进程单例（构造函数读 env 一次） | `pipelineEngine.ts:605`、`agent/runtime/policy.ts:149-156` |
| 每步按角色收紧（硬编码 6 个只读角色，只能更严） | `policy.ts:123-133`、`pipelineEngine.ts:2536/3255/3355` |
| run 级审阅闸门 `execution_mode='auto'\|'manual'` | `server.ts:615`、`pipelineEngine.ts:4938` |
| 闸门是 run 级单句柄 `reviewWaiter` | `pipelineEngine.ts:390`；工厂 `:1440` |
| `reviewGate` 在 loop 内 `continue` 挂起，跨请求无法恢复 | `agentLoop.ts:744-767` |
| 审批表无 session 归属 | `db.ts:448` |
| 前端只能只读展示档位 | `PipelinePage.tsx:293-297` |

## 设计

### 1. 闸门下沉

- `reviewWaiters: Map<sessionId, ReviewWaiterHandle>`（替代 `:390` 单句柄）；`waitForReview(runId, sessionId, payload)`。
- `PATCH /agent-sessions/:id/mode` 写 `agent_sessions.execution_mode`；`null` 表示继承 run 的 `execution_mode`（兼容 `PATCH /pipelines/:runId/mode`）。
- manual 模式下，会话 turn 结束时**不挂起进程**，而是落 checkpoint 并置 `status='awaiting_input'`（见 §2）。这与现状「函数内 continue 等待」不同，是本轮的核心改动。

### 2. 跨请求 checkpoint（替代 loop 内挂起）

- `runAgentStep` 在需要人工放行时返回 `finish_reason='awaiting_review'`、`nextState='awaiting_input'`，并把 `transcript` 交回运行时（R3 已加出参）。
- 放行：`POST /agent-sessions/:id/resume` 或 `POST /:id/input`（`{kind:'user_message'}` 视作「继续」+ 附言）→ 运行时用 `historySeed = transcript` 再开一个 turn。
- 兼容：`pipelineEngine` 侧看到的仍是「run 状态 `awaiting_review`」，`advance` 动作（`:4806`）语义改为「放行当前 active session」。
- `agentLoop.ts:744-767` 的 `reviewGate` 分支保留，但只在**同一 turn 内**生效（例如一次工具批内的多点审批）；跨 turn 一律走 checkpoint。

### 3. 审批归属

- `approvals` 表加 `agent_session_id TEXT`（可空，旧数据为 `NULL`）；`pragma_table_info` 判存在性后 `ALTER TABLE`（幂等）。
- 决策端点：`GET|POST /api/v1/agent-sessions/:id/approvals[...]`，内部复用 `store` 现有审批方法（`server.ts:632/640` 的实现），只是加过滤条件。
- 审批事件写入 session 事件流（`approval_requested|approval_decided`），控制台可见。

### 4. 档位覆盖

- `agent_sessions.runtime_profile`（null=继承）。解析顺序：`session.runtime_profile` → `ROLE_RUNTIME_OVERRIDES[role]`（只能更严，保留现状）→ `run.runtime`。
- 实现：`agent/runtime/policy.ts` 新增 `resolveSessionRuntimeProfile(base, roleId, override?)`，替换 `runtimeProfileForRole` 的三处调用点。
- 约束（重要）：**只允许收紧，不允许放宽**。若 `override` 比 `base` 更宽松（例如 base=`strict`、override=`yolo`），返回 `base` 并在响应里给 `warning: 'profile_cannot_be_loosened'`。理由：档位放宽会绕过既有安全边界，必须显式改 env 而不是按 agent 改。

## 测试

| 测试文件 | 断言 |
|---|---|
| `server/agent/session/__tests__/reviewGateResume.test.ts` | manual 模式下 turn 返回 `awaiting_input` 且 transcript 完整；`resume` 后下一 turn 的 prompt 里保留之前的 tool 结果 |
| `server/agent/session/__tests__/manualGatePerSession.test.ts` | 两个 session 同时 `awaiting_input`；放行 A 不影响 B；`reviewWaiters` 无覆盖 |
| `server/agent/session/__tests__/profileOverride.test.ts` | session 覆盖只影响该 session；放宽请求被拒并返回 warning；未设时继承 run |
| `server/__tests__/approvalsBySession.test.ts` | 审批按 `agent_session_id` 过滤；旧数据（`NULL`）仍能在 run 级端点查到 |
| `server/pipeline/__tests__/advanceRouting.test.ts` | `POST /pipelines/:id/advance` 放行的是当前 active session，不是整条 run |

## 验收

见 `README.md` §10 第 10 条。

## 风险与回滚

| 风险 | 缓解 |
|---|---|
| 改「函数内挂起」为「checkpoint 返回」会改变 `awaiting_review` 的时序，可能影响现有 UI 的轮询判定（`PipelinePage.tsx:2060-2066` 的 `POLL_MS=1200`） | run 状态仍置 `awaiting_review`，UI 无需改；只是底层不再占用一个挂起的 Promise |
| 幂等迁移失败导致审批表结构半改 | 迁移前 `pragma_table_info` 判列；测试覆盖「重复执行」 |
| 档位覆盖被误用为放宽 | 硬编码只收紧 + warning + 测试 |

回滚：`PAPER_FACTORY_PER_SESSION_GATE=0` 时回退到 run 级单句柄（保留旧代码路径一个版本周期）。

## 工作量

3 人日（含测试）。
