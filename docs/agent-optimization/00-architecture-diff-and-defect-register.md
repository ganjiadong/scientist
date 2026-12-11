# 00 · 架构对照与缺陷台账

本文件是全部轮次的事实基础。所有缺陷编号（D01–D52）在后续轮次文档中被引用，改动前后都以本表为验收标尺。

> 证据路径均相对于 `scientist/` 目录；`codex-rs/` 路径相对于 `codex/` 目录。

---

## 1. 方法与范围

- **对照对象**：`scientist/server/*.ts`（后端全部逻辑，约 7.4k 行）与 `codex/codex-rs/core/src/**`（Agent 内核）。
- **只看 Agent 相关层**：LLM 调用、工具执行、上下文、调度、证据、持久化、安全策略。不看前端视觉、不看部署脚本细节、不看 Codex 的登录/计费/遥测管道。
- **判断标准**：一个"论文工厂"Agent 要成立，必须能回答三个问题——① Agent 能否**观察**自己操作的结果？② 论文里的每个数字能否**溯源**到一次真实执行？③ 失败/否决能否**真正改变**流程走向？当前实现对 ①②③ 的答案全部是"否"。

---

## 2. scientist 现状架构

### 2.1 分层与调用链

```
HTTP/WS (server.ts)
   └─ ScientistStore            server/store.ts
        ├─ db (SQLite WAL)      server/db.ts
        ├─ DockerRuntime        server/dockerRuntime.ts
        ├─ DiskFileWorkspace    server/fileStore.ts
        └─ PipelineEngine       server/pipelineEngine.ts
             ├─ roles.ts        26 角色 prompt/温度/max_tokens
             └─ llmClient.ts    callLlmChat（单次请求，无工具）
```

### 2.2 单步执行的完整事实链（`runLiveStep`, pipelineEngine.ts:1081-1291）

1. `resolveRoleExecution` 取绑定 → 得到 `LlmCallConfig`（1096-1100）。
2. 拼 **一段** user prompt：课题 + 阶段 + 角色 + `getTaskSummary` + 共享文件列表 + 工作区文件列表 + 上 4 步产出摘要（1151-1166）。
3. **一次** `callLlmChat`，system=role prompt，user=上面那段（1168-1182）。
4. `extractJsonObject(reply)` 从自然语言里抠 JSON（1189）。
5. 若 JSON 里有 `patches[]` → 逐条 `applyPatch`（**全文件覆盖**）；若有 `commands[]` → 逐条 `docker exec` 阻塞执行（1193-1252）。
6. 任一 patch 或 command 失败 → `throw`（1217-1219 / 1237-1244）。
7. `applyLiveOutputToState` 用一个 200 行 `switch` 更新状态并决定是否插入分支（1255-1260, 787-987）。
8. 落 `pipeline_steps` + 事件 + 日志（1351-1414）。

**关键事实**：模型在第 3 步之后**再也看不到任何执行结果**。第 5 步的 stdout、exit code、diff 全部进入日志和 `step.output.container_exec_results`，不进入下一轮模型输入。

### 2.3 上下文到底给了模型什么（实测）

| 内容 | 来源 | 实际上限 |
| --- | --- | --- |
| 项目任务摘要 | `getProjectTaskSummary`（store.ts:922-939） | 最多 6 个文件（`research/`、`workspace/` 前缀）各取**前 25 行**，总长截断 2400 字符 |
| 共享目录文件清单 | `getTaskSharedFiles` | 40 个**文件名**，无内容 |
| 容器工作区文件清单 | `getWorkspaceFiles` | 40 个**文件名**，无内容 |
| 上游产出 | `prevStepsSummary`（1125-1133） | 最近 4 步，每步 `JSON.stringify(output_summary)` 截断 600 字符 + 容器执行结果前 600 字符 |
| 角色 system prompt | `roles.ts` | 固定字符串，硬编码在 TS 里 |

也就是说：一个 2000 行的 `train.py`，模型只能看到前 25 行，而且要和其他文件分享 2400 字符的额度。**它不可能做出正确的修改。**

### 2.4 调度模型

- `INITIAL_QUEUE`（146-174）是 21 个角色 id 的硬编码数组（注：注释写"六阶段 26 子 Agent"，队列里只有 21 个，`subset_engineer`/`fullset_engineer`/`rebuttal_planner`/`rebuttal_coder`/`paper_enhancer` 只能经分支插入执行）。
- 分支通过 `applyLiveOutputToState` 返回 `branchQueueInsert` 前插实现（1347-1349）。
- 循环计数 `run.state.loops` 是 run 级全局字典（793），**没有任何复位逻辑**。
- 14 个 budget 字段中只有 5 个被真正使用（`max_limitation_rounds`、`n_eng`、`review_accept_threshold`、`n_peer`，以及 `max_total_agent_calls` 在 1423 处使用）；`n_seed`/`n_0`/`n_k`/`n_e`/`target_good_ideas`/`h_best`/`n_abl`/`max_evolve_rounds`/`n_meta` **完全未被引用**。

### 2.5 数据模型

`pipelines`（`state_json` 整块 JSON + `pending_queue_json`）、`pipeline_steps`（每步一行，`conversation_json`）、`pipeline_logs`、`pipeline_events`（db.ts:232-301）。写入策略是 250ms 去抖后**整块覆盖** `pipelines` 行（store.ts:242-257），同时逐步写 `pipeline_steps`/`logs`/`events`——两套真相来源。

---

## 3. Codex 架构要点（只取与本次相关的部分）

```
peripheral (tui / app-server / exec) ── protocol events ──┐
                                                          ▼
                 Session (session/session.rs, thread_manager.rs)
                    ├─ TurnContext / StepContext        每轮的不可变快照
                    ├─ TaskKind: Regular | Compact | Review | UserShell   (state/turn.rs)
                    ├─ run_turn  ← 真正的 Agent 循环      (session/turn.rs:234)
                    │     loop { 采样式 → tool calls → 结果回灌 → 直到收敛 }
                    ├─ ToolRouter / ToolRegistry           (tools/router.rs, tools/registry.rs)
                    │     并行分派 tools/parallel.rs、审批 tools/sandboxing.rs
                    ├─ ExecPolicy 前缀规则 allow/prompt/forbidden  (execpolicy/README.md)
                    ├─ ContextManager / WorldState diff     (context_manager/history.rs, context/world_state/)
                    │     自动压缩 compact.rs、token 预算 compact_token_budget.rs
                    ├─ AGENTS.md 分层指令                   (agents_md.rs)
                    └─ RolloutRecorder 事件溯源 + resume    (rollout.rs)
```

三个值得抄的设计决策：

1. **工具结果是消息，不是异常**。工具失败会变成 `FunctionCallOutput` 回灌给模型（`tools/parallel.rs:514 failure_response`），只有不可恢复的协议错误才终止 turn。
2. **压缩是一等公民**。有主动触发（用量接近窗口）、有本地摘要、有 token-budget 硬重置兜底（`compact.rs` / `compact_token_budget.rs`），且压缩本身是可观测的 `ContextCompaction` 事件。
3. **权限是分层策略而非开关**。`PermissionProfile`（read-only / workspace / full-access）+ 网络策略 + 命令前缀规则 + 审批存储（`config/permissions.rs`, `tools/sandboxing.rs:41 ApprovalStore`）。

---

## 4. 逐层对照

| 层 | scientist | Codex | 差距性质 |
| --- | --- | --- | --- |
| **采样** | 单次 `fetch` → 文本；JSON 靠正则抠 | `ModelClientSession` 流式 + `response_schema` + tool_calls + `RetryAfter` | 结构性（R1） |
| **循环** | 无循环 | `run_turn` 内 tool-call 循环，含 no-progress 与预算守卫 | 结构性（R2） |
| **运行形态** | 每步强制交付 JSON；模型不能自停；无 goal 状态；"多轮交互"是旁路聊天 | goal 状态机（`ThreadGoal`）+ 模型自停 + turn 内 steer + yolo（`never` + `danger_full_access`） | 结构性（R2B） |
| **工具** | 隐式两类（patch / command），参数来自自由 JSON | 显式注册表 + JSON Schema + 并行安全标注 + 结果截断 | 结构性（R2） |
| **编辑** | 全文件覆盖 | `apply_patch` 上下文补丁 + `turn_diff_tracker` 变更追踪 | 结构性（R2/R7） |
| **观察** | 无回灌 | 全量回灌 + 截断元数据 + spill-to-file | 结构性（R2） |
| **调度** | FIFO + switch | TaskKind + 审批状态机 + 明确生命周期事件 | 结构性（R4） |
| **门禁** | 记录型判决 | 决策对象（`ReviewDecision`）+ 强制隔离评审（guardian） | 结构性（R4/R8） |
| **证据** | LLM 自报 | 真实 exec 输出 + rollout 事件流 | 结构性（R3） |
| **上下文** | 静态拼接、静默截断 | 分层 world state + 差量更新 + 压缩 | 结构性（R5） |
| **指令** | TS 里硬编码 26 段 prompt | `AGENTS.md` 分层 + skills + 项目文档预算 | 机制性（R5） |
| **安全** | 容器 flag 基线 | 权限档位 + 命令策略 + 网络策略 + 审批 | 结构性（R6） |
| **持久化** | blob 覆盖 + 行级双写 | 事件溯源 rollout + 投影 | 结构性（R7） |
| **拓扑** | 固定瀑布 26 角色 | 动态 spawn/wait/send + 角色契约 + 独立预算 | 结构性（R8） |

---

## 5. 缺陷台账

严重度：**S1** 使核心能力不成立 / **S2** 使结果不可信或不稳定 / **S3** 工程债与可维护性。

### 5.1 执行模型（A）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D01 | 每角色只发一次 LLM 请求，输出 JSON 后批量执行，无工具循环 | `pipelineEngine.ts:1168-1252` | S1 无法完成任何需要迭代的编码/调试任务 | R2 |
| D02 | 模型无法读取工作区文件内容（只有文件名 + 6 文件前 25 行 + 2400 字符总额） | `store.ts:922-939`、`pipelineEngine.ts:1143-1160` | S1 编码类角色只能盲写 | R2 |
| D03 | 写入恒为全文件覆盖（`applyPatch(path, '', content, …)`），`fileStore` 已支持的 `search_block` 精确替换完全未被使用 | `store.ts:954-961`、`fileStore.ts:307-353` | S1 长文件受 `max_tokens` 截断即被静默截断损坏；覆盖手工修改 | R2 |
| D04 | 任何 command 非零退出或 patch 失败立即 `throw` → `pauseOnFailure` → 整条流水线暂停 | `pipelineEngine.ts:1217-1219`、`1237-1244`、`1462-1470` | S1 无自修复能力，一次 typo 即中断 | R2 |
| D05 | 工具输出无截断策略；失败只回传 `tail.slice(-600)`，成功回传的前 600 字符不带截断元数据 | `pipelineEngine.ts:1128-1131`、`1238` | S2 长时间训练日志会污染上下文或丢失关键错误 | R2 |
| D06 | 无单步墙钟预算、无工具调用次数上限、无重复调用（no-progress）检测 | 全文仅 `max_total_agent_calls`（`1423`） | S2 循环失控时只能靠人工 kill | R2 |
| D07 | 取消不中断在飞请求：`cancel` 只置状态，`AbortSignal` 未进入任何 fetch；generation 检查发生在 await **之后** | `pipelineEngine.ts:1343`、`1527-1531`、`llmClient.ts:239-241` | S2 取消后仍继续烧钱并可能落盘 | R1 |

### 5.2 控制面（B）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D08 | 流程定义 = 硬编码数组 + 200 行 `switch`，无声明式规格，无法单测 | `pipelineEngine.ts:146-174`、`787-987` | S2 任何流程改动都可能破坏既有分支 | R4 |
| D09 | 门禁不阻断：`spec_auditor` Failed 只返回判决、`ref_verifier` Failed 无动作、`meta_reviewer` Refine 无分支 | `883-885`、`973-975`、`965-972` | S1 最终产出可以在"审计失败"状态下标记为完成 | R4 |
| D10 | `result_comparator` 判 `NotBetter` 时不回滚工作区、不恢复 `h_best` | `918-937` | S1 无增益的改动会污染最终结果 | R4 |
| D11 | `subset_critic` 判 `Bad` 只把 `seed_ideas[0]` 挪进 `eliminated_ideas`，队列仍继续 `fullset_coder` | `854-863` | S1 被否决的想法照旧进入下游 | R4 |
| D12 | 循环计数器为 run 级全局字典，无 per-idea 作用域，第二个想法预算被前一个消耗 | `793`、`856-859`、`868-871` | S2 多想法探索不可用 | R4 |
| D13 | 14 个 budget 字段仅 5 个生效 | `DEFAULT_BUDGET:25-40` vs 6 处引用 | S1 配置中心在骗用户 | R4 |
| D14 | `pendingQueue.shift()` 在 try 内先移除节点，失败路径不归还；`retry` 才 unshift | `1306`、`1540-1566` | S2 崩溃/异常可能永久丢步 | R4 |
| D15 | 无 per-node attempt 记录，无法断点续跑与"这一步试了几次"审计 | 无 `pipeline_attempts` 表 | S2 重启后无法判断哪步是半成品 | R4/R7 |
| D16 | `h_best` 是单对象，无法承载 `n_seed`/`n_k`/`h_best` 多候选 | `state.h_best:353`、`894-905` | S1 多想法架构只是参数装饰 | R4 |
| D17 | 阶段切换靠"当前步 stage ≠ 上一步 stage"推断，无阶段入口/出口契约 | `1311-1323` | S3 阶段状态与真实进度可能不一致 | R4 |

### 5.3 证据链（C）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D18 | 指标值直接取自 LLM 的 JSON（`primary_metric_value`） | `837-850` | S1 幻觉数字直接成为状态与论文数据 | R3 |
| D19 | 严格比较用两个来自不同角色、无协议校验的自报数字 | `919-936` | S1 `strictly_better` 判定无意义 | R3 |
| D20 | CoE 报告由被审计方自述构造（`ablation_metrics`/`citation_checks`/`method_code_alignments` 全来自同一份 JSON） | `989-1079` | S1 审计器自己给自己发合格证 | R3 |
| D21 | 引用核验 `verified` 默认 `true`（fail-open） | `1047` | S1 虚构引用默认通过 | R3 |
| D22 | 指标无血缘（无 git sha / 配置哈希 / seed / 产出 attempt） | 无相关字段 | S1 论文数字不可复现、不可反驳 | R3 |
| D23 | 论文正文数字与实验记录之间无强制对齐 | 无实现 | S1 写作阶段可自由编造 | R3 |

### 5.4 上下文与成本（D）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D24 | 无 token 计量、无窗口管理、无压缩；上下文靠静默 `slice()` | `1125-1133`、`1750-1756` | S1 长流程必然爆窗或丢关键信息 | R5 |
| D25 | 上下文装配信息贫乏（见 §2.3），且截断不告知模型 | 同上 | S1 | R2/R5 |
| D26 | 无项目级指令层（无 `AGENTS.md` 等价物），规则只存在于 system prompt 字符串 | `roles.ts:42-361` | S2 无法沉淀"这个项目的踩坑经验" | R5 |
| D27 | 26 段 prompt 硬编码在 TS，不可版本化、不可按项目覆盖、无法 diff 评审 | 同上 | S3 prompt 改动无法被 review | R5 |
| D28 | 无成本/用量上限，只有调用次数上限 | `1423` | S2 一次 run 可能无声烧掉大量额度 | R5 |

### 5.5 可靠性（E）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D29 | 无重试、无退避、无 `Retry-After` 处理；`!resp.ok` 直接 throw | `llmClient.ts:311-313` | S1 一次 429/超时即暂停整条流水线 | R1 |
| D30 | 结构化输出靠正则与花括号切片；解析失败时 `parsedJson=null` 仍判定"步骤成功"并跳过所有状态更新 | `364-389`、`1255-1260`、`982-986` | S1 静默的数据损坏 | R1 |
| D31 | Anthropic 路径非流式，`onToken` 一次性回调，无工具支持 | `246-282` | S2 进度条失真、无法工具调用 | R1 |
| D32 | `extra_params` 直接并入 OpenAI 载荷，无白名单 | `286` | S2 用户配置可覆盖 `messages`/`model` | R1 |
| D33 | 无端点级运行时故障转移：仅在端点被**停用**时于绑定层回退，调用失败（429/5xx/超时）不会切端点 | `store.ts:1585-1646`（`enabled !== false` 判定 + `findEnabledFallbackProfile`） | S2 单端点抖动即全线停顿 | R1 |
| D34 | 后端 TypeScript 从未被类型检查：`typecheck` 只覆盖 `frontend/src` | `package.json:8-10`、`frontend/tsconfig.json` `include` | S3 大量类型错误只能靠运行时发现 | R1 |
| D35 | 无任何自动化测试与 CI | 全仓无 `*.test.ts` | S3 每轮重构都是盲改 | R1 |

### 5.6 安全与策略（F）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D36 | 无命令策略：模型给的任意字符串直接 `docker exec` | `pipelineEngine.ts:1231-1235`、`store.ts:983-1007` | S1 prompt 注入即可在容器内为所欲为 | R6 |
| D37 | 无角色权限档位（只读/可写/联网），26 角色权限完全相同 | `roles.ts` 无相关字段 | S1 写作角色也能 `rm -rf` | R6 |
| D38 | `/share` 以 `:rw` 挂载到每个项目容器 | `dockerRuntime.ts:291-292` | S2 跨项目缓存投毒/污染 | R6 |
| D39 | 无审批/沙箱档位抽象：既没有 Codex 的 `Never`（拒绝即回灌模型）语义，也没有 `Granular` 可选档；现状是"无策略直通"与"无档位可切"并存 | `roles.ts` 无档位字段；`pipelineEngine.ts:1231-1235` 直接执行 | S2（yolo 目标下从 S1 降级：默认不打断，但仍需可切档与审计） | R2B/R6 |
| D40 | 无网络域白名单，出网仅受代理环境变量约束 | `dockerRuntime.ts:85-111` | S2 数据外泄与不可控下载 | R6 |

### 5.7 可观测与持久化（G）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D41 | 无工具调用级结构化记录（只有塞在 `step.output.container_exec_results` 里的 blob） | `1267-1271` | S2 无法回答"这一步到底执行了什么" | R7 |
| D42 | 状态双写：250ms 去抖整块覆盖 `state_json` + 行级 steps/logs/events，两套真相可能不一致 | `store.ts:242-257`、`db.ts:232-301` | S2 崩溃后状态撕裂 | R7 |
| D43 | 无事件溯源/回放能力，无法复现某次 run 的决策路径 | 无实现 | S2 失败无法归因 | R7 |
| D44 | 无变更追踪（跨步骤累计 diff），回滚只能靠整库 git reset | `fileStore.ts:522-545` | S2 评审与审计看不到"改了什么" | R7 |

### 5.8 拓扑（H）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D45 | 26 角色固定瀑布，无动态派生、无并行分支、无子 Agent 预算隔离 | `INITIAL_QUEUE:146-174` | S1 无法并行探索多想法 | R8 |
| D46 | 无角色能力契约（同 prompt 不同行为的唯一差别是字符串） | `roles.ts` | S2 无法约束"这个角色只能用这些工具" | R8 |
| D47 | 评审者与作者共享同一上下文与同一模型绑定，自评偏差无隔离 | `938-964` | S1 评审分数不可信 | R8 |
| D48 | 无跨 run 项目记忆（worked/failed 经验不沉淀） | 无实现 | S2 每次都从零踩坑 | R8 |

### 5.9 运行形态（I）

| ID | 缺陷 | 证据 | 影响 | 轮次 |
| --- | --- | --- | --- | --- |
| D49 | 无 goal 层：run 只有 `title`/`problem_statement`，没有 objective 状态机、没有 token/时间预算与用量、没有宿主可判定的完成条件 | `pipelineEngine.ts:100-131`（`PipelineRecord` 字段）、`DEFAULT_BUDGET:25-40`（无 token/time 预算） | S1 无法表达"跑到达成为止"，只能"按队列走完" | R2B |
| D50 | Agent 不能自停：单步必须一次采样吐出结构化 JSON（末尾 JSON 块），模型没有"说完了就停"的表达权 | `pipelineEngine.ts:1168-1189`、`extractJsonObject`（`llmClient.ts:364-389`） | S1 与 Codex 的"模型自停"形态根本不同；长任务必然被 `max_tokens` 截断 | R2B |
| D51 | 无 steer 通道：`chatWithStep` 是无工具、无工作区、无状态回写的旁路聊天（还把 `output` 截到 3500 字符） | `pipelineEngine.ts:1703-1830`、`1750-1760` | S1 手动模式的"多轮交互"不能继续干活，只能聊天 | R2B |
| D52 | 模式语义与 Codex 不同构：`auto` = 固定队列推进（非 goal 驱动）；`manual` = 每步暂停但无 plan/批准语义；两者共用同一"一次性 JSON"内核 | `pipelineEngine.ts:1429-1458`（`awaiting_review` 分支） | S1 无法映射到 Codex 的 goal/yolo/steer 心智模型 | R2B |

> 编号说明：台账共 52 条（D01–D52）。D49–D52 为"运行形态对齐 Codex"新增，见 [round-02b-agent-runtime-parity.md](./round-02b-agent-runtime-parity.md)。

---

## 6. 优先级矩阵

严重度 × 修复成本：

```
影响 ▲
 S1  │ D02 D03 D01 D04 │ D09 D10 D11 D16 │ D18 D20 D22 │ D45 D47
     │ D34 D35(→R1)    │ D13 D49 D50 D52 │ D21 D24     │
     │                 │ D51(→R2B)       │             │
     ├─────────────────┼─────────────────┼─────────────┼────────────
 S2  │ D05 D06 D07     │ D08 D12 D14 D15 │ D19 D26 D28 │ D38 D39 D40
     │                 │ D17             │ D29 D30 D31 │ D41 D42 D43
     │                 │                 │ D32 D33     │ D44 D46 D48
     ├─────────────────┼─────────────────┼─────────────┼────────────
 S3  │                 │ D27             │             │
     └─────────────────┴─────────────────┴─────────────┴────────────
        低              中                中高           高       成本 ►
        (R1/R2)        (R2B/R4)         (R5/R3)        (R6/R7/R8)
```

执行建议：**先做 S1 且成本低的**（R1 把 D29/D30/D34/D35 一次解决），再做 S1 高成本的（R2 工具循环 + R2B 运行形态——这两轮一起才把"Agent 会不会干活、像不像 Codex"解决掉），R3 紧随其后（否则新能力会用来生产更多不可信数字）。

---

## 7. 改动前先建立基线（建议在 R1 之前花 30 分钟）

为了让后续每轮有可比性，先在**未改动**代码上记录以下数字（写进 `docs/agent-optimization/baseline.md`）：

1. 一次完整 run 的 `total_agent_calls` 与总耗时（现有 UI 可见）。
2. 一次 `baseline_coder` 步骤的 prompt 字符长度（在 `pushLog` 的 `[真实模型] 调用` 行前后加临时打印，或直接在 `runLiveStep` 里 `console.log(userPrompt.length)`）。
3. 一次 run 中因 `throw` 导致 `pauseOnFailure` 的次数（查 `pipeline_logs` 里 `level='error'` 的行数）。
4. `pipeline_steps.output` 的平均字节数（`SELECT avg(length(output_json)) FROM pipeline_steps`）。
5. 一次 run 实际产生了几个不同的 idea（`state_json` 里 `seed_ideas` / `good_ideas` / `eliminated_ideas` 的长度）。

这些数字是 R1–R8 的验收对照物。**没有基线的优化不可验收。**
