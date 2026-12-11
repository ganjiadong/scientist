# Round 4 · 控制面：声明式流程、真门禁、作用域与断点

> 依赖：R2（结构化判决 + 工具记录）、R3（`compareMetrics`、`metric_ledger`）。
> 覆盖缺陷：D08、D09、D10、D11、D12、D13、D14、D15、D16、D17。
> 参考 Codex：`codex-rs/core/src/state/turn.rs`（`TaskKind`）、`codex-rs/core/src/tasks/{regular,review,compact}.rs`（任务生命周期分离）、`codex-rs/core/src/session/command_approval.rs`、`codex-rs/core/src/guardian/decision.rs`（决策对象）、`codex-rs/core/src/tools/lifecycle.rs`（工具生命周期事件）。
> **R2B 修订**：节点边界语义由"模式"决定（`auto` 连续执行 / `manual` 每节点 `awaiting_review`），解释器入口先看 goal 状态。详见 [round-02b-agent-runtime-parity.md](./round-02b-agent-runtime-parity.md) §8.1 与本文件 §3.12。

---

## 1. 目标

把"21 元素数组 + 200 行 switch + 前插分支"换成**可声明、可单测、可恢复**的状态机。

三个必须达到的效果：

1. 每个判决都有**明确且被强制执行**的转移（D09、D10、D11）。
2. 配置中心里的每个 budget 字段都真的生效，否则从 UI 里删掉（D13）。
3. 循环作用域按"想法"计，崩溃可断点续跑（D12、D14、D15、D16）。

## 2. 非目标

- 不做多想法**并行**执行（R8 做）。本轮多个 idea 是**串行**遍历，但作用域与预算已经分开。
- 不改角色 prompt 内容（R5 做）。
- 不改持久化模型（R7 做）。本轮仍写 `state_json`，只是新增 attempt 表。

---

## 3. 设计

### 3.1 为什么不能用"数组 + switch"继续改

现状的转移逻辑分散在 `applyLiveOutputToState` 的 8 个 `case` 里，且**判决与转移耦合**。后果：

- `spec_auditor` 判 Failed 时 `return { verdict }`（pipelineEngine.ts:883-885），没人消费这个 verdict → 流程继续（D09）。
- `result_comparator` 判 NotBetter 时只写 `state.comparison`（918-937），没有回滚动作（D10）。
- `subset_critic` 判 Bad 时只挪动 `seed_ideas[0]`（860-863），队列里 `fullset_coder` 照旧执行（D11）。

这些不是"漏写 if"，而是**缺少一个显式的转移表**。加 if 只会让 switch 更长且更难测。

### 3.2 声明式模型

新增 `server/pipeline/workflow.ts`：

```ts
export type PipelineStatusExt = 'completed' | 'failed' | 'cancelled' | 'no_improvement' | 'budget_exhausted'

export interface WorkflowNodeSpec {
  node_id: string                    // 唯一，等于角色 id（历史兼容）
  role_id: string
  stage: number
  scope: 'run' | 'idea'              // 作用域决定循环计数与产物隔离
  gate?: string                      // GateRegistry 中的 key；无 gate 则默认 next
  loop?: { id: string; max_rounds_budget: keyof PipelineBudgetConfig }
  produces?: string[]                // 声明产出（用于 inputs 校验与 UI）
  requires?: string[]                // 需要哪些上游产出，缺失则不 ready
}

export interface WorkflowSpec {
  version: 2
  entry: string
  nodes: Record<string, WorkflowNodeSpec>
  /** 静态后继；带 gate 的节点由 gate 决定，这里的 static next 仅作 gate 缺省 */
  next: Record<string, string[]>
  gates: Record<string, GateKey>
  /** 汇合节点：多个上游完成后才 ready */
  joins: Record<string, { from: string[]; mode: 'all' | 'any' }>
}

export type Transition =
  | { kind: 'goto'; nodes: string[]; reason: string }
  | { kind: 'loop_back'; to: string; loop_id: string; reason: string }
  | { kind: 'eliminate_scope'; scope_id: string; reason: string }
  | { kind: 'end'; status: PipelineStatusExt; reason: string }
  | { kind: 'block_goal'; reason: string; needs: string }   // R2B：模型声明阻塞且宿主校验通过
```

- **节点 = 角色**，`node_id === role_id`，保证 `pipeline_steps.role_id` 语义不变、前端不用改。
- **转移 = 纯函数**：`gate(ctx: GateContext): Transition`。`GateContext` 包含：`verdict`、`parsedPayload`、`loops`（已按作用域分区）、`metrics`、`budget`、`attempt`。
- 解释器 `server/pipeline/interpreter.ts`：

```
async step(run):
  ctx = buildGateContext(run)
  ready = computeReady(run, ctx)             // 依据 next / joins / requires
  if ready.length === 0:
      → 若所有 scope 结束 → end('completed') / end('no_improvement')
      → 否则 end('failed', '无可执行节点（图不连通）')
  node = pickReady(ready, run)               // 确定性：按 spec 中声明顺序
  attempt = beginAttempt(run, node)          // §3.6
  result = await runNode(run, node)          // 调用 R2 的 runAgentStep
  transition = evaluateGate(node, result, ctx)
  commitAttempt(run, attempt, result, transition)
  applyTransition(run, transition)
```

**关键约束**：`applyTransition` 是唯一修改 `pendingQueue`/`current_role` 的地方；`runNode` 不得触碰流程状态。这样 R2 的 Agent 循环与流程控制彻底解耦，两边都能单测。

### 3.3 门禁真值表（本轮的核心交付物）

下表即为 `workflow.ts` 里的 gate 实现依据，**逐行都要有对应单测**。

约定：`n_eng = budget.n_eng`，`L.loop_id` 表示该 loop 在当前 scope 的已用轮数。

#### Stage 1

| 节点 | 判决/条件 | 转移 |
| --- | --- | --- |
| `limitation_extractor` | 总是 | `goto [limitation_verifier]` |
| `limitation_verifier` | `Verified` | `goto [idea_generator]` |
| | `NeedsRevision` 且 `L.limitation < max_limitation_rounds` | `loop_back to limitation_extractor` |
| | `NeedsRevision` 且轮次用尽 | `end failed: 局限未通过校验` |
| `idea_generator` | 产出 `ideas.length > 0` | `goto [novelty_checker]` |
| | `ideas` 为空 | `end failed: 未生成候选想法` |
| `novelty_checker` | 至少 1 个想法 `novelty_score >= threshold` | 按分数降序截取 `n_seed` 个 → `goto [baseline_coder]`（`baseline_coder` 是 `scope:'run'`，只执行一次） |
| | 全部低于阈值 | `end no_improvement: 无足够新颖的种子想法` |

#### Stage 2（`scope: 'idea'`）

| 节点 | 判决/条件 | 转移 |
| --- | --- | --- |
| `baseline_coder` | 完成且有 baseline metric | `goto` 所有 seed idea 的 `subset_coder`（串行，按 `idea_id` 排序） |
| | 无 metric | `end failed: 基线未产出指标` |
| `subset_coder` | 总是 | `goto [subset_critic]` |
| `subset_critic` | `Good` | `goto [fullset_coder]` |
| | `Engineer` 且 `L.eng_subset < n_eng` | `loop_back to subset_engineer`（`subset_engineer` → 再回 `subset_critic`） |
| | `Engineer` 且轮次用尽 | 视为 `Bad` |
| | `Bad` | `eliminate_scope(idea)` → 该 idea 后续节点全部跳过；若还有未尝试 idea → 下一个 idea 的 `subset_coder`；否则 → Stage 3 汇合 |
| `fullset_coder` | 总是 | `goto [fullset_critic]` |
| `fullset_critic` | `Good` | `goto [spec_auditor]` |
| | `Engineer` 且 `L.eng_full < n_eng` | `loop_back to fullset_engineer` |
| | 用尽 / `Bad` | `eliminate_scope(idea)` |
| `spec_auditor` | `Passed` | 该 idea 标记 `good`，进入 Stage 3 汇合 |
| | `Failed` 且 `L.eng_spec < n_eng` | `loop_back to fullset_engineer`（必须重跑 `fullset_critic`） |
| | 用尽 | `eliminate_scope(idea)` |

> 注：`fullset_engineer` 的回跳目标由来源决定（来自 `fullset_critic` 则回 `fullset_critic`，来自 `spec_auditor` 则回 `fullset_critic`→`spec_auditor`）。实现上给 `loop_back` 增加 `resume_chain: string[]` 字段，避免"修完不知道还要再审计"。

#### Stage 3（`scope: 'run'`）

| 节点 | 判决/条件 | 转移 |
| --- | --- | --- |
| `idea_evolver` | `L.evolve < max_evolve_rounds` 且 `good_ideas.length < target_good_ideas` | 产生 `n_k` 个新 idea + 保留 `n_e` 个未测种子 → `goto` 新 idea 批次的 `subset_coder`（`scope:'idea'`） |
| | 已达 `target_good_ideas` 或轮次用尽 | `goto [idea_selector]` |
| `idea_selector` | 选出 `h_best` 个（本轮 `h_best` 变为**数组**，长度即配置值） | `goto` 每个选中 idea 的 `ablation_planner` |

#### Stage 4（`scope: 'idea'`，仅对 h_best 内的 idea）

| 节点 | 判决/条件 | 转移 |
| --- | --- | --- |
| `ablation_planner` | 产出 `experiments.length > 0` | `goto [ablation_coder]` |
| `ablation_coder` | 总是 | `goto [ablation_critic]` |
| `ablation_critic` | `Good` | `goto [result_comparator]` |
| | `Refine` 且 `L.ablation_refine < 1` | `loop_back to fullset_engineer` → 再 `ablation_coder` |
| | `Refine` 用尽 | 保留原结果，标记 `idea.refined=false`，`goto [result_comparator]` |
| `result_comparator` | `StrictlyBetter` | 采纳：更新该 idea 的 `best_git_sha` / `best_metrics` → Stage 5 汇合 |
| | `NotBetter` | **`rollback_to(best_git_sha)`**（§3.7），恢复 `best_metrics` → Stage 5 汇合 |
| | `Invalid`（协议不一致，R3） | `loop_back to ablation_coder`（要求重跑同协议评测），`L.protocol_retry < 2`；用尽 → `eliminate_scope` |

#### Stage 5（`scope: 'run'`）

| 节点 | 判决/条件 | 转移 |
| --- | --- | --- |
| `initial_drafter` | 产出 `sections` 非空 | `goto [peer_reviewer]` |
| `peer_reviewer` | `score >= review_accept_threshold` 且 `verdict === 'Accept'` | `goto [meta_reviewer]` |
| | 否则且 `L.peer_review < n_peer` | `goto [rebuttal_planner, rebuttal_coder, paper_enhancer, peer_reviewer]`（链式） |
| | 否则 | `goto [meta_reviewer]` 并标记 `low_score=true`（元评审必须看到这一点） |
| `rebuttal_planner` / `rebuttal_coder` / `paper_enhancer` | 总是 | 按链式后继 |

#### Stage 6（`scope: 'run'`）

| 节点 | 判决/条件 | 转移 |
| --- | --- | --- |
| `meta_reviewer` | `Accept` | `goto [ref_verifier, method_code_auditor]`（两节点并行 ready，`join all`） |
| | `Refine` 且 `L.meta_review < n_meta` | `goto [paper_enhancer]` → 再 `peer_reviewer` → `meta_reviewer` |
| | `Refine` 用尽 | `end no_improvement: 元评审持续要求精修` |
| `ref_verifier` | `Passed`（R3 的 fail-closed 语义） | join |
| | `Failed` 且 `L.ref_retry < n_meta` | `loop_back to paper_enhancer`（要求改写引用） |
| | 用尽 | `end failed: 引用未通过核验` |
| `method_code_auditor` | `integrity_passed`（R3 计算得出） | join → `end completed` |
| | 未通过且 `L.integrity_retry < n_eng` | `loop_back to fullset_engineer` → 重跑审计 |
| | 用尽 | `end failed: 方法-代码一致性未通过` |

**表格落地方式**：把上表写成 `server/pipeline/gates.ts` 里的 `GateRegistry`，每个 gate 一个纯函数，并在 `gates.test.ts` 里用一张 `[node, verdict, loops, expectedTransition]` 的表驱动测试逐行覆盖。**没有对应测试行的 gate 不允许合并。**

### 3.4 循环作用域（D12）

```ts
export interface LoopCounters {
  // key = `${loop_id}::${scope_key}`，scope_key = idea_id 或 '__run__'
  [key: string]: number
}
```

- `loop_back` 自增对应 key，**不再用 run 级全局字典**。
- 迁移：旧 run 的 `state.loops`（扁平）在 `loadSerialized` 时映射为 `limitation::__run__`、`peer_review::__run__`、`meta_review::__run__` 等，保持旧 run 可续跑。
- UI 展示："当前想法 idea_3 · 子集精修 1/2 轮"。

### 3.5 多候选（D16）

- `state.h_best` 从对象改为 `h_best_list: IdeaRef[]`（保留 `h_best` 字段指向第一个，兼容旧前端与旧逻辑）。
- `state.good_ideas` 增加 `idea_id` / `scope_state`：

```ts
interface IdeaScopeState {
  idea_id: string
  title: string
  status: 'seed' | 'coding' | 'good' | 'ablation' | 'selected' | 'eliminated' | 'documented'
  eliminate_reason?: string
  best_git_sha?: string
  best_metrics?: MetricRecord[]      // R3 的类型
  loops: LoopCounters                 // per-idea
}
```

- `eliminate_scope` 只把该 idea 的 `status` 置为 `eliminated`，**不**改动其他 idea。
- 下游节点执行前检查 `requires`：例如 `ablation_planner` 的 `requires: ['idea_scope.selected']`。

### 3.6 Attempt 记录与断点续跑（D14、D15）

新表：

```sql
CREATE TABLE IF NOT EXISTS pipeline_attempts (
  attempt_id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  status TEXT NOT NULL,            -- running | succeeded | failed | interrupted | superseded
  started_at TEXT NOT NULL,
  finished_at TEXT,
  error TEXT,
  transition_json TEXT,            -- 提交的转移（审计用）
  step_id TEXT,                    -- 成功后关联的 pipeline_steps
  git_sha_before TEXT,
  git_sha_after TEXT,
  tool_call_count INTEGER DEFAULT 0,
  usage_json TEXT,
  FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_attempts_pipe ON pipeline_attempts(pipeline_id, started_at);
```

规则：

1. `beginAttempt` **先写库**（status=running）再执行节点。这是 D14 的正解：崩溃后能知道"哪一步开了没关"。
2. `commitAttempt` 在同一次事务里写 attempt 完成态 + `pipeline_steps` 行 + 状态快照。
3. 启动 `loadSerialized` 时：把所有 `status='running'` 的 attempt 标为 `interrupted`，并**不**自动重跑——交由 `control('resume'/'retry')` 决定。
4. `retry` 的语义改为：为该 `(node_id, scope_key)` 新建 attempt（`attempt_no+1`），而不是 `pendingQueue.unshift`。
5. `pendingQueue` 保留但降级为"解释器缓存"，可随时从 `state + spec` 重算。**重算函数 `computeReady` 必须是纯函数**，并有"从零重算 === 增量维护"的一致性测试。

### 3.7 回滚（D10）

`rollback_to(sha)` 复用 `DiskFileWorkspace` 已有的 git 能力（fileStore.ts:522-545 的 `reset --hard` + `checkout`）：

```
rollback_to(run, sha, reason):
  ws = taskWorkspace(run.id)
  before = ws.currentHead()
  ws.restoreToSha(sha)                       // 已存在
  recordAttemptNote('rollback', {from: before, to: sha, reason})
  pushEvent('workspace_rolled_back', {...})
  pushLog('warn', `工作区回滚 ${before.slice(0,8)} → ${sha.slice(0,8)}（${reason}）`)
```

注意：回滚会丢掉 `result_comparator` 之后、下一次 patch 之前的任何手工改动。因此：
- 只在 `NotBetter` / `Invalid` 用尽 / `eliminate_scope` 三处调用。
- 回滚前把当前 HEAD 记录到 attempt 的 `git_sha_after`，保证"被丢弃的尝试"可追溯（不要 `git branch -D` 掉）。
- 更安全的做法：`git tag pf_discarded_<attempt_id>`，R7 的回放会用到。

### 3.8 预算全量生效（D13）

| budget 字段 | 使用点 |
| --- | --- |
| `max_limitation_rounds` | `limitation_verifier` gate |
| `n_seed` | `novelty_checker` gate（截取种子数） |
| `n_eng` | `subset_critic` / `fullset_critic` / `spec_auditor` / `method_code_auditor` gate |
| `n_0` | seed idea 的初始尝试次数上限（Stage 2 对同一 idea 的最大进入次数） |
| `max_evolve_rounds` | `idea_evolver` gate |
| `n_k` / `n_e` | `idea_evolver` 产出规模 |
| `target_good_ideas` | `idea_evolver` 提前退出条件 |
| `h_best` | `idea_selector` 选出数量 |
| `n_abl` | `ablation_planner` 要求的消融实验条数（写入 instruction 与校验） |
| `review_accept_threshold` / `n_peer` | `peer_reviewer` gate |
| `n_meta` | `meta_reviewer` / `ref_verifier` gate |
| `max_total_agent_calls` | 解释器入口统一检查（保留） |

加一个**覆盖率测试**：`budgetCoverage.test.ts` 用 `Object.keys(DEFAULT_BUDGET)` 遍历，断言每个 key 在 `server/pipeline/` 目录下至少被引用一次（通过静态字符串扫描实现，简单粗暴但有效）。未使用的 key 必须从 `PipelineBudgetConfig` 与配置中心 UI 中删除，二选一。

### 3.9 阶段契约（D17）

- `stage_status` 不再由"上一步 stage 不同"推断（pipelineEngine.ts:1311-1323）。
- 改为：`WorkflowSpec` 显式声明 `stage`，解释器在**进入该 stage 的第一个节点**时置 `running`，在**该 stage 所有节点都不可达**时置 `completed`。
- 提供 `computeStageStatus(run, spec): Record<string, 'pending'|'running'|'completed'|'skipped'>` 纯函数 + 测试。

### 3.10 兼容与迁移

- `pipelines` 表新增 `workflow_version INTEGER DEFAULT 1`。
- `loadSerialized`：
  - `workflow_version === 1` → 用 legacy 解释器（即现有 `runOneStep`），**只允许继续/取消，不允许新建**。
  - 新建 run → `workflow_version = 2`，走新解释器。
- 前端：`PipelineView` 新增 `workflow_version`，UI 对 v1 run 显示"旧流程（只读推进）"标签。
- 旧 v1 run 跑完后（或用户手动"迁移到新流程"）可写一次 `workflow_version=2` + `computeReady` 重算，但要显式确认——**不要自动迁移**，避免历史记录被误改。

### 3.11 事件

| 事件 | 载荷 |
| --- | --- |
| `node_ready` | `{node_id, scope_key, reason}` |
| `attempt_started` | `{attempt_id, node_id, scope_key, attempt_no}` |
| `gate_evaluated` | `{node_id, verdict, transition_kind, reason}` |
| `scope_eliminated` | `{idea_id, reason}` |
| `workspace_rolled_back` | `{from_sha, to_sha, reason}` |
| `pipeline_budget_exhausted` | `{budget_key, limit}` |

### 3.12 goal 状态与节点边界（R2B 修订）

`step()` 的入口顺序改为：

```
1. 若 goal.status !== 'active' → 直接结束 run（complete / blocked / budget_exhausted），不再 computeReady
2. ready = computeReady(...)      // 不变
3. node = pickReady(...)          // 不变
4. attempt = beginAttempt(...)    // 不变
5. result = await runNode(...)    // R2B 之后这里是"自停循环"，可能包含多次 steer 重开
6. transition = evaluateGate(...) // 不变
7. commitAttempt + applyTransition
8. 若 execution_mode === 'manual' → 进入 awaiting_review（暂不执行 transition 的 goto，
   等用户 advance 才真正跳转）；若 'auto' → 立即按 transition 继续
```

三个要点：

1. **门禁表（§3.3）不变**：goal 决定"整个 run 何时停"，gate 决定"这一步往哪走"，两者正交。
2. **手动模式的暂停点在节点边界**，不在工具调用中间——所以它仍然是 yolo（执行中不打断），只是"每节点结束等用户点头"。这点必须在实现时守住，否则会退回成"命令级挂起"。
3. 手动模式下 `transition` 的 `goto` 延后到 `advance`；但 `loop_back` / `eliminate_scope` 立即记录（它们不改变"用户正在审阅的这一步"）。

#### 与 attempt 的关系

- 手动模式 `awaiting_review` **不结束 attempt**：用户持续追问时复用同一 attempt（保留 tool 历史与 plan），这才叫"多轮交互"。
- `advance` 才 `commitAttempt`（写 `pipeline_steps` 一行）。因此一个节点可能跨越多轮对话，但只产生一行 step。
- 用户长时间不操作（默认 24h）→ attempt 标 `interrupted`，run 进 `paused`（避免僵尸 attempt 堆积）。

---

## 4. 任务清单

- [ ] 4.1 `server/pipeline/workflow.ts`（spec 类型 + v2 图定义，26 节点全部声明）。
- [ ] 4.2 `server/pipeline/gates.ts`（§3.3 全表实现）。
- [ ] 4.3 `server/pipeline/interpreter.ts`（`step` / `computeReady` / `computeStageStatus` / `applyTransition`）。
- [ ] 4.4 `pipeline_attempts` 表 + `beginAttempt` / `commitAttempt` / 启动期 reconcile。
- [ ] 4.5 `LoopCounters` 作用域化 + 旧 `state.loops` 迁移映射。
- [ ] 4.6 `IdeaScopeState` + `h_best_list` + `eliminate_scope`。
- [ ] 4.7 `rollback_to`（复用 fileStore git 能力）+ 丢弃标记。
- [ ] 4.8 预算全量接入 + `budgetCoverage.test.ts`。
- [ ] 4.9 `workflow_version` 分流；`loadSerialized`/`restart`/`control` 适配两套解释器。
- [ ] 4.10 `control('retry')` 语义改为新建 attempt。
- [ ] 4.11 事件（§3.11）+ 前端流程视图适配（节点/作用域/attempt）。
- [ ] 4.12 删除 `applyLiveOutputToState` 里的转移副作用（保留状态写入，转移交给 gate）。

---

## 5. 验收清单

### 5.1 自动化测试

| 测试 | 断言 |
| --- | --- |
| `gates.test.ts` | §3.3 全表逐行；缺行即失败 |
| `computeReady.test.ts` | 从零重算 === 增量维护（随机 100 个状态样本） |
| `attemptResume.test.ts` | 模拟"beginAttempt 后进程被杀"→ 启动后 attempt 为 `interrupted`、`computeReady` 仍给出同一节点、新建 attempt 后 `attempt_no=2` |
| `loopScope.test.ts` | 两个 idea 各自的 `eng_subset` 独立计数，互不影响 |
| `rollback.test.ts` | `NotBetter` → 工作区 HEAD 回到 `best_git_sha`；丢弃提交有 tag |
| `budgetCoverage.test.ts` | 每个 budget key 至少一处引用 |
| `stageStatus.test.ts` | 阶段 completed 判定正确；跳过的 idea 不计入 |

### 5.2 端到端（人工）

1. **多想法**：设 `n_seed=3, target_good_ideas=2` → 观察确实进入 3 个 idea 的 `subset_coder`；被 `Bad` 的 idea 不再进入 `fullset_coder`。
2. **门禁阻断**：构造 `spec_auditor` 判 Failed（在 instruction 里要求它输出 Failed）→ 应回 `fullset_engineer` 而非继续；轮次用尽后 idea 被 `eliminated`，run 最终 `no_improvement`/`failed` 而不是 `completed`。
3. **回滚**：让 `result_comparator` 判 NotBetter → 工作区回滚，`git log` 里能看到被丢弃的提交与 tag。
4. **崩溃恢复**：在 `fullset_coder` 执行中 `kill -9` 服务 → 重启后 run 为 `paused`，attempt 为 `interrupted`，`resume` 后从同一节点继续，`pipeline_steps` 无重复 step。
5. **预算生效**：把 `h_best` 设为 2、`n_abl` 设为 3 → 观察到 2 个 idea 进入消融、每个规划 3 条实验。（改前这些参数完全无效。）

---

## 6. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 新解释器与 R2 的循环耦合出 bug | `runNode` 与 `applyTransition` 严格分层；先做"v2 解释器 + 单节点直通"的骨架测试，再接真实 Agent |
| 旧 run 迁移丢状态 | v1 走 legacy 路径只读；迁移需用户显式确认 |
| 门禁过严导致 run 频繁 `failed` | 每个 gate 的"用尽"默认走 `no_improvement`（可交付半成品）而不是 `failed`，除非是完整性红线（引用/一致性） |
| 回滚误伤手工改动 | 只在三处调用 + 丢弃标记 + 事件可见 |

回滚点：`agent-opt/r4: control plane`。

---

## 7. 交付后给 R7/R8 的接口保证

- `pipeline_attempts` 是 R7 事件溯源的主键来源。
- `computeReady` / `computeStageStatus` 是纯函数，R7 可用它们做"从事件流重放状态"的等价性断言。
- `IdeaScopeState` 是 R8 并行分支的作用域单元（每个 idea 一个子 Agent + 独立 workspace）。
- `Transition` 是 R8 实现"动态派生"的扩展点（新增 `{kind:'spawn', scope_ids:string[]}`）。
