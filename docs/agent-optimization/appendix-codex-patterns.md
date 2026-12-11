# 附录 · Codex 机制参考手册

本附录是八轮方案的"参考实现索引"。当某一轮需要判断"这件事 Codex 怎么做的"时查这里，而不是通读 `codex/` 全树。

路径约定：`codex-rs/...` 相对于 `codex/` 目录。

---

## 1. 阅读指南

### 1.1 先看这 12 个文件（按顺序，累计约 1500 行）

| 顺序 | 文件 | 看什么 |
| --- | --- | --- |
| 1 | `codex-rs/core/src/tasks/regular.rs` | turn 的启动与"多轮 steer"循环结构（182 行，全读） |
| 2 | `codex-rs/core/src/state/turn.rs` | `TaskKind` 枚举与 turn 状态机 |
| 3 | `codex-rs/core/src/tools/parallel.rs` 前 200 行 | 工具分派、失败转消息（`failure_response`） |
| 4 | `codex-rs/core/src/tools/router.rs` 前 160 行 | 工具注册与查找 |
| 5 | `codex-rs/core/src/exec.rs` 前 120 行 | 输出捕获与截断常量 |
| 6 | `codex-rs/execpolicy/README.md` | 命令策略语义（全读，短） |
| 7 | `codex-rs/core/src/tools/sandboxing.rs` 前 80 行 | 审批存储与沙箱 trait |
| 8 | `codex-rs/core/src/config/permissions.rs` 前 120 行 | 三档权限配置 |
| 9 | `codex-rs/core/src/agents_md.rs` 前 100 行 | 分层指令发现规则 |
| 10 | `codex-rs/core/src/state/auto_compact_window.rs` | 上下文窗口与 prefill 记账（短） |
| 11 | `codex-rs/core/src/compact_token_budget.rs` 前 60 行 | 预算重置式压缩 |
| 12 | `codex-rs/core/src/turn_diff_tracker.rs` 前 60 行 | 变更追踪数据结构 |

### 1.2 明确不要通读的文件

| 文件 | 规模 | 原因 |
| --- | --- | --- |
| `core/src/client.rs` | 162KB | 传输层细节，对 TS 重构无迁移价值 |
| `core/src/session/mod.rs` | 282KB | 巨型聚合模块，反模式 |
| `core/src/session/turn.rs` | 174KB | 只按需 grep 关键函数 |
| `core/src/thread_manager.rs` | 147KB | 多线程/子 Agent 管理，只需看 `thread_spawn.rs` |
| `core/src/realtime_conversation.rs` | 139KB | 语音实时对话，与论文工厂无关 |
| `core/src/mcp_tool_call.rs` | 116KB | MCP 协议，暂不采纳 |
| `MODULE.bazel.lock` | 1.8MB | 构建产物 |

### 1.3 搜索技巧

```bash
# 找某个概念的实现
rg -n "compact_threshold|auto_compact" codex/codex-rs/core/src --type rust -l

# 看一个 turn 的完整事件序列
rg -n "EventMsg::" codex/codex-rs/core/src/tools/events.rs | head -50

# 看权限档位的定义
rg -n "BUILT_IN_PERMISSION_PROFILE" codex/codex-rs -t rust | head
```

---

## 2. 机制映射表

| # | 机制 | Codex 路径 | scientist 落点 | 采纳方式 | 轮次 |
| --- | --- | --- | --- | --- | --- |
| 1 | turn 内多轮采样循环 | `core/src/tasks/regular.rs` + `core/src/session/turn.rs:run_turn` | `server/agent/agentLoop.ts` | **采纳结构**：loop → tool_calls → 回灌 → 再采样；不采纳其 steer/queued-input 复杂度 | R2 |
| 2 | 工具失败作为消息回灌 | `core/src/tools/parallel.rs:514` | `server/agent/tools/result.ts` | **直接采纳**（本方案最关键一条） | R2 |
| 3 | 工具注册表 + spec | `core/src/tools/registry.rs` | `server/agent/tools/registry.ts` | 采纳：显式 spec + `parallelSafe` 标注 | R2 |
| 4 | 并行工具调用 | `core/src/tools/parallel.rs` | 同上 | 采纳并发分组，上限 4 | R2 |
| 5 | 上下文补丁 | `core/src/tools/handlers/apply_patch.rs` + `apply-patch` crate | `server/agent/tools/applyPatch.ts` | **改造**：只实现 Add/Update/Delete + 唯一匹配，不做模糊匹配 | R2 |
| 6 | 输出截断与 spill | `core/src/exec.rs`（`EXEC_OUTPUT_MAX_BYTES`、`append_capped`、`truncated_after_lines`） | `server/agent/truncate.ts` | 采纳：字节截断 + 头尾保留 + 落盘指针 | R2 |
| 7 | 长命令会话化（yield/poll） | `core/src/unified_exec/`（`process_manager.rs`、`async_watcher.rs`） | 复用现有 `execInSession` + `readTaskLogs` | **简化采纳**：不写进程管理器，用已有 exec_tasks | R2 |
| 8 | no-progress / 命令规范化 | `core/src/command_canonicalization.rs` | `agentLoop` 守卫 | 采纳思路（重复检测） | R2 |
| 9 | 重试与终态分类 | `core/src/responses_retry.rs`（`is_terminal_sampling_outcome`、`terminal_error_event`、`RetryAfter`） | `server/llm/retry.ts` | **采纳分级**，数值按自身场景调整 | R1 |
| 10 | 结构化输出 | `core/src/client_common.rs`（`Prompt.output_schema`、`output_schema_strict`） | `server/llm/structured.ts` | 采纳三级降级（tool_call → json_schema → 文本+校验） | R1 |
| 11 | usage 记账 | `core/src/state/turn_token_usage.rs` | `server/llm/usage.ts` + `pricing.ts` | 采纳按模型聚合的思路 | R1/R5 |
| 12 | 取消 | 全链路 `CancellationToken`（`tokio_util`） | `AbortSignal` 全链路 | 采纳语义（TS 用 AbortSignal） | R1 |
| 13 | 分层指令（AGENTS.md） | `core/src/agents_md.rs`（向上查找、不越根、字节预算） | `server/context/instructions.ts` | **直接采纳规则** | R5 |
| 14 | 上下文分层与差量更新 | `core/src/context/world_state/` | `server/context/assemble.ts` | 采纳分层；**不采纳**其世界状态 diff 协议的复杂度 | R5 |
| 15 | 摘要压缩 | `core/src/compact.rs` | `server/context/compact.ts` | 采纳：摘要 + 保留清单 | R5 |
| 16 | 预算重置式压缩 | `core/src/compact_token_budget.rs` | 同上（第二级兜底） | **直接采纳** | R5 |
| 17 | 上下文窗口记账（估算 vs 服务端） | `core/src/state/auto_compact_window.rs` | `server/context/tokens.ts` | 采纳校准思路 | R5 |
| 18 | 命令策略 | `execpolicy/README.md`（`prefix_rule`、`allow/prompt/forbidden`、`match/not_match`、`host_executable`） | `server/policy/execPolicy.ts` | **采纳语义**，用 JSON 规则替代 Starlark | R6 |
| 19 | 权限档位 | `core/src/config/permissions.rs`（read-only / workspace / danger-full-access） | `server/policy/profiles.ts` | 采纳三档 | R6 |
| 20 | 审批存储与决策 | `core/src/tools/sandboxing.rs:41 ApprovalStore`、`core/src/session/command_approval.rs`、`protocol` 的 `ReviewDecision` | `server/policy/approvals.ts` | 采纳 `allow_once/allow_for_run/allow_rule/deny` | R6 |
| 21 | 网络策略 | `core/src/tools/network_approval.rs`、`network-policy-types`、`network-proxy` | `server/policy/dnsFilter.ts` | **改造**：DNS 白名单（成本低）；不做代理级强制 | R6 |
| 22 | 事件溯源与 resume | `core/src/rollout.rs` + `rollout` crate + `session/rollout_reconstruction.rs` | `server/telemetry/` | 采纳 append-only + 投影重建 | R7 |
| 23 | 变更追踪 | `core/src/turn_diff_tracker.rs`（`AppliedPatchDelta`、`TrackedContent` revision） | `server/telemetry/changeLedger.ts` | **直接采纳结构** | R7 |
| 24 | 工具生命周期事件 | `core/src/tools/events.rs`、`core/src/tools/call_trace.rs` | `server/telemetry/events.ts` | 采纳事件命名与粒度 | R7 |
| 25 | 子 Agent 派生 | `core/src/tools/handlers/multi_agents/{spawn,wait,send_input,close_agent}.rs`、`core/src/agent/control/{spawn,runtime,mailbox,budget}.rs` | `server/agent/subagents/` | **受控采纳**：白名单模板 + 非 fork 上下文 | R8 |
| 26 | 角色定义 | `core/src/agent/role.rs`、`core/src/agent/registry.rs` | `server/roles/prompts/*.md` + manifest | 采纳"角色=契约"的思路 | R8 |
| 27 | 隔离评审器 | `core/src/guardian/{mod,review_session,reviewer_config,decision}.rs` | `server/agent/reviewPanel.ts` | 采纳"只看证据 + 独立模型" | R8 |
| 28 | 跨会话记忆 | `core/src/context/memory.rs`、`memories` crate | `server/memory/projectMemory.ts` | 改造：项目级 + 证据必填 | R8 |
| 29 | 会话恢复 | `core/src/session/rollout_reconstruction.rs`、`thread-store` | R7 §3.6 reconcile | 采纳"不自动续跑"的保守策略 | R7 |
| 30 | 推理/工具模式切换 | `core/src/code_mode_host.rs`、`codex-rs/code-mode/` | — | **不采纳**（实验性，收益不明） | — |
| 31 | 准 yolo 档位组合 | `cli/src/doctor.rs:669-680`（`--dangerously-bypass-approvals-and-sandbox` → `Never` + `DangerFullAccess`） | `server/agent/runtime/policy.ts` | **直接采纳为默认**：全自动与手动审阅都用 yolo | R2B |
| 32 | 四档审批 + 三档沙箱 | `protocol/src/protocol.rs:1165-1206`（`AskForApproval::{UnlessTrusted,OnRequest,Granular,Never}`）、`protocol/src/config_types.rs:116-125`（`SandboxMode`） | 同上 | 采纳枚举与语义；`Never` 下"拒绝即回灌模型"必须落实 | R2B/R6 |
| 33 | 线程级 goal | `protocol/src/protocol.rs:4636-4676`（`ThreadGoal`、`ThreadGoalStatus`、`MAX_THREAD_GOAL_OBJECTIVE_CHARS=4000`）、`core/src/context/user_goal.rs`（host annotation + 700B 整体省略） | `server/pipeline/goal.ts` | 采纳状态机与注入规则；acceptance 由宿主判定 | R2B |
| 34 | 模型自停 + steer | `core/src/tasks/regular.rs:154-179`（无 tool call 且无 pending input 即结束）、`core/src/session/input_queue.rs` | `server/agent/agentLoop.ts` + `TurnInput` | 采纳：自停是一等结束路径；steer 在工具 batch 间 drain | R2B |
| 35 | plan 进度工具 | `core/src/tools/handlers/plan_spec.rs` + `plan.rs`（`update_plan{explanation?,plan[{step,status}]}` → "Plan updated"） | `server/agent/tools/updatePlan.ts` | **直接采纳 spec** | R2/R2B |

---

## 3. 三段值得逐字对照的代码

### 3.1 失败也要回灌（`core/src/tools/parallel.rs:514`）

```rust
fn failure_response(call: ToolCall, err: FunctionCallError) -> ResponseInputItem {
    // 关键：错误被包装成 tool 的 output item 回灌给模型，
    // 而不是向上抛异常终止 turn。
}
```

对应我们的实现要求（R2 §3.4）：`ToolResult.ok=false` 且**继续循环**。这是"能不能自修复"的分水岭。

### 3.2 前缀规则自检（`execpolicy/README.md`）

> `match` / `not_match` supply example invocations that are validated at load time (think of them as unit tests)

对应 R6 §3.2 第 4 条：规则文件加载时跑自检，失败即启动失败。这个设计让"安全规则"本身可测试，值得无条件照搬。

### 3.3 压缩的两级兜底（`compact.rs` + `compact_token_budget.rs`）

- 一级：模型摘要（保留语义）。
- 二级：直接换新窗口（保证一定能继续跑）。

对应 R5 §3.3。**只做一级是常见错误**：摘要请求自己也会因为上下文过长而失败。

---

## 4. Rust → TypeScript 迁移注意事项

| Rust 惯用法 | TS 对应 | 注意 |
| --- | --- | --- |
| `Result<T, E>` | 抛异常 或 `{ok, error}` 判别联合 | 工具层用判别联合（不抛），流程层用异常 |
| `async fn` + `CancellationToken` | `async fn` + `AbortSignal` | 每个 await 点后检查 `signal.aborted` |
| `Arc<Mutex<T>>` 共享状态 | 单例 + 串行队列 | Node 单线程，但要防"同一 run 并发执行两步"（现有 `isExecuting` 已做，保留） |
| `tracing::instrument` | 结构化日志（`{event, fields}`） | 别用字符串拼日志 |
| serde 强类型 + `deny_unknown_fields` | Zod / 手写校验 | 必须 `strict`，否则模型加字段会被静默接受 |
| `enum` + `match` 穷尽 | 判别联合 + `switch` + `never` 兜底 | 用 `assertNever` 保证新增分支不遗漏 |
| 编译期检查 | tsc（R1 建立） | 这是 R1 价值最高的一项产出 |
| `tokio::select!` | `Promise.race` + AbortController | 注意清理 loser |

---

## 5. 明确不采纳清单

| 项 | 原因 |
| --- | --- |
| Responses API 专有协议 | 我们要兼容 OpenAI Chat Completions 与 Anthropic Messages；不能绑单一供应商 |
| MCP（Model Context Protocol）工具生态 | 价值高但工程量巨大；先用原生工具集，MCP 可作为 R9 候选 |
| Bazel 构建 / 150+ crate 拆分 | 单一 Node 服务的规模不需要；过度拆分会拖慢迭代 |
| TUI（ratatui） | 我们是 B/S，前端已存在 |
| Code-mode / V8 内嵌 | 实验特性，且引入巨大攻击面 |
| 完整 `world_state` 差量协议 | 我们的上下文层数少，差量的收益不抵实现与调试成本 |
| 多层 Agent 自由派生（无白名单） | 不可解释、难调试；我们用"白名单模板 + 深度 ≤ 2" |
| ~~`danger-full-access` 权限档~~ | **修正**：R2B 起采纳为**默认**（yolo），因为容器已经提供了隔离边界；但如果未来做"宿主机直跑"模式，则必须回到 `workspace-write` |
| 集中式遥测（statsig 等） | 自托管产品，`/metrics` 足够 |

---

## 6. 每轮开工前的 5 分钟准备

1. 打开本轮文档的「参考 Codex」一行，只读那里列出的文件（通常 ≤ 3 个）。
2. 用 `rg` 找到要抄的具体函数，读它**前后各 30 行**，确认输入输出语义。
3. 写下你要实现的 TS 接口签名（不要边写边改）。
4. 先写测试（每轮文档都给了测试表），再写实现。
5. 完成后回填本轮文档的「验收清单」，把实际输出贴进 `round-NN-acceptance.md`。

---

## 7. 如果只做三轮

若时间有限，优先级是：

1. **R2（工具循环）** —— 没有它，Agent 无法完成任何真实工程任务。
2. **R2B（运行形态）** —— 没有它，Agent 不像 Codex：不会自停、没有 goal、手动模式只是聊天。
3. **R3（证据链）** —— 没有它，产品产出的是不可信的论文。

R1 是 R2 的前置（必须做，但可以压缩成"只做重试 + 结构化输出 + AbortSignal"最小集）；R2/R2B 合起来才解决"Agent 会不会干活、像不像 Codex"；其余五轮是"从能用变成可靠、可审计、可扩展"。
