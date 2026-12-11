# Round 3 · 证据链与指标落地

> 依赖：R2（工具循环 + `step.tool_calls` + spill 日志）。
> 覆盖缺陷：D18、D19、D20、D21、D22、D23。
> 参考 Codex：`codex-rs/core/src/exec.rs`（真实输出捕获）、`codex-rs/core/src/rollout.rs`（可回溯事件流）、`codex-rs/core/src/turn_diff_tracker.rs`（变更即证据）、`codex-rs/core/src/guardian/`（独立评审只看证据）。

**这一轮决定平台是"论文工厂"还是"幻觉工厂"。** R2 之后 Agent 有能力跑真实验；如果不做这一轮，它会用新能力生产更精致的假数字。

---

## 1. 目标

建立一条不可绕过的链路：**真实进程输出 → 指标台账 → 状态判定 → 论文数字**。

三个必须达到的效果：

1. 状态里的每个 `metric_value` 都能反查到"哪个 attempt、哪条命令、哪个 commit、哪份配置"（D22）。
2. LLM 在 `submit_result` 里写的数字与台账不一致时，**步骤失败**，而不是覆盖台账（D18）。
3. `strictly_better`、CoE 完整性、引用真实性全部从台账计算，不采信被审计方的自述（D19、D20、D21、D23）。

## 2. 非目标

- 不做全新的评测框架，不改用户实验代码的写法（只用约定 + 解析）。
- 不做引用联网核验的完整实现（R6 提供网络策略后再接外部 API；本轮先把 fail-closed 语义做对）。
- 不改控制面流程（R4 做）。

---

## 3. 设计

### 3.1 三个概念

| 概念 | 含义 | 谁产生 | 存放 |
| --- | --- | --- | --- |
| **Claim（声明）** | Agent 在 `submit_result` 里说的数字/判决 | LLM | `step.output`（现状字段保留，新增 `_claim` 后缀的镜像字段） |
| **Metric（指标事实）** | 从真实进程输出或产物文件里解析出的数字 | **宿主解析器**（唯一写者） | `pipeline_metrics` 表 + `state.metric_ledger` |
| **Evidence（证据）** | 指向事实的引用：metric_id / 文件 sha / task_id / git sha | 宿主 | `pipeline_evidence` 表 |

铁律：**Claim 永远不能写进 Metric。** 任何试图用 LLM 输出直接赋值的代码路径都要在 code review 里被拒。

### 3.2 指标来源：两条解析通道

字段定义（`server/evidence/types.ts`）：

```ts
export interface MetricRecord {
  metric_id: string          // met_<hex>
  pipeline_id: string
  idea_id: string | null     // R4 引入作用域后填写
  attempt_id: string         // R4 之前用 step_id
  name: string               // 'val_score' | 'perplexity' | ...
  value: number
  higher_is_better: boolean
  split: string              // 'test' | 'val' | 'LongBench'
  seed: number | null
  config_hash: string        // 配置文件内容的 sha256（排序后 JSON）
  code_git_sha: string       // 产生该指标的 /workspace git HEAD
  protocol_hash: string      // 见 §3.5
  source: 'stdout_marker' | 'metrics_file'
  source_ref: string         // task_id 或 artifacts 文件相对路径
  created_at: string
}
```

**通道 A：stdout 标记行（首选，最难伪造）**

平台约定一条输出协议，Agent 写的评测代码必须打印它：

```
[PF_METRIC] {"name":"val_score","value":0.8123,"split":"test","seed":42,"higher_is_better":true}
```

- 解析位置：`exec_command` 的 handler 在拿到 stdout（spill 的完整日志，不是截断片段）后扫描该前缀。
- 扫描失败或 JSON 非法 → 记一条 `warn` 证据（`{kind:'malformed_marker', line}`），不产生 metric，并在 tool 结果里回灌提示（让 Agent 自己修输出格式）。
- 该通道的强处：数字出现在**真实进程的标准输出**里，且与 `task_id` 一一绑定。

**通道 B：产物文件**

约定每份训练/评测在结束时写：

```json
// /workspace/artifacts/<run_name>/metrics.json
{
  "metrics": [
    {"name": "val_score", "value": 0.8123, "split": "test", "seed": 42, "higher_is_better": true}
  ],
  "config": "configs/base.yaml",
  "code_sha": "git rev-parse HEAD 的输出（可为空，宿主会覆盖）"
}
```

- 解析位置：步骤结束前，`MetricCollector` 扫描 `/workspace/artifacts/**/metrics.json`（以及 `state` 里登记的产物目录），逐个校验 schema。
- `code_sha` 若存在但与宿主记录不一致 → 保留宿主值，记一条 `warn`（这条 warn 本身是"Agent 试图声明 commit"的审计信号）。

### 3.3 指标台账与状态接线

- 新增表（`db.ts` 追加，`ALTER/CREATE`，不破坏现有表）：

```sql
CREATE TABLE IF NOT EXISTS pipeline_metrics (
  metric_id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL,
  step_id TEXT,
  idea_id TEXT,
  name TEXT NOT NULL,
  value REAL NOT NULL,
  higher_is_better INTEGER NOT NULL,
  split TEXT NOT NULL,
  seed INTEGER,
  config_hash TEXT NOT NULL,
  code_git_sha TEXT NOT NULL,
  protocol_hash TEXT NOT NULL,
  source TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_metrics_pipe ON pipeline_metrics(pipeline_id, created_at);
```

- `runLiveStep` 在 `applyLiveOutputToState` **之前**调用 `collectMetrics(...)`，把结果并入 `run.state.metric_ledger`（新增字段，只增）。
- `state.best_artifact.primary_metric_value` 改由台账计算：取当前 scope 内 `protocol_hash` 最新的合法 metric，按 `higher_is_better` 选最优。**删掉 `run.state.best_artifact = { primary_metric_value: Number(parsed.primary_metric_value) }` 这条赋值**（pipelineEngine.ts:837-850）。

### 3.4 声明校验（D18 的正面修法）

编码类角色的 `submit_result` schema 里，`primary_metric_value` 改名语义为**声明**，并新增必填字段：

```json
{
  "primary_metric_name": "val_score",
  "primary_metric_value": 0.8123,
  "metric_source_task_id": "task_ab12",   // 它认为这个数字来自哪次 exec
  "summary": "...",
  "verdict_evidence": ["met_..."],        // 可选：引用了哪些台账条目
  "keep_running_tasks": []                // R2 §3.6
}
```

宿主校验（在 `agentLoop` 的 `submit_result` 分支里做，**在工具层实现**，这样模型能收到错误并自我修正）：

| 检查 | 失败时回灌的错误 |
| --- | --- |
| `metric_source_task_id` 对应的 task 存在且属于本步骤 | `找不到 task_id=xxx 或不属于本步，请检查你的命令记录` |
| 台账里存在 `(name, source_ref=task_id)` 的 metric | `该 task 没有产出 [PF_METRIC] 记录，请确认评测代码是否打印了标记行` |
| `abs(claimed - ledger) <= 1e-6 * max(1, abs(ledger))` | `声明值 0.91 与实测 0.8123 不一致（task_ab12），请使用实测值` |
| `code_git_sha` 与当前 HEAD 一致 | `声明来自 commit A，但当前 HEAD 是 B，请重跑评测` |

连续 2 次校验失败 → 步骤以 `invalid_payload` 结束（R2 的宽容路径用尽），并记 `metric_mismatch` 事件。**绝不允许"回退到声明值"的降级路径。**

### 3.5 协议一致性与严格比较（D19）

```ts
protocol_hash = sha256(JSON.stringify({
  split,                     // 'test'
  seed,                      // 42 或 null
  eval_script_sha,           // 评测入口文件的内容 sha（§3.8 的固定入口）
  dataset_id,                // 数据集标识（从 config 里读，缺省 'unknown'
  metric_def,                // name + higher_is_better
}))
```

`result_comparator` 的判定改为纯计算，不再询问 LLM：

1. 取 baseline 的 metric：由 `baseline_coder` 步骤产出的、`protocol_hash=P` 的最新一条。
2. 取 candidate 的 metric：由 `fullset_coder`（或 `fullset_engineer`）产出的、**`protocol_hash` 必须等于 `P`** 的最新一条。
3. `protocol_hash` 不等 → 判决 `Invalid`（新增判决值），并要求重跑；**不进入"更好/更差"讨论**。
4. 相等 → 按 `higher_is_better` 比较，差值小于噪声阈值（可配 `min_delta`，默认 0）视为 `NotBetter`。
5. 要判"显著"，需要同协议多 seed：`seed_delta_policy` 支持 `n_seeds >= 3` 时用均值±标准差，否则只允许判 `StrictlyBetter`（点估计）。

LLM 在此处只负责**写解释**，不参与判定。实现上：`applyLiveOutputToState` 的 `result_comparator` 分支改为调用 `compareMetrics(run)`，把 LLM 的 `verdict` 字段丢弃并记录一条 `llm_verdict_ignored` 事件（用于观察模型判断与计算判断的偏离率——这个指标本身就很有价值）。

### 3.6 CoE 报告重建（D20、D23）

`buildLiveCoeReport`（pipelineEngine.ts:989-1079）当前把被审计方自述的 JSON 当证据。重写为：

```
buildCoeReport(run):
  draft = 最新的 paper 草稿（initial_drafter / rebuttal_coder / paper_enhancer 的 sections）
  numbers = extractNumbers(draft)                  // 见下
  ledger = run.state.metric_ledger
  alignments = []
  for n of numbers:
      match = 在 ledger 中查找 |n.value - n.text| < tol 的条目
      if match: alignments.push({ text: n.raw, metric_id: match.metric_id, aligned: true })
      else:     issues.push(`论文中的数字 ${n.raw} 没有对应的实验记录（上下文："${n.context}"）`)
  // 代码-方法一致性：只由方法-代码审计器的工具调用产物支撑
  code_checks = 从 method_code_auditor 这一步的 tool_calls 里提取 read_file 的目标与 apply_patch 的 before_sha
  ...
  integrity_passed = issues.length === 0 && citation_all_verified
```

`extractNumbers` 的工程细节（**容易踩坑，实现时注意**）：

- 正则：`(?<![\w.])(-?\d+(?:\.\d+)?)(?:\s*%|\\%)?(?![\w])`，先提取再过滤。
- 白名单排除：年份（1900–2100 的整数且上下文含 "et al."、"20xx 年"）、章节号（`1.2.3`）、表号/图号（`Table 2`、`Fig. 3`）、页码、`k`/`M`/`B` 后缀的参数量（这些应改由"模型配置证据"校验而非指标台账）。
- 百分比：论文写 `81.2%` 而台账是 `0.812` → 允许 `text/100` 匹配（显式记为 `percent_normalized`）。
- 同一数字可能匹配多条 ledger：优先选 `protocol_hash` 等于当前主协议、`created_at` 最近的一条，并在 `alignments` 里记 `ambiguous: true`。

报告结构（`CoeAuditReport` 扩展，只增字段）：

```ts
interface CoeAuditReport {
  // ...原字段保留
  numbers_found: number
  numbers_aligned: number
  unmatched_numbers: Array<{ raw: string; context: string }>
  citation_verified: number
  citation_unverified: number
  integrity_passed: boolean          // 现在由计算得出
  issues: string[]
  generated_by: 'computed'           // 新增：标记不再是 LLM 自述
}
```

### 3.7 引用核验 fail-closed（D21）

- `ref_verifier` 的输出 schema 里，每条引用必须有 `verified: boolean` **且** `evidence: {kind:'doi'|'arxiv'|'url'|'db', ref: string, fetched_at: string}`。
- **缺 `evidence` 视为未核验**。校验规则改造：`verified: r.verified === true && Boolean(r.evidence?.ref)`（现状是 `r.verified !== false`，即缺省通过）。
- 引用来源：从草稿的参考文献列表解析；若草稿没有结构化参考文献（当前 `sections` 是自由文本），先加一步确定性解析（`extractCitations(sections)`，识别 `[12]` 编号 + `Author et al., Venue Year` 模式）。解析不出 → `unmatched_numbers` 之外再记 `citations_unparseable`，并让 `ref_verifier` 先去规范化参考文献格式。
- 联网核验：R6 之前，`evidence.kind` 只允许 `db`（本地 BibTeX/库文件）或留空；R6 之后接 `kind:'doi'` 的 HTTP 查询。**本轮先把"没有证据就不通过"的语义立住**，这是防虚构引用的最小充分条件。

### 3.8 可复现性块（D22）

每个"产生过 metric 的步骤"在结束时写一份 `artifacts/<step_id>/repro.json`：

```json
{
  "step_id": "step_ab",
  "role": "fullset_coder",
  "code_git_sha": "…",
  "config_hash": "…",
  "seed": 42,
  "command": "python train.py --cfg configs/base.yaml --seed 42",
  "task_id": "task_ab12",
  "image": "pytorch/pytorch:2.3.0-cuda12.1-cudnn8-runtime",
  "gpu_ids": ["0"],
  "started_at": "…",
  "duration_sec": 812,
  "env_subset": {"PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True"}
}
```

来源全部是宿主已知信息（`tool_calls`、`session.effective_config`、`exec_tasks`），不向 LLM 索取。这份文件是论文 Appendix 的机器可读基础，也是 R7 回放的输入。

**推荐（v2，需 R6 配合）：固定评测入口。**
把评测脚本做成容器内只读挂载 `/opt/pf/eval_entry.py`（`:ro`），要求所有 metric 必须经它打印 `[PF_METRIC]`；宿主记录该文件 sha 并在 `protocol_hash` 中体现。这样 Agent 无法通过改写评测脚本抬高分数。代价：需要平台给每类任务提供评测模板，属于产品设计决策，本轮先出设计文档，不阻塞主线。

### 3.9 反作弊的边界（必须诚实记录）

即使做了上面全部工作，Agent 仍可以在训练脚本里硬编码 `print('[PF_METRIC] {"name":"val_score","value":0.99}')` 来伪造指标。**这不能靠技术完全防住**，只能提高成本：

1. `spec_auditor` 的 prompt 与检查清单新增"评测协议审查"：评测代码是否真的从测试集算指标、是否在训练集上评估、是否有 `torch.no_grad()` 缺失、是否对 test split 做了调参。
2. `protocol_hash` 里包含 `eval_script_sha`：换评测脚本就必须重新跑 baseline 比较。
3. R8 的隔离评审只看 ledger + code diff（不看作者的雄辩）。
4. 长期：§3.8 的固定只读评测入口。

把这些写进 `docs/agent-optimization/known-limits.md`，避免后续把"完整性审计通过"误解为"结果一定真实"。

### 3.10 UI

- 步骤详情新增「证据」页签：列出本步产生的 metric（含来源 task_id、可点开 spill 日志）、repro.json。
- 论文草稿预览里给每个已对齐数字加脚注标记（`val_score 81.2% [met_a1b2]`），未对齐数字高亮为红色。
- run 详情新增「完整性」卡片：`numbers_found / numbers_aligned / unmatched / citations_verified`。

---

## 4. 任务清单

- [ ] 4.1 `server/evidence/types.ts` + 无第三方依赖的 schema 校验（复用 R1 的校验器）。
- [ ] 4.2 `collectMetrics`：stdout 标记解析 + `metrics.json` 解析 + 去重（同 `(name, source_ref, code_git_sha)` 只保留一条）。
- [ ] 4.3 `db.ts` 新增 `pipeline_metrics` + `pipeline_evidence` 表与 upsert/query。
- [ ] 4.4 `runLiveStep` 接台账；删除 `primary_metric_value` 直赋（837-850 段）。
- [ ] 4.5 `submit_result` 校验（§3.4 四条规则 + 2 次重试上限）。
- [ ] 4.6 `protocol_hash` 计算 + `compareMetrics` 替换 `result_comparator` 分支（918-937）。
- [ ] 4.7 `buildCoeReport` 重写 + `extractNumbers`（含白名单与百分比归一化）+ 单测。
- [ ] 4.8 `ref_verifier` 校验改 fail-closed；`extractCitations`。
- [ ] 4.9 `repro.json` 写入。
- [ ] 4.10 提示词注入协议：`baseline_coder`/`subset_coder`/`fullset_coder`/`ablation_coder` 的 instruction 里明确"必须打印 `[PF_METRIC]` 或写 `metrics.json`，否则步骤不会通过"。
- [ ] 4.11 UI 三处（步骤证据页签、草稿数字标记、完整性卡片）。
- [ ] 4.12 `known-limits.md`。

---

## 5. 验收清单

### 5.1 自动化测试

| 测试 | 断言 |
| --- | --- |
| `metricParse.test.ts` | 合法标记行解析成功；非法 JSON 产生 warn 而非 metric；同一 task 多次打印取最后一条并记 `superseded` |
| `claimMismatch.test.ts` | 声明 0.91 / 台账 0.8123 → 工具错误回灌，两次后步骤 `invalid_payload`；台账不受影响 |
| `protocol.test.ts` | 换 seed 或换评测脚本 → `protocol_hash` 变化 → 比较器判 `Invalid` |
| `compare.test.ts` | `higher_is_better` 双向；差值 0 → `NotBetter`；3 seed 均值比较 |
| `coeNumbers.test.ts` | 草稿含 `81.2%` 与台账 `0.812` → 对齐；草稿含 `0.93` 无台账 → `issues` 含该数字；年份/表号不误报 |
| `refFailClosed.test.ts` | 缺 `evidence` 的引用 → `integrity_passed=false` |

### 5.2 端到端（人工）

1. 跑一次完整的 Stage 2→4。检查：`pipeline_metrics` 行数 = 实际产生指标的实验次数；每行都能在 `tool_calls` 里找到对应 `exec_command`。
2. **篡改实验**：手动把台账里某条 value 改大 → 论文数字对齐检查应把原数字标为未对齐（验证 CoE 读的是台账而不是草稿）。
3. **篡改声明**：用 prompt 覆盖强制 `subset_coder` 声明 `0.99` → 步骤失败并给出实测值；`run.error_message` 指向 metric mismatch。
4. 检查 `repro.json` 能独立复现：拿它的 `command` + `code_git_sha` + `config_hash` 手动跑一次，指标在噪声范围内一致。

### 5.3 红线检查（code review 时必须过）

- `grep -rn "primary_metric_value" server/` → 只允许出现在**声明校验**与**旧记录兼容**两处，不允许出现在任何写 `state.best_artifact` 的路径。
- `grep -rn "state.integrity =" server/` → 只允许来自 `buildCoeReport`。

---

## 6. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 严格化后通过率低（模型不打印标记行） | instruction 里给完整示例；`malformed_marker` 错误回灌时附正确格式；灰度一个角色先试 |
| 数字提取误报（论文里 0.5 这类通用值） | 白名单 + 上下文窗口判定（±40 字符）+ `ambiguous` 标记；把误报率记录在验收文档里，超过 10% 则收紧正则 |
| `protocol_hash` 过严导致 baseline 频繁失效 | 只在"比较"时要求一致，不要求整条 run 一致；提供 `--allow-protocol-drift` 开关（记录为 `drift` 判决，不进入 StrictlyBetter） |
| 历史 run 没有台账 | `state.metric_ledger` 缺省为空数组；CoE 对旧 run 直接标 `generated_by:'legacy'` 并跳过数字对齐，不阻断展示 |

回滚点：`agent-opt/r3: evidence grounding`。

---

## 7. 交付后给 R4/R8 的接口保证

- `run.state.metric_ledger: MetricRecord[]` 与 `pipeline_metrics` 表一致（同一 order）。
- `compareMetrics(run, scope)` 是纯函数，可被 R4 的门禁直接调用（返回 `StrictlyBetter | NotBetter | Invalid`）。
- `buildCoeReport(run)` 不再依赖 LLM 输出，可被 R8 的隔离评审器在**无作者上下文**下调用。
- `repro.json` 是 R7 回放的最小充分输入。
