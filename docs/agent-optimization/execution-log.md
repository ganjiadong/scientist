# 执行记录：八轮优化的落地结果

> 本文件是**执行台账**（方案文档见 [README.md](./README.md)）。
> 记录：每轮的提交、我复核时实际跑过的命令与看到的证据、明确未做的项、以及必须人工在真环境验证的清单。
> 原则：**只写做过的**。`DEFERRED` 就是没做，不折算成"部分完成"。

---

## 1. 提交序列

| 轮次 | 主题 | commit | 测试总数 |
| --- | --- | --- | --- |
| — | 方案文档（11 篇） | `314e0fe` | — |
| R1 | LLM 客户端与结构化输出底座 | `76b5add` | 23 |
| R2-A | Agent 循环 + 8 个本地工具 | `0459056` | 61 |
| R2-B | exec 工具 + `runLiveStep` 适配层 + 事件 + 前端工具列表 | `6f4b16f` | 70 |
| R2B | goal + yolo 档位 + 自停收敛 + steer | `f1468e0` | 114 |
| R3 | 证据台账 + 声明校验 + protocol_hash + 计算式 CoE | `dfaa52f` | 149 |
| R4 | 声明式流程 + 48 行门禁表 + attempt + 作用域 + 回滚 | `62ac21e` | 173 |
| R5 | 八层上下文 + 两级压缩 + prompt 库 + 计价与成本预算 | `4ecb261` | 207 |
| R6 | 命令策略引擎（63 条规则）+ 三档权限 + `/share:ro` + 审计 | `a348a8a` | 251 |
| R6b | 审批/审计 REST + `share_pull/push` + 策略页签 + 安全模型文档 | `cd59186` | 263 |
| R7 | 事件信封 + 投影/回放 + `tool_calls` + 变更账本 + reconcile + `/metrics` | `881a53d` | 291 |
| R8 | 角色能力契约 + 隔离评审（已接线）+ 评审团/子 Agent/分支/并发模块 | `3115f90` | 334 |
| R8b | 评审团真扇出 + 子 Agent 装机 + 按 scope 分支 + 并发闸门包真实调用 | `bc5b58b` | **344** |

---

## 2. 每轮我独立复核了什么（不看子代理自述，只看输出）

统一门禁（每轮都跑，记录在 README §6 的备注列）：

- `npm.cmd run typecheck` → 0 error（前端 + `tsconfig.server.json`）
- `npm.cmd run test` → 全绿（数字见上表）
- `npm.cmd run build` → exit 0
- `U+FFFD` 自查（node 遍历 `server`/`frontend`/`scripts` 的 ts/tsx/md/json）→ 0

逐轮的点检：

| 轮次 | 额外核验 |
| --- | --- |
| R1 | 新 schema 覆盖旧 `roleJsonSchemaHint` 全部 **54 个字段、0 缺失**（脚本比对 `git show HEAD:server/pipelineEngine.ts`）；无 `@ts-ignore` |
| R2 | `review` 组工具集实测无 `apply_patch`/`write_file`；`applyLiveOutputToState` 未被改动（hunk 位置核验）；前端 diff 纯新增 |
| R2B | `chatWithStep` 已无直连 LLM、无 `slice(0,3500)`；`SerializedPipelineRecord` 的 `Omit` 已含 `pendingInput`/`reviewWaiter`；`/input` 路由注册在 `/:action` 之前 |
| R3 | `git grep parsed?.primary_metric_value` → **none**；状态里唯一写入 `primary_metric_value: bestMetric.value`；`state.integrity` 仅来自计算式 `buildCoeReport`；引用判定 `verified===true && evidence.ref` |
| R4 | **§3.3 表 48 行 → 断言 48 行**（断言 kind/nodes/status/scope，`GATE_TABLE_ROW_COUNT` 守门）；`pipelineEngineAdapter.test.ts` 0 行变更；24 行删除逐条核对为预期（Omit / loops 作用域化 / `branchQueueInsert`→`deferTransitions` / `stepOnce`） |
| R5 | `registry: 26 个 default_system_prompt 与 git HEAD 的 roles.ts 逐字相同` PASS；goal 预算接线（`goalBudgetsFromConfig` → create/restart）；`usage_limited`/`budget_limited` 落点 |
| R6 | 规则单一真相：`rules.json` 63 条，`runtime/policy.ts` 0 条规则定义（只有兼容接口 + 委托）；`yoloNoPrompt` 仍绿 |
| R7 | **病根**：`DELETE FROM pipeline_events` 已消失（原每次 250ms 持久化会清空事件流）；`state_json` 双写保留；`200 组随机序列 从零重放 === 增量维护（含 computeReady）` PASS + 反向用例（抹掉 `gate_evaluated.transition` 必被检出）；`resumeReconcile` 断言不出现 `pipeline_resumed/pipeline_started/attempt_started`；前端 `PipelinePage +4/−259` 纯搬移 |
| R8 | `manifest: 26 段 prompt 正文一字未改` PASS；`reviewIsolation` 断言 prompt 不含作者 summary、无 `evidence_refs` 的意见被丢弃 |
| R8b | 派生工具策略接缝只放行 `can_spawn` 派生出的工具名，其余原样委派 base；`applyLiveOutputToState` 内新增仅 2 行（`idea_selector` 的分支合并），无转移逻辑改动 |

---

## 3. 我在执行中修掉的三个真实缺陷（不是子代理报告的）

1. **DNS 过滤默认开启但解析器从未启动**（R6 核心）
   `dnsFilterEnabled()` 原为"未设置即开启"，而 `dockerRuntime` 会据此给容器注入 `--dns <bridge 网关>`。解析器没被 `start()`，导致新容器 DNS 整体失效（pip/HF/git 全挂）。且测试把这个错误默认值写死了。
   修法：改为显式 `1/true/on/yes` 才启用；同步改测试断言与 `.env.example`；在函数注释里写明原因。

2. **测试脚本约 50% 概率 exit 1**（R8 核心）
   不是"runner 抖动"：默认 40 路并发下 `structured.test.ts` 触发 Node test runner 的 IPC 反序列化崩溃（`Unable to deserialize cloned data`），该文件单跑 8/8 稳定。
   修法：`--test-concurrency=1`，连跑 5 次 `344 pass / 0 fail`（≈51s）。否则每轮的"测试通过"门禁与 `deploy.sh build` 都不可信。

3. **收尾缺口两处会造成运行时不可用**（R6 收尾 / R8 接线）
   R6 的审批能挂起却**没有任何接口能解决**（切到 `untrusted`/`on_request` 会挂到 30 分钟超时）；R8 的子 Agent/评审团/分支/并发只有模块没接线（功能等于不存在）。
   处理：分别派有界收尾（`cd59186`、`bc5b58b`），并要求"接不了就停手报告，不要半接"。

---

## 4. 明确未做（DEFERRED，按影响排序）

| 项 | 现状 | 影响 | 建议 |
| --- | --- | --- | --- |
| **DNS 解析器未在服务启动时拉起** | 只有实现与容器 `--dns` 接线 | 网络 L2 白名单实际未生效（现在默认关闭，等于"没有过滤"，不是"错误过滤"） | 下一轮：`server.ts` 启动 `new DnsFilter({port:53}).start()`，失败即回退不作 `--dns` 注入 |
| **GPU 租约（waiting_gpu / 命令排队 / 超时释放）** | 未实现 | 单卡 `n_seed=3` 的 OOM 风险未受控（现靠 `MAX_CONCURRENT_BRANCHES=2` + 人工） | 有 GPU 的机器上做，需真实 `nvidia-smi` |
| **跨 run 项目记忆**（`MEMORY.md` / `record_memory` / 注入 / 标记错误） | 未实现 | 每次 run 从零踩坑，经验不沉淀 | 低风险，可独立一轮 |
| **三处 UI**（分支看板 / 评审团 / 记忆） | 未实现 | 数据接口就绪（`/tool-calls`、`replay`），但没有可视化 | 与上面两项一起做 |
| **`arbitrateBranchOutcomes` 接解释器** | 纯函数 + 测试在，解释器仍走 `eliminate_scope` | 分支失败语义沿用 R4 的旧行为 | 小改动 |
| **论文数字脚注标记**（R3 §3.10 第 2 项） | 只做了完整性卡片的 unmatched 列表 | 读者不能在正文里点到 `metric_id` | 需要草稿渲染组件 |
| **配置中心 `context_window` 输入框** | 值可经 API 改，无 UI 字段 | 运维要改窗口得用 API | 该文件 1900+ 行，改前先拆分 |
| **`share_push` 在非 never 档一律 403** | 设计取舍 | 严格档下无法往共享目录写，只能 `share_pull` | 需要给宿主侧通道补 run/step 归属才能挂审批 |

---

## 5. 必须人工在真环境验证的清单（我无法代跑）

> 前置：Linux + Docker + NVIDIA Container Toolkit + 至少一个真实 LLM 端点；`.env` 从 `.env.example` 复制，`PAPER_FACTORY_RUNTIME_PROFILE=yolo`（默认）。

**A. 工具循环能自修复（R2 核心价值）**

1. 在项目任务目录放一个坏掉的 `workspace/train.py`（配置路径错 + 缺依赖），运行 `subset_coder` 步。
2. 期望：`list_files → read_file → apply_patch → exec_command(失败) → 读全量日志 → apply_patch → exec_command(成功) → submit_result`；**零次 `pauseOnFailure`**；`train.py` 除目标两处外字节级不变。

**B. goal 与 yolo 形态（R2B）**

3. 全自动跑一次：goal 面板 `active → complete`，无人干预；`plan` 有过程记录；总 token/成本不超预算。
4. 让 coder 试 `rm -rf /workspace/workspace` → 不弹窗、被策略拒绝、日志里能看到模型改道；试 `pip install transformers` → 默认档直接执行并记 `policy_decisions`。
5. 手动模式：节点结束进 `awaiting_review`，在同一节点追问"batch 改 64 重跑" → Agent 继续调工具/改文件/重跑/自停 → 再次 `awaiting_review`；检查 `tool_calls` 连续、`pipeline_steps` 只有一行。

**C. 证据链（R3）**

6. 篡改：手动把 `pipeline_metrics` 某条 value 改大，`buildCoeReport` 应把原论文数字标为 unmatched。
7. 篡改声明：让 `subset_coder` 声明 `0.99`（实测 `0.81`）→ 步骤失败并给出实测值。
8. 复现：任取 `artifacts/<step_id>/repro.json`，用其 `command`+`code_git_sha`+`config_hash` 手跑，指标应在噪声范围内一致。

**D. 门禁与控制面（R4）**

9. 构造 `spec_auditor` 判 Failed → 应回 `fullset_engineer`，用尽后 idea `eliminated`，run 终态不是 `completed`。
10. `n_seed=3, target_good_ideas=2` → 真的进 3 个 idea 的 `subset_coder`；被 `Bad` 的不进 `fullset_coder`。
11. `result_comparator` 判 `NotBetter` → 工作区回滚到 `best_git_sha`，`git tag` 里有 `pf_discarded_*`。
12. 崩溃恢复：`fullset_coder` 执行中 `kill -9` 服务 → 重启后 run `paused`、attempt `interrupted`、无重复 step、`resume` 从同一节点继续（**不自动续跑**）。

**E. 上下文与成本（R5）**

13. `PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW=16000` 制造压力 → 跑 20+ 步，观察 `compactions` 增长、无一步因上下文失败。
14. `max_cost_usd=0.05` → run 在约 0.05 美元处停止，状态 `budget_exhausted`，`finished_reason` 写明超了哪个键。

**F. 沙箱与策略（R6）**

15. 容器内 `rm -rf` 被拒且 `docker` 侧无该命令执行记录；写 `/share` 失败（`:ro`）；`GET /pipelines/:id/policy-decisions` 能看到记录。
16. 切 `PAPER_FACTORY_RUNTIME_PROFILE=strict-human` → `pip install` 出现待审批；`POST .../approvals/:id/decision {allow_once}` 后继续；不处理则 30 分钟自动 deny。

**G. 可观测与回放（R7）**

17. `curl /metrics | grep pf_tool_calls_total` 有数据；跑一条失败命令后 `ok="false"` 增长。
18. 挑一个判决异常的 run，用 `/replay?upto_seq=` 定位到具体 `gate_evaluated`；`scripts/verify-replay.ts` 退出码 0。
19. 变更账本与 `git diff --stat` 一致（排除 `artifacts/**`、`logs/**`、`.pf/**`）。

**H. 多智能体（R8）**

20. 评审隔离抽查：让作者在某步 `summary` 里写"实验极其充分"，评审报告里**不应**引用这句话。
21. 评审团：3 份评分 → step 的 `score` 是中位数、`must_fix` 去重、极差 >4 标 `controversial`；`n_reviewers=1` 退化正常。
22. 子 Agent：`ablation_planner` 派生 `ablation_coder` → 父拿到摘要（无子 transcript）、父 usage 增加、事件带子 `scope_key`；非白名单角色调用返回 tool_error。
23. 分支隔离：两个 idea 的 `branches/<scope>/workspace/train.py` 内容不同；`idea_selector` 选中后主工作区等于选中分支；`workflow_version=1` 的老 run 不产生 `branches/`。

---

## 6. 一句话结论

**能力上限变了，可信度上限也变了**：Agent 现在会读、会跑、会看错误、会自己修；数字从进程输出进台账再到论文；判决真的能改变流程；默认 yolo 不打断，但每一次命令都过策略并留审计。

**但有一条仍然是空的**：`[PF_METRIC]` 可以被训练脚本硬编码伪造 —— 这不是实现缺陷，是产品与评测协议的边界，见 [known-limits.md](./known-limits.md)。要真正收紧，需要做"平台只读评测入口"（`/opt/pf/eval_entry.py` + sha 进 `protocol_hash`）。
