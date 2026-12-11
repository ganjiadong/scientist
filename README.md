# ScientistTwo · 自动化科研实验控制台

基于 **ScientistTwo**（[arXiv:2609.19644v1 §3](https://arxiv.org/html/2609.19644v1#S3)）六阶段 26 子 Agent 架构构建的 B/S 科研自动化控制台。面向本地及实验室 GPU 服务器部署，采用深色科研 IDE 视觉风格，支持独立任务容器化管理、全自动/手动审阅双模式、多轮 Agent 成果追问与修订、实时流式日志及动态热生效 IP 白名单。

---

## 核心功能

- **六阶段 26 子 Agent 流水线**：完整覆盖文献局限挖掘与校验、种子想法生成与新颖性检测、基线/子集/全量实验编码与精修、想法进化选择、对照消融与严格对比、论文初稿/Peer Review/Rebuttal、以及 Meta-Review 与 CoE 终审。
- **全自动 / 手动审阅双模式**：
  - **全自动（Auto）**：Agent 内部与 Agent 之间全部自动推进。
  - **手动审阅（Manual）**：每个 Agent 内部流程全自动完成；产出完成后自动停靠在等待审阅状态，支持研究者与当前 Agent **多轮对话追问、同步修订本步产出**，确认无误后再手动放行下一 Agent。
- **任务专属容器与 GPU 占卡调度**：支持创建流水线时自动分配空闲 GPU 与专属容器（或绑定已有容器），Stage 2/4 编程 Agent 的补丁写入与命令执行直接联动容器工作区与 `xterm.js` 实时终端。
- **实时流式日志与 CoE 审计报告**：通过 WebSocket 实时推送每个 Agent 的状态变化、Token 输出、工具执行与判决记录；Stage 6 完成后生成结构化的 Chain-of-Evidence（CoE）手稿章节、消融矩阵、文献核验与方法-代码对齐表。
- **多端点配置与逐角色调优**：预置 `https://mobius.sea-group.org/v1`（`Qwen4-35B-A3B`、`Qwen3.8-27B`），支持任意 OpenAI 兼容或 Anthropic 端点，提供一键连通性测试与逐角色 System Prompt / Temperature / Max Tokens 实时调参（支持全局级与会话级热切换）。
- **本地持久化与动态 IP 白名单**：
  - 所有项目、容器会话、流水线记录与模型配置原子化落盘至 `./data/state.json`，服务重启不丢失。
  - IP 访问白名单默认关闭，开启/增删 CIDR 实时写入 `./data/security.json` 并通过文件监听秒级热生效，无需重启服务。

---

## 运行环境要求

- **操作系统**：Linux（推荐 Ubuntu 20.04 / 22.04+，需真实调度容器与 GPU 时建议 Linux + NVIDIA Driver + NVIDIA Container Toolkit）
- **容器与 GPU 运行时**：Docker Engine（用户需具备访问 `/var/run/docker.sock` 权限）与 `nvidia-smi`
- **Node.js**：`>= 18.0.0`（推荐 `v20 LTS` 或 `v22 LTS`）
- **包管理器**：`npm`（随 Node.js 自带）

检查版本：

```bash
node -v
npm -v
```

---

## 快速开始：一键部署（推荐）

仓库根目录提供了完整的一键部署与运维脚本 `deploy.sh`。

### 1. 配置环境变量（可选但推荐）

```bash
cp .env.example .env
```

编辑 `.env`，填入你的 Mobius API Token（若跳过，也可在启动后前往界面右上角 **「配置中心」** 填写）：

```ini
MOBIUS_API_KEY=sk-your-token-here
SCIENTIST_DATA_DIR=./data
ALLOWED_MOUNT_ROOTS=/data,./data/projects,/workspace
GPU_EXTERNAL_BUSY_MIB=512
PORT=3000
HOST=0.0.0.0
```

### 2. 执行一键部署

```bash
chmod +x deploy.sh
./deploy.sh
```

脚本将自动完成以下操作：
1. 校验 Node.js 与 npm 版本；
2. 检查/生成 `.env`（交互式终端下若未设置 `MOBIUS_API_KEY` 会提示输入，可直接回车跳过）；
3. 安装前后端依赖（`npm ci` / `npm install`）；
4. 执行服务端与前端 TypeScript 类型检查并构建生产包（`frontend/dist`）；
5. 以后台守护进程方式启动生产服务并自动检查 `http://127.0.0.1:3000/api/v1/health`。

### 3. `deploy.sh` 日常运维命令

| 命令 | 说明 |
| --- | --- |
| `./deploy.sh` / `./deploy.sh install` | 安装依赖、构建前端并后台启动服务 |
| `./deploy.sh start` | 后台启动生产服务 |
| `./deploy.sh stop` | 停止后台服务 |
| `./deploy.sh restart` | 重启后台服务 |
| `./deploy.sh status` | 查看进程存活状态与 `/api/v1/health` 响应 |
| `./deploy.sh logs` | 实时跟踪服务日志 (`./data/server.log`) |
| `./deploy.sh build` | 仅重新检查类型并构建前端静态资源 |
| `./deploy.sh systemd` | 生成 `scientisttwo.service`（若以 `sudo` 执行将自动注册并启用开机自启） |

### 4. 配置为 systemd 系统服务（生产推荐）

```bash
sudo ./deploy.sh systemd
```

随后可通过标准系统命令管理：

```bash
sudo systemctl status scientisttwo
sudo systemctl restart scientisttwo
```

---

## 手动安装与开发模式

如果希望自行管理进程或进行二次开发调试：

```bash
# 1. 安装依赖
npm install

# 2. 配置环境变量
cp .env.example .env

# 3A. 开发模式（Express + Vite 中间件单端口热开发）
npm run dev

# 3B. 生产模式（先构建前端，再启动生产服务）
npm run build
npm start
```

---

## 环境变量说明

服务端启动时会自动加载根目录 `.env` 文件（若已通过系统环境或容器参数传入，则优先使用外部环境值）：

| 变量名 | 是否必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `MOBIUS_API_KEY` | 推荐填写 | 空 | 预置 `https://mobius.sea-group.org/v1` 下 `qwen4-35b-a3b` 与 `qwen3.8-27b` 端点的访问密钥。可在配置中心 UI 填写或切换为本地 Ollama/vLLM 端点；云端端点未配置有效密钥或调用失败时将严格暂停并展示报错 |
| `SCIENTIST_DATA_DIR` | 可选 | `./data` | 持久化根目录，存放 `state.json`、`security.json`、`mount-policy.json`、`projects/` 与日志 |
| `ALLOWED_MOUNT_ROOTS` | 可选 | `/data,./data/projects,/workspace` | 宿主机挂载目录白名单种子配置（逗号分隔），可在 **配置中心 -> 容器模板与 GPU** 中实时增删 |
| `GPU_EXTERNAL_BUSY_MIB` | 可选 | `512` | 外部宿主机进程显存占用达到该阈值（MiB）时，实时标记对应 GPU 为外部占用并禁止冲突调度 |
| `PORT` | 可选 | `3000` | HTTP 与 WebSocket 共用监听端口 |
| `HOST` | 可选 | `0.0.0.0` | 监听网卡地址（设为 `0.0.0.0` 允许局域网/远端访问） |

---

## 配置与使用说明

### 1. 配置 LLM 模型端点与角色提示词

1. 打开 Web 控制台，进入顶部 **「配置中心」** -> **「LLM 端点配置」**。
2. 系统已预置两个 Mobius 端点（`qwen4-35b-a3b` 与 `qwen3.8-27b`）：
   - 若 `.env` 中未填 `MOBIUS_API_KEY`，直接在此填入 Key 并保存；
   - 点击 **「测试端点连通性」** 可实时验证 HTTP 状态码、延迟与返回模型名；
   - 如需新增其他模型，填写 `provider`（`openai` / `anthropic`）、`base_url`、`model` 与 `api_key` 保存即可。
3. 切换至 **「Agent 模型与 Prompt」** 页签，可按四大能力分组（调研与构思 / 编程与实验 / 评审 / 写作与终审）一键绑定默认模型，或展开单个子 Agent 微调 `system_prompt`、`temperature`、`max_tokens`。

### 2. 配置动态 IP 访问白名单

白名单策略保存在 `${SCIENTIST_DATA_DIR}/security.json` 中，**默认关闭**（`"enabled": false`），支持在不重启服务的前提下动态热生效。

- **通过 Web 界面配置（推荐）**：
  1. 进入 **「配置中心」** -> **「访问控制（IP 白名单）」**；
  2. 点击 **「一键加入当前 IP」**，将你的办公机/管理终端 IP 加入白名单；
  3. 再切换启用开关即可生效。界面同时支持查看近期被拦截的来源 IP 与路径记录。
- **防误锁与应急解锁**：
  若在部署机上误封了自己的来源 IP，无需重启服务，直接在服务器编辑 `${SCIENTIST_DATA_DIR}/security.json`：
  ```json
  {
    "enabled": false,
    "allowed_cidrs": ["127.0.0.1/32", "::1/128", "你的IP/32"],
    "trust_proxy_headers": false,
    "trusted_proxies": ["127.0.0.1/32", "::1/128"]
  }
  ```
  保存文件后约 0.5 秒内自动热生效。

### 3. 通过 Nginx 反向代理暴露 HTTPS（可选）

如果在公网或校内网关后通过 Nginx 转发本服务，需启用 WebSocket Upgrade 转发，并在访问控制中开启 `trust_proxy_headers`（将 Nginx 所在网关 IP 加入 `trusted_proxies`）：

```nginx
server {
    listen 443 ssl;
    server_name scientist.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # WebSocket 支持（实时终端与 Agent 日志流）
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}
```

---

## 数据持久化与目录结构

```text
.
├── deploy.sh                 # 一键部署与生命周期管理脚本
├── README.md                 # 安装与配置文档
├── .env.example              # 环境变量模板
├── server.ts                 # Express + WebSocket + SPA 服务入口
├── server/
│   ├── dockerRuntime.ts      # 真实 Docker 容器与 setsid 进程组控制封装
│   ├── gpuMonitor.ts         # nvidia-smi 真实 GPU 与外部进程显存探测
│   ├── mountPolicy.ts        # 动态宿主机挂载目录白名单校验与持久化
│   ├── fileStore.ts          # 宿主机项目工作区文件树与真实 Git 快照
│   ├── llmClient.ts          # OpenAI / Anthropic 流式调用、代理与连通性检测
│   ├── pipelineEngine.ts     # ScientistTwo 六阶段引擎、重试恢复与 CoE 报告
│   ├── roles.ts              # 26 个子 Agent 定义与默认 System Prompt
│   ├── security.ts           # 动态热加载 IP 白名单引擎
│   ├── persistence.ts        # 原子文件落盘工具
│   └── store.ts              # 项目/容器/GPU 租约/配置中心存储
├── frontend/                 # React + Tailwind + xterm.js 前端控制台
└── data/                     # 运行时持久化目录 (SCIENTIST_DATA_DIR)
    ├── state.json            # 项目、任务、会话与配置快照
    ├── security.json         # 动态 IP 白名单策略
    ├── mount-policy.json     # 动态宿主机挂载目录白名单
    ├── projects/             # 真实宿主机工作区与 Git 仓库
    ├── server.pid            # 后台进程 PID (由 deploy.sh 管理)
    └── server.log            # 服务运行日志
```

**数据备份**：定时备份 `${SCIENTIST_DATA_DIR}/state.json` 与 `security.json` 即可保留完整历史项目与配置；如需完全重置，停止服务后删除 `data/state.json` 重启即可。
