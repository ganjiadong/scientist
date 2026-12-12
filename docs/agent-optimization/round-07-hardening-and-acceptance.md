# R7 · 硬化、可观测与验收

## 目标

把 R2–R6 的能力变成「可以长期放着跑」的状态：并发可控、重启可恢复、资源不泄漏、行为可观测、验收可复现。

## 1. 并发与配额

| 项 | 设计 |
|---|---|
| 会话并发上限 | `PAPER_FACTORY_MAX_CONCURRENT_SESSIONS`（默认 3），计数信号量放在 `AgentSessionRuntime.executeTurn` 入口；超限 `429 {retry_after_ms}` |
| 与现有门的关系 | 现有 `server/agent/concurrency.ts` 的 `withGlobalGate('cpu'|'gpu')` 保留在工具/模型调用层；session 信号量在更外层，先拿 session 再拿 cpu/gpu 门（避免死锁：固定顺序 + 超时释放） |
| 终端并发上限 | 每容器 5、全局 20（`server/terminal/session.ts`）；超限 WS 返回 `{"type":"error","message":"too_many_terminals"}` 后正常关闭 |
| 单 turn 时长上限 | 复用 `PAPER_FACTORY_MAX_WALL_CLOCK_SEC`（`.env.example` 已有）；超时 → `status='idle'` + 事件 `turn_timeout` |
| 每 session token 预算 | 复用 `budget_json`；耗尽 → `status='idle'` + 事件 `budget_exhausted`，需人工 `resume` 追加预算 |

## 2. 重启恢复

- 进程启动时（对齐 `store.ts:874` `runStartupReconcile` 语义）：`agent_sessions.status='running'` → `'paused'`，写事件 `session_recovered`；**不自动续跑**（避免重启风暴）。
- `terminal_sessions.closed_at IS NULL` 的历史记录 → 置 `close_reason='server_restart'`。
- 恢复后用户 `resume` 时用 transcript 续跑（R3 已保证 transcript 完整）；若 transcript 被裁剪（Q4 上限），续跑前注入一条 `system_note`：「以下为压缩后的历史摘要」。

## 3. 资源上限

| 项 | 值 | 落点 |
|---|---|---|
| 单 session 消息数 | 2000 条或 8 MB（先到为准） | `registry.appendMessage` 内裁剪，保留 user/assistant 摘要 + 最近 tool 消息 |
| 单条消息 | 256 KB，超出 spill 到 `artifacts` | 复用现有 spill 机制（`telemetry/events.ts:204` 同款思路） |
| `terminal_sessions` 行数 | 保留 30 天 | 启动时清理，或 `deploy.sh compact` 里加一步 |
| WS 帧大小 | 单帧 ≤ 1 MB；终端输出合并 16ms 批量发送 | `handleTerminalSocket` |

## 4. 可观测

- `/metrics`（`server.ts:950`）新增：
  - `agent_sessions_total{status}`、`agent_sessions_active`
  - `agent_turn_duration_seconds`（histogram，按 role 维度）
  - `agent_inbox_pending{session}`
  - `terminal_sessions_active`、`terminal_bytes_total{direction}`
- 事件补列：`pipeline_events.agent_session_id`（可空）；`pushEvent` 带上当前 session（`pipelineEngine.ts:1217`）。
- 日志：`pushLog` 增加 `session_id` 维度（`pipelineEngine.ts:1461` 已带 `role_id`，扩展即可）。
- 文档：把 `PAPER_FACTORY_STATE_SOURCE`（`store.ts:264-267`）与新增开关写进 `.env.example`（当前 `.env.example` 缺这一项，G26）。

## 5. 验收脚本

新增 `scripts/acceptance-agent-sessions.mjs`（node 脚本，不引入测试框架）：

```bash
node scripts/acceptance-agent-sessions.mjs --base http://127.0.0.1:3000 --project <id> --run <id>
```

步骤与断言：

1. 起两个 attached 会话（不同节点）+ 一个 standalone；断言 `GET /agent-sessions` 返回 3 条且 `status` 正确。
2. 三个会话各发 3 轮 `input`；断言每个会话的 `messages` 恰好包含自己的 3 条 user 消息（**无串味**，按 content 唯一标记比对）。
3. 断言 `usage.input_tokens` 单调递增，且 `turn_count` = 3。
4. 对会话 A `stop`，断言 `status=stopped` 且 B/C 不受影响；`start` 后续跑成功。
5. 开 2 个终端 WS，各发 `echo t1` / `echo t2`，断言各自只收到自己的输出；关闭 1 个后另一个仍可用。
6. 断言 `/metrics` 中 `agent_sessions_active` 回落到 0（全部 stop 后）。
7. 断言 `PAPER_FACTORY_TERMINAL_ENABLED=0` 时终端 WS 返回 404（重启服务后跑一遍）。

脚本退出码：全部通过 `0`，任一失败 `1` 并打印失败项。

## 测试

| 文件 | 断言 |
|---|---|
| `server/agent/session/__tests__/recovery.test.ts` | 模拟重启（新建 registry）后 `running → paused`；`resume` 后 transcript 完整 |
| `server/agent/session/__tests__/quota.test.ts` | 超并发返回 429；token 预算耗尽进入 idle 且不再取样 |
| `server/agent/session/__tests__/retention.test.ts` | 超 2000 条裁剪后仍有 user 摘要与最近 tool 消息 |
| `server/terminal/__tests__/limits.test.ts` | 每容器 5 个上限、帧合并、超 1 MB 拒绝 |

## 验收

`README.md` §10 全部条目 + 验收脚本 7 步全绿。

## 风险与回滚

| 风险 | 缓解 |
|---|---|
| 并发信号量与 cpu/gpu 门嵌套导致死锁 | 固定获取顺序（session → cpu/gpu），每层带超时；测试覆盖「超时释放」 |
| transcript 裁剪破坏续跑语义 | 裁剪只删 tool 消息正文（保留摘要行），user/assistant 永不删 |
| metrics 基数爆炸（按 session 打标签） | 只对聚合指标打标签；per-session 指标用 `/agent-sessions` 列表读，不进 Prometheus 维度 |

回滚：全部为增量（新开关、新指标、新脚本）；`PAPER_FACTORY_MAX_CONCURRENT_SESSIONS` 设很大即近似关闭限流。

## 工作量

3 人日。
