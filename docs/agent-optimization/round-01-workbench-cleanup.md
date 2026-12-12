# R1 · 删除工作台的「执行时间线」

## 目标

工作台左栏不再有「执行时间线」tab；删掉它的渲染、筛选、分页与数据请求。后端事件表与端点**不动**（`00-baseline-and-gap.md` §C）。

## 现状锚点

- JSX `ExperimentWorkbenchPage.tsx:486-530`；渲染 `renderEvent` `:755-880`；tab 类型 `:71`，默认 `:101`；数据 `refreshLive` `:154-177`；派生 `:228-240`；回滚 `:309-321`；聚焦 `:323-326`；筛选辅助 `:74-82`；计数 `:479-483`；分页 `:519-527`。
- 数据源：`listTimeline`（`frontend/src/api/index.ts:166-176`）→ `GET /api/v1/projects/:id/timeline`（`server.ts:343-359`）。

## 设计决定

- **D1-a**：只删前端消费，不删后端。`ProjectsPage.tsx:516` 与 share 审计仍在用同一端点。
- **D1-b**：回滚入口迁移到文件浏览器。`DiffCard`（`frontend/src/components/DiffCard.tsx`）已能展示 diff，`FileExplorer`（`frontend/src/components/FileExplorer.tsx`）已有 `onSaved` 回调；在文件详情里加「回滚到该版本」按钮，调用既有 `rollbackSessionFile`（`frontend/src/api/index.ts` 对应 `POST /sessions/:id/files/rollback`，`server.ts:493`）。若本轮不做，则必须在 `known-limits.md` 明确「UI 无回滚入口」。
- **D1-c**：左栏 tab 从 `'timeline' | 'files' | 'share'` 改为 `'files' | 'share'`（R2 再加 `'terminal'`），默认 `'files'`。

## 改动清单

| 文件:行 | 动作 |
|---|---|
| `frontend/src/pages/ExperimentWorkbenchPage.tsx:34` | 删 `listTimeline` import |
| `:48` | 删 `TimelineEventView` 类型 import |
| `:58` | 删 `TIMELINE_PAGE` 常量 |
| `:71` | `LeftTab` 去掉 `'timeline'` |
| `:74-82` | 删 `isAgentSource` / `sourceLabel`（只服务时间线筛选） |
| `:96-99` | 删 `timeline` / `timelineTotal` / `timelineLimit` / `sourceFilter` state |
| `:101` | 默认 tab 改 `'files'` |
| `:154-177` | `refreshLive` 去掉 `listTimeline` 分支与 `setTimeline*`，保留 `listSessionTasks` + `getSession` |
| `:228-240` | 删 `chronological` 计算（`useMemo`） |
| `:455-484` | tab 头去掉时间线按钮与计数 |
| `:486-530` | 删整块（筛选条 + 列表 + 分页） |
| `:752-880` | 删 `renderEvent` 与相关辅助 |
| `:309-321` | `rollback()` 迁移到 `FileExplorer`（D1-b），或删除 |
| `:323-326` | `focusTask()` 保留（R2 终端 tab 要滚动到终端）；若保留则改名为 `focusTaskPanel` |
| `frontend/src/components/TerminalLogViewer.tsx:409` | 空态文案改为「运行一条命令，或打开交互终端」 |
| `frontend/src/components/FileExplorer.tsx` | 新增「回滚」入口（D1-b） |
| `frontend/src/api/index.ts:166-176` | **保留** `listTimeline`（ProjectsPage 用） |
| `server.ts:343-359`、`server/store.ts:2085-2109`、`server/db.ts` timeline 相关 | **不动** |

## 测试

1. 新增 `server/__tests__/workbenchInvariants.test.ts`（源码级不变量，D-07）：
   - 读 `frontend/src/pages/ExperimentWorkbenchPage.tsx` 文本，断言**不含** `listTimeline(`、`renderEvent(`、`执行时间线`、`'timeline'`；
   - 断言**含** `FileExplorer`、`TerminalLogViewer`（防误删右栏）。
2. 回归：`npm.cmd run test` 344 全绿（本改动不碰 server 逻辑，测试数 +1）。
3. `npm.cmd run typecheck`、`npm.cmd run build` 通过（Vite 会因删除 import 报未使用变量错误，typecheck 会拦住残留）。

## 验收

- 打开工作台：左栏只有「工作区 / 共享缓存」，默认显示工作区。
- 容器执行一条命令后，右栏日志终端仍实时刷新（时间线不再介入）。
- 文件浏览器可回滚（若做 D1-b）。
- 源码搜索 `执行时间线` 在 `frontend/` 下零命中。

## 风险与回滚

- 风险：漏删导致 `noUnusedLocals` 报错（`tsconfig` 里 `frontend` 开了严格项）——typecheck 会立刻暴露。
- 回滚：`git revert` 单个 commit，前端无数据迁移，无副作用。

## 工作量

0.5 人日（含 D1-b 回滚迁移为 1 人日）。
