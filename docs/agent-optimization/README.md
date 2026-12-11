# Paper Factory Agent 架构优化方案（总览）

> 面向对象：后续将在独立会话中逐轮执行优化的开发者 / Agent。
> 参考基线：`codex/`（OpenAI Codex 源码快照）。
> 结论先行：当前 scientist 的「26 子 Agent 流水线」本质是**单轮 prompt 链 + 硬编码 FIFO 调度**，与"优秀 Agent 设计"的差距不在 prompt，而在**执行模型、运行形态、控制面、证据链**四处结构性缺失。

---

## 1. 一句话诊断

| 维度 | 当前 scientist | Codex |
| --- | --- | --- |
| 执行单元 | 一次 `callLlmChat` → 输出 JSON → 事后批量执行 `patches`/`commands` | `run_turn` 循环：模型 → tool call → 观察结果 → 再采样，直到模型自行收敛 |
| 观察回路 | **无**。模型看不到 stdout / exit code | 每个 tool 结果作为消息回灌，失败可自修复 |
| 文件编辑 | 全文件覆盖写（`search_block` 恒为空串） | 上下文锚定的 `apply_patch`，带变更追踪 |
| 调度 | `INITIAL_QUEUE` + `switch` 里手写分支 | `TaskKind` + 显式授权/审批状态机 |
| 门禁 | 判决只是记录，不阻断（Failed/Refine/NotBetter 多数不生效） | 审批决策 + 隔离评审器强制执行 |
| 数字来源 | LLM 自报 `primary_metric_value` | 真实 exec 输出 + 截断策略 + 结构化记录 |
| 上下文 | 6 个文件前 25 行 + 上 4 步 600 字符 | 分层 world state + token 预算 + 自动压缩 |
| 可靠性 | 无重试、无退避、无取消、无 token 计量 | 重试策略、Retry-After、CancellationToken、usage 记账 |
| 运行形态 | 每步必须交一份 JSON；模型不能自停；无 goal 状态机；"多轮交互"是旁路聊天（无工具/无工作区） | goal 驱动 + 模型自停（无 tool call 即结束）+ turn 内 steer；yolo 档（`never` + `danger_full_access`） |

**最致命的四条**：

1. **D02**：编码 Agent 无法读取工作区内容，只能靠猜着重写整个文件。
2. **D18**：论文里的数字由 LLM 自己写在 JSON 里，没有任何东西校验它来自真实实验。
3. **D03**：全文件覆盖写 + `max_tokens=4096` 截断 = 静默破坏已有代码。
4. **D49**：没有 goal 层与自停语义——Agent 不会"做到达成为止"，只会"吐完一份 JSON 就交差"，所以形态上与 Codex 完全不同。

---

## 2. 文档清单与阅读顺序

| 文件 | 内容 | 何时读 |
| --- | --- | --- |
| [00-architecture-diff-and-defect-register.md](./00-architecture-diff-and-defect-register.md) | 双架构逐层对照、D01–D48 缺陷台账（含证据行号）、优先级矩阵 | **先读**，全局定位 |
| [round-01-llm-client-foundation.md](./round-01-llm-client-foundation.md) | LLM 客户端底座：重试退避、结构化输出、取消、usage 记账、后端类型检查 | 第 1 轮 |
| [round-02-agentic-tool-loop.md](./round-02-agentic-tool-loop.md) | **真 Agent 循环**：工具集、观察反馈、自修复、工具输出截断、策略接缝 | 第 2 轮（核心） |
| [round-02b-agent-runtime-parity.md](./round-02b-agent-runtime-parity.md) | **运行形态对齐 Codex**：goal 状态机、yolo 档位（never + full access）、模型自停、turn 内 steer、双模式状态机 | 第 2.5 轮（紧跟 R2） |
| [round-03-evidence-grounding.md](./round-03-evidence-grounding.md) | 证据链：指标台账、血缘、数字对齐、引用 fail-closed | 第 3 轮 |
| [round-04-control-plane.md](./round-04-control-plane.md) | 控制面：声明式 DAG、门禁真阻断、循环作用域、attempt 记录、回滚 | 第 4 轮 |
| [round-05-context-and-budget.md](./round-05-context-and-budget.md) | 上下文装配、自动压缩、指令分层、成本预算 | 第 5 轮 |
| [round-06-sandbox-and-policy.md](./round-06-sandbox-and-policy.md) | 命令策略引擎、角色权限档位、网络白名单、HITL 审批 | 第 6 轮 |
| [round-07-observability-and-durability.md](./round-07-observability-and-durability.md) | 事件溯源、工具调用记录、diff 追踪、断点续跑、回放 | 第 7 轮 |
| [round-08-multi-agent-topology.md](./round-08-multi-agent-topology.md) | 动态派生、并行想法分支、角色能力契约、隔离评审、项目记忆 | 第 8 轮 |
| [appendix-codex-patterns.md](./appendix-codex-patterns.md) | Codex 机制 → 源码路径 → 采纳/改造/拒绝 对照表 | 任一时刻查阅 |
| [execution-log.md](./execution-log.md) | **执行台账**：每轮 commit / 我实际跑过的复核命令与证据 / 明确未做项 / 人工验收清单（23 条） | 想知道"到底做成了什么"时读 |
| [known-limits.md](./known-limits.md) | 反作弊边界：`[PF_METRIC]` 可被硬编码伪造、`aligned:true` ≠ 数学核对、引用通过的真实含义 | 对外承诺能力前必读 |

---

## 3. 轮次路线图

```
R1 客户端底座 ──► R2 工具循环 ──► R2B 运行形态 ──► R3 证据链 ──► R4 控制面
                                                                       │
                                          R5 上下文/成本 ◄────────────┤
                                          R6 沙箱/策略   ◄────────────┤
                                          R7 可观测/持久化 ◄──────────┤
                                          R8 多智能体拓扑 ◄───────────┘
```

依赖关系（硬约束）：

- **R2 依赖 R1**：工具循环需要 tool-calling、AbortSignal、usage、结构化校验。
- **R2B 依赖 R1+R2**：goal、自停、steer 全部长在工具循环与 usage 记账之上；它同时**反向修订 R4/R6/R8**（见该文 §8），执行 R2B 时必须同步改这三份文档的默认行为。
- **R3 依赖 R2**：指标要从 artifact 里读，前提是 Agent 能读文件、能跑命令并看到结果。
- **R4 依赖 R2+R3**：门禁判定要用 schema 化的判决与可核对证据，而不是 prose。
- **R5 依赖 R1**：压缩需要真实 usage 数据做阈值判断（实际收益在 R2 引入工具循环、上下文体量上来之后才显现）。
- **R6 依赖 R2**：策略引擎挂在工具路由的 policy seam 上（R2 预留接口）。
- **R7 依赖 R4**：attempt/event 模型是 R4 引入的。
- **R8 依赖 R4+R5+R6**：派生需要作用域与预算；并行需要权限隔离。

允许并行：R5 与 R6 可并行；R7 可与 R8 前半段并行。

---

## 4. 执行每一轮的统一约定

后续会话拿到单轮文档时，请遵守以下契约，避免轮次之间互相踩踏。

### 4.1 不做破坏性重写

- 不删除现有 REST 路径、不改已有响应字段名（只增字段）。前端允许在同一轮内必要改动。
- `PipelineStepArtifact`、`PipelineStateSnapshot` 等对外类型**只增不改**；语义变更走 `schema_version` 字段。
- 数据库迁移一律 `ALTER TABLE ... ADD COLUMN`，不 `DROP`、不重建；每轮结尾执行一次迁移幂等验证（连续启动两次服务不报错）。
- 已有历史 run 必须仍能加载与展示；若新解释器不兼容旧记录，走 `workflow_version` 分流（R4 引入）。

### 4.2 每轮必须交付

1. 代码改动（含新增模块）。
2. **测试**：随代码新增 `*.test.ts`；本仓库当前无测试框架，R1 负责搭建（见 R1 §3.6）。R2 之后每轮至少新增一组表驱动测试。
3. **验收脚本**：每轮文档末尾的「验收清单」逐条给出手动或自动验证命令，并记录实际输出。
4. **回滚点**：为每轮独立提交（或独立分支），提交信息前缀 `agent-opt/rN:`。
5. **文档更新**：改动到 README 的架构描述时同步更新 `README.md`（项目根）与本文档对应轮次的"已落地"标记。

### 4.3 新增模块的目录约定

```
server/
  llm/            # R1  transport / retry / usage / structured output
  agent/          # R2  agentLoop / tools / truncate / policy seam
  evidence/       # R3  metric ledger / evidence ledger / coe
  pipeline/       # R4  workflow spec / interpreter / gates / attempts
  context/        # R5  assembly / compaction / instructions / prompts
  policy/         # R6  exec policy / permission profiles / network
  telemetry/      # R7  event store / projections / replay
  roles/          # R5/R8 角色 manifest 与 prompt 文件
```

旧文件保留兼容：`server/pipelineEngine.ts` 在 R2 之后逐步退化为**适配层**（把旧记录喂给新循环），R4 完成后只保留 legacy 读取路径与 legacy 测试。

### 4.4 关键接口契约（跨轮共享，先定名后实现）

```ts
// R1
export interface LlmUsage { input_tokens: number; output_tokens: number; cached_input_tokens: number; reasoning_tokens?: number }
export interface LlmResult { text: string; tool_calls: ToolCallRequest[]; usage: LlmUsage; finish_reason: string; model: string }
export interface LlmCallOptions { signal?: AbortSignal; tools?: ToolSpec[]; responseSchema?: JsonSchema; temperature?: number; maxTokens?: number; onToken?: (t: string) => void }
export type LlmErrorKind = 'retryable' | 'terminal' | 'aborted' | 'budget'

// R2
export interface ToolSpec { name: string; description: string; parameters: JsonSchema; parallelSafe: boolean }
export interface ToolCallRequest { id: string; name: string; arguments: Record<string, unknown> }
export interface ToolResult { call_id: string; ok: boolean; content: string; truncated?: TruncationMeta; policy?: PolicyDecision; duration_ms: number }
export interface AgentStepResult { finished: boolean; finalPayload: Record<string, unknown> | null; toolCalls: ToolCallRecord[]; usage: LlmUsage; turns: number; error?: string }

// R2B
export type ApprovalPolicy = 'never' | 'granular' | 'untrusted'          // 默认 never（yolo）
export type SandboxMode = 'danger_full_access' | 'workspace_write' | 'read_only'  // 默认 danger_full_access
export interface RuntimeProfile { approval_policy: ApprovalPolicy; sandbox_mode: SandboxMode }
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'usage_limited' | 'budget_limited' | 'complete'
export interface TurnInput { input_id: string; kind: 'user_message' | 'system_note' | 'goal_update'; text: string; consumed: boolean }

// R3
export interface MetricRecord { metric_id: string; name: string; value: number; split: string; seed: number | null; config_hash: string; code_git_sha: string; produced_by_attempt_id: string; source_path: string; created_at: string }

// R6
export type PolicyDecision = { decision: 'allow' } | { decision: 'prompt'; justification: string } | { decision: 'forbidden'; justification: string }
// 注意：默认档位 never，此时 prompt/forbidden 一律转为 tool error 回灌模型，不产生人审（R2B §4.1）
```

> 实现时以各轮文档为准；此处只保证**命名不冲突**，后续轮次可以依赖这些类型名。

### 4.5 参考 Codex 源码的正确姿势

- 抄**机制**，不抄**实现**：Codex 是 Rust + Tokio + Responses API；scientist 是 Node/TS + OpenAI 兼容接口。结构思想可迁移，代码不可。
- 每轮文档里给了 `codex-rs/...` 路径，**只读必要片段**（通常前 100 行够用），不要陷入 160KB 级大文件（`client.rs`、`session/mod.rs`、`turn.rs` 这种）。
- 明确"不采纳"清单见 [appendix-codex-patterns.md](./appendix-codex-patterns.md) §5，避免被 Codex 的巨型配置面拖下水。

---

## 5. 全局风险与红线

| 风险 | 说明 | 对策 |
| --- | --- | --- |
| 范围失控 | Codex 有 150+ crate，容易越抄越大 | 每轮文档有「不做什么」章节，超出一律另开轮次 |
| 成本上升 | 工具循环把 1 次调用变成 5–15 次 | R1 就上 usage 记账，R5 上成本硬上限；R2 起每角色设 `maxTurns` |
| 破坏可复现性 | 重构期间新旧 run 混跑 | `workflow_version` + legacy 只读路径 |
| 破坏现有部署 | `deploy.sh` 依赖 `npm run build` | R1 把 `typecheck:server` 接进 build，失败即阻断部署 |
| 安全回退 | R2/R2B 让模型获得更多执行能力（默认 yolo：不打断、full access） | 三个补偿：① 每次调用都必须过 `ToolPolicy.check`（yolo 只是"拒绝即回灌"，不是"不检查"）② 容器 + git 快照可回滚 ③ `policy_decisions` 全量审计；需要保守时切 `PAPER_FACTORY_RUNTIME_PROFILE=strict` |

**红线**：任何一轮都不允许"让 LLM 的输出成为指标真值"（D18）和"未经策略检查直通 exec"（D36）这两件事变得更糟。注意 yolo 的语义是"检查通过就自动放行、检查不过就回灌模型"，**不是**"不检查"。

---

## 6. 进度登记表

执行者完成一轮后在此打勾，便于跨会话交接。

| 轮次 | 主题 | 状态 | 完成日期 | 备注 |
| --- | --- | --- | --- | --- |
| R1 | LLM 客户端与结构化输出底座 | ✅ 完成 | 2026-12-11 | commit `76b5add`；复核：typecheck 0 error / test 23 pass / build exit 0；schema 覆盖旧 hint 54 字段 0 缺失 |
| R2 | 真 Agent 工具循环 | ✅ 完成 | 2026-12-11 | A 波 `0459056` + B 波 `6f4b16f`；复核：typecheck 0 error / test **70 pass** / build exit 0；`applyLiveOutputToState` 未改；前端 diff 纯新增（95 行 0 删除） |
| R2B | 运行形态对齐 Codex（goal + yolo + 自停 + steer） | ✅ 完成 | 2026-12-11 | commit `f1468e0`；复核：typecheck 0 error / test **114 pass** / build exit 0；`chatWithStep` 已无直连 LLM 与 3500 截断；`Omit` 已同步 `pendingInput`/`reviewWaiter`；前端 diff 纯新增（266 行 0 删除） |
| R3 | 证据链与指标落地 | ✅ 完成 | 2026-12-11 | commit `dfaa52f`；复核：typecheck 0 / test **149 pass** / build 0；红线 grep 通过（无 LLM 数字直赋，唯一写入 `primary_metric_value: bestMetric.value`；`state.integrity` 仅来自计算式 `buildCoeReport`；引用判定为 `verified===true && evidence.ref`）；前端纯新增 162 行 0 删除 |
| R4 | 控制面状态机与门禁 | ✅ 完成 | 2026-12-11 | commit `62ac21e`；复核：typecheck 0 / test **173 pass** / build 0；**§3.3 表 48 行 → 逐行断言 48 行**（断言 kind/nodes/status/scope，非仅计数）；legacy/v2 双重分流（env + `workflow_version`）；`pipelineEngineAdapter.test.ts` 未改（0 行变更）；事故核查：全仓 0 个 U+FFFD，24 行删除全部为预期（Omit/loops 作用域化/branchQueueInsert→deferTransitions/stepOnce） |
| R5 | 上下文与成本预算 | ✅ 完成 | 2026-12-11 | commit `4ecb261`（59 文件 +4866/−390，删除主要是 `roles.ts` 383→68 行搬迁）；复核：typecheck 0 / test **207 pass** / build 0 / node 扫 U+FFFD 全 false；`registry: 26 个 default_system_prompt 与 git HEAD 的 roles.ts 逐字相同` **PASS**；goal 预算已接上（`goalBudgetsFromConfig` L167 → create L829 / restart L939；`usage_limited`/`budget_limited` L2544-2547） |
| R6 | 沙箱与命令策略 | ✅ 完成 | 2026-12-11 | 核心 `a348a8a` + 收尾 `cd59186`；复核：typecheck 0 / test **263 pass** / build 0 / 0 U+FFFD；规则单一真相已验（63 条，`runtime/policy.ts` 0 条规则定义）；**我另修一处真实缺陷**：`dnsFilterEnabled` 原默认 `true` 而解析器从未启动 → 新容器会拿到没人监听的 `--dns`（DNS 全废），已改为显式 `1/on` 才启用并同步测试与 `.env.example` |
| R7 | 可观测性与持久化 | ✅ 完成 | 2026-12-11 | commit `881a53d`（25 文件 +4910/−272）；复核：typecheck 0 / test **291 pass** / build 0 / 0 U+FFFD；**病根已修**：`DELETE FROM pipeline_events` 已消失（原 250ms 整块持久化会清空事件流），`state_json` 双写保留、读路径由 `PAPER_FACTORY_STATE_SOURCE` 灰度；不变量 `200 组随机序列 从零重放 === 增量维护（含 computeReady）` PASS，且有反向用例（抹掉 `gate_evaluated.transition` 必被检出）；`resumeReconcile` 显式断言**不出现** `pipeline_resumed/pipeline_started/attempt_started`；前端为搬移（PipelinePage +4/−259，新增 4 个 <400 行组件） |
| R8 | 多智能体拓扑 | ✅ 完成 | 2026-12-11 | 核心 `3115f90` + 接线 `bc5b58b`；复核：typecheck 0 / test **344 pass（连跑两次）** / build 0 / 0 U+FFFD；隔离评审已接线（`reviewIsolation` 断言 prompt 不含作者 summary、无 `evidence_refs` 的意见丢弃）；评审团真扇出（中位数/并集/争议 + usage 求和）；子 Agent 装机（摘要无 transcript、usage 合并、事件带子 `scope_key`）；按 scope 分支（legacy 不受影响）；并发闸门包住 LLM/exec/subagent（默认 8/2/4 未改）；`applyLiveOutputToState` 内仅 +2 行（分支合并）。**遗留**：GPU 租约 / 项目记忆 / 三处 UI / `arbitrate` 接解释器 —— 见 [execution-log.md](./execution-log.md) §4 |
