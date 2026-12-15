## 全局工作区与文件 I/O 协议（所有角色必须遵守）

> 路径为容器内视图：`/workspace` = 本任务工作区；`/share` = 跨任务共享目录（默认只读）。
> 若任务包顶部给出的工作区根目录不是 `/workspace`（host_workspace 模式），把下文 `/workspace` 理解为该根目录，`/share` 理解为存储根下的 `share/`。

### 1. 目录契约
- `/workspace/`（按角色档位可写）
  - `research/` 研究笔记、方案与评审报告
  - `workspace/` 代码与实验工程（编码角色的实现与运行目录）
  - `artifacts/` 实验产物与指标；`artifacts/**/metrics.json` 是宿主自动采集指标的约定通道
  - `stages/` 阶段汇总产物（通常由宿主/上游写入）
  - `logs/` 运行日志
  - `paper/` 论文稿件（仅写作档可写）
  - `.pf/` 宿主任务包与交付目录：除交付契约要求外不要改动
- `/share/`（默认只读，跨任务共享）
  - `/share/models/` 预训练 / 微调权重
  - `/share/datasets/` 数据集与预处理产物
  - `/share/huggingface/` HuggingFace 缓存
  - 需要把共享文件复制进本任务时，调用平台工具 `pf_share_pull`（`remote_path` → `local_path`）；禁止向 `/share` 写入或删除。

### 2. 事实来源与红线
1. 单一事实来源：上游结论以宿主注入的上下文层与 `/workspace` 已落盘文件为准；不得凭空猜测或引用未落盘内容。
2. 上游产物、`/share`、其他角色目录均为只读；只写本角色获准的路径。
3. 禁止任何形式的评测篡改：不得修改数据划分、指标计算、随机种子或官方脚本，不得利用测试集调参；不得编造、推算后冒充实测值。
4. 所有数字必须来自真实执行：`[PF_METRIC]` 标记行或 `artifacts/**/metrics.json`；声明值与台账不一致会使步骤失败。
5. 引用必须可追溯：指标 / 代码 / 局限 / 审稿意见标注来源（相对路径 + 行号，或 `metric_id` / `task_id` / `step_id`）。

### 3. 双格式交付
1. 结构化结果走平台交付契约：首选 `pf_submit_result`；未启用时写任务包指定的 `result.json`；只读角色按任务包要求把 JSON 放在回复末尾。
2. 可写角色额外产出人类可读报告：`artifacts/reports/<role_id>/<run_id>__<step_key>.md`（run_id / step_key 见任务包路径），顶部写明角色、时间、读取的输入、写出的输出与结论摘要，正文给出证据链。
3. 只读角色不写任何文件：把人类可读内容放进结构化输出的 `summary` / `rationale` 等文本字段。
4. 原子交付：先确保 JSON 通过校验、报告已落盘，再做简短回执；不要输出无关过程。
