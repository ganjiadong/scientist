# Round 8 · 多智能体拓扑：派生、并行分支、能力契约与隔离评审

> 依赖：R4（作用域 + attempt + `Transition`）、R5（预算/成本/registry）、R6（权限档位 + 审批）、R7（事件流 + 变更追踪）。
> 覆盖缺陷：D45、D46、D47、D48。
> 参考 Codex：`codex-rs/core/src/tools/handlers/multi_agents/{spawn,send_input,wait,close_agent}.rs`、`codex-rs/core/src/agent/control/{spawn,runtime,mailbox,budget,resume}.rs`、`codex-rs/core/src/agent/role.rs`、`codex-rs/core/src/agent/registry.rs`、`codex-rs/core/src/guardian/{mod,review_session,reviewer_config,decision}.rs`、`codex-rs/core/src/context/memory.rs` + `codex-rs/memories`、`codex-rs/core/src/tools/parallel.rs`。
> **R2B 修订**：子 Agent 继承父 run 的 `RuntimeProfile`（默认同为 yolo：`never` + `danger_full_access`），不允许自行提档；且每个子 Agent 必须带**子目标**（`PipelineGoal` 的 scope 化）与其 `acceptance`，否则它无法判定"做完没有"。详见 [round-02b-agent-runtime-parity.md](./round-02b-agent-runtime-parity.md) §8.3。

---

## 1. 目标

前七轮把"单 Agent 做对一件事"解决了。这一轮解决"多个 Agent 协作且不互相污染"。

三个必须达到的效果：

1. 想法探索**真正并行**（D45），且 GPU 资源不打架。
2. 每个角色的**能力有契约**（工具/schema/权限/预算），而不是只差一段 prompt（D46）。
3. 评审者的上下文**与作者隔离**，只看证据（D47）。

## 2. 非目标

- 不做"Agent 自主决定拓扑"的完全自由形态（可解释性差，调试成本高）。本轮只开放**受控派生**：父 Agent 可派生，但派生模板由平台白名单给出。
- 不做跨机器分布式执行。
- 不做 Agent 之间的自由聊天（只允许结构化消息：任务、结果、阻塞原因）。

---

## 3. 设计

### 3.1 先决定"什么该拆成子 Agent"

拆分的唯一正当理由是**上下文隔离**或**并行**。以下场景值得拆：

| 场景 | 理由 | 本轮做 |
| --- | --- | --- |
| 多个 idea 的 Stage 2 编码 | 并行 + 代码互不污染 | ✅ |
| 消融实验的多个变体 | 并行 + 独立产物 | ✅ |
| 多位评审（不同 rubric） | 上下文隔离（避免互相锚定） | ✅ |
| 评审者 vs 作者 | 上下文隔离（避免自评偏差） | ✅ |
| "先探索再总结"型调研 | 并行 + 上下文隔离 | ✅（idea 级） |
| 把一个大任务切成 20 个小步 | ❌ 反而增加协调成本 | ❌ |

**反面清单**（明确不做）：不为"看起来更 Agentic"而拆；不为单个文件修改派生子 Agent；不允许多层嵌套超过 2 层。

### 3.2 角色能力契约（D46）

R5 已把 prompt 搬成文件。本轮把 front-matter 升级为完整 manifest：

```yaml
---
role_id: subset_coder
display_name: 子集编码器
stage: 2
group: coding
permission_profile: workspace_write        # R6
allowed_tools: [read_file, list_files, grep, apply_patch, write_file, exec_command, read_command_output, stop_command, submit_result]
can_spawn: []                              # 可派生的子角色（空 = 不可派生）
output_schema: CoderResult
budget:
  max_turns: 24
  max_tool_calls: 60
  max_wall_clock_ms: 1200000
  max_cost_usd: 3.0
  max_context_tokens: 100000
context_isolation: none                    # none | evidence_only | fresh
---
```

- `can_spawn` 只对编排型角色开放：`ablation_planner` → `ablation_coder`；`idea_selector` → 无（选择阶段不派生）；`peer_reviewer` 的"多评审团"由控制面直接扇出（§3.6），不通过 spawn。
- **路由强制**：`ToolRouter` 在把 `spawn_subagent` 暴露给模型前先查 `can_spawn`；不在白名单 → 工具不可见 + 调用被拒。
- 契约校验：启动时检查"每个角色的 `allowed_tools` ⊆ `permission_profile.tools`"，否则启动失败（防止契约与档位矛盾）。

### 3.3 受控派生

新增工具 `spawn_subagent`（仅白名单角色可见）：

```json
{
  "role_id": "ablation_coder",
  "scope_id": "idea_3",
  "task": "实现消融变体：去掉路由头的 Top-K 稀疏，其余保持一致",
  "inputs": ["artifacts/base/metrics.json", "workspace/configs/base.yaml"],
  "budget_overrides": { "max_turns": 12 }
}
```

宿主侧（`server/agent/subagents/spawn.ts`）职责：

1. **模板校验**：`role_id` 必须在父角色 `can_spawn` 内；`budget_overrides` 不得超过父级剩余预算的 50%（防止一个子 Agent 吃掉全部额度）。
2. **作用域分配**：`scope_id` 决定 workspace 目录（§3.4）与事件 `scope_key`。
3. **独立上下文**：子 Agent **不继承**父 Agent 的对话历史。它的上下文只有：角色 manifest + `AGENTS.md` 层 + `task` + `inputs`（文件路径，子 Agent 自己去读）+ 台账摘要。这是 Codex `SpawnAgentForkMode` 中"非 fork"模式的等价物，也是避免上下文爆炸的关键。
4. **并发闸门**：见 §3.6。
5. **结果回传**：子 Agent 结束后，父 Agent 收到一条结构化消息：

```json
{
  "scope_id": "idea_3",
  "status": "succeeded",
  "verdict": "Good",
  "summary": "…（≤240 字符）",
  "metrics": [{"name":"val_score","value":0.834,"metric_id":"met_x"}],
  "files_touched": ["workspace/models/sparse_router.py"],
  "cost_usd": 0.42,
  "steps": 5
}
```

**不**把子 Agent 的完整 transcript 塞回父上下文（那是上下文爆炸的经典原因）。需要细节时父 Agent 用 `read_file` / `grep` 自己查。

6. 工具集：`wait_subagent(scope_ids, timeout_ms)`、`list_subagents()`、`send_message_to_subagent(scope_id, message)`、`stop_subagent(scope_id)`。
7. **yolo + 子目标**（R2B）：子 Agent 的 `runtime_profile` 从父级继承（父为 yolo 则子也是 yolo），`spawn_subagent` 的入参必须给出可判定的 `acceptance`（例如 `{ kind:'metric_at_least', spec:{metric:'val_score',min:baseline+0.01} }`）。父 Agent 通过 `wait_subagent` 拿到的是"子 goal 是否 complete"+"指标"，不是子 Agent 的自述。

### 3.4 并行分支的隔离策略（务实版）

三个层次，按代价从低到高：

| 级别 | 隔离手段 | 代价 | 默认 |
| --- | --- | --- | --- |
| L1 `dir` | 同一容器，每分支 `/workspace/branches/<scope_id>/` + 独立 git branch | 几乎为零；文件系统隔离 | ✅ 默认 |
| L2 `worktree` | 同一容器，`git worktree add` 到独立目录 | 低；git 层面干净合并 | 可选 |
| L3 `container` | 每分支一个容器 | 高（镜像、显存、挂载） | 需显式开启 |

实现要点：

- L1 下所有工具的相对路径都以 `branches/<scope_id>/` 为根（`ToolContext.cwd` 注入，模型看到的路径形如 `workspace/train.py`，实际落在 `branches/idea_3/workspace/train.py`）。**注意** `fileStore.resolveSafePath` 需要以分支根为 `rootDir`，否则路径穿越防护会失效——实现时每个分支一个 `DiskFileWorkspace` 实例。
- 分支结束时的合并：`idea_selector` 选出 h_best 后，把选中分支的内容复制/合并回主工作区（`git merge --no-ff` 或文件级复制），并记录 `merged_from` 到 `IdeaScopeState`。
- `PAPER_FACTORY_BRANCH_ISOLATION=dir|worktree|container`，默认 `dir`。

### 3.5 并行执行的并发控制（单 GPU 的现实）

**核心事实**：一个 GPU 上并行跑两个训练只会互相拖慢或 OOM。所以"并行"必须分层：

| 工作类型 | 可并行度 | 控制手段 |
| --- | --- | --- |
| LLM 调用 | 高（8–16） | 全局信号量 `max_concurrent_llm` |
| 只读工具（read/grep/list） | 高 | 工具内并发上限 4（R2 已有） |
| CPU 类（数据预处理、绘图） | 中（2–4） | `max_concurrent_cpu_tasks` |
| GPU 类（训练/评测） | **1 per GPU** | GPU 租约：见下 |

GPU 租约（复用现有 `gpuMonitor` 与 `getGpuLeases`）：

```ts
// server/agent/subagents/gpuLease.ts
async function acquireGpu(scope_id: string, req: { count: number; min_free_mib: number }): Promise<Lease | null>
// 依据 gpuMonitor 的实时显存 + 现有租约，返回可用 GPU id 或 null（null → 分支进入 waiting_gpu 状态）
```

- 分支状态新增 `waiting_gpu`：`exec_command` 在申请不到 GPU 时**不报错**，而是把命令排入该分支的 `pending_commands` 并在 `gpuLease` 释放时自动启动。这样 Agent 不会因为"暂时没卡"而误判失败。
- 显存预估：从历史 attempt 的 `nvidia-smi` 峰值（`gpuMonitor` 已有探测）估计同类任务的占用，避免"看起来有空闲但一起跑就 OOM"。
- 租约超时（默认 4 小时）自动释放并 `stop_command`，写事件 `gpu_lease_expired`。

默认并发配置（`.env`）：

```ini
PAPER_FACTORY_MAX_CONCURRENT_LLM=8
PAPER_FACTORY_MAX_CONCURRENT_BRANCHES=3
PAPER_FACTORY_MAX_CONCURRENT_CPU_TASKS=4
PAPER_FACTORY_GPU_LEASE_TIMEOUT_SEC=14400
```

### 3.6 隔离评审器（D47）

对标 Codex 的 guardian：**评审必须在一个只有证据、没有作者叙述的上下文里进行。**

实现：

- manifest 的 `context_isolation: evidence_only` 表示该角色启动时：
  - **不注入**任何 `StepDigest` 里的 `summary`（作者的说辞）；
  - **不注入**作者与其他评审的对话；
  - **注入**：角色 manifest、`AGENTS.md`、rubric（评分细则）、`metric_ledger`、`ChangeLedger` 的代码 diff、草稿正文（评审对象本身）、`CoeAuditReport`。
- 评审必须通过工具自己去核对：`read_file` 看代码、`grep` 找声称的方法名、`exec_command` 复现一个最小评测（若 profile 允许）。
- 输出 schema 强制含 `rubric_scores: {correctness, novelty, clarity, evidence}` 每项 0–10 + `must_fix: string[]` + `evidence_refs: string[]`（每条意见必须指向文件路径/行号/metric_id）。**没有 `evidence_refs` 的意见被视为无效**，不进入 rebuttal 计划。
- 评审团（panel）：`peer_reviewer` 扇出 3 个实例，各自 rubric 侧重不同（方法严谨性 / 实验充分性 / 写作与可复现性），互相不可见。汇总时取：
  - 分数：中位数（避免单个极端值）；
  - `must_fix`：并集去重；
  - 分歧：若某项分数的极差 > 4，标记 `controversial` 并进入 rebuttal 的优先处理项。
- 成本：3 个评审 ≈ 3 倍评审成本。可配 `n_reviewers`（默认 3），且评审模型可配成便宜模型（与作者不同模型更好——减少同源偏差）。

### 3.7 跨 run 项目记忆（D48）

`server/memory/projectMemory.ts`，对标 Codex 的 `memories`：

- 存储：`<task_dir>/MEMORY.md`（人可读、可编辑、可 git 版本化）+ `memory_entries` 表（结构化索引）。
- 条目格式：

```markdown
## 数据集
- [2025-03-11] LongBench 的 `test` split 需要 `--trust_remote_code`，否则加载失败。（scope=dataset, confidence=high, source=step_x）

## 超参
- [2025-03-11] lr=1e-4 + wd=0.05 在 8k 序列上稳定；lr=3e-4 会发散到 NaN。（scope=hyperparam, confidence=medium）
```

- 写入路径**只有一个**：`record_memory` 工具（仅 `coding` 与 `review` 组可用），参数 `{ scope, text, confidence, evidence_ref? }`。宿主校验：
  - `text` ≤ 300 字符；
  - `evidence_ref` 必须指向本次 run 的 metric_id / 文件 / task_id（**禁止无证据的"经验"**）；
  - 同一 scope 下相似文本（编辑距离 < 0.2）→ 合并而不是追加。
- 注入：`project_instructions` 层的末尾追加 `MEMORY.md` 的**最近 20 条高置信度条目**（约 600 token），并标注"以下为历史经验，若不适用于当前任务请忽略并说明原因"。
- 清理：每条记忆有 `hit_count`（被读取次数）与 `last_used_at`；90 天未用且置信度 `low` → 归档。
- **风险控制**：错误记忆会污染后续所有 run，因此要求 `evidence_ref` 必填 + 每条记忆可被人在 UI 里一键"标记为错误"（立即从注入中移除并记 `memory_rejected`）。

### 3.8 部分成功与失败传播

- 分支失败**不**杀死 run：分支状态 `failed`，`IdeaScopeState.status='eliminated'`，父 run 继续。
- 所有分支都失败 → run 结束为 `no_improvement`（不是 `failed`），`finished_reason` 列出每个分支的失败原因。
- 子 Agent 的 `interrupted`（服务重启）→ 父 run `paused`，恢复时子分支一起恢复。
- 明确的"致命"清单（会终止整个 run）：审批被 deny 后的红线违规（引用/一致性审计失败且轮次用尽）、成本超限、用户取消。

### 3.9 成本模型

- 分层预算：`run` → `branch` → `agent step`。子 Agent 的 `budget_overrides` 不得超过父级剩余 50%（§3.3）。
- 每个分支独立记账（`pipeline_attempts.usage_json` + `scope_key`），UI 展示"每个 idea 花了多少钱、产出什么"。
- `idea_selector` 的决策输入里**必须包含成本**：选择器要在"性能提升"和"成本"之间权衡（例如两个 idea 都 StrictlyBetter，选便宜的那个）。这条要写进 `idea_selector` 的 prompt 与输出 schema（`cost_efficiency_note`）。

### 3.10 UI

- 「分支看板」：横轴 idea、纵轴 stage，每格显示状态（seed/coding/good/waiting_gpu/eliminated）+ 指标 + 成本。
- 「评审团」：三位评审的分数并排 + 极差高亮 + 汇总意见。
- 「记忆」：`MEMORY.md` 条目列表，支持标记错误、编辑、查看来源。

---

## 4. 任务清单

- [ ] 4.1 manifest 升级（`permission_profile`/`can_spawn`/`budget`/`context_isolation`）+ 契约校验。
- [ ] 4.2 `server/agent/subagents/{spawn,registry,runtime,mailbox,budget}.ts`。
- [ ] 4.3 `spawn_subagent` / `wait_subagent` / `list_subagents` / `send_message_to_subagent` / `stop_subagent` 工具。
- [ ] 4.4 分支隔离（`dir` 模式）：每分支 `DiskFileWorkspace` + cwd 注入 + 合并策略。
- [ ] 4.5 `gpuLease` + `waiting_gpu` 状态 + 排队命令 + 超时释放。
- [ ] 4.6 并发闸门（LLM / CPU / 分支数）。
- [ ] 4.7 `context_isolation: evidence_only` 的上下文构建分支。
- [ ] 4.8 评审团扇出 + rubric + 汇总（中位数/并集/争议标记）。
- [ ] 4.9 `record_memory` 工具 + `MEMORY.md` 读写 + 注入 + 去重 + 拒绝。
- [ ] 4.10 分层预算与分支记账。
- [ ] 4.11 `idea_selector` prompt/schema 加入成本维度。
- [ ] 4.12 UI 三处（分支看板、评审团、记忆）。

---

## 5. 验收清单

### 5.1 自动化测试

| 测试 | 断言 |
| --- | --- |
| `manifest.test.ts` | 26 角色 manifest 完整；`allowed_tools ⊆ profile.tools`；缺失 `can_spawn` 的角色看不到 spawn 工具 |
| `spawn.test.ts` | 非白名单角色调用 spawn → 拒绝；`budget_overrides` 超父级剩余 50% → 拒绝；子 Agent 上下文里**不含**父 transcript |
| `branchIsolation.test.ts` | 两个分支同名文件互不影响；合并后主工作区内容 = 选中分支 |
| `gpuLease.test.ts` | 单 GPU 下两个分支：一个运行、一个 `waiting_gpu`；释放后自动启动；超时强制释放 |
| `reviewIsolation.test.ts` | `evidence_only` 评审的 prompt dump 里不含作者 `summary`；无 `evidence_refs` 的意见被丢弃 |
| `panel.test.ts` | 3 份评分 → 中位数正确；极差 > 4 标记争议；`must_fix` 去重 |
| `memory.test.ts` | 无 `evidence_ref` 拒绝；相似文本合并；错误标记后不再注入 |

### 5.2 端到端（人工）

1. **单 GPU 三分支**：`n_seed=3`、1 张卡 → 观察同一时刻只有 1 个训练在跑，其余 `waiting_gpu`，全部完成后 3 个分支都有结果，无 OOM。
2. **评审隔离**：让作者在某步 `summary` 里写"实验极其充分"→ 评审报告里**不应**引用这句话（证明它没看到）。
3. **部分成功**：让其中 1 个分支的 `fullset_coder` 连续失败 → 该分支 `eliminated`，其他分支继续，run 正常收敛。
4. **记忆生效**：`record_memory` 记录"必须加 `--trust_remote_code`"→ 重启服务后新 run 的命令行里带上该参数。
5. **成本可见**：分支看板显示每个 idea 的 `cost_usd`，且 `idea_selector` 的 `cost_efficiency_note` 非空。

---

## 6. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 并行导致成本翻倍且收益不明显 | 默认 `max_concurrent_branches=2`；先做"串行 + 成本记账"两周，用数据决定是否放开 |
| 分支合并冲突 | 默认用文件级复制（选中分支覆盖目标文件），冲突时保留双方并写 `.conflict` 文件要求人工或 Agent 处理；`worktree` 模式才用 git merge |
| 记忆污染 | `evidence_ref` 必填 + 人工可标记错误 + 90 天归档；注入时明确"可能不适用" |
| 评审团成本 | 评审模型可配便宜模型 + `n_reviewers` 可降到 1（单评审 + 隔离上下文，仍比现状好） |
| 子 Agent 失控（无限派生） | 嵌套深度 ≤ 2 + `can_spawn` 白名单 + 子预算上限 |

回滚点：`agent-opt/r8: multi-agent topology`。每项能力（并行分支 / 评审团 / 记忆 / 派生）都是**独立开关**，可单独关闭而不影响其他。

---

## 7. 完成后的整体状态（八轮结束时的目标画像）

| 能力 | 起点 | 终点 |
| --- | --- | --- |
| 单步执行 | 1 次采样 + 盲执行 | 工具循环，模型能观察与自修复 |
| 文件编辑 | 全文件覆盖 | 上下文补丁 + 变更追踪 + 哈希守卫 |
| 数字来源 | LLM 自报 | 进程输出解析 → 台账 → 论文数字对齐 |
| 流程控制 | 数组 + switch，多数门禁不生效 | 声明式 DAG + 全表门禁 + attempt + 回滚 |
| 上下文 | 静态拼接 + 静默截断 | 8 层装配 + 压缩 + 指令分层 + 成本闸门 |
| 安全 | 任意命令直通 | 命令策略 + 权限档位 + DNS 白名单 + 审批 + 审计 |
| 可观测 | 日志与 blob | 事件溯源 + 工具记录 + 变更账本 + 回放 + /metrics |
| 拓扑 | 固定瀑布 | 受控派生 + 并行分支 + 隔离评审 + 项目记忆 |
| 工程保障 | 无后端类型检查、无测试 | tsc 全覆盖 + 表驱动测试 + CI |
