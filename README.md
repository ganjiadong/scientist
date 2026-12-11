# Paper Factory · 自动化科研实验工厂

基于六阶段 26 子 Agent 架构构建的 B/S 科研自动化实验平台。面向本地及实验室 GPU 服务器部署，采用深色科研 IDE 视觉风格，支持项目/方案/流水线完整 CRUD、任务暂停与破坏性重启（清空会话与任务目录）、`.env` 统一存储根目录（跨任务共享 HuggingFace 缓存 + 任务内共享工作目录）、LLM 端点启停/复制与自动回退、动态热生效 IP 白名单。

---

## 核心功能

- **六阶段 26 子 Agent 流水线**：完整覆盖文献局限挖掘与校验、种子想法生成与新颖性检测、基线/子集/全量实验编码与精修、想法进化选择、对照消融与严格对比、论文初稿/Peer Review/Rebuttal、以及 Meta-Review 与 CoE 终审。
- **完整 CRUD 与任务暂停/重启**：
  - 项目、研究方案、流水线任务全面支持创建、查看、编辑与级联删除。
  - 每个流水线任务支持 **暂停**（运行中或等待人工审阅时可暂停）与 **重启**（清空历史步骤产出、多轮对话、实时日志、关联容器会话，并彻底清空重建任务目录文件）。
- **统一 `.env` 存储架构（移除宿主机挂载白名单）**：
  - 整个工程数据统一挂载于 `.env` 中的 `PAPER_FACTORY_STORAGE_ROOT`（默认 `./storage`）。
  - **跨任务共享存储**（`<root>/shared` → 容器内自动挂载 `/shared`）：自动注入 `HF_HOME`、`HF_DATASETS_CACHE`、`TRANSFORMERS_CACHE`、`HUGGINGFACE_HUB_CACHE`、`TORCH_HOME`，跨任务持久化保存 HuggingFace 缓存模型与数据集。
  - **任务内共享存储**（`<root>/tasks/<run_id>` → `workspace/` 自动挂载为容器 `/workspace`）：包含 `stages/`、`artifacts/`、`workspace/`、`logs/`，任务内全部 26 个 Agent 共享并可直接读写该目录下所有文件。
- **LLM 端点启用/停用、复制与自动回退**：
  - 支持一键启用/停用 LLM 端点与完整克隆复制（保留密钥并在服务端生成新标识端点）。
  - 某个端点被停用后，已绑定该端点的 Agent 在运行时自动回退至默认/首个启用端点，并在绑定列表清晰提示原端点已停用。
- **动态热生效 IP 访问白名单**：默认关闭，增删 CIDR 实时写入 `.meta/security.json` 秒级生效，无需重启服务。

---

## 运行环境要求

- **操作系统**：Linux（推荐 Ubuntu 20.04 / 22.04+，需真实调度容器与 GPU 时建议 Linux + NVIDIA Driver + NVIDIA Container Toolkit）
- **容器与 GPU 运行时**：Docker Engine（用户需具备访问 `/var/run/docker.sock` 权限）与 `nvidia-smi`
- **Node.js**：`>= 18.0.0`（推荐 `v20 LTS` 或 `v22 LTS`）
- **包管理器**：`npm`（随 Node.js 自带）

---

## 快速开始：一键部署

```bash
cp .env.example .env
```

编辑 `.env`：

```ini
MOBIUS_API_KEY=sk-your-token-here
PAPER_FACTORY_STORAGE_ROOT=./storage
PAPER_FACTORY_SHARED_SUBDIR=shared
PAPER_FACTORY_TASKS_SUBDIR=tasks
GPU_EXTERNAL_BUSY_MIB=512
PORT=3000
HOST=0.0.0.0
```

执行部署脚本：

```bash
chmod +x deploy.sh
./deploy.sh
```

### `deploy.sh` 运维命令

| 命令 | 说明 |
| --- | --- |
| `./deploy.sh` / `./deploy.sh install` | 安装依赖、构建前端并后台启动服务 |
| `./deploy.sh start` | 后台启动生产服务 |
| `./deploy.sh stop` | 停止后台服务 |
| `./deploy.sh restart` | 重启后台服务 |
| `./deploy.sh status` | 查看进程存活状态与 `/api/v1/health` 响应 |
| `./deploy.sh logs` | 实时跟踪服务日志 (`./storage/.meta/server.log`) |
| `./deploy.sh build` | 仅重新检查类型并构建前端静态资源 |
| `./deploy.sh systemd` | 生成 `paperfactory.service`（`sudo` 执行可自动注册启用） |

---

## 手动安装与开发模式

```bash
npm install
cp .env.example .env

# 开发模式（Express + Vite 单端口热开发）
npm run dev

# 生产模式
npm run build
npm start
```

---

## 环境变量说明

| 变量名 | 是否必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `MOBIUS_API_KEY` | 推荐填写 | 空 | 预置 `qwen4-35b-a3b` 与 `qwen3.8-27b` 端点的访问密钥，也可直接在配置中心 UI 维护 |
| `PAPER_FACTORY_STORAGE_ROOT` | 可选 | `./storage` | 统一工程存储根目录（内含 `.meta/`、`projects/`、`shared/`、`tasks/`） |
| `PAPER_FACTORY_SHARED_SUBDIR` | 可选 | `shared` | 跨任务共享存储子目录名（自动挂载容器 `/shared`） |
| `PAPER_FACTORY_TASKS_SUBDIR` | 可选 | `tasks` | 任务独立工作目录根子目录名（`<run_id>/workspace` 自动挂载容器 `/workspace`） |
| `GPU_EXTERNAL_BUSY_MIB` | 可选 | `512` | 外部宿主机进程显存占用达到该阈值（MiB）时标记对应 GPU 为外部占用 |
| `PORT` | 可选 | `3000` | HTTP 与 WebSocket 共用监听端口 |
| `HOST` | 可选 | `0.0.0.0` | 监听网卡地址 |

---

## 目录结构

```text
.
├── deploy.sh                 # 一键部署与生命周期管理脚本
├── README.md                 # 安装与配置文档
├── .env.example              # 环境变量模板
├── server.ts                 # Express + WebSocket + SPA 服务入口
├── server/
│   ├── dockerRuntime.ts      # Docker 容器控制与自动 /shared、/workspace 挂载
│   ├── gpuMonitor.ts         # nvidia-smi GPU 与外部进程显存探测
│   ├── fileStore.ts          # 宿主机工作区文件工具与 Git 快照
│   ├── llmClient.ts          # OpenAI / Anthropic 流式调用、代理与连通性检测
│   ├── pipelineEngine.ts     # Paper Factory 六阶段引擎、暂停/重启与 CoE 报告
│   ├── roles.ts              # 26 个子 Agent 定义与默认 System Prompt
│   ├── security.ts           # 动态热加载 IP 白名单引擎
│   ├── persistence.ts        # 存储根目录规划与原子文件落盘工具
│   └── store.ts              # 项目/方案/任务 CRUD、GPU 租约与配置中心存储
├── frontend/                 # React + Tailwind + xterm.js 前端控制台
└── storage/                  # 统一持久化根目录 (PAPER_FACTORY_STORAGE_ROOT)
    ├── .meta/                # state.json、security.json、server.pid、server.log
    ├── projects/             # 项目工作区 (research/ & experiments/)
    ├── shared/               # 跨任务共享存储 (hf_cache/, datasets/, models/)
    └── tasks/                # 任务独立目录 (<run_id>/stages|artifacts|workspace|logs)
```
