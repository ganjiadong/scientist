# 实施台账

> 当前状态：**规划完成，代码未动**。每完成一个 round，把对应行改成「✅ 已完成」并填 commit、测试数、异常记录。

## 状态总表

| 轮次 | 主题 | 状态 | commit | 测试数 | 备注 |
|---|---|---|---|---|---|
| R1 | 删除工作台执行时间线 | ⬜ 未开始 | — | 基线 344 | 含 D1-b 回滚入口迁移（可选） |
| R2 | 容器交互终端 | ⬜ 未开始 | — | — | 先跑 R2.0 探测决定路线 A/B |
| R3 | AgentSession 运行时 | ⬜ 未开始 | — | — | 核心接缝，最容易踩回归 |
| R4 | per-agent 生命周期 | ⬜ 未开始 | — | — | 依赖 R3 模型稳定 |
| R5 | 审阅模式按 agent | ⬜ 未开始 | — | — | checkpoint 改造风险最高 |
| R6 | Agent 控制台 UI | ⬜ 未开始 | — | — | 依赖 R2 + R4 |
| R7 | 硬化与验收 | ⬜ 未开始 | — | — | 含验收脚本 |

## 每轮必须记录的内容

1. **前置探测结果**（R2.0 的 docker socket / bash 探测、R3 的旧库迁移 dry-run）。
2. **实际改动文件清单**：与规划里「改动清单」的差异要逐条说明原因。
3. **测试**：新增测试文件与用例数；`npm.cmd run test` 的实际 pass 数。
4. **质量门**：`typecheck` / `test` / `build` 三条的实际退出码。
5. **手工验收**：`README.md` §10 里对应的条目逐条打勾或写明失败现象。
6. **偏差与遗留**：计划外的取舍、临时开关、留给下一轮的问题。
7. **回滚演练**：至少记录一次「关掉本轮开关后系统仍可用」的验证结果。

## 规划期的调研记录（已完成）

| 项 | 结论 |
|---|---|
| 工作台时间线归属 | 是**项目事件时间线**（`GET /projects/:id/timeline`），不是 pipeline 时间线；后端有 3 个其他消费者，不能下线 |
| S1–S6 是否可独立启停 | 否。只有 run 级 7 个动作 + 整条 restart；`current_stage` 是单游标，`stage_status` 是派生视图 |
| Agent 调用边界 | `runAgentStep` 一次性函数，history 局部变量，无 transcript 表 |
| steer 现状 | run 级单队列，drain 点在工具 batch 边界（`agentLoop.ts:674`），4 条语义被 `steer.test.ts` 锁定 |
| 审阅闸门 | run 级单句柄 + 进程级档位；`reviewGate` 在函数内 `continue` 挂起，跨请求无法恢复 |
| 容器 exec | CLI 一次性、无 TTY、stdin 关闭；容器常驻（keepalive PID1） |
| WS 基建 | 已有 `WebSocketServer({noServer:true})` + upgrade 分流 + IP 过滤，可复用 |
| 前端依赖 | 已有 `ws` / `@xterm/xterm` / `@xterm/addon-fit`；无 node-pty / dockerode |
| 前端测试 | 无测试框架，只有 typecheck / build |
| 不可动清单 | 见 `00-baseline-and-gap.md` §C（6 条） |

## 变更历史

- 规划 v1：清空上一轮 14 份文档（可从 `5b5674a` 取回），建立本轮 12 份文档（README + 00 + 01 + 7 个 round + known-limits + 本文件）。
