# R2 · 任务容器内交互式 bash（浏览器 Web Terminal）

## 目标

在浏览器里对某个任务的容器开一个真 TTY：能 `cd`、有颜色、`vim` 能进能退、窗口改变后 `tput cols` 跟随；支持同容器多会话并行；全部会话可审计；有独立开关。

## 为什么不能复用现有 exec

| 阻碍 | 证据 |
|---|---|
| exec 的 stdin 是 `'ignore'`（`stdio` 在第 488 行） | `server/dockerRuntime.ts:488` |
| 无 `-t`，容器内无 tty | `dockerRuntime.ts:468-485`（只有 `-w`/`-e`） |
| `docker exec -it` 在 stdin 为 pipe 时报 `input device is not a TTY` | Docker CLI 行为 |
| `docker attach` 会挂到 keepalive PID1（`sh` 循环），可能连带停容器 | `dockerRuntime.ts:414-419` |
| 输出是「追加到日志文件 + 字节 offset 轮询」，与双向流语义不兼容 | `store.ts:4105`、`agent/tools/readCommandOutput.ts:83` |

## R2.0 前置探测（必须先跑，结果决定路线）

```bash
ls -l /var/run/docker.sock                      # 是否存在、权限
docker version --format '{{.Server.APIVersion}}' # API 版本（>=1.41 足够）
docker exec <pf_xxx> sh -c 'command -v bash; tty; echo $TERM'   # bash 是否存在
```
判定：socket 可读且 API 可用 → **路线 A**；否则 → **路线 B（降级）**。

## 路线 A（首选）：Docker Engine API over unix socket

新增 `server/terminal/dockerSocket.ts`（约 180 行）：

- `dockerJson<T>(method, path, body?)`：`http.request({ socketPath, path, method, headers })`，读全量 JSON。
- `createExec(containerId, { cmd, cols, rows, env })` → `POST /containers/{id}/exec`，body `{AttachStdin:true, AttachStdout:true, AttachStderr:true, Tty:true, Cmd, Env}` → `{Id}`。
- `startExec(execId)` → `POST /exec/{execId}/start`，header `Connection: Upgrade`、`Upgrade: tcp`，body `{Detach:false, Tty:true}`；监听 client 的 `upgrade` 事件取裸 socket（`Tty:true` 时流是裸字节，无 8 字节复用帧头）。
- `resizeExec(execId, { cols, rows })` → `POST /exec/{execId}/resize?w=&h=`。
- `inspectExec(execId)` → `GET /exec/{execId}/json`，取 `ExitCode`。
- 全部带超时与错误归一（`DockerSocketUnavailable`、`ExecNotFound`）。

新增 `server/terminal/session.ts`（约 220 行）：

- `TerminalRegistry.open({ sessionId, containerId, cols, rows, clientIp })` → `{ termId, duplex, shell }`；容器内 `bash` 不存在时回退 `sh`（探测结果按容器缓存 60s）。
- 背压：socket → ws 直接 `write`，不做队列；累计 `bytes_in/bytes_out`。
- 上限：每容器 5 个并发；全局 20；空闲 30 分钟自动关闭；`shutdown` 时统一 terminate（挂到 `server.ts:1026-1052`）。
- 审计：开 → `db.insertTerminalSession(...)`；关 → 更新 `closed_at/close_reason/bytes_*`。
- WS 关闭 → 发送 `exit\n` 给 shell（温和）→ 关闭 socket；**不触碰容器**。

`server.ts` 改动：

- upgrade 分流表（`:978-1002`）加一条 `^/api/v1/sessions/([^/]+)/terminal/ws$`；沿用 IP 白名单（`:979-985`）。
- 开关关闭时：`socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); socket.destroy()`。
- 新增 `handleTerminalSocket(ws, sessionId, url)`（紧邻 `handleTaskLogSocket:1077`），实现 §5.2 帧协议。
- 复用既有 `store` 方法校验容器存活（同 `server.ts:424-441` 的守卫语义）。

## 路线 B（降级）：`docker exec -i` 无 TTY

- 用 `spawn('docker', ['exec','-i','-w',cwd,containerId,'/bin/sh','-lc', 'exec /bin/sh'])`，`stdio:['pipe','pipe','pipe']`。
- 无 TUI、无颜色协商、无 resize；UI 顶部显著标注「降级模式（无 TUI）」。
- 好处：零依赖、无 socket 权限要求；坏处：`vim`/`top` 不可用。

## 前端

新增 `frontend/src/components/InteractiveTerminal.tsx`（从 `TerminalLogViewer.tsx` 派生）：

- `disableStdin:false`（当前 `:92` 是 `true`）、`cursorBlink:true`；
- `term.onData` → `ws.send({type:'input'})`；`FitAddon.fit()` 后 → `{type:'resize'}`；
- 复用 `TerminalLogViewer.tsx:205-234` 的重连退避骨架，但**去掉 offset 续传**（PTY 无法回放）；
- 顶部工具条：`新建标签` / `关闭` / `复制选中` / 「已连接 / 降级模式」标识。

`frontend/src/api/index.ts`：新增 `terminalSocketUrl(sessionId, cols, rows)`，仿 `taskLogsSocketUrl:237-250`。

挂载点：工作台右栏 tab `[任务日志 | 交互终端]`（`ExperimentWorkbenchPage.tsx:743-745` 一带）；`PipelinePage` 的 `LinkedContainerTab`（`:1149-1160`）同样加。

## 测试（不依赖真实 docker）

1. `server/terminal/__tests__/dockerSocket.test.ts`：起一个 `net.createServer({path})` 假 UDS，断言请求行/头/JSON body、`resize` 的 query 顺序、`upgrade` 握手解析、裸字节透传。
2. `server/terminal/__tests__/session.test.ts`：注册表并发上限、空闲超时（注入 fake timer）、审计写入与关闭原因。
3. `server/__tests__/terminalUpgrade.test.ts`：upgrade 路由匹配与拒绝（开关关闭 → 404；IP 不在白名单 → destroy；未知 sessionId → 404）。
4. 手工验收：`vim` 进出、`tput cols` 跟随窗口、`Ctrl-C` 可用、两个标签互不影响。

## 验收

见 `README.md` §10 第 2–4 条。

## 风险与回滚

| 风险 | 缓解 |
|---|---|
| 服务器 docker 走 `DOCKER_HOST` 远程，本地无 socket | R2.0 探测；失败走路线 B |
| socket 权限（非 root 运行） | 探测 `EACCES` → 路线 B，并在启动日志打一条明确 warn |
| 交互 shell 逃逸安全基线 | 容器仍是 `--cap-drop=ALL`/`--pids-limit=512`/`no-new-privileges`，`sudo`/`mount` 不可用；风险写进 `known-limits.md` |
| WS 泄漏 | 关闭即销毁 socket + 上限 + idle 超时；R7 加 metrics |

回滚：R2 全部在新增文件 + `server.ts` 两处增量，回退只需删路由与开关默认 `0`（默认关闭本身即"回滚旋钮"）。

## 工作量

3 人日（路线 A 含测试）；路线 B 另计 0.5 人日。
