# Round 2B · Agent 运行形态与 Codex 对齐（goal + yolo + 自停 + steer）

> **逻辑位置：R2.5**（文件名用 `02b` 表示"紧接 R2 的增补轮"，避免重编号导致既有引用失效）。
> 覆盖缺陷：D49、D50、D51、D52（新增）、D39（档位抽象，与 R6 共担）。
> 依赖：R1（usage、AbortSignal、结构化输出）、R2（工具循环）。
> **本轮的产出会反向修订 R4（goal 与节点边界）、R6（审批档位）、R8（子 Agent 继承）**，见文末 §8。
> 参考 Codex：`protocol/src/protocol.rs`（`AskForApproval`、`ThreadGoal`、`ThreadGoalStatus`）、`protocol/src/config_types.rs`（`SandboxMode`、`ModeKind`）、`cli/src/doctor.rs`（yolo 定义）、`core/src/context/user_goal.rs`（goal 注入）、`core/src/tasks/regular.rs`（`run_turns` 续跑循环）、`core/src/session/input_queue.rs`（pending input）、`core/src/tools/handlers/plan.rs` + `plan_spec.rs`（`update_plan`）、`core/src/session/approved_plan.rs`。

---

## 1. 目标（用户要求的产品语义）

每个 Agent 的**运行形态**与 Codex 完全同构，只有两种模式：

| scientist 模式 | 等价的 Codex 形态 | 行为 |
| --- | --- | --- |
| **全自动** | Codex `goal` + `yolo` | 有目标（goal）驱动；approval=`never`、sandbox=`danger_full_access`；不打断、不弹窗；一直跑到 goal 达成 / 阻塞 / 预算耗尽 |
| **手动审阅** | Codex `yolo` + 多轮交互 | 同样是 yolo（执行中不打断）；**唯一区别**是每个节点（= 一个 turn 序列）结束时停下来，用户可继续多轮对话/追加指令，点"放行"才进入下一节点 |

关键结论：**两种模式的 Agent 内核完全相同**（同一个循环、同一套工具、同一 yolo 档位）。差别只在"宿主是否在节点边界暂停等待用户输入"，以及"用户输入是 steer 还是放行"。这与 Codex 的 `ApprovalPolicy`/`ModeKind` 正交设计一致。

本轮要消除的两个现有偏差：

- 现状 `auto` 是**固定队列推进**，不是 goal 驱动（模型没有"目标达成"的表达权，也没有 objective 状态）。
- 现状 `manual` 的"多轮交互"走 `chatWithStep`（pipelineEngine.ts:1703-1830）：**不带工具、不带工作区、不改流程状态**，是一次旁路聊天，与 Codex 的 turn 内 steer 完全不同构。

## 2. 非目标

- 不改六阶段业务语义与门禁（R4 负责；本轮只把"节点边界"与 goal 状态挂接，见 §8.1）。
- 不实现 Codex `ModeKind::Plan` 的完整"先出计划→用户批准→新线程执行"（`session/approved_plan.rs`）。我们用手动模式的"节点批准"作为等价物；完整 Plan 模式列为 Phase 2 可选项（§4.7）。
- 不做 granular 策略的细粒度体验优化（R6 只需支持枚举与语义，UI 可后置）。

---

## 3. Codex 事实基线（先抄事实，再抄设计）

以下全部来自本仓库 `codex/` 源码，实现时可直接对照。

### 3.1 yolo 的准确定义

`codex-rs/cli/src/doctor.rs:669-680`：

```rust
let approval_policy = if interactive.dangerously_bypass_approvals_and_sandbox {
    Some(AskForApproval::Never)
} else { interactive.approval_policy.map(Into::into) };
let sandbox_mode = if interactive.dangerously_bypass_approvals_and_sandbox {
    Some(codex_protocol::config_types::SandboxMode::DangerFullAccess)
} else { interactive.sandbox_mode.map(Into::into) };
```

→ **yolo = `AskForApproval::Never` + `SandboxMode::DangerFullAccess`**。这是两个独立维度，必须分别建模。

### 3.2 `Never` 的真实语义（最容易被误读的一条）

`codex-rs/protocol/src/protocol.rs:1185-1187`：

```rust
/// Never ask the user to approve commands. Failures are immediately returned
/// to the model, and never escalated to the user for approval.
Never,
```

→ **"不打断"不等于"不设限"**：策略仍然生效，被拒时**把失败原因作为工具结果回灌给模型**，由模型自己改道。这正是我们需要的 yolo 语义。

### 3.3 四档审批与三档沙箱

`protocol/src/protocol.rs:1165-1206`（`AskForApproval`）：

| 变体 | 语义 |
| --- | --- |
| `UnlessTrusted`（`untrusted`） | 未受信项目：除非显式 execpolicy 规则放行，命令都需批准 |
| `OnRequest`（`on-failure`，默认） | 模型自己决定何时请求批准 |
| `Granular(GranularApprovalConfig)` | 细粒度开关：`sandbox_approval`、`rules`、`skill_approval`、`request_permissions`、`mcp_elicitations`；为 `false` 时**自动拒绝而不是弹给用户** |
| `Never` | 从不询问；失败直接回灌模型 |

`protocol/src/config_types.rs:116-125`（`SandboxMode`）：`ReadOnly`（默认）/ `WorkspaceWrite` / `DangerFullAccess`。

### 3.4 goal 模型

`protocol/src/protocol.rs:4636-4676`：

```rust
pub enum ThreadGoalStatus { Active, Paused, Blocked, UsageLimited, BudgetLimited, Complete }

pub const MAX_THREAD_GOAL_OBJECTIVE_CHARS: usize = 4_000;

pub struct ThreadGoal {
    pub thread_id: ThreadId,
    pub objective: String,
    pub status: ThreadGoalStatus,
    pub token_budget: Option<i64>,
    pub tokens_used: i64,
    pub time_used_seconds: i64,
    pub created_at: i64,
    pub updated_at: i64,
}
```

→ goal 是**线程级持久对象**：目标文本 + 状态机 + token/时间预算与用量。

### 3.5 goal 如何进入模型上下文

`core/src/context/user_goal.rs:1-6` 的模块注释（信息密度很高，值得抄其思路）：

```rust
//! User-authored goal changes, separate from agent-created goals and runtime steering.
//! Host annotations establish provenance and objective completeness; text markers control visibility.
//! Oversized objectives are omitted whole so truncation cannot turn a restriction into a grant.
```

- 注入时用 host annotation 标记来源（`<codex_internal_context source="user_goal">`），只认**宿主标注**，不认"长得像"的文本 —— 防止模型伪造 goal 变更。
- `MAX_OBJECTIVE_BYTES = 700`：超长时**整条省略**并写明 `[objective omitted; exceeds the evidence limit]`，而不是截断。
  → 理由直接写在注释里：**截断可能把限制条件切掉，让"禁止 X"变成"允许 X"**。这条规则必须照搬到我们的 manifest/预算/指令注入上。

### 3.6 一个 turn 什么时候结束、什么时候继续

`core/src/tasks/regular.rs:154-179`：`run_turns` 是 `loop`，`run_turn` 返回后判断：

```
if terminal_error || budget exhausted || interrupt || !has_pending_input → 结束
else → next_input = [] 并再开一轮
```

→ **模型自停 + 有 pending input 就继续**。这就是"多轮交互"的机械基础。

### 3.7 pending input（steer）

`core/src/session/input_queue.rs` 提供 `has_pending_input` / `get_pending_input` / `clear_pending` / `drain_mailbox_input_items` 等；`turn.rs` 的注释明确"steer 可以在同一 turn 内重新打开采样"。

### 3.8 plan 工具

`core/src/tools/handlers/plan_spec.rs` + `plan.rs`：

```
update_plan({ explanation?: string, plan: [{ step: string, status: 'pending'|'in_progress'|'completed' }] })
→ 工具输出固定为 "Plan updated"
```

→ 这是 goal 模式下的进度载体：模型用结构化 plan 声明"我在哪一步、还剩什么"，宿主据此判断"是否可以结束"。

### 3.9 模式（ModeKind）

`protocol/src/config_types.rs:689-700`：`ModeKind::{Plan, Default}`（`Default` 别名 `code`/`pair_programming`/`execute`/`custom`）。`session/approved_plan.rs` 实现"批准的计划 → 新线程执行"。

---

## 4. 目标设计

### 4.1 档位模型（两个正交枚举，默认 yolo）

```ts
// server/agent/runtime/policy.ts
export type ApprovalPolicy = 'never' | 'granular' | 'untrusted'   // 默认 'never'
export type SandboxMode = 'danger_full_access' | 'workspace_write' | 'read_only'  // 默认 'danger_full_access'

export interface RuntimeProfile {
  approval_policy: ApprovalPolicy
  sandbox_mode: SandboxMode
  granular?: { rules: boolean; sandbox_approval: boolean; request_permissions: boolean }
}

export const YOLO: RuntimeProfile = { approval_policy: 'never', sandbox_mode: 'danger_full_access' }
```

| 场景 | approval_policy | sandbox_mode | 行为 |
| --- | --- | --- | --- |
| **全自动（默认）** | `never` | `danger_full_access` | 不打断，失败回灌模型 |
| **手动审阅（默认）** | `never` | `danger_full_access` | 同上 + 节点边界暂停 |
| 保守部署（可选） | `granular` + 全 `false` | `workspace_write` | 命中规则**自动拒绝**并回灌（不弹窗） |
| 只读巡检（可选） | `untrusted` | `read_only` | 仅白名单命令放行 |
| 严格人工（可选，非默认） | `on_request` | `workspace_write` | 高危动作弹窗（这是 R6 原设计的 HITL，降级为可选档） |

**与 R6 的关系**：R6 的命令策略引擎、权限档位、审计表全部保留，但**默认档位从"prompt/挂起"改为"never/回灌"**。也就是：

- 策略判定仍产出 `allow | prompt | forbidden`；
- 在 `never` 档下，`prompt` 与 `forbidden` **都**转成"工具错误 + justification 回灌模型"（对齐 §3.2 注释），不产生 `awaiting_approval`；
- 只有 `on_request` 档才把 `prompt` 升级为人审（保留给严格部署）。

这条改变了 R6 主路径，R6 文档需同步修订（见 §8.2）。

### 4.2 Goal 模型

```ts
// server/pipeline/goal.ts
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'usage_limited' | 'budget_limited' | 'complete'

export interface PipelineGoal {
  goal_id: string
  pipeline_id: string
  objective: string                    // ≤ 4000 字符（对齐 MAX_THREAD_GOAL_OBJECTIVE_CHARS）
  status: GoalStatus
  acceptance: AcceptanceCriterion[]    // 宿主可判定的完成条件（见下）
  token_budget: number | null
  tokens_used: number
  time_budget_sec: number | null
  time_used_seconds: number
  created_at: string
  updated_at: string
}

export interface AcceptanceCriterion {
  id: string
  kind: 'node_succeeded' | 'metric_at_least' | 'integrity_passed' | 'user_approved'
  spec: Record<string, unknown>        // 例如 { node: 'method_code_auditor' } 或 { metric: 'val_score', min: 0.8 }
  satisfied: boolean
  satisfied_by?: string                // 事件 id / metric_id
}
```

- **objective 来源**：`run.title` + `run.problem_statement` + 用户可选补充（拼接后 ≤ 4000 字符，超限时**拒绝创建**并提示用户精简，而不是静默截断）。
- **acceptance 由宿主判定**（不采信模型自述）：复用 R3 的 `metric_ledger` 与 R4 的 gate 结果。默认模板：
  - `node_succeeded: method_code_auditor`（完整性审计通过）
  - `integrity_passed`（R3 的 CoE 计算值为 true）
  - 可选 `metric_at_least`（用户填阈值）
- **状态迁移**：

| 从 → 到 | 触发者 | 条件 |
| --- | --- | --- |
| `active → complete` | 宿主 | 所有 acceptance 满足 |
| `active → blocked` | 模型声明 + 宿主校验 | 模型调 `report_blocked(reason)`，且宿主确认"同一节点连续失败 ≥ N 次"或"缺少外部资源（如 GPU 不可用、数据缺失）"；**模型不能单方面宣布阻塞** |
| `active → usage_limited` / `budget_limited` | 宿主 | R5 的 token/成本预算触及 |
| `active → paused` | 用户 | 暂停/取消 |
| `blocked/paused → active` | 用户 | 手动恢复或修改 objective |
| 任意 → `complete` 之外的终态 | — | `cancelled` 用 pipeline 状态表达，不新增 goal 状态 |

- **注入格式**（照抄 §3.5 的 provenance + 省略规则）：

```
<pf_internal_context source="user_goal">
User set the goal: "<objective 的 JSON 转义形式>"
Status: active
Acceptance criteria (host-evaluated):
- [ ] node_succeeded: method_code_auditor
- [x] metric_at_least: val_score >= 0.8 (met_c3d4)
Budget: 1.8M tokens used / 3M; 42 min used / 240 min
</pf_internal_context>
```

  - 序列化后 > 700 字节 → **整条 objective 省略**，只留 status/acceptance/budget，并写明 `[objective omitted; exceeds the evidence limit]`。
  - 只认宿主渲染的这一条；模型输出里若出现类似标记一律忽略（防伪造）。

### 4.3 自停循环（形态核心）

把 R2 的"必须 `submit_result` 才结束"改为 Codex 形态：

```
loop:
  res = callLlm(cfg, history, { tools, ... })
  if res.tool_calls 为空:
       ① 尝试从最后一条消息提取结构化产出（R1 的 C 模式）+ schema 校验
       ② 检查 plan 是否还有 pending/in_progress
            有 → 注入 continuation 提示（最多 continuation_max 次，默认 3）
       ③ 检查 goal.acceptance 是否全满足
            未满足 → 注入"未满足项清单 + 请继续"（最多 goal_continuation_max 次，默认 5）
       ④ 都满足 → turn 结束，返回 finalPayload（若 ① 失败则 fail-closed，交 R1 的 StructuredOutputError）
       ⑤ 模型明确调用 finish(reason) → 直接结束（等价 Codex 的 self-stop）
  else 执行工具、回灌、继续
```

四个关键约束：

1. **`submit_result` 降级为可选**：它仍是"最可靠的交付方式"（有 schema 约束），但不再强制。模型可以像 Codex 一样"说完了就停"。
2. **continuation 必须有上限**：Codex 靠 budget/context 收敛；我们额外加 `continuation_max`，防止"plan 永远 in_progress"的死循环。触顶 → `report_blocked` 语义。
3. **goal 判定在宿主侧**：模型只能"声明完成/阻塞"，最终由 acceptance 计算决定。这是与 Codex 一致的（`tokens_used`、`status` 都由核心维护，不由模型自填）。
4. **每轮都重新注入 goal（差量）**：只在 status/acceptance/budget 变化时注入新快照（照 Codex `world_state` 的差量思路），避免每轮重复烧 token。

新增工具（与 `update_plan` 同一层）：

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `update_plan` | `{ explanation?, plan: [{step, status}] }` | 对齐 Codex，输出固定 `Plan updated` |
| `finish` | `{ reason: string, deliver?: object }` | 可选的自停声明；`deliver` 若给则当作结构化产出 |
| `report_blocked` | `{ reason: string, needs: string }` | 声明阻塞，宿主校验后置 goal=blocked |

### 4.4 Steer（多轮交互）

```ts
export interface TurnInput {
  input_id: string
  kind: 'user_message' | 'system_note' | 'goal_update'
  text: string
  created_at: string
  consumed: boolean
}
```

- 队列挂在 attempt 上（`run.pendingInput: TurnInput[]`），**工具 batch 之间是唯一的 drain 点**（对齐 Codex：`input_queue` 在采样边界被 drain）。
- 两种模式的差别只有"何时暂停等输入"：

| | 全自动 | 手动审阅 |
| --- | --- | --- |
| 执行中用户发消息 | 作为 `user_message` 注入下一轮（不暂停） | 同左（不暂停） |
| 节点结束 | 立即进入下一节点 | 进入 `awaiting_review` 并**结束本次 attempt**（保留 tool 历史） |
| 用户在 `awaiting_review` 发消息 | —（无此状态） | **重新打开同一 attempt**：把消息入队 → 继续采样（模型可继续调工具、改工作区、更新 plan）→ 再次自停 → 再次 `awaiting_review` |
| 用户点"放行" | — | `advance` → 提交 attempt → 下一节点 |

- **`chatWithStep` 废弃**：API 保留（前端不炸），但内部改为"投递 TurnInput + 重新打开 attempt"，不再走那条 `JSON.stringify(step.output).slice(0,3500)` 的旁路（pipelineEngine.ts:1750-1760）。
- 与 Codex 的最小差异（必须写在文档里，避免被误认为"完全一样"）：Codex 是**每 turn** 边界等用户；我们是**每节点**（= 一个自停循环）边界等用户。粒度更粗是因为业务需要"一步产出可验收"。

### 4.5 双模式状态机

```
                 ┌──────────── auto ────────────┐
pending ──start──► running ──node done──► running ──goal terminal──► completed / no_improvement / blocked
                 └──────────────────────────────┘

                 ┌──────────── manual ──────────┐
pending ──start──► running ──node done──► awaiting_review
                        ▲                      │ user_message
                        └──── reopen attempt ────┤
                                               │ advance
                                               ▼
                                            running（下一节点）
```

- run 状态集合扩展：`pending | running | awaiting_review | paused | blocked | budget_exhausted | completed | failed | cancelled | no_improvement`。
- `blocked` 是新增（goal=blocked 的 run 级投影），需要用户干预才能继续。
- **`awaiting_approval` 不再出现在默认路径**（R6 修订）。

### 4.6 预算与 goal 的映射

| goal 字段 | 来源 |
| --- | --- |
| `token_budget` | `PipelineBudgetConfig.max_tokens_total`（R5 新增；为 null 表示不限） |
| `tokens_used` | R5 的每步 usage 累加（含 compaction 成本） |
| `time_budget_sec` | `PipelineBudgetConfig.max_wall_clock_sec`（R5 新增） |
| `time_used_seconds` | attempt 的 `started_at/finished_at` 累加（不含用户审批等待时间） |

触顶 → goal 状态切 `usage_limited`/`budget_limited` → run 状态 `budget_exhausted`，**优雅停止**（当前工具批次跑完即停，不 kill）。

### 4.7 与 Codex Plan 模式的关系（Phase 2 可选）

Codex `ModeKind::Plan` + `session/approved_plan.rs` 是"先出计划 → 用户批准 → 用新线程执行"。我们已有更细粒度的替代（手动模式的节点批准），因此本轮**不实现**。若要实现，路径是：

1. 手动模式新增 `plan_first: true` → 首节点只允许 `update_plan`，产出计划后 `awaiting_review`；
2. 用户批准后把计划文本注入为新 attempt 的 `system_note`；
3. 无需新线程（我们的 attempt 隔离已足够）。

---

## 5. 任务清单

- [ ] 5.1 `server/agent/runtime/policy.ts`：`ApprovalPolicy` / `SandboxMode` / `RuntimeProfile` / `YOLO`；run 级与角色级覆盖解析。
- [ ] 5.2 把 R2 的 `ToolPolicy.check` 返回值接入档位：`never` 档下 `prompt`/`forbidden` 统一转 tool error 回灌（含 justification）。
- [ ] 5.3 `server/pipeline/goal.ts`：`PipelineGoal` / `AcceptanceCriterion` / 状态机 / 判定函数（纯函数 + 单测）。
- [ ] 5.4 goal 注入渲染（`<pf_internal_context source="user_goal">`，700 字节整体省略规则）。
- [ ] 5.5 `agentLoop` 改造：自停 + plan 检查 + acceptance 检查 + continuation 上限 + `finish`/`report_blocked`。
- [ ] 5.6 `update_plan` 工具（spec 对齐 Codex：`explanation?` + `plan[{step,status}]`，输出 `Plan updated`）。
- [ ] 5.7 `TurnInput` 队列 + 工具 batch 间 drain + 注入格式。
- [ ] 5.8 `awaiting_review` 重开 attempt（保留 tool 历史与 plan）；`advance` 提交 attempt。
- [ ] 5.9 `chatWithStep` 改为委托 steer（保留签名）。
- [ ] 5.10 run 状态扩展（`blocked`）+ 前端状态徽章。
- [ ] 5.11 goal 面板 UI：objective / status / acceptance 勾选 / budget 用量 / plan 进度。
- [ ] 5.12 事件：`goal_created` / `goal_status_changed` / `plan_updated` / `user_input_queued` / `user_input_consumed` / `attempt_reopened`。

---

## 6. 验收清单

### 6.1 自动化测试

| 测试 | 断言 |
| --- | --- |
| `runtimeProfile.test.ts` | 默认解析为 `never + danger_full_access`；角色覆盖生效；`granular` 全 false 时 `prompt` 规则被自动拒绝并回灌 |
| `goalState.test.ts` | acceptance 全满足 → complete；只有模型声明完成但 acceptance 未满足 → 保持 active 并注入未满足项 |
| `goalInjection.test.ts` | objective 序列化 > 700 字节 → 整条省略且含 `omitted` 标记；正常时含 status/acceptance/budget |
| `selfStop.test.ts` | 模型不调用任何工具直接给文本 → turn 结束且结构化提取成功；plan 有 pending → 注入 continuation；continuation 触顶 → `report_blocked` |
| `steer.test.ts` | 工具 batch 之间 drain：注入的 `user_message` 出现在下一轮输入里；自动模式下不改变 run 状态；手动模式下 user_message 使 `awaiting_review → running` 并复用同一 attempt |
| `yoloNoPrompt.test.ts` | 在 `never` 档下，`rm -rf /` 不产生 `awaiting_approval`；工具结果含 justification；`docker exec` 未被调用 |

### 6.2 端到端（人工）

1. **全自动 goal 跑通**：创建 run → 观察 goal 面板 status=active → 无人干预直到 `complete`；`plan` 有过程记录；总 token/时间不超预算。
2. **yolo 行为**：让 coder 尝试 `rm -rf` 与 `pip install` → 都不弹窗；前者被策略拒绝并在日志里看到模型改道，后者直接执行。
3. **手动多轮**：节点结束后 `awaiting_review` → 在同一节点追问"把 batch 改成 64 并重跑" → Agent 继续调工具、改文件、重跑、自停 → 再次 `awaiting_review`；期间 **tool 历史与 plan 不丢**（检查 attempt 内 tool_calls 连续）。
4. **阻塞语义**：让某节点连续失败 → goal 变 `blocked`、run 变 `blocked`，UI 显示原因与"需要什么"；用户补充输入后可恢复。
5. **对比 Codex**：同一 prompt 在 Codex（yolo）与 scientist（全自动）各跑一次"改一个 bug 并跑测试"，检查两者的工具调用序列形态是否一致（读→改→跑→修→跑→结束），而不是 scientist 出现"一次性吐 JSON"。

---

## 7. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 自停后没有结构化产出，下游门禁拿不到 verdict | fail-closed：提取失败 → 注入一次"请用 submit_result 或输出 JSON" → 再失败则步骤失败（不静默通过）。R1 已建立这条语义 |
| continuation 死循环烧钱 | `continuation_max` + goal 预算双闸；触顶即 blocked |
| yolo 下模型破坏工作区 | 容器隔离 + git 快照（R2/R4 已有）+ 策略审计（不阻断但记录）；`PAPER_FACTORY_RUNTIME_PROFILE=strict` 一键切回 granular |
| 手动模式重开 attempt 导致 step 语义混乱 | 重开不产生新 step，只延长当前 attempt；`pipeline_steps` 仍是"节点完成时一行" |
| goal 注入被模型伪造 | 只认宿主渲染的标记；模型输出中的同名标记在解析时剔除并记 `prompt_injection_suspected` 事件 |

回滚点：`agent-opt/r2b: runtime parity`。回滚开关：`PAPER_FACTORY_RUNTIME_PROFILE=legacy`（回到"强制 submit_result + 固定队列 + chatWithStep 旁路"）。

---

## 8. 对其他轮次的修订（必须同步执行）

### 8.1 R4（控制面）

- 解释器入口新增 goal 检查：`goal.status !== 'active'` → 不再 `computeReady`，直接结束 run（`complete`/`blocked`/`budget_exhausted`）。
- 节点边界语义分模式：`auto` 下节点完成即继续；`manual` 下节点完成 → `awaiting_review`（替代原 `awaiting_step_id` 的隐式语义，字段保留）。
- `Transition` 新增 `{ kind: 'block_goal'; reason: string; needs: string }`。

### 8.2 R6（沙箱与策略）

- **默认档位改为 yolo**（`never + danger_full_access`）；`awaiting_approval` 从主路径降级为 `on_request` 档的可选行为。
- 策略引擎、权限档位（read_only / workspace_write / danger_full_access）、`/share:ro`、DNS 白名单、`policy_decisions` 审计**全部保留**——它们是"容器与策略层"，与"是否打断用户"无关。
- 删除"未命中规则默认 `prompt`"的默认值，改为：未命中规则在 `never` 档下 **allow 但记 `policy_unmatched` 审计**（否则每条命令都变成拒绝，Agent 无法工作）；在 `granular` 档下按配置决定 allow/deny。
- 验收删除"待审批横幅"项，改为"策略拒绝回灌 + 审计可见"。

### 8.3 R8（多智能体）

- 子 Agent 继承父级的 `RuntimeProfile`（默认同为 yolo），不允许子 Agent 自行提升档位。
- 子 Agent 有**子目标**（`PipelineGoal` 的 scope 化：`goal_id` 带 `scope_key`），其 `acceptance` 由父 Agent 在 `spawn_subagent` 的 `task` 中显式给出（否则子 Agent 无法判定完成）。
- 隔离评审器的 `read_only` 档保留（它本来就是"只能读、不能改"，与 yolo 不冲突：yolo 指不打断，不是指可写）。

### 8.4 R2（工具循环）

- §3.1 的"必须 submit_result"改为"可选"（见 §4.3）；`maxTurns` 语义保留但默认提高（coding 24 → 40），实际收敛主要靠 goal/plan/budget。
- 新增两个接缝（本轮实现，R2B 使用）：`pendingInput` 队列、`goalContext` 注入点。
