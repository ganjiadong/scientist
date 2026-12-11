# Round 7 · 可观测性、变更追踪与持久化正确性

> 依赖：R4（`pipeline_attempts`、纯函数 `computeReady`）、R2（`ToolCallRecord`）。
> 覆盖缺陷：D41、D42、D43、D44，并回收 D15 的剩余部分。
> 参考 Codex：`codex-rs/core/src/rollout.rs` + `codex-rs/rollout/`（事件溯源 + resume）、`codex-rs/core/src/session/rollout_reconstruction.rs`、`codex-rs/core/src/turn_diff_tracker.rs`（变更追踪，含 `AppliedPatchDelta`）、`codex-rs/core/src/tools/events.rs`（工具生命周期事件）、`codex-rs/core/src/tools/call_trace.rs`、`codex-rs/otel-trace-websocket`。

---

## 1. 目标

把"两套真相 + 无回放"变成**单一事件流 + 可重建投影**。

三个必须达到的效果：

1. 任何一次 run 都能回答"这一步到底调了什么、改了什么、花了多少"（D41、D44）。
2. 崩溃/重启后状态**可确定性重建**，不再出现"半成品步骤"（D42、D15）。
3. 能回放一次历史 run 的决策路径用于归因（D43）。

## 2. 非目标

- 不引入外部消息队列/时序数据库（SQLite 够用）。
- 不做分布式追踪（OpenTelemetry 接入留接口，不实现）。
- 不改业务语义（这一轮全是"记录 + 重建"，不改流程）。

---

## 3. 设计

### 3.1 现状问题定位

| 现状 | 问题 |
| --- | --- |
| `pipelines.state_json` 250ms 去抖整块覆盖（store.ts:242-257） | 崩溃时可能落后于 `pipeline_steps` 已写入的行 → 状态撕裂 |
| `pipeline_steps` / `pipeline_logs` / `pipeline_events` 分散写入 | 三套写入路径，无事务保证 |
| `step.output.container_exec_results` 里塞执行结果 | 无法按工具/命令查询，无法统计耗时与失败率 |
| 无 replay | 只能靠读日志猜决策原因 |

### 3.2 事件溯源模型

**唯一真相：`pipeline_events`（追加写，不可变）。** 其余全是投影。

```ts
export interface PipelineEventEnvelope<T = unknown> {
  event_id: string
  pipeline_id: string
  seq: number                 // 单调递增，per pipeline
  type: PipelineEventType
  schema_version: 1
  attempt_id: string | null
  node_id: string | null
  scope_key: string | null
  payload: T
  created_at: string
}
```

事件类型（`server/telemetry/events.ts`，与现有事件名兼容）：

| 分组 | 事件 |
| --- | --- |
| 生命周期 | `pipeline_created`、`pipeline_started`、`pipeline_paused`、`pipeline_resumed`、`pipeline_finished`、`pipeline_cancelled`、`pipeline_restarted`、`budget_exhausted` |
| 节点 | `node_ready`、`attempt_started`、`attempt_finished`、`attempt_interrupted`、`gate_evaluated`、`stage_entered`、`stage_completed` |
| Agent | `agent_turn_started`、`llm_request_started`、`llm_response_received`、`agent_turn_compacted`、`agent_finished` |
| 工具 | `tool_call_started`、`tool_call_finished`、`tool_call_denied`、`policy_decision` |
| 证据 | `metric_recorded`、`evidence_recorded`、`coe_computed`、`repro_written` |
| 副作用 | `file_changed`、`workspace_rolled_back`、`scope_eliminated` |
| 人工 | `user_message`、`step_revised`、`step_approved`、`approval_requested`、`approval_decided` |

写入规则：

1. 每个事件**单条 INSERT 即提交**（WAL 模式下单条写入约 0.1ms，可接受），不再做整块 blob 覆盖。
2. `seq` 由 `SELECT max(seq)+1` 在同事务内取（或用独立 `pipeline_seq` 表 `UPDATE ... RETURNING`，避免并发）。**不要用 `Date.now()` 排序**。
3. 敏感字段（API key、完整 env）**不入事件**；只记 `env_keys`。
4. 大载荷（工具输出全文、上下文全文）不入事件，只入 `spill` 文件并记路径 + sha。

### 3.3 投影与状态重建

`server/telemetry/projections.ts`：

```ts
export function projectRunState(events: PipelineEventEnvelope[]): PipelineStateSnapshot
export function projectSteps(events: PipelineEventEnvelope[]): PipelineStepArtifact[]
export function projectToolCalls(events: PipelineEventEnvelope[]): ToolCallRecord[]
export function projectLoops(events: PipelineEventEnvelope[]): LoopCounters
```

- 内存中的 `PipelineRecord` 由"事件流 + 投影"得到；写入路径改为"先 append 事件 → 再更新内存投影（增量）"。
- **每次 append 后不再序列化整个 record**。`pipelines` 表只保留查询用的冗余列（`status`、`current_stage`、`updated_at`），由投影更新时同步（可以每 2 秒批量刷新，因为它只用于列表页展示）。
- 关键性质（**必须有测试**）：`projectRunState(allEvents) === 增量维护的 state`。这是事件溯源唯一真正重要的不变量。
  - 做法：随机跑 200 个操作序列（可脚本化），对比两条路径。
  - R4 的 `computeReady` 也要参与这个等价性测试。

兼容：

- 旧 run 没有事件流（只有 `state_json`）→ 走 `legacy` 投影：读 `state_json` 一次性生成 `pipeline_created` + 每步一个 `attempt_finished` 的合成事件，标记 `synthetic: true`。这样旧 run 也能在新 UI 里回放。
- 合成事件**不写库**，只在读取时构造，避免污染真相。

### 3.4 工具调用记录（D41）

```sql
CREATE TABLE IF NOT EXISTS tool_calls (
  tool_call_id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL,
  attempt_id TEXT,
  step_id TEXT,
  node_id TEXT,
  scope_key TEXT,
  seq_in_step INTEGER NOT NULL,
  name TEXT NOT NULL,
  args_json TEXT NOT NULL,
  ok INTEGER NOT NULL,
  exit_code INTEGER,
  duration_ms INTEGER,
  output_bytes INTEGER,
  truncated INTEGER DEFAULT 0,
  spill_path TEXT,
  policy_decision TEXT,
  error_hint TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_pipe ON tool_calls(pipeline_id, seq_in_step);
CREATE INDEX IF NOT EXISTS idx_tool_calls_attempt ON tool_calls(attempt_id);
```

- R2 的 `ToolCallRecord` 直接落这张表（事件流里也有一条，但表用于**查询**：失败率、平均耗时、最常跑的命令）。
- 新增只读接口 `/api/v1/pipelines/:id/tool-calls?node=&name=&ok=` 支持过滤。
- 「工具调用」页签：按 attempt 分组，展示 args/结果/耗时/策略决策，可点开 spill 全文。

### 3.5 变更追踪（D44）

`server/telemetry/changeLedger.ts`，对标 `turn_diff_tracker.rs`：

```ts
export interface FileChange {
  path: string
  change: 'add' | 'update' | 'delete'
  before_sha: string | null      // null = 新增
  after_sha: string | null       // null = 删除
  lines_added: number
  lines_removed: number
  revision: number               // 本 run 内该文件的修改序号
  by_attempt_id: string
  by_role_id: string
  created_at: string
}

export interface AttemptDiff {
  attempt_id: string
  files: FileChange[]
  base_git_sha: string
  head_git_sha: string
}
```

- 来源：R2 的 `apply_patch` 已返回 `before_sha` / `after_sha`（R2 §3.3）；`write_file` 同理；`share_pull` 与手工改动通过 attempt 前后的 `git diff --numstat` 兜底补齐。
- 记录时机：`tool_call_finished` 事件里带 `file_changes` 数组；同时在 attempt 结束时做一次 `git diff base..head --numstat` 交叉校验，**不一致就以 git 为准并记 `drift` 告警**（说明有绕过工具的文件改动，例如脚本自己写的产物——产物应排除）。排除规则：`artifacts/**`、`logs/**`、`.pf/**`、`*.log`、`__pycache__/**`、`.cache/**`。这些路径的变更不进入 `ChangeLedger`（它们是实验产物，不是代码变更），但记 `artifacts_written` 计数。
- UI：「变更」页签展示累计 diff（按 attempt 折叠），支持"只看代码"与"看全部"。

### 3.6 断点续跑与恢复（D42、D15）

启动流程（`ScientistStore` 构造 + `loadSerialized`）：

```
1. 打开 DB（WAL），跑迁移（幂等）。
2. reconcileInterruptedAttempts():
     UPDATE pipeline_attempts SET status='interrupted', finished_at=now
       WHERE status='running';
     并为每条写一条 attempt_interrupted 事件（synthetic=false，这是真实发生的事实）。
3. reconcileContainers():  已有逻辑保留（容器状态与 session 对账）。
4. reconcileOrphanTasks(): 把 exec_tasks 里 status='running' 但容器已停/进程不存在
     的任务标为 'orphaned'，并 kill 残留进程组（复用 dockerRuntime 的 kill 逻辑）。
5. for each pipeline:
     若 status='running' → 置 'paused'，reason='服务重启中断'，写 pipeline_paused 事件。
6. 清理过期审批（expires_at < now → denied）。
```

续跑规则：
- `resume` → 解释器 `computeReady` 得到下一节点（`interrupted` 的 attempt 不重复执行，除非用户点 `retry`）。
- `retry` → 新建 attempt（R4 §3.6）。
- 明确禁止"自动续跑"：重启后一切暂停，等用户决定。这是可解释性优先于便利性的选择。

### 3.7 回放（D43）

- `GET /api/v1/pipelines/:id/timeline?from_seq=&limit=100` 返回事件分页（已有 `pipeline_events` 表，补分页与 `seq`）。
- `GET /api/v1/pipelines/:id/replay?upto_seq=N` 返回 `{state, steps, tool_calls, loops, readiness}`——**由事件流重建**，不是读 `state_json`。
- `GET /api/v1/pipelines/:id/replay/diff?seq_a=&seq_b=` 返回两个时刻的状态差异（字段级），用于"这一步到底改了什么状态"。
- UI「回放」页签：拖动时间轴，左侧状态快照，右侧事件列表；每个事件可展开载荷。
- 一致性校验脚本（`scripts/verify-replay.ts`）：对最近 20 个 run 断言 `replay(all) === 当前投影`，不一致则打印首个分歧事件。

### 3.8 结构化日志与指标

- 日志：保留现有 `pipeline_logs`（人读）+ 新增结构化字段（`event_id` 关联）。日志级别补 `tool`、`policy`。
- 指标端点 `GET /metrics`（Prometheus 文本格式，不引依赖，手写序列化）：

```
pf_pipeline_steps_total{pipeline="pipe_x",role="subset_coder",verdict="Good"} 3
pf_tool_calls_total{name="exec_command",ok="false"} 12
pf_tool_call_duration_ms_sum{name="exec_command"} 812341
pf_llm_tokens_total{model="gpt-4o-mini",kind="input"} 182734
pf_llm_cost_usd_total{pipeline="pipe_x"} 1.834
pf_context_compactions_total{pipeline="pipe_x"} 7
pf_approvals_pending 1
```

- 关键告警阈值（写进 README 的运维小节）：`tool_calls_total{ok="false"}` 突增、`approvals_pending > 0` 超过 10 分钟、`llm_cost_usd_total` 增速异常。

### 3.9 前端拆分（范围受控）

现状 `PipelinePage.tsx` 105KB、`ConfigCenterPage.tsx` 81KB、`ProjectsPage.tsx` 69KB，单文件难以维护，且与本轮的"多视角"需求冲突。本轮**只拆 PipelinePage 的只读展示部分**：

```
frontend/src/pages/pipeline/
  PipelinePage.tsx           # 容器与路由（保留原文件名以便既有 import 不改）
  StageTimeline.tsx
  NodeScopeBoard.tsx         # 节点 × 作用域看板（R4 的 IdeaScopeState）
  AttemptDetail.tsx
  ToolCallList.tsx
  ChangeLedgerView.tsx
  EvidencePanel.tsx          # R3
  ContextCostCard.tsx        # R5
  ReplayView.tsx
  ApprovalBanner.tsx         # R6
```

- 约束：拆分过程**不改行为**，只搬代码 + 提取 props；每个组件 < 400 行。
- 验收：拆分前后同一 run 的页面渲染结果一致（人工对比截图 + 控制台无报错）。

### 3.10 数据保留与归档

- `pipeline_logs` 与 `pipeline_events` 会快速增长。策略：
  - 事件：永久保留（它们是真相），但每 30 天把 `payload` 中超过 4KB 的字段替换为 `{omitted: true, bytes: n}`（保留骨架）。
  - 日志：保留最近 30 天 / 每 run 最近 5 万行，超出归档到 `<storage>/.meta/archive/<pipeline_id>.jsonl.gz`。
  - `tool_calls.args_json` 超过 8KB 时同样归档 + 存 spill 路径。
- 提供 `scripts/compact-db.ts` 与 `deploy.sh compact` 子命令。

---

## 4. 任务清单

- [ ] 4.1 `server/telemetry/events.ts`（类型 + append API + seq 管理）。
- [ ] 4.2 `server/telemetry/projections.ts`（4 个投影函数 + 等价性测试）。
- [ ] 4.3 写入路径改造：`pushEvent` 改为唯一入口；移除 `state_json` 整块覆盖（保留冗余列刷新）。
- [ ] 4.4 `tool_calls` 表 + 写入 + 查询接口。
- [ ] 4.5 `changeLedger` + `git diff --numstat` 交叉校验 + 排除规则。
- [ ] 4.6 启动 reconcile 六步（§3.6）+ 测试。
- [ ] 4.7 回放接口三件 + `scripts/verify-replay.ts`。
- [ ] 4.8 `/metrics` 端点 + 序列化。
- [ ] 4.9 旧 run 的合成事件（synthetic）路径。
- [ ] 4.10 前端 PipelinePage 拆分（§3.9）。
- [ ] 4.11 数据保留脚本 + `deploy.sh compact`。
- [ ] 4.12 文档：运维小节（告警阈值、归档、恢复流程）。

---

## 5. 验收清单

### 5.1 自动化测试

| 测试 | 断言 |
| --- | --- |
| `projections.test.ts` | 200 组随机操作：`projectAll(events)` === 增量 state（深比较）；`computeReady` 一致 |
| `eventSeq.test.ts` | 并发 append 100 条，seq 连续无重复无空洞 |
| `toolCalls.test.ts` | 一次工具循环后 `tool_calls` 行数 === `step.tool_calls.length`；失败行 `ok=0` 且 `exit_code` 正确 |
| `changeLedger.test.ts` | 3 次 patch 同一文件 → `revision` 1/2/3；`git diff` 交叉校验一致；产物路径不入账 |
| `resumeReconcile.test.ts` | 建一条 `running` attempt + 一条 `running` exec_task 后重启 → 分别变 `interrupted` / `orphaned` |
| `replay.test.ts` | `replay(upto=last)` 与当前投影逐字段相等；`replay/diff` 能定位到具体变更字段 |
| `metrics.test.ts` | `/metrics` 输出可被 Prometheus 文本解析（正则校验每个 metric 行） |

### 5.2 端到端（人工）

1. **崩溃恢复**：run 执行到 `ablation_coder` 时 `kill -9` → 重启 → run `paused`、attempt `interrupted`、无重复 step、`resume` 后从同一节点继续。
2. **回放归因**：挑一个"判决异常"的历史 run，用回放定位到具体事件（例如 `gate_evaluated` 显示 verdict 与预期不符）。
3. **变更可见**：跑一次 Stage 2，`ChangeLedgerView` 的文件清单与 `git diff --stat` 一致（排除产物）。
4. **指标可用**：`curl /metrics | grep pf_tool_calls_total` 有数据；跑失败命令后 `ok="false"` 计数增加。
5. **不回归**：现有事件名（`agent_completed`、`stage_entered` 等）仍被前端正确消费（改名前做映射）。

---

## 6. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 事件表膨胀影响查询 | `seq` 索引 + 分页 + 30 天 payload 压缩；`events` 表按 `pipeline_id` 分区查询 |
| 投影实现有 bug 导致状态漂移 | 等价性测试 + 启动时对 `status='paused'` 的 run 做一次全量重投影比对，不一致则告警并保留旧快照 |
| 一次性移除 `state_json` 风险大 | 双写一个月：事件流为真相，`state_json` 继续写但不再读，便于回滚 |
| 前端拆分引入回归 | 只搬不改 + 逐组件对比渲染；保留旧文件直到全部分拆完 |

回滚点：`agent-opt/r7: observability`。回滚后 `state_json` 必须仍是完整的（所以双写期不能省）。

---

## 7. 交付后给 R8 的接口保证

- `pipeline_events` 是 R8 并行分支事件的总线（`scope_key` 已能区分分支）。
- `tool_calls` + `changeLedger` 是 R8 汇总"哪个分支改了什么、效果如何"的数据源。
- `replay` 让 R8 的并行执行仍可事后串行复盘（这对调试并发问题是刚需）。
- `/metrics` 是 R8 并发上限调优的观测基础。
