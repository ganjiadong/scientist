# 已知限制与反作弊边界

> 本文件对应 [round-03-evidence-grounding.md](./round-03-evidence-grounding.md) §3.9 与任务 4.12。
> 目的：**不要让任何人把"完整性审计通过"误解为"实验结果一定真实"。**

---

## 1. 证据链现在能保证什么

已完成（R3，commit `dfaa52f`）：

| 保证 | 机制 | 可核验方式 |
| --- | --- | --- |
| 状态里的指标来自真实进程输出或产物文件 | 宿主在 exec 边界解析完整日志的 `[PF_METRIC]` 行，或扫 `artifacts/**/metrics.json` | `pipeline_metrics` 表，每行带 `source_ref`（task_id / 文件路径） |
| 模型不能用自己的数字覆盖台账 | `submit_result` 的声明与台账比对，不一致即回灌错误；连续 2 次失败步骤失败 | `claim_rejected` 事件 + `run.error_message` |
| 严格比较不可被"两个不同协议的数字"骗过 | `protocol_hash`（split/seed/eval_script_sha/dataset_id/metric_def）不一致直接判 `Invalid` | `compareMetrics()` 返回值 |
| 论文正文数字要对上台账 | `buildCoeReport` 计算式：`extractNumbers(draft)` 逐条对齐，未对齐进 `issues` | `state.coe_audit.unmatched_numbers` |
| 引用默认不通过 | `verified === true && evidence.ref` 才算核验 | `state.coe_audit.citation_checks` |
| 指标可复现 | `artifacts/<step_id>/repro.json`（command / code_git_sha / config_hash / seed / image / gpu） | 直接拿该文件重跑 |

## 2. 仍然防不住什么（必须承认）

### 2.1 硬编码指标

Agent 完全可以在自己写的训练脚本里打印：

```python
print('[PF_METRIC] {"name":"val_score","value":0.99,"split":"test"}')
```

宿主会忠实地把它记成"真实指标"。**这一条无法靠技术根治**，因为"什么算真实评测"取决于实验代码本身，而实验代码是 Agent 写的。

现有的**成本抬高**手段（不是免疫）：

1. `protocol_hash` 含 `eval_script_sha`：换评测脚本就必须重跑 baseline，不能悄悄换口径。
2. `spec_auditor` 的检查清单要求审查评测协议（是否用 test split、是否 `torch.no_grad()`、是否在 test 上调参）。
3. CoE 会比对"训练/评测代码是否被审计器实际读过"；没读过则所有 method-code 对齐强制 `aligned=false`。
4. R8 的隔离评审器只看台账 + code diff，不看作者叙述。
5. 长期方案：平台提供**只读评测入口** `/opt/pf/eval_entry.py`（`:ro` 挂载），所有 metric 必须经它打印，其 sha 进 `protocol_hash`。这是产品级功能，尚未实现（见 round-03 §3.8 v2）。

### 2.2 方法-代码一致性只到"读过没读过"

当前判定是：审计器的 `tool_calls` 里是否有读取代码文件的行为；没有 → 所有 alignment 强制 `aligned=false`。
**没有做符号级比对**（例如"论文公式 (3) 的 $\lambda$ 是否等于 `config.wd`"）。因此 `aligned: true` 只表示"审计器读过代码并声称一致"，不等于数学上逐项核对过。

### 2.3 引用核验依赖可用来源

- 现在只支持 `kind: 'db'`（本地库文件）与留空。
- 联网核验（DOI / arXiv / Semantic Scholar）依赖 R6 的网络白名单与外部 API 可用性，尚未接通。
- 因此"引用通过"的强含义是"作者提供了可核验的引用标识"，而非"我们独立确认了该文献存在且内容相符"。

### 2.4 数字提取有误报/漏报

`extractNumbers` 用正则 + 白名单（年份/表号/章节号/参数量）。已知边界：

- 区间写法（`0.81–0.83`）会被拆成两个数字，可能只对齐一半。
- 公式里的符号常量（`1e-4`）不在台账范围，会被记为 unmatched。
- 中文数字、"约 0.8"这类模糊表述不做归一化。

因此 `integrity_passed=false` **可能**是误报（需人工看 `unmatched_numbers` 的上下文），但 `integrity_passed=true` 不会因此变松（fail-closed）。

## 3. 建议的运维姿态

1. **把 `integrity_passed` 当"必要条件"，不当"充分条件"。** 交付论文前仍应人工抽查 2–3 个关键数字的 `repro.json`。
2. **看 `llm_verdict_ignored` 事件的频率**：如果模型判断与计算判断经常不一致，说明该角色的 prompt 或模型不适合做这件事。
3. **看 `policy_unmatched` 与 `claim_rejected` 的分布**：前者告诉你命令策略覆盖不足，后者告诉你模型在编数字。
4. **复现抽检**：任选一个 `repro.json`，用它的 `command` + `code_git_sha` + `config_hash` 手跑一次，指标应在噪声范围内一致。

## 4. 与其他轮次的关系

- **R6** 提供网络白名单后，可把 `evidence.kind='doi'` 接通（§2.3）。
- **R8** 的隔离评审是"降低偏差"，不是"证明真实"；它和本文件说的是两件事。
- 如果未来做"固定只读评测入口"（§2.1 第 5 条），届时可以更新本文件，把 §2.1 的结论从"防不住"降级为"成本很高"，**但永远不要写成"已经防住"**。
