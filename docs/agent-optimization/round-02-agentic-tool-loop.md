# Round 2 · 真 Agent 工具循环（核心轮次）

> 依赖：R1（`callLlm` / tool_calls / AbortSignal / usage / schema）。
> 覆盖缺陷：D01、D02、D03、D04、D05、D06、D25（部分）。
> 参考 Codex：`codex-rs/core/src/session/turn.rs:234`（`run_turn`）、`codex-rs/core/src/tools/registry.rs`、`codex-rs/core/src/tools/orchestrator.rs`、`codex-rs/core/src/tools/parallel.rs`、`codex-rs/core/src/tools/handlers/apply_patch.rs`、`codex-rs/core/src/exec.rs`、`codex-rs/core/src/tools/handlers/unified_exec/*`。

**这是整个方案里唯一一轮"改变产品能力上限"的改动。** 前一轮修地基，后面六轮都是围绕这一轮建立的循环做加固。请不要把它拆成多个小改动，循环不完整等于没做。

---

## 1. 目标

把"每角色一次采样 → JSON → 盲执行"换成：

```
采样（带 tools） → 模型返回 tool_calls → 宿主执行 → 结果作为消息回灌 → 再采样 …… → 模型自停（不再请求工具）→ 步骤结束
```

三个必须达到的效果：

1. 编码类角色**能读文件、能跑命令、能看到错误并自己修**（D01、D02、D04）。
2. 改文件**不再全量覆盖**，而是上下文锚定补丁，未触及的行不受影响（D03）。
3. 长输出（训练日志、pytest 全量输出）**不再污染上下文**，且有据可查（D05）。

## 2. 非目标

- 不改流程编排（R4 做）。本轮所有角色按原有队列顺序执行，只是"一步内部"变聪明了。
- 不做指标落地（R3 做）。本轮 `submit_result` 里的 `primary_metric_value` 仍然只是"声明值"，但会被标记为 `claimed`（见 §3.9），R3 再把它和真实 artifact 对齐。
- 不做命令策略（R6 做）。本轮只预留 `ToolPolicy` 接缝，默认 `allow`。
- 不做上下文压缩（R5 做）。本轮按"最近 N 轮 + 摘要"直接截断，R5 再换成真压缩。
- 不做 goal 状态机、自停收敛策略与 steer 队列（R2B 做）。本轮只把循环做成"模型自停即可结束"，并预留 `pendingInput` / `goalContext` 两个接缝。

---

## 3. 设计

### 3.1 循环结构

新增 `server/agent/agentLoop.ts`：

```ts
export interface AgentStepInput {
  run: PipelineRunRef                  // run_id / project_id / session_id / stage
  role: RoleManifest                   // role_id + system_prompt + output_schema + 预算
  instruction: string                  // 本步的具体任务描述（由 span 生成，不再是巨型拼接串）
  tools: ToolSpec[]                    // 按角色能力过滤后的工具集
  context: ContextBundle               // R2 阶段由现 getTaskSummary 等拼出；R5 换实现
  budget: AgentBudget                  // 见 §3.7
  signal: AbortSignal
  onEvent: (e: AgentEvent) => void     // 日志/事件/UI 流
  policy: ToolPolicy                   // R6 注入；R2 用 allowAll
}

export interface AgentStepResult {
  finished: boolean
  finalPayload: Record<string, unknown> | null   // submit_result 的入参（已过 schema 校验）
  toolCalls: ToolCallRecord[]
  usage: LlmUsage
  turns: number
  error?: { kind: 'budget' | 'no_progress' | 'aborted' | 'llm' | 'invalid_payload'; message: string }
}
```

主循环（伪代码，实现时按此顺序，顺序影响守卫语义）：

```
history = [system(role.prompt), user(instruction + contextDigest)]
for (turn = 1; ; turn++) {
  assertNotAborted()
  assertBudgetRemaining()
  drainPendingInput(history)      // R2 为空实现（接缝）；R2B 接入 steer

  res = callLlm(cfg, history, { tools, signal, temperature, maxTokens, onToken })
  usage += res.usage

  if (res.finish_reason === 'length')
      → return error('budget', '模型输出被截断：请拆分任务或提高该角色 max_tokens')

  if (res.tool_calls.length === 0) {
      // 模型自停：与 Codex 一致，不要求任何收尾工具
      payload = tryParseAndValidate(res.text, role.output_schema)
      if (payload) return finish(payload)                 // 正常路径
      // 提取失败 → 最多纠正 2 次；仍失败则 fail-closed（绝不静默通过）
      if (corrections < 2) {
          history.push(assistant(res.text))
          history.push(user('请使用 submit_result 提交结构化结果，或继续调用工具。'))
          corrections++
          continue
      }
      → return error('invalid_payload', '模型自停但未产出可校验的结构化结果')
  }

  for (const call of res.tool_calls) {
      if (call.name === 'submit_result' || call.name === 'finish') {
          payload = validate(call.name === 'finish' ? (call.arguments.deliver ?? {}) : call.arguments,
                             role.output_schema)
          if (!payload) → 回灌校验错误，continue（不计入 no_progress）
          return finish(payload)
      }
  }

  // 执行前逐个过 policy.check（R6 注入实现；R2 为 allowAll）
  results = await toolRouter.run(res.tool_calls, { signal })
  history.push(assistant(toolCallsAsText(res.tool_calls)))
  history.push(tool(resultsAsMessages))     // 失败也是消息，不是异常
  detectNoProgress(results)                 // 连续 3 次相同 (name, args) → error('no_progress')
  compactIfNeeded(history)                  // R2 粗暴截断；R5 换成真压缩

  if (turn >= budget.maxTurns) return error('budget', `达到 maxTurns=${budget.maxTurns} 仍未收敛`)
}
```

与 Codex 的对应关系：`run_turn` 的循环体在 `session/turn.rs`，工具分派在 `tools/parallel.rs:138 handle_tool_call`，失败转消息在 `tools/parallel.rs:514 failure_response`，**模型自停**见 `core/src/tasks/regular.rs:154-179`（无 tool call 且无 pending input 即结束本轮）。

两条不可妥协的语义：

1. **工具失败是消息，不是异常**（R2 的核心价值）。
2. **模型自停是正常结束路径**，`submit_result` 只是"更可靠的交付方式"，不是必答题。R2B 会在自停处叠加 plan/acceptance 检查，让"停"变成"确认做完了才允许停"。

### 3.2 工具集

新增 `server/agent/tools/`，每个工具一个文件，导出 `spec` + `handler`。

| 工具 | 参数（JSON Schema 缩写） | 语义 | 并行安全 | 输出截断 |
| --- | --- | --- | --- | --- |
| `read_file` | `path`, `offset?`, `limit?` | 读文本文件，返回**带行号**内容 | ✅ | 默认 250 行 / 上限 2000 行 / 64KB；返回 `total_lines`、`truncated`、`next_offset` |
| `list_files` | `pattern?`, `dir?`, `max_results?` | glob 列文件（复用 `DiskFileWorkspace.findFiles`） | ✅ | 200 条上限 |
| `grep` | `pattern`, `include?`, `dir?`, `head_limit?`, `output_mode?` | 正则搜索（复用 `DiskFileWorkspace.grep`） | ✅ | `head_limit` 默认 100 / 上限 500 |
| `apply_patch` | `patch`（Codex 风格文本） | 多文件上下文补丁（§3.3） | ❌ | 返回每文件 `+n/-n` 与 diff 摘要 |
| `write_file` | `path`, `content`, `mode` | `mode='create'` 仅允许新建；`mode='overwrite'` 需要 §3.4 的守卫 | ❌ | 返回字节数与 sha256 |
| `exec_command` | `cmd`, `cwd?`, `yield_ms?`, `timeout_ms?` | 容器内执行；超 `yield_ms`（默认 10s，上限 15s）未结束则返回 `task_id` 并继续后台运行 | 部分（`exec` 类写操作必须串行） | stdout/stderr 各 12KB：头 6KB + 尾 6KB；全量落盘并回传路径（§3.5） |
| `read_command_output` | `task_id`, `offset?` | 增量读取后台任务输出（复用 `readTaskLogs`） | ✅ | 12KB |
| `stop_command` | `task_id` | 终止后台任务（复用 `killTask`） | ✅ | — |
| `submit_result` | 各角色专属 schema（R1 的 `roleOutputs.ts`） | 提交结构化产出并结束本步（**可选**，最可靠路径） | ❌ | — |
| `finish` | `{ reason: string, deliver?: object }` | 显式自停声明（对齐 Codex self-stop）；`deliver` 可选，作为结构化产出 | ❌ | — |
| `update_plan` | `{ explanation?, plan: [{ step, status }] }` | 进度载体（R2B 用它做收敛判定；R2 先提供工具本身） | ❌ | — |

**复用现有基础设施**（不要重写）：
- `store.execInSession(sessionId, { cmd, cwd, wait_ms })`（store.ts:2864）已经实现了"最多等 15 秒然后返回快照"的语义，正好是 `yield_ms`。
- `store.readTaskLogs(taskId, offset, limit)`（store.ts:2972）+ `store.killTask(taskId)`（store.ts:2941）就是后台任务的读取与终止。
- `DiskFileWorkspace.findFiles` / `grep` / `viewFile` / `applyPatch`（fileStore.ts:307-548）已具备路径穿越防护（`normalizeRelPath` 拒绝 `..`，`resolveSafePath` 用 realRootDir 校验）。

**角色能力过滤**（本轮先按分组硬编码，R8 换成 manifest）：

| 角色组 | 工具 |
| --- | --- |
| `ideation`（调研构思） | `read_file`、`list_files`、`grep`、`exec_command`（只读用途）、`submit_result` |
| `coding`（编程实验） | 全部 |
| `review`（评审） | `read_file`、`list_files`、`grep`、`exec_command`（只读用途）、`submit_result` |
| `writing`（写作） | `read_file`、`list_files`、`grep`、`apply_patch`（仅限 `paper/` 目录）、`submit_result` |

评审角色**没有** `apply_patch` / `write_file`，这是本轮就该建立的隔离：评审者不能改被判对象。

### 3.3 补丁工具（D03 的正面修法）

两种形式，**默认且首选 `apply_patch`**：

**A. `apply_patch`（主力）**：Codex 风格多文件补丁文本。

```
*** Begin Patch
*** Update File: workspace/train.py
@@ def build_optimizer(model, cfg):
-    return torch.optim.Adam(model.parameters(), lr=cfg.lr)
+    return torch.optim.AdamW(model.parameters(), lr=cfg.lr, weight_decay=cfg.wd)
*** Add File: workspace/configs/ablation_wd.yaml
+lr: 1e-4
+wd: 0.05
*** End Patch
```

实现要点：
- 解析器只支持 `Add File` / `Update File`（含 `@@` 上下文锚）/ `Delete File`。**不要**实现 Codex 的完整模糊匹配（`apply-patch` crate 里逻辑很重），本版本用"上下文块逐行精确匹配 + 允许行号偏移 ±20"即可。
- `Update File` 的每个 `@@` 块必须在目标文件中**唯一匹配**；不唯一 → 返回**工具错误**（含实际出现的次数与前 3 处行号），让模型自己加更多上下文重试。这对模型是可学习信号。
- 每个文件变更前后各算一次 sha256，返回 `before_sha` / `after_sha`，为 R7 的变更追踪打基础。
- 复用 `fileStore.applyPatch(relPath, searchBlock, replaceBlock, createIfMissing)`：它已经支持非空 `searchBlock` 的精确替换 + 多处匹配拒绝（fileStore.ts:342-352），把 `@@` 块编译成 `(searchBlock, replaceBlock)` 直接调用即可。**这是本轮改动量最小的部分。**

**B. `write_file`（受限兜底）**：只用于新建文件，或用户/评审显式要求全量重写。守卫：

- `mode='create'` 且文件已存在 → 拒绝（防止静默覆盖）。
- `mode='overwrite'` 时：若目标文件已存在，要求请求里带 `expected_sha256`（模型必须先用 `read_file` 拿到当前内容才能算出来）；不匹配 → 拒绝并提示"文件已变化，请重新读取"。这一条直接消灭"模型凭记忆覆盖别人的改动"。
- 单文件写入上限 256KB；超过则拒绝并要求拆分。

### 3.4 观察回灌的错误语义（D04）

`ToolResult.ok = false` 时，回灌给模型的消息必须包含足够修复信息：

```
[tool_error] exec_command exit_code=1 (task=task_ab12)
$ python train.py --epochs 1
--- stderr (tail 40 lines) ---
File "train.py", line 88, in <module>
    cfg = load_config(args.cfg)
FileNotFoundError: [Errno 2] No such file or directory: 'configs/base.yaml'
--- hint ---
当前 cwd=/workspace/workspace。可用 list_files 确认配置文件的实际位置。
```

规则：
1. 失败**不**中断循环（除非命中 §3.7 的守卫或 `policy=forbidden`）。
2. 每个错误带 `(exit_code, task_id)`，模型可以用 `read_command_output` 拉全量日志。
3. 宿主给**一句**定位提示（hint），但不给"答案"。提示由确定性规则生成（退出码 + 关键字匹配：`FileNotFoundError` → 提示检查路径；`CUDA out of memory` → 提示减小 batch/加 `PYTORCH_CUDA_ALLOC_CONF`；`SyntaxError` → 提示行号）。规则表放 `server/agent/tools/hints.ts`，**不要**为此再加一次 LLM 调用。

### 3.5 工具输出截断（D05）

新增 `server/agent/truncate.ts`：

```ts
export interface TruncationMeta {
  truncated: boolean
  total_bytes: number
  returned_bytes: number
  head_bytes: number
  tail_bytes: number
  spill_path?: string     // 容器内路径，如 /workspace/.pf/artifacts/tool_<call_id>.log
  note: string            // 给模型看的一句话，例如"完整输出已写入 <spill_path>，共 18234 行"
}
```

策略（对照 Codex `exec.rs:85 EXEC_OUTPUT_MAX_BYTES` + `append_capped` + `truncated_after_lines`）：

- 一律**按字节**截断，不按行（行长度不可控）。
- stdout / stderr 分开计额度：各 12KB，各取"头 6KB + 尾 6KB"，中间用 `... [省略 N 字节 / M 行] ...` 标记。
- 全量输出落盘到容器内 `/workspace/.pf/artifacts/tool_<call_id>.log`（宿主侧写文件，路径经 `resolveSafePath` 校验），并在结果里给出路径与行数，模型可自行 `read_file` 或 `grep`。
- `.pf/` 目录加入 `.gitignore` 语义：写快照时排除（`commitSnapshot` 目前会把所有变更 commit，需加排除规则）。

**为什么必须 spill**：训练脚本的失败信息常常在第 8000 行之后。只给模型"尾部 600 字符"（现状）意味着它永远看不到真正的报错。

### 3.6 长任务（训练 / 数据下载）

`exec_command(cmd, yield_ms=10000)` 的行为：

1. `store.execInSession(sessionId, { cmd, wait_ms: yield_ms })` → 返回 `TaskSnapshot`。
2. `status === 'succeeded' | 'failed'` → 立即返回结果（含 exit code 与截断输出）。
3. `status === 'running'` → 返回 `{ running: true, task_id, tail: <最近 12KB> }`，模型可：
   - 用 `read_command_output(task_id, offset)` 轮询；
   - 用 `stop_command(task_id)` 终止；
   - 或直接 `submit_result` 结束本步，把任务留着后台跑（训练场景）。
4. **步骤结束时**（无论正常/异常/中止）：若有本步创建且仍在运行的任务：
   - `role.group === 'coding'` 且 step 的 `submit_result` 里声明了 `keep_running_tasks: [task_id]` → 保留；
   - 否则 `killTask` 全部终止，并在日志里列出被终止的 task_id。
   理由：僵尸任务会持续占用显存，导致下一个 Agent 的 OOM 误判。

### 3.7 守卫与预算（D06）

```ts
export interface AgentBudget {
  maxTurns: number          // coding 组 24；review/writing 组 12；ideation 组 12
  maxToolCalls: number      // 60
  maxWallClockMs: number    // 20 分钟（编码）/ 6 分钟（评审）
  maxToolOutputBytes: number// 单步累计回灌工具输出上限 400KB，超限则对更早的输出做摘要替换
  maxConsecutiveFailures: number // 同一工具连续失败 5 次 → 中断并报错
}
```

- **no-progress**：连续 3 次 `(tool_name, canonicalized_args)` 完全相同 → `error('no_progress')`。`canonicalized_args` = 按键排序的 JSON（Codex 有 `command_canonicalization.rs` 做类似的事）。
- **墙钟**：`maxWallClockMs` 到点 → 先在历史里插一条"时间预算即将耗尽，请立即 submit_result 或报告阻塞"，再给 1 轮宽限，然后强制结束。**不要**直接 kill（会把模型已经做了一半的工作丢掉）。
- 中断后的步骤状态：`AgentStepResult.error` 非空 → 走 `pauseOnFailure`（沿用现有机制），但**保留**已产生的工具调用记录与工作区变更（已落盘的 patch 不回滚，除非 R4 的 `result_comparator` 要求）。

### 3.8 策略接缝（给 R6）

```ts
// server/agent/policy.ts
export interface ToolPolicy {
  check(call: ToolCallRequest, ctx: { role: RoleManifest; cwd: string }): PolicyDecision | Promise<PolicyDecision>
}
export const allowAllPolicy: ToolPolicy = { check: () => ({ decision: 'allow' }) }
```

- 所有工具调用**必须**经 `policy.check` 后才执行；这一行代码本轮就要加上，R6 只替换实现。
- `decision === 'forbidden'` → 返回工具错误（含 `justification`），不执行，记事件。
- `decision === 'prompt'` → R2 阶段降级为 `allow` 但记一条 `policy_pending` 事件；R6 实现真正的 HITL 挂起。

### 3.9 与现有 PipelineEngine 的接线

改造 `runLiveStep`（pipelineEngine.ts:1081-1291）为适配层：

```ts
const agentResult = await runAgentStep({
  role: buildRoleManifest(roleId, binding),
  instruction: buildInstruction(run, roleId, stage),   // 只拼"任务"，不拼"全部历史"
  tools: toolsForRole(roleId),
  context: buildContextBundle(run),                    // R2: 现有 getTaskSummary 等；R5: 换成真装配
  budget: budgetForRole(roleId),
  signal: run.abort.signal,
  onEvent: (e) => this.pushAgentEvent(run, stage, roleId, e),
  policy: this.toolPolicy,
})

if (agentResult.error) throw new Error(...)   // 暂时沿用 pauseOnFailure

const parsedJson = agentResult.finalPayload
```

向后兼容（**必须做，否则前端与历史记录全崩**）：

- `step.output` 继续包含原来那些字段（`summary`、`verdict`、`primary_metric_value` 等），来源是 `submit_result` 的 payload。因此 26 个角色的输出 schema **必须至少包含原有 hint 里的全部字段**（R1 的 `roleOutputs.ts` 要保证这点）。
- 新增 `step.tool_calls: ToolCallRecord[]`（只增字段），`step.usage`（R1 已加）。
- `applyLiveOutputToState`（787-987）**本轮不动**：它读的还是 `parsedJson`，语义不变。R4 再重写。
- `container_exec_results` 字段保留，值由 `tool_calls` 里 `exec_command` 的结果投影出来（旧前端仍能显示）。

### 3.10 事件与可观测

新增事件（走现有 `pushEvent` / `pushLog`，level 新增 `tool` 已有）：

| 事件 | 载荷 | 用途 |
| --- | --- | --- |
| `agent_turn_started` | `{turn, history_bytes}` | UI 显示"第 3 轮" |
| `tool_call_started` | `{call_id, name, args_preview(300), task_id?}` | 终端日志 `[tool] exec_command $ python train.py` |
| `tool_call_finished` | `{call_id, ok, exit_code, duration_ms, truncated, spill_path?}` | 卡片化展示 |
| `agent_turn_compacted` | `{dropped_messages, summary_chars}` | 让"上下文被截断"可见（D25 的一半） |
| `agent_budget_warning` | `{kind, remaining}` | 到 80% 时提示 |

UI 侧最小改动：`PipelinePage` 的步骤详情里把 `tool_calls` 渲染成一个可折叠列表（本轮允许简单表格，R7 再做样式）。

---

## 4. 任务清单

- [ ] 4.1 `server/agent/types.ts` + `agentLoop.ts`（先跑通"单工具 + submit_result"的最小闭环）。
- [ ] 4.2 `server/agent/tools/registry.ts`：`ToolSpec` 注册、按角色过滤、`parallelSafe` 分组并发（并发上限 4）。
- [ ] 4.3 只读工具：`read_file`、`list_files`、`grep`（复用 `DiskFileWorkspace`）。
- [ ] 4.4 `apply_patch` 解析器 + 编译到 `fileStore.applyPatch`；写单测（唯一匹配、多处匹配拒绝、新增文件、删除文件）。
- [ ] 4.5 `write_file` + `expected_sha256` 守卫。
- [ ] 4.6 `exec_command` / `read_command_output` / `stop_command`（复用 `execInSession` / `readTaskLogs` / `killTask`）。
- [ ] 4.7 `truncate.ts` + spill-to-file；`.pf/` 快照排除。
- [ ] 4.8 `hints.ts` 确定性错误提示表。
- [ ] 4.9 守卫：maxTurns / maxToolCalls / 墙钟 / no-progress / 连续失败。
- [ ] 4.10 `policy.ts` 接缝 + `allowAllPolicy`；所有工具调用强制过 `check`。
- [ ] 4.11 `runLiveStep` 改为适配层；补齐 `step.tool_calls`、`step.usage`、`container_exec_results` 投影。
- [ ] 4.12 事件与日志（§3.10）；前端步骤详情加工具调用列表。
- [ ] 4.13 步骤结束时的后台任务清理（§3.6 第 4 点）。
- [ ] 4.14 `roles.ts` 增加 `max_turns` / `allowed_groups` 等字段（只增，不删），供 `budgetForRole` 使用。
- [ ] 4.15 预留两个接缝（R2B 使用）：`pendingInput: TurnInput[]` 队列（`drainPendingInput` 空实现）、`goalContext` 注入点（`buildContextBundle` 里的可选层）。

---

## 5. 验收清单

### 5.1 自动化测试（必须进 `npm run test`）

| 测试 | 断言 |
| --- | --- |
| `agentLoop.test.ts`（脚本化 LLM） | 用假 LLM 依次返回：`read_file` → `apply_patch` → `exec_command`(失败) → `apply_patch` → `exec_command`(成功) → `submit_result`；断言：① 失败的 exit code 出现在第 4 轮输入里 ② 最终 payload 通过 schema 校验 ③ `toolCalls.length === 6` |
| `applyPatch.test.ts` | 4000 行文件改 3 行 → 未触及区域的 sha256 完全一致；`@@` 块多处匹配 → 报错含出现次数；`Add File` 已存在 → 报错 |
| `writeFile.test.ts` | `mode=create` 已存在被拒；`overwrite` 无/错 `expected_sha256` 被拒 |
| `truncate.test.ts` | 200KB stdout → 返回 12KB、头部与尾部都在、`spill_path` 文件行数等于真实行数 |
| `guards.test.ts` | 重复同一调用 3 次 → `no_progress`；墙钟到点 → 先宽限 1 轮再结束；连续失败 5 次 → 中断 |
| `selfStop.test.ts` | 假 LLM 不调用任何工具直接给文本 → 步骤正常结束且 payload 通过校验；给不可解析文本 → 纠正 2 次后 `invalid_payload`（不静默通过） |
| `execCommand.test.ts` | 长命令在 `yield_ms` 后返回 `running`；`read_command_output` 能增量读到后续输出；`stop_command` 后状态为 killed |
| `policySeam.test.ts` | `forbidden` 策略下工具未被执行且返回带 justification 的错误 |

### 5.2 端到端场景（人工，必须真跑一次）

**场景：让 `subset_coder` 修一个故意坏掉的项目。**

准备：在任务工作区放
- `workspace/train.py`：第 88 行 `load_config(args.cfg)`，但配置文件名是 `base.yaml` 且实际放在 `configs/`；
- `workspace/configs/base.yaml` 存在；
- 运行 `python train.py` 会 `FileNotFoundError`。

预期轨迹（可在 UI 工具调用列表里逐条核对）：

1. `list_files` → 发现 `configs/base.yaml`
2. `read_file workspace/train.py`（offset≈70）→ 看到第 88 行
3. `apply_patch` → 只改 1 行
4. `exec_command python train.py` → 失败（另一个错误，比如缺 `pyyaml`）
5. `read_command_output` 或直接再次 `exec_command` → 读全量日志
6. `apply_patch` → 修第二个问题
7. `exec_command python train.py` → exit 0
8. `submit_result` → verdict 与 metric

**判定**：全程**零次** `pauseOnFailure`；`train.py` 除目标两处外字节级未变；步骤日志能完整复盘 8 步。

### 5.3 回归对照

与 `baseline.md` 比：
- 一次失败 run 的 `pauseOnFailure` 次数应显著下降（目标：编码阶段从"每次报错必停"降到 0）。
- `pipeline_steps.output_json` 平均体积应小于改前（工具输出走 spill，不再全塞 `output`）。
- LLM 调用数应上升（工具循环的必然代价）：记录实际倍数，作为 R5 成本预算的输入。

---

## 6. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 工具循环导致调用数暴涨（1 → 10+） | `maxTurns` 分组设定 + 墙钟 + R5 成本上限；先在 `coding` 组灰度（`PAPER_FACTORY_AGENT_LOOP_ROLES=coding`），其他组仍走旧单轮路径 |
| 模型不会用工具（弱模型） | `submit_result` 宽容路径（§3.1 第一段）+ 一次纠正提示；仍失败则回退到 R1 的单轮结构化路径并记 `loop_fallback` 事件 |
| `apply_patch` 匹配失败率高 | 提示里给"请先用 read_file 确认当前内容"；失败错误里返回最近 3 处相似片段行号；连续失败 5 次触发 §3.7 中断，避免死磕 |
| 后台任务泄漏占显存 | §3.6 第 4 点的强制清理；`reconcileContainers` 启动时也清理孤儿执行任务 |
| 前端不认 `tool_calls` 而崩溃 | 字段只增；旧前端忽略未知字段即可；`container_exec_results` 投影保证旧渲染路径不变 |

灰度策略（强烈建议）：
1. 第一周：只让 `coding` 组走新循环，其余走旧路径，两条路径共用同一 `step` 落库结构。
2. 第二周：`review` + `writing` 组切换。
3. 第三周：删除旧单轮路径（但保留 `loop_fallback` 开关一个月）。

回滚点：`agent-opt/r2: agentic tool loop`。

---

## 7. 交付后给 R3/R5/R6 的接口保证
- **自停语义**：`submit_result` / `finish` 都是可选收尾；循环的第一等结束条件是"模型不再请求工具"。R2B 会在这个出口叠加 plan 与 goal acceptance 检查，因此 R3/R4 不要假设"每步必有 submit_result 调用记录"。
- **两个接缝**：`pendingInput`（steer 队列，R2 只留空实现）与 `goalContext`（goal 注入层，R2 只留接口）。R2B 之后，任何轮次给 `agentLoop` 传入 `pendingInput` 都能在不改循环的情况下获得多轮 steer 能力。

- `ToolCallRecord[]` 可从 `step.tool_calls` 稳定读取（R3 用它定位产出 metrics 的那次 `exec_command`）。
- `ToolResult.spill_path` + `read_file` 可让 R3 的证据收集器直接读原始输出。
- `AgentBudget` 已含墙钟与字节上限（R5 在其上叠加 token/成本预算）。
- `ToolPolicy.check` 是所有工具的唯一入口（R6 只替换实现，不改调用点）。
- `apply_patch` 返回 `before_sha` / `after_sha`（R7 的变更追踪基础）。
