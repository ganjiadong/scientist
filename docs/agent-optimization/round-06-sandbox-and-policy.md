# Round 6 · 沙箱、命令策略与人工审批

> 依赖：R2（`ToolPolicy` 接缝 + 工具路由）。
> 覆盖缺陷：D36、D37、D38、D39、D40。
> 参考 Codex：`codex-rs/execpolicy/README.md`（前缀规则 + `allow|prompt|forbidden`）、`codex-rs/execpolicy/src/{parser,execpolicycheck}.rs`、`codex-rs/core/src/tools/sandboxing.rs:41`（`ApprovalStore` / `Approvable`）、`codex-rs/core/src/config/permissions.rs`（`PermissionProfile`：read-only / workspace / full-access）、`codex-rs/core/src/session/command_approval.rs`、`codex-rs/core/src/tools/network_approval.rs`、`codex-rs/network-policy-types`、`codex-rs/core/src/state/turn.rs`（`AskForApproval`）。
> **R2B 修订（必须遵守）**：默认运行档位是 **yolo**（`approval_policy='never'` + `sandbox_mode='danger_full_access'`），即**执行中绝不打断用户**。据此本文件的「人工审批」从主路径降级为可选的 `on_request` 档；`never` 档下策略拒绝一律转成工具错误回灌模型。详见 [round-02b-agent-runtime-parity.md](./round-02b-agent-runtime-parity.md) §4.1 与 §8.2。

---

## 1. 目标

R2 让模型获得了"在容器里执行任意命令"的能力。这一轮把它约束成**可解释、可审计、可切档**的权限体系——注意是"可切档"，不是"默认拦人"：默认 yolo 档下一切自动放行/自动回灌，绝不弹窗打断执行。

三个必须达到的效果：

1. 危险命令**到不了** `docker exec`（D36），被拒时模型能收到可读原因并改道。
2. 不同角色有不同权限：写作角色不能 `rm -rf`，评审角色不能改被判代码（D37）。
3. 档位可切（D39）：默认 `never`（fail-fast 回灌）；需要保守时切 `granular`/`untrusted`/`on_request`，其中只有 `on_request` 会产生人审。所有决策持久化可查。

## 2. 非目标

- 不做多容器隔离（每个 idea 一个容器属于 R8，成本高）。
- 不做内核级沙箱（seccomp/gVisor）。当前容器基线（`--cap-drop=ALL`、`--no-new-privileges`、`--pids-limit`）已够，本轮只加"策略层"。
- 不改容器安全 flag 的默认值（已经合理，见 dockerRuntime.ts:63-77）。

---

## 3. 设计

### 3.1 三层防线（先明确边界）

```
第 0 层  容器隔离（已有）      cap-drop / no-new-privileges / pids-limit / 只挂 /workspace 与 /share
第 1 层  命令策略（本轮新增）  命令在宿主侧解析 → allow / prompt / forbidden（执行前拦截）
第 2 层  能力档位（本轮新增）  角色 → 工具白名单 + 文件写域 + 网络域
```

**必须诚实说明的边界**：容器内的进程仍可直接调用系统调用、访问挂载的 `/workspace` 全部内容、在没有 egress 过滤时直连外网。命令策略是"防止模型做傻事/坏事"，**不是**"防御恶意代码"的沙箱边界（用户自己的训练脚本不是攻击者）。

### 3.2 命令策略引擎（D36）

新增 `server/policy/execPolicy.ts`，语义对齐 Codex `execpolicy`：

```ts
export interface ExecRule {
  pattern: Array<string | string[]>   // 有序 token；数组元素表示"任一"
  decision: 'allow' | 'prompt' | 'forbidden'
  justification?: string
  match?: Array<string[] | string>    // 加载时自检：必须命中的例子
  not_match?: Array<string[] | string>// 加载时自检：必须不命中的例子
  host_executable?: { name: string; paths: string[] }  // 固定可执行文件路径
}

export interface ExecPolicyResult {
  decision: 'allow' | 'prompt' | 'forbidden'
  matched_rule?: number
  justification?: string
  reason: string          // 给模型/日志看的解释
}
```

匹配语义（**照抄 Codex 的关键几条**）：

1. **精确首 token 优先**：`/usr/bin/git status` 先按 `/usr/bin/git` 匹配；无命中且允许 basename 回退时，才用 `git` 的规则。
2. `host_executable` 声明把 basename 回退限制在给定绝对路径集合内（防止 `PATH` 劫持把 `/tmp/evil/python` 当成 `python`）。
3. 无规则命中 → 视档位而定：`never` 档 **allow 但记 `policy_unmatched` 审计**（否则每条新命令都变成拒绝，Agent 无法工作）；`granular` 档按配置决定 allow/deny；`untrusted`/`on_request` 档才走 `prompt`（人审）。
4. 规则加载时跑 `match` / `not_match` 自检，任一不符 → **启动失败**。这是 Codex 设计里最便宜的质量保证手段，务必照做。

规则文件：`server/policy/rules/default.rules.json`（JSON 而非 Starlark，避免引入解析器）：

```json
[
  {
    "pattern": ["python"], "decision": "allow",
    "justification": "容器内跑训练/评测脚本是主业务",
    "match": ["python train.py --epochs 1", ["python", "-m", "pytest"]]
  },
  {
    "pattern": ["rm", ["-rf", "-r"]],
    "decision": "forbidden",
    "justification": "删除目录必须用 apply_patch 或 git 回滚，禁止 rm -rf。如需清理临时文件请用 rm -f 单个文件。",
    "match": ["rm -rf /"], "not_match": ["rm -f a.log", "rm file.txt"]
  },
  {
    "pattern": ["curl"], "decision": "prompt",
    "justification": "容器出网需确认目标域名"
  },
  {
    "pattern": ["bash", "-c"], "decision": "prompt",
    "justification": "嵌套 shell 会绕过策略解析，需人工确认"
  }
]
```

**解析器要点**（这部分很容易做漏，逐个列清）：

- 用 `shlex` 风格的 tokenizer 处理引号与转义；解析失败（语法错）→ `forbidden`（`reason: '命令无法解析'`）。
- 识别 shell 元字符：`|`、`&&`、`||`、`;`、`$(`、`` ` ``、`>`、`>>`、`<`、`2>&1`。**含管道/重定向的复合命令要递归拆解并对每一段独立求值**，最终决策取最严格者。
- `bash -c "…"` / `sh -c "…"` / `eval` / `xargs` / `find -exec` 一律视为"嵌套执行"→ 递归解析内层；无法解析则 `prompt`。
- 环境变量前缀（`FOO=bar python …`）先剥离再做首 token 匹配，但要记录被设置的环境变量（审计）。
- 路径规范化（`command_canonicalization` 的等价物）：`./scripts/../python` → `python`；`$PWD/x` → 拒绝（动态路径）。

### 3.3 默认规则集（v1 完整清单）

| 类别 | 规则 |
| --- | --- |
| **允许** | `python`、`python3`、`pip install --no-deps`（受限）、`pytest`、`nvidia-smi`、`ls`、`cat`、`head`、`tail`、`wc`、`grep`、`find`、`sed -n`、`awk`、`git status/diff/log/show`、`git add/commit`（工作区内）、`mkdir -p`、`cp`、`mv`（工作区内）、`rm -f <单文件>`、`tar -xf`、`unzip`、`jq`、`tee`（写到工作区）、`nvcc --version`、`free`、`df`、`ps` |
| **需确认** | `pip install <任意>`、`apt`/`apt-get`、`conda install`、`git push`/`git clone`/`git remote`、`huggingface-cli download`、`wget`/`curl`、`bash -c`、`sh -c`、`xargs`、`find -exec`、`nohup`、`&`（后台运行）、`chmod`、`chown`、任何 `> /workspace` 之外的重定向、单条命令预计 > 30 分钟（由 `timeout_ms` 判定） |
| **禁止** | `rm -rf`、`rm -r`、`docker`、`docker-compose`、`systemctl`、`service`、`mount`、`umount`、`nsenter`、`unshare`、`modprobe`、`insmod`、`kill`/`killall`/`pkill`（除 `stop_command` 工具）、`shutdown`/`reboot`、`crontab`、`ssh`/`scp`/`rsync`（出网）、`nc`/`ncat`/`socat`、`iptables`、`chmod 777`、写 `/share`（应走 §3.5）、写 `/etc`、`/usr`、`/opt`、`/root`、`$HOME` 之外、`curl` 管道到 `bash`、`wget` 管道到 `sh`、任何读取 `/proc/1/environ`、`env` 全量导出、`printenv` |

> 规则集要**保守起步**（宁可多 `prompt`），上线两周后按 `policy_decisions` 表的实际分布放宽。

### 3.4 角色能力档位（D37）

`server/policy/profiles.ts`，对齐 Codex 的 `PermissionProfile` 三档：

```ts
export type PermissionProfileName = 'read_only' | 'workspace_write' | 'workspace_write_net'

export interface PermissionProfile {
  name: PermissionProfileName
  tools: string[]                    // 允许的工具（R2 的 toolsForRole 改为读这里）
  writable_paths: string[]           // 相对 /workspace 的 glob，[] 表示不可写
  network: 'none' | 'allowlist' | 'open'
  exec_timeout_max_ms: number
  max_background_tasks: number
}
```

| 档位 | 角色（示例） | 工具 | 可写路径 | 网络 |
| --- | --- | --- | --- | --- |
| `read_only` | `limitation_extractor`、`limitation_verifier`、`novelty_checker`、`subset_critic`、`fullset_critic`、`spec_auditor`、`idea_selector`、`ablation_critic`、`result_comparator`、`peer_reviewer`、`meta_reviewer`、`ref_verifier`、`method_code_auditor` | 只读 + `exec_command`(只读白名单) + `submit_result` | `[]` | `allowlist`（仅文献检索域） |
| `workspace_write` | `baseline_coder`、`subset_coder`、`subset_engineer`、`fullset_coder`、`fullset_engineer`、`ablation_planner`、`ablation_coder`、`idea_evolver`、`idea_generator` | 全工具 | `workspace/**`、`configs/**`、`artifacts/**`、`logs/**` | `allowlist`（pypi / hf / github） |
| `workspace_write_net` | `initial_drafter`、`rebuttal_planner`、`rebuttal_coder`、`paper_enhancer` | 全工具 | `paper/**`、`artifacts/**` | `allowlist`（arxiv / semantic scholar） |

**三层强制**（缺一不可）：

1. **工具层**：`toolsForRole` 只返回 `profile.tools` 里的工具（模型看不到未授权的工具）。
2. **策略层**：`policy.check` 校验写入路径是否落在 `writable_paths`；越界 → `forbidden`。
3. **存储层**（防御纵深）：`fileStore.applyPatch` / `write_file` 前再查一次 profile（防止内部代码路径绕过）。

`read_only` 角色的 `exec_command` 只允许白名单里的只读命令（`ls/cat/grep/find/head/tail/wc/nvidia-smi/python -c` 只读脚本）——**注意**：`python xxx.py` 本质上可写文件，因此 `read_only` 的 `exec_command` 实际只允许"查看类"命令，且额外挂载一个只读视图（§3.5）。

### 3.5 `/share` 只读与显式拉取（D38）

现状 `-v ${absShared}:/share:rw`（dockerRuntime.ts:291-292）让任何项目都能改共享缓存。改法：

1. 容器启动参数改为 `-v ${absShared}:/share:ro`。
2. 新增宿主侧写通道：`POST /api/v1/share/pull`（宿主执行 `cp` 到任务 workspaces）与 `POST /api/v1/share/push`（宿主写 `/share`，需 `prompt` 审批）。
3. Agent 侧工具 `share_pull(remote_path, local_path)`：走宿主 API，写日志与时间线，**不**直接写 `/share`。
4. 缓存写入（HF 模型下载）场景：`HF_HOME=/share/huggingface` 变成只读会直接破坏训练流程。因此需要区分：
   - **推荐**：`HF_HOME=/workspace/.cache/huggingface`（每个任务自己的缓存），`HF_HUB_OFFLINE` 按需；预下载通过 `share_pull` 的 `models` 分支完成。
   - **兼容**：`PAPER_FACTORY_SHARE_MODE=ro|rw`（默认 `ro`），`rw` 时打一条 `warn` 并在 UI 显示"共享目录可写，存在跨项目污染风险"。
   这个取舍写进 `.env.example` 注释，不要偷偷改默认行为导致用户训练失败。

### 3.6 网络策略（D40）

**先纠正一个常见误解**：`HTTPS_PROXY` 环境变量**不是**安全边界——容器内程序可以忽略它直连。

分三级落地：

| 级别 | 手段 | 强度 | 本轮是否做 |
| --- | --- | --- | --- |
| L1 | 代理环境变量 + `NO_PROXY` 收窄 | 弱（仅"守规矩的客户端"） | ✅ 已有，保留 |
| L2 | 容器 DNS 指向宿主白名单解析器（`--dns <resolver>`），只解析白名单域 | 中（DNS 层拦截） | ✅ 做 |
| L3 | 宿主 `DOCKER-USER` 链按容器 IP 限制目标端口/网段 | 强 | ⏳ 文档化，运维按需配 |

L2 实现：
- 宿主跑一个轻量 DNS 过滤（`server/policy/dnsFilter.ts`，监听 `127.0.0.1:5353`，转发到上游 DNS，白名单外返回 `NXDOMAIN`）。
- 容器启动加 `--dns 172.17.0.1 --dns-search .`（用 docker bridge 网关地址；实现时从 `docker network inspect bridge` 读取，不要硬编码）。
- 白名单：`server/policy/networkAllowlist.json`，按 profile 分：
  - `read_only`：`arxiv.org`、`export.arxiv.org`、`api.semanticscholar.org`、`doi.org`
  - `workspace_write`：`pypi.org`、`files.pythonhosted.org`、`huggingface.co`、`cdn-lfs.huggingface.co`、`github.com`、`raw.githubusercontent.com`、`objects.githubusercontent.com`、`conda.anaconda.org`
  - 未知域 → DNS 直接返回 NXDOMAIN（`never` 档不做人审，直接失败并回灌"该域不在白名单"）；只有 `untrusted`/`on_request` 档才走 §3.7 的弹窗。
- 记录每条出网请求的域到 `policy_decisions`（通过 DNS 过滤日志），命中未白名单域的尝试是高价值告警。

### 3.7 档位与审批（D39，R2B 修订）

#### 3.7.1 默认档位 = yolo

| 档位 | approval_policy | 命中 `forbidden` | 命中 `prompt` | 未命中规则 |
| --- | --- | --- | --- | --- |
| **yolo（默认）** | `never` | 不执行，**tool error + justification 回灌模型** | 同 `forbidden`（即"需确认"直接转成"拒绝并解释"） | allow + 审计 |
| 保守 | `granular`（全 false） | 回灌 | 不执行，回灌（`rules=false` 表示"自动拒绝而不是弹给用户"） | 按配置 |
| 未受信 | `untrusted` | 回灌 | 弹窗 | 弹窗 |
| 严格人工（非默认） | `on_request` | 回灌 | 弹窗 | 弹窗 |

→ 只有 `untrusted` / `on_request` 两档会产生 `awaiting_approval`。**默认路径里没有"等用户点同意"这一步**，这是与 Codex `AskForApproval::Never` 对齐的核心。

#### 3.7.2 `never` 档的拒绝文案（决定 Agent 能否改道）

被拒时回灌的结构必须是"可执行的建议"，不是"被拒绝了"：

```
[tool_error] policy_forbidden (rule=rm-rf)
$ rm -rf /workspace/workspace/cache
原因：删除目录必须用 apply_patch 或 git 回滚，禁止 rm -rf。
建议：如需清理缓存，用 `rm -f` 逐个文件，或让评测脚本自己覆盖输出目录。
```

规则文件里的 `justification` 字段就是这句话的来源（R6 §3.2 已定义）。

#### 3.7.3 可选的人审（仅 `untrusted` / `on_request` 档）

```ts
export interface ApprovalRequest {
  approval_id: string
  pipeline_id: string
  node_id: string
  tool_call_id: string
  kind: 'exec' | 'network' | 'write_outside_profile' | 'long_running'
  payload: { cmd?: string; domain?: string; path?: string; estimated_duration_ms?: number }
  justification: string
  created_at: string
  expires_at: string             // 默认 30 分钟
}
```

- 选项：`allow_once` / `allow_for_run` / `allow_rule`（写入 `approved_rules`，下次自动放行）/ `deny`。
- `approvals` 表持久化；`ApprovalStore` 进程内缓存 `allow_for_run`。
- 超时（30 分钟）→ 自动 `deny` 并回灌模型（与 `never` 档同样的错误形态，保证 Agent 行为一致）。
- **不要把它做进默认路径**：`PAPER_FACTORY_RUNTIME_PROFILE` 默认 `yolo`，只有显式切 `strict-human` 才启用。

#### 3.7.4 与执行模式的关系

| | 全自动 | 手动审阅 |
| --- | --- | --- |
| 执行中是否打断 | 否 | 否（同样是 yolo） |
| 暂停点 | 无 | **节点边界**（`awaiting_review`，见 R2B §4.4 / R4 §3.12） |
| `awaiting_approval` | 默认不出现 | 默认不出现（除非切到 `untrusted`/`on_request`） |

> 一句话：**"手动审阅"审的是节点产出，不是每条命令。** 命令级审批是可选档位，不是默认体验。

### 3.8 审计（落地到表）

```sql
CREATE TABLE IF NOT EXISTS policy_decisions (
  decision_id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL,
  step_id TEXT,
  tool_call_id TEXT,
  kind TEXT NOT NULL,              -- exec | network | write | approval
  subject TEXT NOT NULL,           -- 命令 / 域名 / 路径
  decision TEXT NOT NULL,          -- allow | prompt | forbidden | approved | denied
  matched_rule TEXT,
  justification TEXT,
  scope TEXT,                      -- once | run | rule
  decided_by TEXT NOT NULL,        -- policy | user | timeout
  created_at TEXT NOT NULL
);
```

UI 增加「策略」页签：按 run 列出所有 `prompt`/`forbidden`/`deny`，支持"从此规则放行"。

### 3.9 与 R2 的接线

```ts
// server/policy/index.ts
export function createToolPolicy(store: ScientistStore): ToolPolicy {
  return {
    async check(call, ctx) {
      const profile = PROFILES[roleProfileName(ctx.role.role_id)]
      if (!profile.tools.includes(call.name)) return { decision:'forbidden', justification:`角色 ${ctx.role.role_id} 无权使用 ${call.name}` }
      if (call.name === 'exec_command') {
        const parsed = parseCommand(String(call.arguments.cmd ?? ''))
        if (!parsed.ok) return { decision:'forbidden', justification:'命令无法解析' }
        const res = evaluatePolicy(parsed.tokens, { cwd: ctx.cwd })
        if (res.decision === 'allow') return { decision:'allow' }
        if (res.decision === 'forbidden') return { decision:'forbidden', justification: res.justification ?? res.reason }
        // prompt → 检查 ApprovalStore 是否已有 run 级/规则级批准
        const approved = store.approvals.lookup(parsed.signature, ctx.run_id)
        if (approved) return { decision:'allow' }
        return { decision:'prompt', justification: res.justification ?? res.reason }
      }
      // 写入路径校验
      if (call.name === 'apply_patch' || call.name === 'write_file') { /* 提取路径 → 检查 writable_paths */ }
      return { decision:'allow' }
    }
  }
}
```

**关键**：`never` 档下 `prompt`/`forbidden` 都转成工具错误回灌模型（对齐 Codex `AskForApproval::Never`："Failures are immediately returned to the model, and never escalated to the user"）；只有 `untrusted`/`on_request` 档才会抛 `ApprovalPending` 把 run 置为 `awaiting_approval` 并落库、恢复后重放该工具调用。

---

## 4. 任务清单

- [ ] 4.1 `server/policy/parse.ts`（shlex tokenizer + 元字符拆解 + 路径规范化）+ 单测。
- [ ] 4.2 `server/policy/execPolicy.ts`（规则匹配 + basename 回退 + 自检）+ 单测。
- [ ] 4.3 `server/policy/rules/default.rules.json`（§3.3 全量）+ 加载自检。
- [ ] 4.4 `server/policy/profiles.ts`（三档 + 26 角色映射）。
- [ ] 4.5 工具层与存储层的双层强制。
- [ ] 4.6 `/share` 改 `:ro` + `share_pull`/`share_push` 工具与 API + `PAPER_FACTORY_SHARE_MODE`。
- [ ] 4.7 `server/policy/dnsFilter.ts` + 容器 `--dns` + `networkAllowlist.json`。
- [ ] 4.8 `approvals` 表 + `awaiting_approval` 状态 + `ApprovalPending` 挂起/恢复（仅 `untrusted`/`on_request` 档使用；`never` 档不经过这条路径）。
- [ ] 4.9 `policy_decisions` 表 + 审计写入。
- [ ] 4.10 `createToolPolicy` 接入 R2 的 `ToolPolicy`。
- [ ] 4.11 UI：策略页签（必须）+ 待审批横幅（仅 `strict-human` 档需要，可延后）。
- [ ] 4.12 文档：`.env.example` 注释、根 README 的"安全模型"小节（明确 §3.1 的边界说明）。

---

## 5. 验收清单

### 5.1 自动化测试

| 测试 | 断言 |
| --- | --- |
| `parse.test.ts` | 引号/转义/管道/重定向/`bash -c` 嵌套/`FOO=1 cmd` 前缀全部正确拆解；语法错 → `forbidden` |
| `execPolicy.test.ts` | 40 条命令 fixture 的决策矩阵；`rm -rf` → forbidden；`rm -f a.log` → allow；`git status` vs `/usr/bin/git status` 的 basename 回退；未命中规则在 `never` 档 → allow + `policy_unmatched` 审计 |
| `rulesSelfCheck.test.ts` | 默认规则文件的 `match`/`not_match` 全部通过；故意写错一条 → 启动失败 |
| `profiles.test.ts` | 26 角色都有档位；`read_only` 角色调用 `apply_patch` → forbidden |
| `approvalFlow.test.ts` | `never` 档：`prompt` 与 `forbidden` 均不产生 `awaiting_approval`，只产生 tool error 且含 justification；`on_request` 档：`prompt` → `awaiting_approval` → `allow_once` 后继续、超时 deny、`allow_rule` 后同签名不再询问 |
| `shareRo.test.ts` | 容器内写 `/share` 失败；`share_pull` 成功且落时间线 |
| `networkDns.test.ts` | 白名单域解析成功；非白名单域 NXDOMAIN；尝试被记入 `policy_decisions` |

### 5.2 端到端（人工）

1. 让某 coder 试 `rm -rf /workspace/workspace` → 工具返回 forbidden + justification，模型改道（日志可见它换成了 `apply_patch` 删文件）；`docker` 侧无该命令执行记录。
2. `pip install transformers` → **默认档下不弹窗**，直接执行并记 `policy_decision`；切到 `strict-human` 档后才出现待审批横幅。
3. 写作角色尝试 `apply_patch workspace/train.py` → forbidden（越界写）。
4. 容器内 `curl https://example.com` → DNS 失败（不在白名单），并产生告警。
5. `git diff` 检查 `/share` 挂载参数已从 `rw` 变 `ro`。

---

## 6. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 规则过严导致 Agent 频繁被拒、效率暴跌 | 保守起步 + `policy_decisions` 统计 + 两周一次规则评审；`PAPER_FACTORY_POLICY_MODE=observe`（只记录不拦截）用于预热 |
| `read_only` 角色的只读 `exec_command` 需求（如跑评测脚本）表达不了 | 评测必须由 `coding` 角色先产出 `artifacts/`，`read_only` 角色只读结果文件；文档里明确这一点 |
| `/share` 改 `ro` 破坏 HF 缓存流程 | `PAPER_FACTORY_SHARE_MODE=rw` 兜底 + `HF_HOME` 迁到 `/workspace/.cache` |
| DNS 过滤影响训练下载 | 白名单要覆盖常见 CDN；提供 `PAPER_FACTORY_DNS_FILTER=0` 开关；失败时日志明确写 `NXDOMAIN by policy` 而不是让用户以为是网络问题 |
| 审批挂起导致 run 卡死 | 默认档不走审批路径；`strict-human` 档下 30 分钟超时自动 deny + UI 横幅 + 计入 run 状态查询 |

回滚点：`agent-opt/r6: sandbox and policy`。

---

## 7. 交付后给 R8 的接口保证

- `PermissionProfile` 是 R8 角色 manifest 的权限字段来源。
- `ApprovalStore` + `approval_requested` 事件可被 R8 的子 Agent 复用（子 Agent 的审批归属父 run）。
- `policy_decisions` 表是 R8 并行分支的"谁在什么时候做了什么"审计基础。
- `dnsFilter` 的白名单按 profile 分区，R8 可为不同分支指定不同档位。
