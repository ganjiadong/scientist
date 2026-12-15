# Paper Factory · 自动化科研实验工厂

基于 **六阶段 26 子 Agent** 架构与 **项目 1:1 Docker 容器隔离运行时** 构建的 B/S 科研自动化实验平台。面向本地工作站及实验室 GPU 服务器部署，采用深色科研 IDE 控制台界面，内置 SQLite WAL 持久化、GPU 显存与外部占用监测、WebSocket 实时日志终端、LLM 端点管理与自动回退，以及动态热生效 IP 访问白名单。

---

## 核心功能

### 1. 项目与 1:1 容器运行时（项目与容器）
- **项目与研究方案完整 CRUD**：支持项目创建、编辑、级联删除，以及研究方案与项目事件时间线管理。
- **1:1 专属实验容器**：每个项目绑定独立 Docker 容器（`pf_<project_id>`），支持启动、停止、重建及服务重启后的自动状态对账（Reconcile）。
- **容器安全基线与代理配置**：内置可配置安全基线（`--init`、`--cap-drop=ALL`、`--security-opt=no-new-privileges:true`、`--pids-limit`、`host.docker.internal`），支持容器级 `HTTP/HTTPS/ALL/NO_PROXY` 代理配置，且不会将宿主机 LLM 密钥泄露到容器环境变量中。
- **真实 GPU 探测与租约管理**：通过 `nvidia-smi` 与 Docker 容器进程联合探测，自动识别平台容器占用与宿主机外部进程显存占用（可配阈值 `GPU_EXTERNAL_BUSY_MIB`）。

### 2. 实验工作台（Experiment Workbench）
- **容器内文件管理**：支持工作区文件检索（find/grep）、代码查看、补丁编辑与 Git 快照回滚。
- **WebSocket 实时命令终端**：集成 `xterm.js`，支持在项目容器内异步/同步执行实验命令、实时流式查看输出日志以及中途终止任务。

### 3. 六阶段 26 子 Agent 科研流水线（Agent 流程）
- **全流程科研编排**：覆盖 Stage 1（局限挖掘与种子想法）→ Stage 2（编码与规格审计）→ Stage 3（进化迭代与想法选择）→ Stage 4（消融实验与严格比较）→ Stage 5（论文撰写与同行评审）→ Stage 6（元评审与 CoE 完整性审计），共 26 个细分角色（分属调研与构思、编程与实验、评审、写作与终审 4 个分组）。
- **灵活执行控制**：支持 `auto`（自动推进）与 `manual`（人工审阅单步推进）模式切换，支持启动、暂停、恢复、单步、推进、取消、重试与破坏性重启（清空历史步骤、对话与日志，并可选清理工作区代码）。
- **单步多轮交互与模型覆盖**：支持针对任意已完成步骤发起多轮对话与产出修订；支持在单条流水线粒度按分组或单角色覆盖 LLM 端点、System Prompt、`temperature` 与 `max_tokens`（该值默认取端点配置，见下）。

### 4. 配置中心（Config Center）
- **LLM 端点管理**：支持 OpenAI / Anthropic 兼容接口配置、代理设置、一键连通性测试、端点克隆复制、启用/停用切换；停用端点时已绑定角色自动回退至默认或首个可用端点。
  - **输出上限只由端点决定**：每个端点可在添加/编辑时设置 `max_tokens`；**留空 = 自动**（按「上下文窗口 − 当前 prompt − 256」用满余量，模型能出多少出多少）。角色（26 个 Agent）不再各自配置 `max_tokens`，流水线级覆盖仍保留为可选高级项。
  - **上下文窗口自动探测**：保存端点时若 `context_window` 留空，会请求 `{base_url}/models` 自动识别（vLLM 的 `max_model_len`、LM Studio 的 `max_context_length`、网关的 `context_length`）；探测不到则用默认 128000（可用环境变量 `PAPER_FACTORY_DEFAULT_CONTEXT_WINDOW` 兜底）。表单里也有「探测」按钮可手动触发，识别到的值可覆盖。
  - **本地模型快捷预设**：新建端点时一键填入 vLLM（`:8000`）/ Ollama（`:11434`）/ LM Studio（`:1234`）/ SGLang（`:30000`）的 OpenAI 兼容 `base_url`；本地端点可留空 API Key（CLI Runner 自动注入本地占位值）。
- **容器模板与安全基线**：统一维护镜像、GPU 分配、共享内存（`shm_size`）、内存限制、默认启动命令前缀与全局容器安全基线。
- **26 角色全局绑定与参数调优**：按全局默认、角色分组或单角色配置模型绑定与生成参数（`temperature`、System Prompt）；**`max_tokens` 不在角色侧配置**，统一由 LLM 端点决定。
- **「CLI 运行时」页签（Runner 层）**：实时探测 5 种外部 CLI Runner 的可用性 / 二进制路径 / 版本 / 能力标签，配置全局默认与 4 个能力分组的 `kind` / `execution_target` / `sandbox`、高级 CLI 参数（`binary` / `extra_args` / `command_template` / `env_overrides`），支持「恢复默认（Claude Code）」；「26 角色」页签已升级为 **Runner × Model 联合视图**，逐角色显示 Runner 绑定与生效来源（`单角色` / `分组` / `默认`），`claude_code` + 非 `anthropic` 端点会标注「自动桥接（OpenAI→Anthropic）」。
- **动态热生效 IP 访问白名单**：默认关闭，支持 CIDR 白名单配置、防误锁校验、可信反向代理头（`X-Forwarded-For`）及近期拦截记录；规则保存在 `.meta/security.json`，修改后秒级热生效无需重启服务。

### 5. 统一持久化与目录隔离
- **SQLite WAL 数据库**：采用 Node.js 内置 `node:sqlite`（WAL 模式），持久化至 `<ROOT_DIR>/.meta/paper_factory.db`（兼容旧版 `state.json` 自动一次性迁移）。
- **统一存储根目录**：所有数据集中在 `.env` 指定的 `PAPER_FACTORY_ROOT_DIR`（兼容 `PAPER_FACTORY_STORAGE_ROOT`，默认 `./storage`）：
  - **跨任务共享目录**（`<root>/share` → 容器 `/share`，默认 `:ro` 只读）：跨项目复用模型权重与数据集缓存；只读模式下 `HF_HOME` / `HF_DATASETS_CACHE` / `TRANSFORMERS_CACHE` / `HUGGINGFACE_HUB_CACHE` / `TORCH_HOME` 自动迁到 `/workspace/.cache`（每任务独立），需要预下载时用 `share_pull`（`POST /api/v1/share/pull`）从共享目录复制到工作区。
  - **任务工作目录**（`<root>/tasks/<project_id>` → 容器 `/workspace`）：自动注入 `PAPER_FACTORY_TASK_DIR`，隔离项目代码、实验产物与阶段产出。


### 6. Agent 执行引擎（Agent Runner · CLI-Only）
- **所有 Agent 都跑外部 CLI，默认引擎是 `claude_code`**：流水线 26 角色与「独立调试会话」一律经 `runStepWithRunner()` 交给外部 CLI（进程内的 `builtin` 循环已移除）。可选引擎：`claude_code`（默认，`claude -p --output-format stream-json`）、`codex`（`codex exec --json`）、`dsh`（DSH CLI，`dsh`）、`antigravity`（`antigravity`）、`custom_cli`（任意命令模板，支持 `{{prompt_file}}` / `{{output_file}}` / `{{cwd}}` / `{{model}}` / `{{base_url}}` 占位符）。数据库 / 旧请求里残留的 `builtin` / `deepseek_harness` 会自动迁移成 `claude_code` / `dsh`（老库平滑升级，启动日志会记一条迁移记录）。
- **配置优先级**：`流水线覆盖[角色] > 流水线覆盖[分组] > 全局[角色] > 全局[分组] > env_default / 全局默认 > default_fallback(claude_code)`；`PAPER_FACTORY_DEFAULT_RUNNER` 可覆盖默认槽位。Runner 层**不再有全局回滚开关**（`PAPER_FACTORY_AGENT_RUNNERS` 已废弃，最低水位就是默认引擎 claude_code）。单条流水线的覆盖可用 `POST /api/v1/pipelines` 的 `runner_overrides` 或 `PATCH /api/v1/pipelines/:id`（`null` = 清空）。
- **本地模型原生支持**：为每个步骤生成**仅作用于该子进程**的隔离环境 —— Codex 用临时 `CODEX_HOME`（内含按端点生成的 `config.toml`，`wire_api = "chat"`，适配 vLLM / Ollama / LM Studio），Claude Code 注入 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL`，`dsh` / Antigravity 注入 `DEEPSEEK_*` / `ANTIGRAVITY_*` + `OPENAI_*` + `PF_LLM_*`；跑完即删，**不修改宿主机 `~/.codex` / `~/.claude` / `~/.dsh`**，日志与错误消息不含明文 `api_key`。
- **Claude Code 可直连任意 OpenAI 兼容端点**：端点 `provider` 不是 Anthropic 时，自动起一个**本步骤独占**的本地协议桥接（`anthropicBridge`，随机端口 + 一次性 Bearer Token，`/v1/messages` ↔ `/v1/chat/completions` 双向转换，含 SSE 流与 `tools`/`tool_use`/`tool_result`），步骤结束立即关闭释放端口。
- **`in_container` 执行模式**：外部 CLI 在项目 1:1 容器内用 `docker exec -i -w /workspace` 跑；宿主工作区映射为 `/workspace`，`localhost` 端点自动改写为 `host.docker.internal`；**没有运行中的关联容器时显式失败**，绝不静默降级到宿主机。CLI 工具链由宿主机 `.tooling` **只读挂载**到 `/opt/pf-tools:ro`（见 [宿主机统一工具链](#宿主机统一工具链容器只读挂载)），镜像里不再需要装 Node/npm。
- **结构化交付同一套验收**：任务包写 `.pf/runs/<run_id>/steps/<step_key>/prompt.md`，结果写同目录 `result.json`，宿主用与内置循环**同一个** schema 校验器验收；没有 `result.json` 时从 stdout 的最后一个 JSON 对象兜底。**只读角色**的 Prompt 会禁止写任何文件（含 `result.json`），改为在回复末尾输出 ```json 代码块。
- **接口**：`GET /api/v1/runners`（实时探测各 Runner 是否安装 / 版本 / 支持特性）、`GET|PUT /api/v1/config/runners`（全局默认 / 分组 / 角色级绑定与自定义参数）。
- **独立调试会话（Agent Console）同样跑外部 CLI**：`POST /api/v1/agent-sessions` 支持可选 `runner`（`{kind, execution_target, ...}`），不传就按全局 Runner 路由解析（落空即默认引擎 `claude_code` + `in_container`）；绑定的引擎落在 `agent_sessions.runner_config_json`，`SessionView` 透出 `runner_kind` / `execution_target`，控制台列表与详情头部有紧凑徽标，新建会话表单可直接选 Runner 与执行位置。该会话的每个 turn 都交给外部 CLI，`onEvent` / `onToken` / transcript 落库语义与流水线节点一致。
- **调试会话是「自由对话」，不是流水线节点**：`standalone:<session_id>` 的 run 走**自由协作契约** —— Prompt 不再要求写 `result.json`、不贴流水线 JSON Schema，改为「直接完成指令 + 用清晰文本汇报（做了什么 / 改了哪些文件 / 验证结论 / 风险）」；结果收口也不要求结构化交付物：外部 CLI 正常退出即按 `self_stop` 收口（`nextState: idle`，可继续多轮），且**跳过**结构化自动纠错（不发无意义的 JSON 修复请求）。
- **`in_container` 用的是真实 Docker 引用**：`agent_sessions.container_id` / `project.container_session_id` 里存的是 Paper Factory 的挂载会话 id（`sess_...`），执行前会解析成真实容器名（`effective_config.container_name`）或 Docker ID 再交给 Runner；解析不出来（容器未启动且无引用）就**留空让 Runner 显式报错**，绝不静默降级到宿主机。
- **容器内 CLI 探测**：`GET /api/v1/projects/:projectId/runners/probe` 在项目 1:1 容器里并行探测 5 种外部 Runner（`codex` / `claude_code` / `dsh` / `antigravity` / `custom_cli`，单次 `sh -lc` 同时回答「`/opt/pf-tools` 有没有挂载」「`command -v` 解析到哪」「`--version` 能不能跑」，4s 超时、永不抛），返回 `{container_running, container_ref, detail, items: RunnerProbeResult[]}`；容器未运行时 `container_running: false` + `items: []`。缺失时诊断会区分「`/opt/pf-tools` 未挂载（先在宿主机跑 `./scripts/setup-tooling.sh` 并重启容器）」与「二进制存在但跑不起来（Alpine/musl 或 glibc 不兼容 → 换 Debian/Ubuntu 镜像或切 `host_workspace`）」。前端「项目容器」状态条会直接给出可复制的一键准备命令。
- **步骤级 CLI 任务包可查**：外部 CLI 步骤会把 `prompt.md` / `result.json` 的相对路径与**严格脱敏**的等效复现命令写进 `runner_meta`（绝不含 `api_key` / 桥接 token，且按角色真实沙箱档位生成：只读 → `--sandbox read-only` / `--allowedTools`）；`GET /api/v1/pipelines/:runId/steps/:stepId/cli-artifacts` 只读返回 `{runner_meta, prompt, result}`（单文件 200KB 上限、路径穿越与符号链接逃逸防护、文件缺失返回 `null` 而不是 500）。控制台步骤详情头部的「查看 CLI 任务包」按钮可直接看到复现命令 + 两个文件页签，一键复制。`in_container` 时要注意：命令行里的 argv 路径是容器视图（`/workspace/...`），而 `docker exec` 的 stdin 重定向（`< .pf/runs/.../prompt.md`）由**宿主机** shell 解析，因此用宿主工作区相对路径。
- **宿主机统一工具链**：`./scripts/setup-tooling.sh` 在 `<仓库根>/.tooling` 准备**一份**便携版 Node 运行时 + `codex` / `claude` / `dsh` wrapper（`npm --prefix .tooling/npm-global`，支持 `NPM_REGISTRY` / `HTTP(S)_PROXY` / `--use-host-node` / `DSH_SOURCE`），项目 1:1 容器启动时自动 `-v <tooling>:/opt/pf-tools:ro` 并把 `/opt/pf-tools/bin`、`/opt/pf-tools/node/bin` **追加**到容器 PATH（conda/venv 仍优先），因此任意官方 Python / PyTorch / CUDA 镜像都无需预装 Node/npm 即可跑所有 CLI。
- **结构化结果自动纠错（1 次，可关）**：外部 CLI 正常退出但 `extractAndValidateCliResult` 因 JSON 残缺或 schema 不符失败时，用**同一次 `input.cfg`** 发一个只修 JSON 的小请求（不重跑任何 shell 命令），把「角色 `output_schema` + 校验报错 + CLI 原始文本/残缺 `result.json`」折成合法对象；拿到后**必须再过一遍** `validateRolePayload`，通过才写回 `result.json` 并累加 usage（日志记 `repaired=1`），不通过则按 `invalid_payload` 失败并保留原始错误 —— 绝不伪造数据。开关：`PAPER_FACTORY_CLI_REPAIR_RETRIES`（默认 `1`，`0` = 关闭，上限 `3`）。
- **只读角色的越权写入审计**：`readOnly` 角色跑外部 CLI 前后各取一次 `git status --porcelain`（排除 `.pf/`），只报**本次新引入**的工作区改动，命中即写日志（`[audit] ...`）与 `notes`（`read_only_violation=N：...`），便于排查 `custom_cli` / `dsh` / `antigravity` 越权写入；非 git 工作区自动跳过（不误报）。
- **新建项目一键直达驾驶舱**：新建项目弹窗默认勾选「创建后自动启动容器并进入 Agent 流程」 —— 创建 → 启动 1:1 容器（Docker 不可用时只提示、不阻塞）→ 选中新项目并切到「科研驾驶舱」，把冷启动路径压成一步。

---

## 可插拔 CLI Agent 运行时与本地模型接入

运行时的**细粒度机制**见上文「6. Agent 执行引擎（Agent Runner · CLI-Only）」；本章讲**怎么选、怎么接本地模型、怎么验收**。

### 5 种 Runner 的定位与典型组合

| Runner | 定位 | 适合的角色 | 备注 |
| --- | --- | --- | --- |
| `claude_code`（**默认引擎**） | `claude -p --output-format stream-json` | 调研 / 评审 / 写作（长文与推理），也适合编码与实验 | 非 Anthropic 端点会自动桥接 |
| `codex` | `codex exec --json`，事件流与工具调用最完整 | 编码、实验、修脚本（按需安装） | 写角色跑得最稳 |
| `dsh` | `dsh` CLI（DSH = DeepSeek Harness） | 调研 / 评审，或本地 DeepSeek 模型 | 读 `DEEPSEEK_*` + `OPENAI_*` + `PF_LLM_*` |
| `antigravity` | `antigravity` CLI | 调研 / 写作 | 读 `ANTIGRAVITY_*` + `OPENAI_*` + `PF_LLM_*` |
| `custom_cli` | 任意命令模板（`{{prompt_file}}` / `{{output_file}}` / `{{cwd}}` / `{{model}}` / `{{base_url}}`） | 自研脚本、离线 mock、验收 | 必须提供 `command_template` |

**推荐组合**（在「配置中心 → CLI 运行时」按分组设置即可）：

- **编码与实验组 → `claude_code` + `项目容器内`**（默认档）：补丁、训练、消融都在项目 1:1 容器里跑，工作区与共享缓存的隔离最彻底；偏好 Codex 的事件流时可切 `codex`；
- **调研与构思组 / 评审组 / 写作与终审组 → `claude_code`（或 `dsh`）+ `宿主机工作区`**：这三组主要是读材料、写结论，宿主机执行少一层路径映射，排障更快；
- 每一步都会记录 `runner_selected` 事件，页面上的步骤卡片直接显示生效 Runner / 执行位置 / 模型，随时可以按角色切引擎做 A/B。

任意粒度都能覆盖：`流水线[角色] > 流水线[分组] > 配置中心[角色] > 配置中心[分组] > 默认 > 默认引擎 claude_code`。
单条流水线的覆盖在「Agent 流程 → 运行时覆盖（Runner）」里改，或直接 `PATCH /api/v1/pipelines/:id`（`runner_overrides: null` = 清空覆盖）。

### 接入本地模型（vLLM / Ollama / LM Studio / SGLang）

1. **加一个 LLM 端点**：配置中心 → LLM 端点 → 新建，点预设按钮一键填 `base_url`（vLLM `:8000` / Ollama `:11434` / LM Studio `:1234` / SGLang `:30000`），`provider` 选 `openai`；
2. **API Key 可以留空**：本地端点通常不校验，Runner 会自动注入占位值（`local-no-key`），不会把空 key 传给 CLI 导致拒绝启动；
3. **每个步骤单独注入环境**：Codex 用临时 `CODEX_HOME`（内含按端点生成的 `config.toml`，`wire_api = "chat"`），Claude Code 注入 `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL`，DeepSeek / Antigravity 注入各自厂商前缀 + `OPENAI_*` + `PF_LLM_*`；**只作用于该子进程**，跑完即删，绝不改宿主机 `~/.codex` / `~/.claude`；
4. **容器内执行时自动改写地址**：`execution_target = in_container` 时，`base_url` 的 host 若是 `localhost` / `127.0.0.1` / `0.0.0.0` / `[::1]`，会自动替换成 `host.docker.internal`（容器创建时已注入 `--add-host=host.docker.internal:host-gateway`）；局域网/公网地址保持原样。

**`claude_code` 为什么能直连 OpenAI 兼容端点**：Claude Code CLI 只认 Anthropic Messages 接口，而 vLLM / Ollama / LM Studio 暴露的是 OpenAI Chat Completions。平台在**每一步**启动一个仅本步骤可用的本地桥接（随机端口 + 一次性 Bearer Token，`/v1/messages` ↔ `/v1/chat/completions` 双向转换，含 SSE 流与 `tools` / `tool_use` / `tool_result`），把 `ANTHROPIC_BASE_URL` 指向它，步骤结束立刻关闭释放端口。桥接进程在宿主机，因此它的上游永远是宿主机可达的原始 `base_url`；容器内看到的才是 `host.docker.internal:<port>`。

### 宿主机统一工具链（容器只读挂载）

**一份工具链，所有项目共享。** 宿主机只维护一份 CLI（便携版 Node 运行时 + 默认 `claude` wrapper，可选 `codex` / `dsh`），项目 1:1 容器启动时自动**只读**挂载到 `/opt/pf-tools:ro`，镜像里**不需要**再装 Node / npm：

```
<仓库根>/.tooling/            （= PAPER_FACTORY_TOOLING_DIR，可改）
  ├── node/                  便携版 Node.js（bin/node、bin/npm）
  ├── npm-global/            npm --prefix 装的 @anthropic-ai/claude-code（按需再加 @openai/codex）
  └── bin/                   wrapper：claude / codex / dsh
        ↓ 容器启动时 -v <tooling>:/opt/pf-tools:ro
/opt/pf-tools/{bin,node/bin}  → 追加到容器 PATH 末尾（conda / venv 仍优先）
```

一键准备：

```bash
# 默认：便携版 Node + claude（Claude Code，默认引擎）
./scripts/setup-tooling.sh

# 按需增量安装其他 CLI
./scripts/setup-tooling.sh codex
./scripts/setup-tooling.sh dsh
DSH_SOURCE=/abs/path/to/dsh ./scripts/setup-tooling.sh dsh   # 本机已有的 dsh 拷进工具链
./scripts/setup-tooling.sh all                                # claude + codex + dsh

# 国内加速 / 代理 / 复用宿主 node（不下载便携版）
NPM_REGISTRY=https://registry.npmmirror.com ./scripts/setup-tooling.sh
HTTPS_PROXY=http://127.0.0.1:7890 ./scripts/setup-tooling.sh
./scripts/setup-tooling.sh --use-host-node
```

脚本行为：便携版 Node 缺失时按 `linux-x64` / `linux-arm64` 下载 LTS（`NODE_VERSION` 可覆盖）→ `npm --prefix .tooling/npm-global install -g` 默认只装 `@anthropic-ai/claude-code`（`codex` / `dsh` 由显式参数按需安装；透传 `NPM_REGISTRY` 与 `HTTP(S)_PROXY`）→ 在 `.tooling/bin` 生成**自包含 wrapper**（内部显式优先 `/opt/pf-tools/node/bin/node`（容器内）或 `.tooling/node/bin/node`（宿主机））→ `dsh` 直接链接/拷贝本机已有的可执行文件 → 自动 `--version` 验收。**只写 `<TOOLING_DIR>`，不修改**宿主机 `~/.codex` / `~/.claude` / `~/.dsh`。

跑完后**重建 / 重启项目容器**（控制台「项目容器」→ 重建），回「Agent 流程」页 → 项目容器状态条 → 「探测容器 CLI」，默认应看到 `claude ✓`（`codex` / `dsh` 未装属正常，`ready` 仍为绿色「就绪」）；按需安装后它们也会显示 ✓。探测结果里必需项 `claude` / `node` 缺失时，状态条会直接给出**可一键复制**的 `./scripts/setup-tooling.sh`，并提示重建/重启容器即可全项目共享。

> 脚本需要 `bash`（Linux / macOS / WSL / Git Bash）。Windows 上可用 `bash ./scripts/setup-tooling.sh`。
>
> 旧的 `./scripts/install-cli-in-container.sh <container> all`（逐容器 `npm install -g`，要求镜像自带 Node）仍保留作为兜底，但**不再是推荐路径**。

**排障**：探测到「二进制存在但跑不起来（glibc / musl 不兼容）」时，工具链本身没问题 —— 换 Debian/Ubuntu 系镜像，或把该角色切到 `host_workspace`。


### 验收：`npm run acceptance:runners`

三种模式（脚本：`scripts/acceptance/acceptance-cli-runners.mjs`，默认读 `PF_API` 环境变量）：

```bash
# 1) 探测（默认，只读）：5 种外部 CLI 的安装状态 / 版本 / 支持特性 + 当前绑定 + 已启用的 LLM 端点
npm run acceptance:runners -- --base-url http://127.0.0.1:3000

# 2) 离线 mock 端到端（不需要装 codex/claude，也不调用任何模型）：
#    临时项目 + 临时 mock CLI（custom_cli 命令模板）+ 快速原型预算 + step_mode，跑完第一步即断言并清理
npm run acceptance:runners -- --mock            # 加 --keep 保留临时项目与脚本

# 3) 真机单步冒烟（GPU 服务器上验证真实 CLI + 本地模型）：
npm run acceptance:runners -- --smoke --runner claude_code --target in_container --profile qwen-local
npm run acceptance:runners -- --smoke --runner claude_code --target host_workspace
```

断言内容：步骤成功产出结构化结果（非 simulation）且落库、流水线事件里出现 `runner_selected`（记录 `runner_kind` / `runner_source` / `runner_model`），结束后自动删除临时项目与临时脚本（`--keep` 时保留）。真机模式额外打印耗时、token 用量与结果校验状态。

### Phase 2：统一 LLM 网关（容器零密钥暴露）

以前每个 `claude_code` 步骤都要临时起一个随机端口的 OpenAI→Anthropic 桥接，真实上游 `api_key` 还经
`docker exec -e` 传进容器。现在是**平台级常驻网关**（`server/llm/gateway.ts`，随服务启动，零新增依赖）：

```text
CLI 子进程 ──(pf_gw_xxx)──▶ 本机网关 ──(真实 api_key)──▶ 上游 vLLM / Ollama / OpenAI / Anthropic
```

- **双协议入口**：OpenAI `POST /v1/chat/completions`、`/v1/responses`、`GET /v1/models`；
  Anthropic `POST /v1/messages`（上游是 OpenAI 兼容时自动走协议桥接，上游是 Anthropic 时直接透传）。
- **零密钥暴露**：容器 / CLI 只拿到一次性 `pf_gw_<random>` 令牌（`Authorization: Bearer` 或 `x-api-key`），
  真实 `api_key` 只留在宿主进程内存里；令牌在 step / turn 结束时 `revoke()`，之后一律 `401`。
- **单一真相计量**：token 用量从上游响应的 `usage`（含 SSE 尾块）精确统计，优先于 CLI stdout 估算；
  配置了 `maxTokensBudget` 时超限直接 `429 budget_exceeded`，跨所有 CLI 统一熔断。
- **地址**：`host_workspace` → `http://127.0.0.1:<port>`；`in_container` → `http://host.docker.internal:<port>`。
  端口由 `PAPER_FACTORY_GATEWAY_PORT` 决定（默认 `0` = 自动分配）。
- **回落**：网关没起来（或离线单测）时，Runner 自动回到「直连端点 / 本步骤独占桥接」的老路径，行为不变。

### Phase 2：有状态 CLI 会话（原生 `resume`）

CLI 不再每个 turn 都冷启动：

- **捕获**：`codex` 从 `thread.started` 取 `thread_id`，`claude` 从 `system` / `result` 取 `session_id`，
  `dsh` 从输出帧取 `session_id`，都落库到 `agent_sessions.cli_session_id` + `cli_runner_kind`；
- **续接**：下一 turn 自动追加 `codex exec resume <thread>` / `claude --resume <id>` / `dsh --resume <id>`；
- **降级**：会话文件丢失（"no such thread" 等）时自动开新会话并打日志，不会卡住；
- **持久化 CLI Home**：`<workspace>/.pf/sessions/<session_id>/cli_home/<runner_kind>`（`CODEX_HOME` /
  `CLAUDE_CONFIG_DIR` / `DSH_HOME`），跑完**不删**，容器内即 `/workspace/.pf/sessions/...`；
  里面只有网关令牌占位，不含真实上游密钥。

### Phase 2：跨 CLI 热切换 + Handoff Digest

```bash
# 只在会话空闲时允许（running → 409，先 interrupt 或等它跑完）
curl -X PATCH /api/v1/agent-sessions/<id>/runner \
  -H 'content-type: application/json' \
  -d '{"runner_kind":"claude_code","execution_target":"in_container"}'
```

切换时：清空旧 `cli_session_id` → 生成 **Handoff Digest**（会话目标 + 最近 N 轮摘要 + `git status --short`
/ `git diff --stat`）→ 写入 transcript（新 CLI 的下一轮 `historySeed` 自带「前情提要」）→ 发布
`runner_switched` 事件。这样 `codex → claude_code` 不会把已完成的实验重做一遍。

### Phase 2：UCIP 交互事件与优雅中断

各 CLI 的流式输出被归一化成 **UCIP**（`server/agent/runners/ucip.ts`），经 WebSocket `event` 帧下发，
前端可渲染 CLI 原生块级界面：`cli.turn.started` / `cli.thinking.delta` / `cli.plan.updated` /
`cli.tool.exec.started|output|finished` / `cli.file.diff` / `cli.approval.requested|resolved` /
`cli.assistant.delta|completed` / `cli.turn.usage` / `cli.turn.completed`。
高频增量（thinking / assistant delta / exec output）**只广播、不进断线回放缓冲**，结构化事件保留在环缓冲里，
`from_seq` 可回放。

```bash
# 会话级优雅中断：向 CLI 子进程发 SIGINT（宽限 4s 后 SIGTERM），turn 收口回 idle 并保留 cli_session_id
curl -X POST /api/v1/agent-sessions/<id>/interrupt
```

和 `stop` 的区别：`interrupt` **不关会话**，用户补一句话就能接着聊（CLI 原生会话仍在）。

### Phase 3：`<CliAgentViewport />`（CLI 原生交互界面）

Agent Console 与会话详情不再是「对话 / 工具 / 上下文 / 终端 / 事件」五个互不相干的 Tab，而是统一成
`frontend/src/components/CliViewport/` 一套组件，视觉密度与交互节奏对齐 `codex` / `claude code` / `dsh`：

| 组件 | 职责 |
| --- | --- |
| `CliAgentViewport.tsx` | 主容器：紧凑头部（CLI 徽标 + 执行位置 + `cli_session_id` 短 ID）+ `[结构化流 \| 原生终端 TUI]` 双视图切换 + 折叠的「上下文与诊断」抽屉 |
| `CliStreamTimeline.tsx` | 块级流：Plan 吸附进度条 / Thinking 折叠块 / Shell 执行卡片 / 内联 File Diff / 行内审批栏 / Assistant 流式回复 / `runner_switched` 交接分割线 |
| `CliComposer.tsx` | `/` Slash 命令补全、`@` 工作区文件补全、`Esc` / `Ctrl+C` 优雅中断 |
| `CliStatusBar.tsx` | 单行等宽状态条：`codex (in_container) │ <model> │ sandbox: workspace-write │ ctx: 38.2k / 128k (30%) │ session: thr_9a2f...` |
| `CliRawTuiTerminal.tsx` | xterm.js 直连原生 TUI（见下节） |
| `ucipReducer.ts` | **框架无关纯函数**：13 类 `cli.*` 事件 + 会话帧 → 块级状态（高频 delta 在归约层合并，组件再 100ms 节流刷新） |

`/` Slash 命令（在输入框敲 `/` 弹出，`↑` `↓` 选择、`Enter` 执行）：

| 命令 | 作用 |
| --- | --- |
| `/runner <codex\|claude_code\|dsh\|antigravity\|custom_cli>` | 热切换 CLI（`PATCH /:id/runner`，会话 running 时会提示先中断） |
| `/sandbox <read_only\|workspace_write\|danger_full_access>` | 切换本会话沙箱档位 |
| `/interrupt` | 优雅中断当前 turn（等同 `Esc` / `Ctrl+C`） |
| `/tui` | 一键切到原生终端 TUI 视图 |
| `/restart` | 重置会话 |
| `/help` | 内置命令说明 |

### Phase 3：原生终端 TUI 接管（`/api/v1/agent-sessions/:id/tui/ws`）

结构化流之外，还可以**直接在容器 PTY 里接管真实交互式 CLI**（复用 `server/terminal/` 的 Docker exec
PTY + WebSocket 通道，`server/terminal/cliTui.ts` 负责构造命令与环境）：

```bash
# 前端 `CliRawTuiTerminal.tsx` 用的就是这个地址（cols/rows 透传给 PTY 做自适应）
ws://<host>/api/v1/agent-sessions/<id>/tui/ws?cols=120&rows=32

# 开关（未设置即为关闭；关闭时 upgrade 直接 404，不暴露端点存在）
.env.example: PAPER_FACTORY_TERMINAL_ENABLED=1
```

- **有会话就 `resume`**：`codex resume <cli_session_id>` / `claude --resume <id>` / `dsh --resume <id>`；
  没有会话 id 时启动全新交互式 CLI（`codex` / `claude` / `dsh`）；
- **同样的隔离环境**：`CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `DSH_HOME` 指向持久化
  `/workspace/.pf/sessions/<id>/cli_home/<runner>`，`OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` 指向统一网关，
  密钥仍然是本次连接临时签发的 `pf_gw_*`；
- **断开即回收**：连接关闭时 `revoke()` 令牌、释放 exec 流、把本次 TUI 的 token 用量累加回会话 `usage`，
  **绝不停止容器**（`pipeline_steps` / `agent_sessions` 里的 CLI 会话仍可继续用）；
- **只支持 `codex` / `claude_code` / `dsh`**：其他 Runner（`antigravity` / `custom_cli`）没有稳定的交互式
  TUI，服务端直接以 close code `4400` 拒绝，前端自动回落到结构化流。

### Phase 3：流水线的 CLI 视图统一

- `pipeline_steps.cli_session_id` 落库：上一步捕获的原生会话 id 会**透传**给同一 `run` + 同角色的下一步
  （`pipelineEngine.stepRunnerFor` 包装层负责携带与记录），所以流水线重试也是「续接」而不是冷启动；
- UCIP 事件桥进流水线事件流（`cli.tool.exec.*` / `cli.file.diff` / `cli.plan.updated` / `cli.turn.usage` …，
  高频 delta 按 `UCIP_TRANSIENT_TYPES` 过滤，不写 `pipeline_events`）；
- `pages/pipeline/AgentChatTab.tsx` 在步骤能匹配到 `AgentSession`（`role_id` + `scope_key` + `attempt_no`）时
  直接嵌入同一个 `<CliAgentViewport compact />`；只有流水线事件时复用 `CliStreamTimeline` 的块级风格，
  两套 UI 不再割裂。

---

## 安全模型

平台的安全边界由四层组成。**诚实说明**：命令策略防的是"模型做傻事/坏事"，**不是**"防御恶意代码"（用户自己的训练脚本不是攻击者；容器内仍可直连 IP、访问挂载的 `/workspace`）。

1. **容器隔离（第 0 层）**：每项目 1:1 容器，`--init`、`--cap-drop=ALL`、`--no-new-privileges`、`--pids-limit`；只挂 `/workspace`（读写）与 `/share`（默认只读）。
2. **命令策略（第 1 层）**：`exec_command` 在宿主侧解析（shlex + 管道/重定向/嵌套执行）→ `allow | prompt | forbidden`；规则表在 `server/policy/rules/default.rules.json`，每条都带"给模型的建议"（拒绝时原样回灌）。
3. **能力档位（第 2 层）**：26 个角色映射到 `read_only` / `workspace_write` / `danger_full_access` 三档（工具白名单 + 可写路径 + 网络域），并在工具层、策略层、存储层三处强制。
4. **步骤级 Git Snapshot（第 3 层，Phase 5）**：外部 CLI 在容器里自主改代码，谁也不能保证它不删错文件 —— 每个读写步骤执行前后自动打一个**非侵入式**轻量快照（`refs/pf/snapshots/<run>/<step>`，不动分支历史、不动暂存区），配合一键回滚（见下文「步骤级 Git Snapshot 与一键回滚」）。这一层不防恶，只做**可恢复**。

**yolo 的真实语义**（默认档，对齐 Codex `AskForApproval::Never` + `SandboxMode::DangerFullAccess`）：不打断 ≈ 不设限并不成立——策略照样逐条检查，**检查通过就放行、检查不过就把原因 + justification 作为工具错误回灌模型**，由模型自己改道；默认路径**没有**"等用户点同意"这一步。只有显式切到 `untrusted` / `on_request` 才会挂人工审批（30 分钟超时自动拒绝），可经 `GET/POST /api/v1/pipelines/:runId/approvals*` 处理。

**共享目录与缓存**：容器内 `/share` 默认 `:ro`（`PAPER_FACTORY_SHARE_MODE=rw` 可放宽，但有跨项目污染风险）。复用权重/数据集走宿主侧 `share_pull`（`POST /api/v1/share/pull`，写时间线），写回走 `share_push` 并记 `policy_decisions`。只读模式下 `HF_HOME` 等自动迁到 `/workspace/.cache`，避免训练下载直接失败。

**角色 Prompt 库与全局 I/O 协议**：26 个角色的 System Prompt 住在 `server/roles/prompts/<role_id>.md`（front-matter + 正文），正文统一以 `{{GLOBAL_WORKSPACE_PROTOCOL}}` 开头，加载时注入 `server/roles/prompts/_shared/global_workspace_protocol.md`（`/workspace` 目录契约、`/share` 只读与 `pf_share_pull`、指标台账、双格式交付、可追溯引用）。实验类角色（baseline / subset / fullset / ablation / rebuttal 等）在各自 prompt 中写明 `/share/models`、`/share/datasets`、`/share/huggingface` 的复用方式；只读角色不落盘，人类可读内容进结构化输出的 `summary` / `rationale`。任务包头部同时打印工作区与共享目录路径（`in_container` 为 `/workspace` 与 `/share`）。

**网络**：L1 = 代理环境变量（只有守规矩的客户端才遵守）；L2 = 容器 DNS 指向宿主白名单解析器（非白名单域返回 NXDOMAIN，`PAPER_FACTORY_DNS_FILTER=0` 可关）。L2 **不是强边界**（可直连 IP / 自建 DNS）；L3（宿主 `DOCKER-USER` 链）需运维按需配置。

**审计**：每次策略决策落 `policy_decisions`（命令/域名/路径 + 命中规则 + 理由 + 谁决定），界面「策略」页签按 run 列出 `prompt`/`forbidden`/`denied`。

---

## 运行环境要求

- **操作系统**：Linux（推荐 Ubuntu 20.04 / 22.04+；需调度真实容器与 GPU 时建议 Linux + NVIDIA Driver + NVIDIA Container Toolkit）
- **Node.js**：`>= 22.5.0`（推荐 **v22 LTS** 或 **v24 LTS**，服务端依赖 Node 内置 `node:sqlite` 模块）
- **包管理器**：`npm`（随 Node.js 自带）
- **容器与 GPU 运行时**（可选，用于真实容器执行与显卡调度）：Docker Engine（运行用户需有权限访问 `/var/run/docker.sock`）与 `nvidia-smi`

> 注：在 Node.js v22 / v24 下启动时日志中出现 `ExperimentalWarning: SQLite is an experimental feature` 属于 Node 内置 `node:sqlite` 的正常提示，不影响运行。


### Phase 4：Paper Factory MCP Server（平台工具正式进 CLI）

平台能力不再靠 Prompt 里写「请把 JSON 写进 result.json」，而是通过标准 **MCP**
（JSON-RPC 2.0 over Streamable HTTP）暴露给所有 CLI —— 挂载在常驻网关的 `POST /mcp`
（`server/mcp/server.ts`，零新增依赖），**复用同一枚 `pf_gw_*` 令牌鉴权**。

四个工具（`tools/list` 可枚举，`inputSchema` 是标准 JSON Schema）：

| 工具 | 作用 |
| --- | --- |
| `pf_submit_result` | 提交结构化结果：宿主用 `role.output_schema` 当场校验，**失败回字段级错误列表**（`isError: true` + `issues[{path,message}]`），模型在同一回合内改完重试；通过则原子写入该步骤的 `result.json`（只读角色只在内存确认，不污染工作区） |
| `pf_get_stage_context` | 按需拉取 Goal / 上游摘要 / CoE 证据要求 / 约束（`section` 可选），减少首轮 Prompt 膨胀 |
| `pf_share_pull` | 受控从只读 `/share` 拉取权重 / 数据集到工作区并记事件（宿主钩子实现） |
| `pf_report_blocked` | 显式登记阻塞原因（`category` / `suggested_action`），触发前端人工介入提示 |
| `pf_request_approval` | 在人工审批档位下**挂起**本次工具调用，等前端行内审批栏的 `[Y]/[A]/[N]`；yolo 档秒回放行（Phase 6） |

**令牌即身份**：CLI 不传、也不能传任何内部 ID —— `sessionId` / `runId` / `stepId` /
`roleId` / 工作区与交付物路径全部由网关从令牌租约（`GatewayLease`）解析，模型既伪造不了别人的
上下文，也看不到宿主的其它路径；令牌吊销后 `401`。

### Phase 4：MCP 自动注册到 `codex` / `claude_code` / `dsh`

网关在跑且没被 `PAPER_FACTORY_MCP_ENABLED=0` 关掉时，每个步骤自动把 MCP 挂进该 CLI 的会话配置：

- **codex**：`CODEX_HOME/config.toml` 追加 `[mcp_servers.paper_factory]`
  （`url` + `bearer_token_env_var = "PF_MCP_TOKEN"`，**配置文件里没有令牌本体**）；
- **claude_code**：`cli_home/claude_code/mcp-config.json` + `--mcp-config <path>`；
- **dsh**：`PF_MCP_URL` / `PF_MCP_TOKEN` 环境变量（另写一份 `mcp-config.json` 供兼容版本读）。

Prompt（`promptContract.ts`）在 MCP 可用时把交付契约的第一条改成「调用 `pf_submit_result`」，
写 `result.json` / 末尾 JSON 代码块退化为**兜底** —— 老 CLI、`custom_cli` 与离线路径行为不变。

### Phase 4：内置 Agent 循环彻底退场（代码库瘦身）

Phase 1–3 已经把执行路径全量切到外部 CLI，遗留的 `agent/agentLoop.ts`（1152 行）与
`agent/tools/`（17 个自研工具）在生产路径上只剩几个纯辅助函数被引用。本轮按「先迁后删」清理：

- 抽离成独立轻模块：`agent/schemaValidate.ts`（角色 payload 校验，`promptContract` /
  `payloadRepair` / MCP 三处共用）、`agent/reviewCheckpoint.ts`（跨 turn 人工放行 checkpoint）、
  `agent/inputQueue.ts`（执行中插话的 drain）；
- 生产代码不再 import `agentLoop.ts` / `agent/tools/**`：评审团每个变体、子 Agent 步骤都改为
  经 `stepRunnerFor()` 走外部 CLI；`AgentSessionRuntime` 的缺省内核变成 `runStepWithRunner`；
- 跨 turn 人工放行语义保留：manual 模式下 `buildCliStepResult` 收到 `reviewCheckpoint` 就返回
  `finish_reason='awaiting_review'` / `nextState='awaiting_input'`（产出照常落库，等人工放行）；
- 删除 `agentLoop.ts` + `agent/tools/` 全部文件，以及只覆盖内置循环的历史单测（agentLoop /
  applyPatch / writeFile / execCommand / yoloNoPrompt / selfStop / selfStopConvergence /
  policySeam / guards / concurrencyWiring / steer / branchWorkspace / subagent 共 13 个）；
- 需要假 CLI 的编排用例改用**测试专用**脚本化替身（`agent/__tests__/stubRunner.ts`，认识
  `submit_result` / `finish` / `report_blocked`），核心业务断言（闸门、台账、面板聚合、成本、
  输出上限、claim 校验）全部保留。

### Phase 4：TUI 启动前准备 `cli_home`（补 Phase 3 审查缺口）

`GET /api/v1/agent-sessions/:id/tui/ws` 接管前会先跑 `prepareCliTuiHome()`：

1. 建出 `<workspace>/.pf/sessions/<id>/cli_home/<runner>/`（全新会话第一次接管时它还不存在，
   `CODEX_HOME` / `CLAUDE_CONFIG_DIR` / `DSH_HOME` 直接指空目录会让 CLI 行为不定）；
2. `codex` 的 `config.toml` **每次重写**：`base_url` 指向**当前**网关（服务重启后端口会变，
   旧文件会让 CLI 一连就报错）、`wire_api = "chat"`、只引用 `env_key = "OPENAI_API_KEY"`，
   并在 MCP 开启时带上 `[mcp_servers.paper_factory]`；
3. 写入失败只告警**不阻断**：最差是没有预置配置，TUI 仍然能开。

### Phase 5：MCP 宿主能力闭环（四个工具全部真接线）

Phase 4 只把 MCP 的**协议面**（JSON-RPC / tools/list / schema 校验 / 令牌即身份）打通，
`pf_get_stage_context` / `pf_share_pull` / `pf_report_blocked` 当时是「声明了但宿主没实现」。
本轮补上宿主实现（`server/mcp/hostHooks.ts`，`server.ts` 启动时
`ensureLlmGateway({ mcp: createHostMcpHooks(store, …) })` 一次注入）：

- **`pf_get_stage_context`**：按令牌租约里的 `runId` / `roleId` / `stage` 现读
  `pipeline_goals` / 上游 `pipeline_steps` / `pipeline_evidence` / `pipeline_metrics`，
  `section` 支持 `all | goal | upstream | coe | constraints | evidence` 按需取用（首轮 Prompt 不必塞满）。
  **绝不回显宿主机绝对路径、密钥、其它 run 的数据**。
- **`pf_share_pull`**：复用 `shareTransfer.ts` 从只读 `<root>/share` 安全拷进步骤工作区，
  带路径穿越防护（`normalizeRelativePath` + `resolveInsideRoot`）与大小/数量上限，并写
  `mcp.share_pull` 事件进项目时间线。
- **`pf_report_blocked`**：写 `cli_blocked` 流水线事件 + 广播 `cli.blocked` 到会话事件流，
  前端 `ActionNeededBanner` 立刻弹出人工介入提示，无需等模型自己说「我卡住了」。

### Phase 5：只读角色的 `pf_submit_result` 内存回传（零落盘）

只读角色（审稿 / 评审 / 事实核查）不该往工作区写任何文件 —— 但 Phase 4 的 `pf_submit_result`
通过后是「原子写入 `result.json`」，对只读角色语义别扭。现在：

- 网关租约条目新增 `submittedResult`（内存槽，初值 `null`），`POST /mcp` 收到校验通过的
  `pf_submit_result` 时**先登记到租约**，再转发给外部 `hooks.onResultSubmitted`；
- `GatewayTokenHandle.submittedResult()` 暴露只读 getter，runner 在收口时把它交给
  `finalizeCliStep({ mcpSubmittedPayload })`；
- 验收优先级：**`mcpSubmittedPayload`（已过 MCP 实时 schema 校验）> `result.json` >
  stdout 末尾 JSON > `payloadRepair` 兜底**。命中第一条时只再过一次
  `validateRolePayload` 确认，`runner_meta.notes` 标 `result_source=mcp_memory`，
  **不触发 `payloadRepair` LLM 请求、不在只读工作区落盘**。

### Phase 5：步骤级 Git Snapshot 与一键回滚（安全模型第 4 层）

读写角色是外部 CLI 在容器里自己动手改代码 —— 删错文件、覆盖用户权重这类事故，靠 Prompt
防不住，只能靠**可恢复**。`server/agent/runners/workspaceSnapshot.ts` 提供零侵入快照：

- 步骤执行前 `git stash create` 拿到临时树对象（**不动当前分支 commit、不动暂存区**），
  再 `git update-ref refs/pf/snapshots/<run>/<step> <hash>` 固定引用；工作区干净时直接指向 `HEAD`；
- 步骤结束后 `git diff --stat <pre_ref> -- . ':(exclude).pf'` 写入 `runner_meta.post_diff_stat`，
  快照引用写入 `runner_meta.pre_snapshot_ref`；
- 非 Git 工作区**静默跳过**（`skipped`，不报错不阻断）。

回滚（`POST /api/v1/pipelines/:runId/steps/:stepId/rollback`，前端在
`StepCliInspectorModal` 里给二次确认按钮）：

```bash
# 1) 回滚前先把当前脏状态存成 refs/pf/snapshots/pre-rollback-<ts>（保险丝，回滚本身也可回滚）
# 2) git checkout <pre_ref> -- . ':(exclude).pf'   恢复快照内的受控文件
# 3) 删除「快照之后新增、且已被 git 跟踪」的文件
curl -X POST http://localhost:8787/api/v1/pipelines/<runId>/steps/<stepId>/rollback
```

两条刻意的取舍：**`.pf/` 永远排除**（任务包、`cli_home`、会话记录不能被回滚吃掉）；
**未跟踪文件不删**（大概率是用户刚下的权重/数据集，误删比留着更贵）。运行中的流水线拒绝回滚（`409`）。

### Phase 5：全栈自动化验收 `npm run acceptance:fullstack`

一条命令跑完四块关键链路，**不需要真实 GPU / 外部模型密钥**（本地起假上游）：

```bash
npm run acceptance:fullstack            # 全新机器 / CI 自检
npm run acceptance:fullstack -- --offline --verbose
```

| 区块 | 覆盖内容 |
| --- | --- |
| A. 宿主工具链 | `scripts/setup-tooling.sh` 结构 + 容器路径常量（`/opt/pf-tools/bin:/opt/pf-tools/node/bin` **追加**而非覆盖 `PATH`） |
| B. 统一网关 | OpenAI `/v1/chat/completions` 透传 + 精确 token 计量、Anthropic `/v1/messages` 自动桥接、无令牌 / 吊销 `401`、超 `maxTokensBudget` → `429 budget_exceeded`、响应中不含真实上游密钥 |
| C. MCP | `initialize` → `tools/list`（4 工具齐）→ `pf_submit_result`（非法 schema 字段级报错 / 合法落盘 / 只读角色仅内存 `submittedResult()`）→ `pf_get_stage_context`（不含宿主绝对路径）→ `pf_share_pull` + `pf_report_blocked` 事件落库 |
| D. Agent Session | 创建会话 → `PATCH /:id/runner` 热切换 `codex → claude_code → dsh` + Handoff Digest → `POST /:id/interrupt` 优雅中断（中断不销毁会话） |

退出码 `0` = 全绿；非 `0` 打印失败明细（`✖ 名称 — 原因`），可直接挂进 CI。

### Phase 6：MCP 交互式审批双向闭环（`pf_request_approval`）

Phase 5 的审批只是「前端有按钮、后端有表」，外部 CLI 没有任何**运行中挂起等人工**的通道。
Phase 6 补上第 5 个 MCP 工具，把这条双向通道打通：

| 场景 | 行为 |
| --- | --- |
| `yolo` / `granular`（默认档） | 秒回 `{approved: true, decision: 'allow_session', bypass: 'policy'}`，不打断 |
| 本会话已放行同类操作 | 秒回（`bypass: 'session_cache'`，命中 `ApprovalStore` 的 `allow_for_run`） |
| `on_request` / `untrusted`(`readonly`) | 落 `approvals` 表 pending 行 → 广播 `cli.approval.requested` → **挂起** → 用户点 `[Y]/[A]/[N]` → `cli.approval.resolved` → `{approved, decision, feedback?}` 回给 CLI |
| 超时（默认 10 分钟，`PAPER_FACTORY_MCP_APPROVAL_TIMEOUT_MS` 可调） | 自动 `deny` + `feedback=超时`，绝不让 CLI 永久挂住 |

> 注意：`PAPER_FACTORY_RUNTIME_PROFILE=strict` 映射到 `granular`（自动拦截回灌），**不挂起**；
> 要交互式挂起请用 `on_request`（或 `readonly` / `untrusted`）。

三段接线：

1. `server/mcp/server.ts` 第 5 个工具（`kind: shell|file` / `summary` / `detail?` / `command?` / `path?`）；
2. `server/mcp/hostHooks.ts` 的 `requestApproval()` 复用**真实** `ApprovalStore`（等待者 + 会话级放行缓存 +
   落库），`onPending` 里广播 `cli.approval.requested` 并写 `cli_approval_requested` 时间线事件；
3. 用户点击走既有 `POST /api/v1/agent-sessions/:id/approvals/:approvalId/decision`
   → `ApprovalStore.approve()` 唤醒挂起的 Promise（`manager.notifyCliApproval()` 负责发 `cli.approval.*`）。

前端（`ucipReducer` + `CliStreamTimeline`）：

- `cli.approval.requested` → 行内审批栏，`resolved` 就地回填为已决议态；
- `[Y] 允许一次` / `[A] 本会话放行`（= `allow_for_run`）/ `[N] 拒绝并反馈`；
- **键盘快捷键**：存在 pending 审批且焦点不在输入框时，`Y` / `A` / `N` 直接生效；
- `cli.blocked` → 琥珀色**阻塞卡片**（原因 / 分类 / 建议 + 「在下方补充指令」「切到原生终端排障」两个入口），
  之前这类事件只写后端、前端 `default` 分支直接丢弃。

### Phase 6：真机冒烟 `npm run acceptance:fullstack -- --live`

离线那 16 项（A–D）在任意机器上零依赖跑通；`--live` 追加真机验收（GPU 工作站 / 已部署实例）：

```bash
npm run acceptance:fullstack -- --live \
  --base-url http://127.0.0.1:3000 \
  --project-id <项目 id> \
  --runner claude_code \
  --timeout 180000
```

| 检查 | 说明 |
| --- | --- |
| `GET /api/v1/health` | 服务在线 + docker / GPU 概览 |
| `GET /projects/:id/runners/probe` | 项目 1:1 容器内 `/opt/pf-tools/bin/<runner>` 已挂载且可执行（容器未运行 → `skipped`，不算失败） |
| 只读探活回合 | 建临时 standalone 会话 → 发「只回复 PONG」→ 轮询 transcript 等到 assistant 回复 → 断言 `usage.input_tokens > 0`（证明 CLI 走的是统一网关而不是直连） |
| `/tui/ws` 握手 | 连上后等 `ready` 帧即干净关闭；未开 `PAPER_FACTORY_TERMINAL_ENABLED` / 容器未就绪 → `skipped` |
| 清理 | `POST /:id/stop` 收掉临时会话（不删数据） |

任一项失败退出码非 0，可直接当部署后的冒烟门禁。

### Phase 6：两处细节修复

- `workspaceSnapshot.ts` 的 `restoredPaths` 改成在 `git checkout` **之前**取 diff —— 之前先 checkout 再算，
  工作区已与快照一致、diff 为空，于是「回滚明明生效却报恢复 0 个文件」；
- `cli.blocked` 现在有独立块 + 卡片，并**双写**流水线事件（`cli_blocked`）与会话事件流（`cli.blocked`）。

### Phase 7：`pf_request_approval` 生产接线 3 个 Bug 修复

Phase 6 的审批只在内存的假 store 上验证过，真实 `store` 链路下有三处断点：

| Bug | 现象 | 修复 |
| --- | --- | --- |
| Standalone 会话没有 `pipeline_id` | `decideSessionApproval()` 直接 404，**审批永远点不动** | `pipeline_id` 依次回退到进程内请求 / 会话 / `session:<id>`，不再因空就 404（越权 404 仍保留） |
| 归属只按 `(pipeline_id, node_id)` 反查 | `approvals.agent_session_id` 为 `NULL`，`GET /agent-sessions/:id/approvals` 一条都查不出来 | `ApprovalRequest.agent_session_id` 参与落库（优先用请求自带的） |
| `allow_for_run` 缓存键 ≠ 请求键 | `[A] 本会话放行` 之后同签名**仍然再次挂起** | 统一作用域键 `scopeId = runId ?? 'session:<sessionId>'`，`lookup()` 与 `request()` 用同一个 |

另外两处硬化：

- **拒绝理由回传**：`ApprovalResolution.note` → `pf_request_approval` 的 `structured.feedback` +
  `cli.approval.resolved.feedback` + 回给 CLI 的文案（前端 `[N] 拒绝并反馈` 填的说明不再丢掉）；
- **单一超时真相源**：删掉 `hostHooks` 里自己 `Promise.race` 的第二个计时器，
  统一由 `ApprovalStore.request({ timeout_ms })` 驱动（`expires_at` 与内部定时器同一个数，
  超时原子收口：清等待者 → 落库 `timeout` → resolve，迟到点击只能 `409`，不会「超时了还能 200 放行」）。

**档位澄清（容易踩的坑）**：`PAPER_FACTORY_RUNTIME_PROFILE=strict` 映射的是 `granular`
（命中规则自动拦截并回灌），**不挂起**。要真的挂起等人点击，必须
`PAPER_FACTORY_RUNTIME_PROFILE=on_request`（或 `readonly` / `untrusted`）。

### Phase 7：CLI 运行时只读可观测性

`GET /api/v1/system/cli-runtime`（与 `/api/v1/health` 同级）+ 前端
`<CliRuntimeStatusCard />`（挂在配置中心顶部）一次看全三块：

| 区块 | 内容 |
| --- | --- |
| 统一 LLM 网关 | `gateway.getStats()`：在线 / 端口 / uptime / 活跃租约**数量** / LLM 请求与成功/失败 / `429` 计数 / 累计 token / **MCP 5 个工具调用次数** / 最近 30 条事件 |
| 宿主机 `.tooling` | `root_dir` / 是否挂载（`→ 容器 /opt/pf-tools:ro`）/ `codex` `claude` `dsh` `node` 就绪徽标 + 版本摘要（`--version`，60s 缓存）/ 修复命令 |
| 审批档位 | `profile_env` / `approval_policy` / `sandbox_mode` / **`mcp_approval_suspends`**（会不会真的挂起）/ 超时毫秒 |

安全边界：`getStats()` 只回**数量与名称** —— 任何 `pf_gw_*` 令牌原文、上游 `api_key`、
请求体都不会出现在这个接口里（有单测直接把 JSON 序列化后断言不含 `pf_gw_` 与密钥）。

### Phase 8：排障体验收口 + 多 Runner 热切换验收

- **429 进统一口径与时间线**：预算熔断现在也累加 `total_requests` / `error_requests` /
  `rate_limited_429`（保持 `total = success + error`），并往 `recent_events` 推一条
  `status: 429` 的 LLM 事件 —— 前端时间线上能直接定位「预算在哪里被打爆」。
- **卡片增强**：`<CliRuntimeStatusCard />` 底部新增默认收起的「最近网关 / MCP 调用（N 条）」抽屉
  （最新在前、状态码着色：2xx 绿 / 429 琥珀 / 其它红）；头部新增「自动刷新 5s」开关（默认关闭，
  卸载即清理定时器）与「复制诊断 JSON」按钮（2 秒后提示自动复位）。
- **一键诊断快照**：`GET /api/v1/system/cli-diagnostics` 返回**严格脱敏**的 JSON ——
  `version` / `node_version` / `platform` / `generated_at` + 与 `/cli-runtime` **同源**的运行时视图 +
  `active_sessions_summary`（只含 `session_id` / `mode` / `runner_kind` / `status` / `input_tokens` /
  `output_tokens`）。组装逻辑在 `server/system/cliRuntime.ts`（可单测），**不含**消息正文、环境变量、
  `pf_gw_*` 令牌或上游 `api_key`。
- **`--switch-runner`（多 Runner 热切换真机验收）**：

```bash
npm run acceptance:fullstack -- --live \
  --runner claude_code --switch-runner codex
```

  在 E 段只读探活通过后追加一步：等会话回 idle → `PATCH /api/v1/agent-sessions/:id/runner`
  （`handoff: true`，生成并写入 Handoff Digest）→ 用新 Runner 再发一句只读探活 →
  断言新 Runner 正常回复且 `usage.input_tokens` 增量 > 0（证明它同样走统一网关）。
  不传 `--switch-runner` 时 E 段行为与离线 A–D 的 16 项完全不变。

---

## 快速开始：一键部署

1. 初始化环境变量配置：

```bash
cp .env.example .env
```

按需编辑 `.env`：

```ini
MOBIUS_API_KEY=sk-your-token-here
PAPER_FACTORY_ROOT_DIR=./storage
PAPER_FACTORY_STORAGE_ROOT=./storage
PAPER_FACTORY_SHARED_SUBDIR=share
PAPER_FACTORY_TASKS_SUBDIR=tasks
PAPER_FACTORY_DEFAULT_PIDS_LIMIT=512
GPU_EXTERNAL_BUSY_MIB=512
PORT=3000
HOST=0.0.0.0
```

2. 执行一键部署脚本（自动检查 Node 环境、安装依赖、类型校验、构建前端并后台启动）：

```bash
chmod +x deploy.sh
./deploy.sh
```

3. 访问控制台：打开 `http://<服务器IP>:3000`。

### `deploy.sh` 运维命令

| 命令 | 说明 |
| --- | --- |
| `./deploy.sh` / `./deploy.sh install` | 安装依赖、校验类型、构建前端并启动/重启生产服务 |
| `./deploy.sh start` | 后台单进程启动生产服务（自动检测端口占用与 `systemd` 冲突，并校验健康端点 PID） |
| `./deploy.sh stop` | 优雅停止服务并自动清理残留的孤儿 Paper Factory 进程（若由 `systemd` 托管且为 root 会同步停止） |
| `./deploy.sh restart` | 清理旧进程后重启服务（`systemd` 托管模式下通过 `systemctl` 重启） |
| `./deploy.sh status` | 查看运行状态（PID / `systemd` / 端口占用）与 `/api/v1/health` 响应 |
| `./deploy.sh logs` | 实时跟踪服务日志（`<STORAGE_ROOT>/.meta/server.log`） |
| `./deploy.sh build` | 仅执行前后端 TypeScript 类型检查与前端生产构建 |
| `./deploy.sh systemd` | 生成 `paperfactory.service`（root 权限执行会自动停止手动实例并注册启用开机自启） |

### `deploy.sh` 找不到 `node` 时（nvm / 非交互 shell）

`nvm` 只在**交互式** shell 的 `.bashrc` 里把自己挂到 `PATH`。`./deploy.sh install`、`systemd`、CI、Ansible 都是非交互 shell，因此 `command -v node` 可能直接失败并报 `未检测到 Node.js`。

`deploy.sh` 的 `resolve_node()` 会依次尝试，并把命中的 `bin` 目录前置到当前进程 `PATH`（生成 `systemd` 单元时也会写入 `Environment=PATH`）：

1. `PAPER_FACTORY_NODE_BIN`（显式指定 `node` 绝对路径，优先级最高）
2. 当前 `PATH`
3. `PAPER_FACTORY_SHELL_INIT`（先 `source` 该文件，例如 `/mnt/1/ganjiadong/.bashrc`，再探测）
4. `nvm`：`NVM_DIR` / `~/.nvm` / `PAPER_FACTORY_NVM_DIR`，会 `source nvm.sh` 后显式 `nvm use --silent default`，仍不成则扫该目录下最大版本
5. 常见安装路径兜底扫描（多个版本取最大）

其中 `PAPER_FACTORY_NODE_BIN`、`PAPER_FACTORY_SHELL_INIT`、`PAPER_FACTORY_NVM_DIR` 都可在 `.env` 里配置，见 `.env.example` 末尾。

```bash
# 例：node 由 nvm 装在 root 家目录下
PAPER_FACTORY_NODE_BIN=/root/.nvm/versions/node/v24.14.1/bin/node ./deploy.sh install
# 例：node 环境写在别处的 .bashrc 里
PAPER_FACTORY_SHELL_INIT=/mnt/1/ganjiadong/.bashrc ./deploy.sh install
```

---

## 手动安装与本地开发

```bash
npm install
cp .env.example .env

# 开发模式（Express + Vite 中间件单端口运行）
npm run dev

# 仅执行前端类型检查
npm run typecheck

# 生产构建与启动
npm run build
npm start
```

---

## 环境变量说明

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `MOBIUS_API_KEY` | 空 | 可选，预置 LLM 端点的初始 API Key（也可随时在「配置中心」UI 中配置与修改） |
| `PAPER_FACTORY_ROOT_DIR` | `./storage` | 统一存储根目录（优先读取；包含 `.meta/`、`share/`、`tasks/`） |
| `PAPER_FACTORY_STORAGE_ROOT` | `./storage` | `PAPER_FACTORY_ROOT_DIR` 的向后兼容别名（`deploy.sh` 也会读取此项，建议与 `PAPER_FACTORY_ROOT_DIR` 保持一致） |
| `PAPER_FACTORY_SHARED_SUBDIR` | `share` | 跨任务共享目录子目录名（挂载为容器 `/share`；若未设置且存在旧版 `shared/` 会自动兼容） |
| `PAPER_FACTORY_TASKS_SUBDIR` | `tasks` | 项目任务工作目录根子目录名（挂载为容器 `/workspace`） |
| `PAPER_FACTORY_DEFAULT_PIDS_LIMIT` | `512` | 容器默认最大进程数限制（范围 `64`–`8192`） |
| `PAPER_FACTORY_DEFAULT_HTTP_PROXY` | 空 | 可选，容器默认 `HTTP_PROXY` |
| `PAPER_FACTORY_DEFAULT_HTTPS_PROXY` | 空 | 可选，容器默认 `HTTPS_PROXY` |
| `PAPER_FACTORY_DEFAULT_ALL_PROXY` | 空 | 可选，容器默认 `ALL_PROXY` |
| `PAPER_FACTORY_DEFAULT_NO_PROXY` | `localhost,127.0.0.1,host.docker.internal` | 可选，容器默认 `NO_PROXY` |
| `GPU_EXTERNAL_BUSY_MIB` | `512` | 宿主机外部进程显存占用达到该阈值（MiB）时，标记对应 GPU 为外部占用 |
| `HTTP_PROXY` / `HTTPS_PROXY` | 空 | 可选，服务端调用 LLM API 时的默认出站代理 |
| `PORT` | `3000` | HTTP API、WebSocket 与 Web 控制台共用端口 |
| `HOST` | `0.0.0.0` | 服务监听网卡地址 |
| `PAPER_FACTORY_DEFAULT_RUNNER` | 空（= `claude_code`） | 覆盖 Runner 的**默认槽位**（`claude_code` / `codex` / `dsh` / `antigravity` / `custom_cli`）；角色/分组显式绑定仍然优先。旧值 `builtin` / `deepseek_harness` 仍可用（自动迁移） |
| `PAPER_FACTORY_TOOLING_DIR` | `<仓库根>/.tooling` | 宿主机统一 CLI 工具链目录（便携版 Node + 默认 `claude` wrapper，可选 `codex` / `dsh`），项目容器启动时只读挂载到 `/opt/pf-tools:ro`；先用 `./scripts/setup-tooling.sh` 准备（默认只装 claude） |
| `PAPER_FACTORY_CLI_REPAIR_RETRIES` | `1` | 外部 CLI 结构化结果的自动纠错次数（`0` = 关闭，上限 `3`）；修复结果必须再过 schema 校验，绝不伪造 |

---

## 常见问题排查

- **端口冲突（`EADDRINUSE: address already in use 0.0.0.0:3000`）**：
  - 执行 `./deploy.sh restart` 清理残留进程并重新启动；
  - 若使用过 `systemd` 托管，请统一使用 `systemctl` 或 `./deploy.sh restart` 管理，避免与手动 `./deploy.sh start` 混用；
  - 若 3000 端口被其他非本项目程序占用，可执行 `ss -ltnp 'sport = :3000'` 排查，或在 `.env` 中修改 `PORT` 后重启。
- **无法访问页面（403 来源 IP 不在访问白名单内）**：
  - 直接编辑 `<ROOT_DIR>/.meta/security.json`，将当前 IP/CIDR 加入 `allowed_cidrs` 或设置 `"enabled": false`，约 1.5 秒内自动热生效，无需重启服务。
- **Docker / GPU 状态显示不可用**：
  - 确认宿主机已启动 Docker Daemon 且运行服务的用户具备访问 `/var/run/docker.sock` 权限；GPU 调度需安装 NVIDIA 驱动及 `nvidia-container-toolkit`。

---

## 目录结构

```text
.
├── deploy.sh                   # 一键部署、进程管理与 systemd 运维脚本
├── README.md                   # 项目说明与部署文档
├── .env.example                # 环境变量配置模板
├── package.json                # 依赖与构建脚本
├── server.ts                   # Express API、WebSocket 日志流与前端 SPA 入口
├── server/
│   ├── db.ts                   # SQLite WAL 持久化层 (node:sqlite)
│   ├── dockerRuntime.ts        # 1:1 项目容器控制、安全基线与 /share、/workspace 挂载
│   ├── fileStore.ts            # 工作区文件检索、补丁与 Git 快照回滚
│   ├── gpuMonitor.ts           # nvidia-smi 与外部显存占用探测
│   ├── llmClient.ts            # OpenAI / Anthropic 兼容调用、代理与连通性测试
│   ├── persistence.ts          # 存储根目录布局与原子 JSON 写入工具
│   ├── pipelineEngine.ts       # 六阶段 26 角色流水线引擎、暂停/重启、多轮对话与 CoE 审计
│   ├── roles.ts                # 26 个子 Agent 角色定义、分组与默认 Prompt
│   ├── security.ts             # 动态热加载 IP 白名单引擎
│   └── store.ts                # 核心业务状态管理（项目/方案/会话/任务/配置中心）
├── frontend/                   # React 18 + TypeScript + Tailwind CSS + xterm.js 前端控制台
│   └── src/
│       ├── api/                # REST API 与类型定义
│       ├── components/         # 通用组件（顶部栏、文件浏览器、终端日志、弹窗等）
│       └── pages/              # 四大核心视图（项目与容器 / 实验工作台 / Agent 流程 / 配置中心）
└── storage/                    # 运行时持久化根目录 (PAPER_FACTORY_ROOT_DIR)
    ├── .meta/                  # paper_factory.db (SQLite WAL)、security.json、server.pid、server.log
    ├── share/                  # 跨任务共享存储 (huggingface/, datasets/, models/) -> 容器 /share
    └── tasks/                  # 项目任务工作区 (<project_id>/...) -> 容器 /workspace
```
