# Round 1 · LLM 客户端与结构化输出底座

> 依赖：无（本轮的改动**独立可上线**，后续所有轮次依赖它）。
> 覆盖缺陷：D07、D29、D30、D31、D32、D33、D34、D35。
> 参考 Codex：`codex-rs/core/src/responses_retry.rs`、`codex-rs/core/src/client_common.rs`（`Prompt.output_schema`）、`codex-rs/core/src/client*`。

---

## 1. 目标

把"调用一次 LLM"从一句 `fetch` 变成**可重试、可取消、可计量、可校验**的底座。这一轮不改 Agent 语义，只换地基。

三个必须达到的效果：

1. 429/5xx/网络抖动不再让整条流水线暂停（D29）。
2. 结构化输出解析失败不再被当成成功（D30）。
3. 后端代码第一次被 `tsc --noEmit` 全量检查（D34），并且有了能跑的测试（D35）。

## 2. 非目标

- 不引入 tool-calling 循环（R2 做）。
- 不改 `roles.ts` 的 prompt 内容。
- 不改数据库表结构（本轮不加列，usage 先只进日志与内存对象；持久化在 R5/R7）。
- 不引入 Anthropic 的 tool_use 支持（R2 统一做，本轮只保证 Anthropic 走流式 + usage）。

---

## 3. 设计

### 3.1 模块拆分

现状 `server/llmClient.ts`（389 行）同时承担 URL 校验、代理、两种协议、SSE 解析、JSON 提取。拆为：

```
server/llm/
  types.ts          # LlmUsage / LlmResult / LlmCallOptions / LlmError / LlmErrorKind
  errors.ts         # 错误分类 + 可重试判定 + Retry-After 解析
  retry.ts          # withRetry(...)：退避、抖动、总预算
  transport.ts      # fetch 封装：代理、超时、AbortSignal、流式读取
  openai.ts         # /chat/completions：messages / tools / response_format / usage / SSE
  anthropic.ts      # /v1/messages：system / messages / stream / usage
  structured.ts     # JSON Schema 校验 + 三级降级 + 修复轮
  index.ts          # 对外导出：callLlm()、callLlmStructured()、testLlmConnectivity()
```

保留 `server/llmClient.ts` 作为**薄兼容层**，重新导出旧 API（`callLlmChat`、`testLlmConnectivity`、`extractJsonObject`），保证 `pipelineEngine.ts` 与 `store.ts` 不改调用点就能编译通过。旧函数内部改为委托新实现。

### 3.2 错误分类（对应 `responses_retry.rs` 的 `is_terminal_sampling_outcome`）

```ts
export type LlmErrorKind = 'retryable' | 'terminal' | 'aborted' | 'budget'

export interface LlmError extends Error {
  kind: LlmErrorKind
  status?: number
  retryable: boolean
  retry_after_ms?: number      // 来自 Retry-After 响应头
  provider_message?: string    // 截断到 500 字符
  request_id?: string          // x-request-id，便于找供应商
}
```

判定表（实施时按此实现，并写成表驱动测试）：

| 情况 | kind | 重试 |
| --- | --- | --- |
| HTTP 408 / 425 / 429 / 500 / 502 / 503 / 504 | retryable | ✅ |
| HTTP 400 / 401 / 403 / 404 / 413 / 415 / 422 | terminal | ❌ |
| `ECONNRESET` / `ETIMEDOUT` / `EPIPE` / `ENOTFOUND` / `EAI_AGAIN` | retryable | ✅ |
| 流式响应中途断开（未收到 `[DONE]` 且已收到部分内容） | retryable（但丢弃已收到内容） | ✅ |
| `AbortError`（本地 signal） | aborted | ❌ |
| 本地超时 `timeout_sec` 触发 | retryable（第 1 次）→ 第 2 次起 terminal | 见 §3.3 |
| 上游返回 `finish_reason='length'` 且内容非空 | 不重试，但**必须**标记 `truncated=true` | ❌ |

关键点：`finish_reason='length'` 必须被显式识别。当前代码完全不看 `finish_reason`，这是 D03 全文件覆盖写最危险的放大器——**模型输出被截断，宿主照样把半截文件写进去**。R1 必须让截断可见（`LlmResult.finish_reason` + 日志告警 + 结构化错误），R2 再让它触发"改用补丁而非全文件"的行为。

### 3.3 重试策略

```ts
// server/llm/retry.ts
export interface RetryPolicy {
  maxAttempts: number        // 默认 4（1 次原始 + 3 次重试）
  baseDelayMs: number        // 默认 1000
  maxDelayMs: number         // 默认 30000
  jitterMs: number           // 默认 500（上界随机）
  totalBudgetMs: number      // 默认 10 * 60 * 1000；整轮重试总时长上限
  respectRetryAfter: boolean // 默认 true
}
```

- 第 n 次重试延迟 = `min(base * 2^(n-1), maxDelay) + rand(0, jitter)`。
- 若响应带 `Retry-After`（秒数或 HTTP-date），**取二者较大值**；若该值 > `totalBudgetMs` 剩余额度，直接放弃并抛 `retryable` 错误（交由上层决定暂停还是跳过）——不要静默等待一小时。
- 每次重试前推一条日志：`[LLM 重试 2/4] 429 Retry-After=12s, 等待 12.3s`。
- 上下文参考：Codex 的 `INITIAL_CONNECTION_RETRY_DELAY=5s / MAX=60s` 是为长连接设计；Paper Factory 的调用更短更频繁，采用 1s→30s 更合适。**不要照抄数值，照抄分级思路。**

### 3.4 取消（D07）

- 新增 `server/llm/transport.ts` 统一持有 `AbortController`，并把外部 `signal` 与超时 signal 合并（`AbortSignal.any`，Node 20+ 可用）。
- `LlmCallOptions.signal?: AbortSignal` 一路贯穿到 `fetch`。
- `pipelineEngine` 侧：
  - `PipelineRecord` 增加运行时字段 `abort: AbortController | null`（**不参与序列化**，与 `timer`、`isExecuting` 同级处理）。
  - `runLiveStep` 创建 controller，传给 `callLlmStructured`；`finally` 中清空。
  - `control('cancel')` → `run.abort?.abort()`；`restart` 同样先 abort 旧代次。
  - 捕获 `AbortError` 时**不**走 `pauseOnFailure`，直接返回（状态已是 cancelled/restarting）。
- 验收要点：取消后 5 秒内 `docker exec` 不再新增、LLM 请求不再重试。

### 3.5 usage 记账（为 R5 铺路）

`LlmResult.usage` 必须从两个 provider 都取到：

| provider | 字段映射 |
| --- | --- |
| OpenAI 兼容 | `usage.prompt_tokens` → `input_tokens`；`completion_tokens` → `output_tokens`；`prompt_tokens_details.cached_tokens` → `cached_input_tokens`；`completion_tokens_details.reasoning_tokens` → `reasoning_tokens` |
| Anthropic | `usage.input_tokens`；`usage.output_tokens`；`usage.cache_read_input_tokens`；`usage.cache_creation_input_tokens` |

流式场景下 OpenAI 需要在请求里加 `stream_options: { include_usage: true }` 才能拿到 usage；Anthropic 的流式 usage 出现在 `message_start` 与 `message_delta` 事件里。**两条路径都要解析，缺失时记 0 并在日志里标注 `usage=unknown`**（不要伪造估算值）。

本轮只把 usage 打到日志：`[真实模型] 调用 … · in=1234 out=567 cached=1024`。

### 3.6 结构化输出（D30）

现状：`extractJsonObject` 从自然语言里抠 JSON，失败返回 `null`，`applyLiveOutputToState(null)` 走 `default` 分支返回空判决——**步骤被记为成功，状态却什么都没更新**（`pipelineEngine.ts:982-986`）。这是静默数据损坏。

三级策略，逐级降级，**任一解析成功都必须通过 schema 校验**：

```
A. tool_call 模式      response.tool_calls 中的 submit_result(arguments)
B. json_schema 模式    response_format = { type: 'json_schema', json_schema: { name, strict: true, schema } }
C. 文本模式            提示里内嵌 schema → extractJsonObject → 校验
    └─ 校验失败 → 一次修复轮（把校验错误回灌，要求只输出 JSON）→ 再校验
    └─ 再失败   → 抛 StructuredOutputError（fail-closed）
```

- 能力探测：首次调用 A/B 若返回 400 且 message 含 `response_format`/`tool` 关键字，缓存该端点不支持该模式（进程内 Map，key = `base_url + model`），后续直接降级。**不要每步都试错。**
- Schema 来源：新增 `server/llm/schemas/roleOutputs.ts`，把现有 `roleJsonSchemaHint`（`pipelineEngine.ts:214-269`）里的**注释式 hint 升级为真正的 JSON Schema**，逐角色一个对象，并保留 hint 字符串用于 C 模式的提示文案。
- 校验库：推荐加 `zod`（~60KB，TS 原生推断）；若坚持零依赖，手写一个只支持 `object/array/string/number/boolean/null/enum/required/additionalProperties` 的校验器（约 200 行）也可接受。**决策记录写进提交信息**。
- `finish_reason='length'` 时不做 C 模式修复（必然失败），直接抛 `StructuredOutputError{reason:'truncated'}`，并提示上层"该角色 `max_tokens` 不足"。

失败处理：R1 阶段（还没有工具循环）→ `pipelineEngine` 捕获 `StructuredOutputError` 走 `pauseOnFailure`，日志里带**具体的校验失败路径**（例如 `root.ideas[0].novelty_score: expected number, received string`）。R2 之后改由 Agent 循环自修复。

### 3.7 载荷净化（D32）

`extra_params` 当前被直接展开到 body（`llmClient.ts:286`），用户可覆盖 `messages`/`model`/`stream`。改为白名单：

```ts
const ALLOWED_EXTRA_PARAMS = ['top_p', 'top_k', 'frequency_penalty', 'presence_penalty',
  'seed', 'stop', 'repetition_penalty', 'logit_bias', 'reasoning_effort']
```
非白名单键忽略并打一条 `warn` 日志（首次出现时）。

### 3.8 端点故障转移（D33）

- `resolveRoleExecution` 返回的绑定增加 `fallbacks: LlmCallConfig[]`（同 provider 优先，其次任意启用端点）。
- `callLlm` 内部：主端点 `attempts` 用尽且 `kind==='retryable'` → 切下一个端点，重试预算重置但**总预算共享**。
- 每次切换推 `recordModelSwitch` 事件（该函数已存在，`pipelineEngine.ts:731`）与日志。
- 默认关闭（`PAPER_FACTORY_LLM_FALLBACK=1` 开启），避免无提示地在端点间漂移导致结果不可复现。

### 3.9 后端类型检查与测试（D34、D35）

新增 `tsconfig.server.json`：

```json
{
  "extends": "./frontend/tsconfig.json",
  "compilerOptions": {
    "noEmit": true,
    "lib": ["ES2022", "DOM"],
    "types": ["node"],
    "noUnusedLocals": false,
    "noUnusedParameters": false
  },
  "include": ["server.ts", "server/**/*.ts", "frontend/src/api/types.ts"]
}
```

> 注意：`extends` 会继承 `noUnusedLocals`；后端类型里存在大量仅用于类型导出的冗余，首轮可先关掉这两项（如上），R7 再逐步收严。**不要**用 `// @ts-ignore` 糊过去。

`package.json`：

```json
"typecheck": "tsc --noEmit -p frontend/tsconfig.json && tsc --noEmit -p tsconfig.server.json",
"test": "node --import tsx --test server/**/*.test.ts"
```

- 实施时先验证 `node --import tsx --test` 的 glob 行为；若 Windows/PowerShell 下 glob 不展开，改用 `node --import tsx --test server/`（Node 22 会递归发现 `*.test.ts`），或退回 `vitest`。**三种方式选一种并写进 README。**
- `deploy.sh` 的 `build` 分支已调用 `npm run build`，而 `build` 内含 `typecheck`，因此新增后自动生效；确认 `npm run build` 失败会阻断部署。
- 预估修错量：首次跑后端 typecheck 可能出现 50–200 条错误，集中在 `store.ts`（3008 行）与 `pipelineEngine.ts`。建议按文件分批修，每修一个文件跑一次。

首批测试用例（放 `server/llm/__tests__/`）：

| 测试 | 断言 |
| --- | --- |
| `retry.test.ts` | 429→429→200 时共 3 次请求且成功；`Retry-After: 2` 生效；400 不重试；总预算耗尽抛错 |
| `errors.test.ts` | 12 个 HTTP 状态 + 6 个网络错误的分类表 |
| `structured.test.ts` | 合法 JSON 通过；缺字段报具体路径；`finish_reason=length` 不走修复轮；修复轮最多 1 次 |
| `usage.test.ts` | OpenAI 与 Anthropic 两种响应体的 usage 映射；缺失字段记 0 |
| `abort.test.ts` | 请求中断后不再重试，抛 `aborted` |

用一个本地 `http.createServer()` 做假端点即可，不引第三方 mock 库。

---

## 4. 任务清单

- [ ] 4.1 建 `server/llm/` 目录与 `types.ts`（按 README §4.4 的契约命名）。
- [ ] 4.2 实现 `errors.ts` + `retry.ts`，写 `retry.test.ts`、`errors.test.ts`。
- [ ] 4.3 拆 `transport.ts`（代理/超时/AbortSignal/SSE 读取器），复用现有 `validateEndpointUrl` 与 `resolveProxyDispatcher`。
- [ ] 4.4 实现 `openai.ts`、`anthropic.ts`（两者都要流式 + usage）。
- [ ] 4.5 实现 `structured.ts` + `schemas/roleOutputs.ts`（26 个角色的 JSON Schema）。
- [ ] 4.6 `server/llmClient.ts` 改为兼容层，`pipelineEngine.ts` / `store.ts` 调用点最小改动。
- [ ] 4.7 `PipelineRecord.abort` + `control('cancel')`/`restart` 接入 abort；`AbortError` 分支不走 `pauseOnFailure`。
- [ ] 4.8 `extra_params` 白名单。
- [ ] 4.9 端点故障转移（默认关，env 开启）。
- [ ] 4.10 `tsconfig.server.json` + `npm run typecheck` 收口 + 修完所有后端类型错误。
- [ ] 4.11 `npm run test` 跑通；`deploy.sh build` 跑通。
- [ ] 4.12 更新根 `README.md`：运行环境要求里补 `npm test`、`typecheck` 说明。

---

## 5. 验收清单

逐条执行并记录实际输出到 `docs/agent-optimization/round-01-acceptance.md`。

1. `npm run typecheck` → 0 error。记录修改前后错误数。
2. `npm run test` → 全绿。记录用例数与耗时。
3. **重试**：把某端点 `base_url` 指向一个返回 503 的本地 stub，启动一次 run → 日志出现 3 次重试后暂停，**而不是**立即暂停；把 stub 改成前两次 429、第三次 200 → run 正常推进。
4. **取消**：run 进行中点击取消 → 服务端日志立刻出现 abort，`docker exec` 数量在 5 秒内停止增长，`pipeline_logs` 不再新增 stream 行；`pipeline_steps` 不新增半成品行。
5. **结构化**：用一个"只输出散文不输出 JSON"的 prompt 覆盖某角色 → 该步以 `StructuredOutputError` 暂停，日志含具体校验路径，**状态快照没有出现"步骤成功但状态未变"**（对比改前：该步会显示成功）。
6. **截断**：把某 coder 角色 `max_tokens` 调到 64 → 日志出现 `finish_reason=length` 告警，步骤失败原因明确指向 max_tokens。
7. **不回归**：完整跑通一次 6 阶段 run（可用现有 stub 脚本能力或低成本模型），与 `baseline.md` 对比 `total_agent_calls` 与耗时，差异 < 20%（本轮不改变流程，调用数应基本不变）。

---

## 6. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 拆模块引入行为差异（SSE 边界、Anthropic 兼容） | 兼容层保留旧 `callLlmChat` 签名；先用旧实现跑一遍回归基线，再切换 |
| 首次后端 typecheck 错误过多导致阻塞 | 允许分 3 个提交修：`server/llm/*` 先过，再 `pipelineEngine.ts`，最后 `store.ts`；中间态在 `tsconfig.server.json` 里按文件 exclude 并在 TODO 里登记 |
| `AbortSignal.any` 在旧 Node 不存在 | README 已要求 Node ≥ 22.5；若需兼容，手写 signal 合并 |
| 结构化输出严格化后通过率下降，流程更容易暂停 | 这是**预期行为**（fail-closed > 静默损坏）。在日志里给出清晰修复指引；R2 会把它变成自修复 |

回滚点：`agent-opt/r1: llm foundation`。回滚后旧 `llmClient.ts` 必须仍能工作（所以兼容层不能删）。

---

## 7. 交付后给 R2 的接口保证

R2 会直接依赖以下内容，R1 必须保证它们可用且稳定：

- `callLlm(cfg, messages, { signal, tools, responseSchema, temperature, maxTokens, onToken })` → `LlmResult`
- `LlmResult.tool_calls: ToolCallRequest[]`（OpenAI 与 Anthropic 都已归一化）
- `LlmResult.usage`、`finish_reason`
- `callLlmStructured(...)` 在 schema 校验失败时抛 `StructuredOutputError`
- `server/llm/schemas/roleOutputs.ts` 导出 26 个 schema
