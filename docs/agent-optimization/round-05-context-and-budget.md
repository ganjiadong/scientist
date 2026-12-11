# Round 5 · 上下文工程与成本预算

> 依赖：R1（usage 记账）、R2（工具结果体量已知）。
> 覆盖缺陷：D24、D25（剩余部分）、D26、D27、D28。
> 参考 Codex：`codex-rs/core/src/context_manager/history.rs`、`codex-rs/core/src/context/world_state/mod.rs`（差量更新）、`codex-rs/core/src/compact.rs`（摘要压缩）、`codex-rs/core/src/compact_token_budget.rs`（预算硬重置兜底）、`codex-rs/core/src/state/auto_compact_window.rs`（服务端 prefill vs 估算）、`codex-rs/core/src/agents_md.rs`（分层指令 + 字节预算）、`codex-rs/core/src/state/turn_token_usage.rs`。

---

## 1. 目标

R2 之后每一步都会有 5–20 轮工具循环，上下文会迅速膨胀。这一轮解决三件事：

1. **不爆窗**：任何一步都不会因为历史过长而失败或丢失关键信息（D24）。
2. **不丢信息**：被裁掉的内容有结构化摘要，判决/指标/未解决项一定保留。
3. **不烧钱**：有成本硬上限，超了干净停止并说明原因（D28）；prompt 可版本化评审（D27）。

## 2. 非目标

- 不做跨 run 的长期记忆（R8 做）。
- 不做 prompt 内容本身的改写（只做"搬家 + 可覆盖"，内容等角色优化时再动）。
- 不引入外部向量库（不做 RAG；用确定性检索：文件名 + grep + 显式引用）。

---

## 3. 设计

### 3.1 上下文分层模型

新增 `server/context/assemble.ts`，产出 `ContextBundle`：

```ts
export interface ContextBundle {
  layers: ContextLayer[]        // 有序，见下表
  estimated_tokens: number
  budget: TokenBudget
  dropped: DroppedRecord[]      // 被压缩/裁剪的内容（可审计）
}

export interface ContextLayer {
  id: 'system' | 'role_contract' | 'project_instructions' | 'run_state' | 'references' | 'recent' | 'tool_results' | 'instruction'
  tokens: number
  priority: 0 | 1 | 2         // 0=永不裁剪 1=可摘要 2=可丢弃
  content: string
}
```

| 层 | 内容 | 优先级 | 说明 |
| --- | --- | --- | --- |
| `system` | 角色基础人格 + 平台铁律（标注协议、禁止伪造数字） | 0 | 短，固定 |
| `role_contract` | 该角色允许的工具、输出 schema 摘要、预算（R8 的 manifest 前身） | 0 | |
| `project_instructions` | §3.5 的分层指令（项目/任务/角色覆盖） | 0 | 有字节上限 |
| `run_state` | `StepDigest[]`（§3.7）+ 当前 idea 作用域 + 台账摘要 | 0 | **判决与指标必须在此层** |
| `references` | 显式引用的文件片段（由模型用 `read_file` 主动拉取，或 digest 里点名的段落） | 1 | 可摘要为"文件 X 的 30-80 行，见上" |
| `recent` | 最近 N 轮对话原文 | 1 | N 默认 6 |
| `tool_results` | 较早的工具结果 | 2 | 最先被裁；保留 `spill_path` 指针 |
| `instruction` | 本步任务描述 | 0 | 放在最后（近因效应） |

**顺序原则**：`instruction` 放最后（模型对最后一段最敏感）；`run_state` 在前（全局事实）；工具结果在中间（可裁）。

### 3.2 token 计量

新增 `server/context/tokens.ts`：

```ts
export function estimateTokens(text: string): number
// 拉丁/数字：chars / 3.8；CJK 字符：1 token / 字；取上界 + 4 的固定开销
```

- 用 `usage.input_tokens`（R1）做**校准**：每次真实调用后记录 `actual / estimated` 比值，用最近 5 次的滑动中位数修正估算（限制在 `[0.6, 1.6]`）。这就是 Codex `AutoCompactWindowPrefill::{ServerObserved, Estimated}` 的思路：有真实值就用真实值，没有就用估算。
- 窗口大小：`LlmProfile` 增加 `context_window` 字段（默认 128000，可在配置中心改）。**不要写死在代码里。**

```ts
export interface TokenBudget {
  window: number
  reserve_output: number        // = 该角色 max_tokens
  compact_threshold: number     // 默认 0.75 * (window - reserve_output)
  hard_limit: number            // 默认 0.92 * (window - reserve_output)
}
```

### 3.3 压缩策略（D24）

`server/context/compact.ts`，触发点与动作：

| 触发 | 动作 |
| --- | --- |
| `estimated > compact_threshold` | **摘要压缩**：把 `recent`（除最后 2 轮）+ `tool_results` 中优先级 2 的内容替换为 `CompactionSummary` |
| `estimated > hard_limit` | **预算重置**：只保留 priority 0 层 + 最后 1 轮 + 当前工具结果，记 `compaction_mode='reset'` |
| 摘要失败（LLM 报错/超时） | 直接进入预算重置（不要重试超过 1 次，否则压缩比不压缩更贵） |

摘要生成规则（**用便宜模型，不用主模型**）：

- 摘要请求：`temperature=0`、`max_tokens=1200`、模型取 `binding.model` 的 `compact_model` 覆盖（缺省用绑定的模型；建议在配置中心给每个角色配一个便宜的 `compact_model`）。
- 摘要 prompt 模板固定（`server/context/prompts/compact.md`），要求输出 JSON：

```json
{
  "decisions": ["已确认的判决与理由（带 role_id）"],
  "facts": ["已确认的关键事实：指标值、文件路径、版本 sha"],
  "open_issues": ["未解决的问题与下一步线索"],
  "tool_actions": ["已执行的关键命令及其结果（一句话）"]
}
```

- **保留清单（不可被摘要丢掉的）**：`verdict`、所有 `metric_id`+数值、未解决的 `open_issues`、当前 `git_sha`、`task_id` 列表。这些在压缩后另外以结构化形式重新注入 `run_state` 层，不依赖摘要文本。
- 压缩后记录 `dropped: DroppedRecord[]`（每条记 `layer, reason, bytes, spill_ref?`），并推 `agent_turn_compacted` 事件（R2 §3.10 已定义）。

Codex 对应：`compact.rs` 的本地摘要 + `compact_token_budget.rs` 的"跳过摘要直接换新窗口"。**两级兜底是必须的**：摘要本身也可能失败或超窗。

### 3.4 工具结果的经济学

- 每个工具结果进入历史时，**只放截断片段 + spill 指针**（R2 §3.5），原文留在容器磁盘。
- `tool_results` 层裁剪顺序：先丢最早的 `read_file` / `grep` 结果（可重新获取），再丢 `exec_command` 的 stdout（保留 exit_code 与 stderr 尾部），最后才丢最近 2 轮。
- 提供 `get_context_remaining` 工具（Codex 有同名工具）：返回"当前剩余 token / 已压缩次数"，让模型有机会主动收敛而不是被硬裁。

### 3.5 指令分层（D26）

新增 `server/context/instructions.ts`，等价于 Codex 的 `AGENTS.md`：

查找顺序（后覆盖前，全部拼接，总字节上限 `project_doc_max_bytes`（默认 32KB，可配））：

1. `<storage>/share/AGENTS.md` —— 实验室级通用规范（GPU 使用约定、编码风格）
2. `<task_dir>/AGENTS.md` —— 任务级（数据集位置、评测入口、踩坑记录）
3. `<task_dir>/AGENTS.override.md` —— 本任务的人类覆盖（优先级最高）
4. 角色级 `server/roles/prompts/<role_id>.md` 的 front-matter 中 `instructions:` 字段

规则（照 Codex `agents_md.rs` 的做法）：

- 从任务目录向上查到 storage 根，**不越过根**。
- 单文件上限 8KB，总上限 32KB；超限时**报错并拒绝启动该步**（不要静默截断——Codex 在这里是给 `PROJECT_DOC_BUDGET_GUIDANCE` 提示后报错的）。
- 变更检测：记文件 sha，内容变了就推事件 `project_instructions_changed`（便于排查"为什么行为变了"）。
- 允许模型用 `read_file` 读这些文件，但**不允许写**（R6 的策略会强制）。

### 3.6 Prompt 库文件化（D27）

把 `roles.ts` 里 26 段 prompt 搬到 `server/roles/prompts/<role_id>.md`：

```markdown
---
role_id: subset_coder
display_name: 子集编码器
stage: 2
group: coding
allowed_tools: [read_file, list_files, grep, apply_patch, write_file, exec_command, read_command_output, stop_command, submit_result]
max_turns: 24
max_wall_clock_ms: 1200000
temperature: 0.2
max_tokens: 4096
output_schema: CoderResult
---

你是 Paper Factory 的子集编码器……

## 工作方式
1. 先用 list_files / read_file 了解现有代码结构，不要凭印象改文件。
2. 修改必须用 apply_patch，禁止整文件重写。
3. 每轮改动后必须 exec_command 跑一次最小验证。
4. 评测必须打印 [PF_METRIC] 标记行。
```

- 启动时加载：`server/roles/registry.ts` 解析 front-matter（用极简 YAML 子集解析器，只支持 `key: value` 与 `key: [a, b]`，避免引入 yaml 依赖）+ 校验必填字段 + 与 `AgentRoleView` 合并。
- 保留 `roles.ts` 作为兼容导出（`AGENT_ROLES` 由 registry 生成），前端与配置中心零改动。
- 校验不过（缺字段/schema 名不存在）→ **启动失败**并打印具体文件与行号。这比运行时静默降级好。
- 项目级覆盖：`<task_dir>/roles/<role_id>.md` 存在时覆盖角色 prompt（不覆盖 front-matter 中的能力字段，除非显式写 `allow_override: true`）。

### 3.7 StepDigest 取代 `prevStepsSummary`（D25）

现状：上 4 步的 `JSON.stringify(output_summary)` 截 600 字符（pipelineEngine.ts:1125-1133）——既是信息损失，也是无结构噪声。

改为确定性生成（**不花 LLM 调用**）：

```ts
export interface StepDigest {
  step_id: string
  role_id: string
  role_display_name: string
  stage: number
  scope_key: string
  verdict: string
  summary: string              // ≤ 240 字符，来自 submit_result.summary
  metrics: Array<{ name: string; value: number; metric_id: string }>
  files_touched: Array<{ path: string; change: 'add' | 'update' | 'delete' }>
  commands: Array<{ cmd: string; exit_code: number | null }>   // 只留最后 3 条
  open_issues: string[]
  key_artifacts: string[]      // spill 路径 / repro.json 路径
}
```

注入方式：
- 全部历史 digest 进 `run_state` 层，但**只完整渲染最近 6 个**；更早的渲染为单行（`[Stage2/subset_coder/idea_1/Good] val_score=0.812 (met_a1b2)`）。
- 这样信息密度远高于现状，且 token 可控（估算：每步 ~60 token vs 现状 600 字符 ≈ 160 token 且丢结构）。

### 3.8 成本预算（D28）

- `server/llm/pricing.ts`：`{ [model_pattern: string]: { input_per_1m: number; output_per_1m: number; cached_input_per_1m?: number } }`，配置在 `server/llm/pricing.json`（可编辑，不硬编码），未知模型按 `default` 计价并在 UI 标"估算"。
- 每条步骤记录：`prompt_tokens` / `completion_tokens` / `cached_tokens` / `cost_usd`（`pipeline_steps` 新增列，`ALTER TABLE` 加）。
- `PipelineBudgetConfig` 新增：

```ts
max_cost_usd: number          // 默认 0（不限）；建议生产 20
max_cost_usd_per_stage: Record<number, number>   // 可选
max_tokens_per_step: number   // 单步 token 上限，默认 0（不限）
max_tokens_total: number      // 整个 run 的 token 上限（R2B 的 goal.token_budget 来源），默认 0（不限）
max_wall_clock_sec: number    // 整个 run 的墙钟上限（R2B 的 goal.time_budget_sec 来源），默认 0（不限）
```

- 检查点：解释器在每个节点开始时检查累计成本；Agent 循环每轮开始检查（R2 的 `assertBudgetRemaining` 里加成本项）。
- 超限行为：**优雅停止**——当前步骤以 `budget` 结束（不要 kill 到一半），run 状态 `budget_exhausted`，并在 `finished_reason` 里写清超了哪个预算、当前值/上限、已产出的最佳结果。
- 成本预警：到 70% / 90% 各推一条日志与 `agent_budget_warning` 事件。

### 3.9 可观测

- UI：run 详情新增「上下文与成本」卡片——每步的 `estimated_tokens` / `actual_input_tokens` / 压缩次数 / `cost_usd`，以及 run 累计成本曲线。
- 新增接口 `GET /api/v1/pipelines/:id/context/:step_id` 返回该步的 `ContextBundle` 层摘要（**不返回全文**，只返回层 id / tokens / 前 200 字符），供排查"模型到底看到了什么"。
- 日志：每步结束时一行 `[context] layers=8 tokens=12480/16000 compactions=2 cost=$0.043`。

### 3.10 `.env` 新增项

```ini
PAPER_FACTORY_PROJECT_DOC_MAX_BYTES=32768
PAPER_FACTORY_COMPACT_THRESHOLD=0.75
PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW=128000
PAPER_FACTORY_MAX_COST_USD=20
```

---

## 4. 任务清单

- [ ] 4.1 `server/context/tokens.ts`（估算 + 校准）+ 单测。
- [ ] 4.2 `server/context/assemble.ts`（8 层装配 + 优先级裁剪）。
- [ ] 4.3 `server/context/compact.ts`（摘要 + 重置 + 保留清单 + `DroppedRecord`）+ 摘要 prompt。
- [ ] 4.4 `server/context/digest.ts`（`StepDigest` 生成，确定性）。
- [ ] 4.5 `server/context/instructions.ts`（分层 AGENTS.md + 字节预算 + sha 变更检测）。
- [ ] 4.6 `server/roles/prompts/*.md`（26 个文件，内容从 `roles.ts` 平移 + front-matter）+ `server/roles/registry.ts`（解析 + 校验 + 合并）。
- [ ] 4.7 `roles.ts` 改为从 registry 派生（保持导出名不变）。
- [ ] 4.8 `server/llm/pricing.ts` + `pricing.json`；`pipeline_steps` 加 token/cost 列（`ALTER TABLE`）。
- [ ] 4.9 成本预算检查点（解释器 + Agent 循环）+ `budget_exhausted` 状态。
- [ ] 4.10 `get_context_remaining` 工具。
- [ ] 4.11 UI 三处（上下文成本卡片、run 成本曲线、上下文层摘要接口）。
- [ ] 4.12 `.env.example` 与根 README 补充新变量。

---

## 5. 验收清单

### 5.1 自动化测试

| 测试 | 断言 |
| --- | --- |
| `tokens.test.ts` | 中英混合估算误差 < 35%；校准后误差 < 15% |
| `assemble.test.ts` | 超预算时按优先级裁剪，priority 0 层一字不少 |
| `compact.test.ts` | 压缩后 `verdict`/`metric_id`/`open_issues` 仍存在（结构断言，不比对摘要文本）；摘要失败 → 降级为 reset |
| `digest.test.ts` | 100 步历史的 digest 总量 < 8k token；最近 6 步完整渲染 |
| `instructions.test.ts` | 三层叠加顺序正确；超 32KB 抛错；`AGENTS.override.md` 优先 |
| `registry.test.ts` | front-matter 缺失字段 → 启动失败并指名文件；`output_schema` 不存在 → 失败 |
| `cost.test.ts` | 计价正确（含 cached）；超 `max_cost_usd` → `budget_exhausted` 且当前步骤优雅结束 |

### 5.2 端到端（人工）

1. **长流程不爆窗**：把 `DEFAULT_CONTEXT_WINDOW` 调成 16000 人为制造压力 → 跑 20+ 步，观察 `compactions` 增长、无一步失败于上下文超限。
2. **信息不丢**：在压缩发生后，检查后续步骤仍引用正确的 `metric_id` 与 `verdict`（看日志里 `[tool]`/`submit_result` 的入参）。
3. **成本闸门**：设 `max_cost_usd=0.05` → run 在约 0.05 美元处停止，状态 `budget_exhausted`，UI 显示原因与已花费。
4. **prompt 可改**：直接编辑 `server/roles/prompts/peer_reviewer.md` 的评分口径 → 重启后行为变化，且 `git diff` 里能 review 这段改动（这是 D27 的验收点）。
5. **指令生效**：在 `<task_dir>/AGENTS.md` 写"必须用 `--seed 42`"→ 观察后续 `exec_command` 的命令里带上该参数。

---

## 6. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 压缩丢关键信息导致模型重复劳动 | 保留清单机制（§3.3）；`DroppedRecord` 可审计；保留最近 2 轮原文 |
| 摘要调用把成本抬上去 | 摘要模型用小模型 + `max_tokens=1200` + 最多 1 次重试；记录摘要成本到同一计价表 |
| front-matter 解析器太简陋 | 只支持必要子集并强制校验；解析失败直接启动失败，不静默 |
| 26 个 prompt 文件搬迁出现内容漂移 | 搬迁用脚本一次性生成（`scripts/migrate-roles-prompts.ts`），并用测试断言"registry 生成的 system_prompt 与原 `roles.ts` 逐字相同" |
| 计价表过期 | `pricing.json` 标注 `updated_at`；UI 对超过 90 天的表提示"价格可能过期" |

回滚点：`agent-opt/r5: context and budget`。

---

## 7. 交付后给 R7/R8 的接口保证

- `ContextBundle` 可被 R7 持久化为"每步的上下文快照"，用于事后复现"模型看到了什么"。
- `StepDigest` 是 R8 跨分支汇总的最小信息单元。
- `registry` 的 front-matter 即 R8 §角色能力契约的雏形（`allowed_tools` / `sandbox_profile` 字段在 R8 补齐）。
- 成本字段（`prompt_tokens` / `cost_usd`）是 R8 分层预算的基础。
