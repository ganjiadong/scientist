/**
 * 宿主机统一 CLI 工具链（Host Tooling）· 状态检查与容器挂载常量
 *
 * 背景：`in_container` 执行不再依赖每个项目容器里预装 Node/npm/CLI。宿主机维护**一份**
 * 工具链（便携版 Node 运行时 + 默认 `claude` wrapper，可选 `codex` / `dsh`），项目 1:1 容器启动时
 * 自动只读挂载到 `/opt/pf-tools:ro`，任意官方 Python / PyTorch / CUDA 镜像即可直接跑所有 CLI。
 *
 * 目录布局（宿主机 `<TOOLING_DIR>` = `PAPER_FACTORY_TOOLING_DIR` 或 `<APP_ROOT>/.tooling`）：
 * ```
 * .tooling/
 *   ├── node/           便携版 Node.js（bin/node、bin/npm）
 *   ├── npm-global/     npm --prefix 安装的 @anthropic-ai/claude-code（可选 @openai/codex）
 *   └── bin/            自包含 wrapper（claude / codex / dsh），优先用 /opt/pf-tools/node/bin/node
 * ```
 *
 * 一键准备：`./scripts/setup-tooling.sh`（默认只装便携版 Node + `claude`；`codex` / `dsh`
 * 按需运行 `./scripts/setup-tooling.sh codex|dsh|all` 增量安装，见 `scripts/setup-tooling.sh`）。
 *
 * 本模块只做**只读**探测（`fs.existsSync`），不下载、不写文件 —— 写操作全在 shell 脚本里。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 宿主机工具链根目录的环境变量（容器内会被改写成 `/opt/pf-tools`） */
export const TOOLING_DIR_ENV = 'PAPER_FACTORY_TOOLING_DIR'
/** 应用根目录覆盖（缺省按本文件位置推导；测试里可注入） */
export const APP_ROOT_ENV = 'PAPER_FACTORY_APP_ROOT'

/** 容器内的固定挂载点（与 `scripts/setup-tooling.sh` 的 wrapper 约定一致） */
export const CONTAINER_TOOLING_MOUNT = '/opt/pf-tools'
/** 容器内的 wrapper 目录（`claude` / `codex` / `dsh`） */
export const CONTAINER_TOOLING_BIN = '/opt/pf-tools/bin'
/** 容器内的便携版 Node 运行时（wrapper 里显式使用，绕开镜像自带 node） */
export const CONTAINER_TOOLING_NODE_BIN = '/opt/pf-tools/node/bin'

/** 容器 PATH 末尾追加的条目（**追加**而非覆盖，保留镜像自带 conda / venv 的优先级） */
export const CONTAINER_TOOLING_PATH_ENTRIES = [
  CONTAINER_TOOLING_BIN,
  CONTAINER_TOOLING_NODE_BIN,
] as const
export const CONTAINER_TOOLING_PATH_APPEND = CONTAINER_TOOLING_PATH_ENTRIES.join(':')

/** 由本模块托管的全部 CLI wrapper（默认只装 claude，codex / dsh 可选；仍全部探测） */
export const MANAGED_TOOLING_BINARIES = ['claude', 'codex', 'dsh'] as const
export type ManagedToolingBinary = (typeof MANAGED_TOOLING_BINARIES)[number]

/** 默认引擎所需的最小工具集（便携版 Node + claude 就绪即 `ready`） */
export const REQUIRED_TOOLING_BINARIES = ['claude'] as const

/** 前端 / 日志里统一展示的一键准备命令 */
export const SETUP_TOOLING_COMMAND = './scripts/setup-tooling.sh'

/** 工具链子目录（相对 `<TOOLING_DIR>`） */
export const TOOLING_BIN_SUBDIR = 'bin'
export const TOOLING_NODE_SUBDIR = 'node'
export const TOOLING_NPM_PREFIX_SUBDIR = 'npm-global'

/** 应用根目录（仓库根）：`PAPER_FACTORY_APP_ROOT` 优先，否则按模块位置推导 */
export function appRootDir(env: Record<string, string | undefined> = process.env): string {
  const raw = String(env[APP_ROOT_ENV] ?? '').trim()
  if (raw) return path.resolve(raw)
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
}

/** 缺省工具链目录：`<APP_ROOT>/.tooling` */
export function defaultToolingDir(env: Record<string, string | undefined> = process.env): string {
  return path.join(appRootDir(env), '.tooling')
}

/**
 * 解析宿主机工具链根目录：
 * 1. `PAPER_FACTORY_TOOLING_DIR`（绝对路径原样用；相对路径按应用根目录解析）；
 * 2. 缺省 `<APP_ROOT>/.tooling`。
 */
export function resolveHostToolingDir(env: Record<string, string | undefined> = process.env): string {
  const raw = String(env[TOOLING_DIR_ENV] ?? '').trim()
  if (!raw) return defaultToolingDir(env)
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(appRootDir(env), raw)
}

export interface ToolingBinaryStatus {
  /** 二进制名（`claude` / `codex` / `dsh`） */
  name: ManagedToolingBinary
  /** 宿主机绝对路径；不存在为 `null` */
  path: string | null
  available: boolean
  /** 是否为默认必需项（`claude`）；`false` = 可选工具，缺失不影响 `ready` */
  required: boolean
}

export interface HostToolingStatus {
  /** 宿主机工具链根目录 */
  tooling_dir: string
  /** 宿主机 wrapper 目录（`<tooling_dir>/bin`） */
  bin_dir: string
  /** 宿主机便携版 Node 运行时目录（`<tooling_dir>/node/bin`） */
  node_bin_dir: string
  /** `<tooling_dir>/bin` 是否存在（存在 = 就会被挂载进容器） */
  mounted: boolean
  /** 便携版 Node 运行时是否就绪（`<tooling_dir>/node/bin/node`） */
  node_available: boolean
  binaries: ToolingBinaryStatus[]
  /** 缺失的全部受管二进制名（`mounted` 为空时 = 全部缺失；含可选项） */
  missing: ManagedToolingBinary[]
  /** 必需项（`claude` + 便携版 Node）全部就绪 = ready；`codex` / `dsh` 缺失不影响 */
  ready: boolean
  /** 容器内固定挂载点（文档 / 前端展示用） */
  container_mount: string
  container_bin: string
  /** 一键准备命令 */
  setup_command: string
  /** 面向用户的一行诊断（**不含密钥**） */
  message: string
}

function isFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile()
  } catch {
    return false
  }
}

function isDir(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isDirectory()
  } catch {
    return false
  }
}

/**
 * 检查宿主机工具链状态（**只读**，永不抛）。
 *
 * 语义：
 * - `mounted: false` → `<tooling_dir>/bin` 不存在，容器里不会有 `/opt/pf-tools`，
 *   需要先跑 `./scripts/setup-tooling.sh`；
 * - `mounted: true` 但必需项（`claude` / 便携版 Node）缺失 → `ready: false` 并提示重跑脚本；
 * - `codex` / `dsh` 属可选工具：缺失只出现在 `missing` / `binaries[].available` 中，
 *   **不会**让 `ready` 变 false。
 */
export function inspectHostTooling(
  env: Record<string, string | undefined> = process.env,
): HostToolingStatus {
  const toolingDir = resolveHostToolingDir(env)
  const binDir = path.join(toolingDir, TOOLING_BIN_SUBDIR)
  const nodeBinDir = path.join(toolingDir, TOOLING_NODE_SUBDIR, 'bin')
  const mounted = isDir(binDir)
  const nodeAvailable = isFile(path.join(nodeBinDir, 'node'))

  const binaries: ToolingBinaryStatus[] = MANAGED_TOOLING_BINARIES.map((name) => {
    const abs = path.join(binDir, name)
    const available = mounted && isFile(abs)
    return {
      name,
      path: available ? abs : null,
      available,
      required: (REQUIRED_TOOLING_BINARIES as readonly string[]).includes(name),
    }
  })
  const missing = binaries.filter((item) => !item.available).map((item) => item.name)
  const requiredMissing = REQUIRED_TOOLING_BINARIES.filter((name) => !binaries.find((item) => item.name === name)?.available)
  const optionalMissing = missing.filter(
    (name) => !(REQUIRED_TOOLING_BINARIES as readonly string[]).includes(name),
  )
  const ready = mounted && nodeAvailable && requiredMissing.length === 0

  const message = ready
    ? optionalMissing.length > 0
      ? `宿主机工具链就绪：${binDir}（容器内挂载 ${CONTAINER_TOOLING_MOUNT}:ro，默认引擎 claude 可用；可选工具 ${optionalMissing.join(' / ')} 按需运行 ${SETUP_TOOLING_COMMAND} all 安装）`
      : `宿主机工具链就绪：${binDir}（容器内挂载 ${CONTAINER_TOOLING_MOUNT}:ro，claude / codex / dsh 可直接在任意镜像里运行）`
    : !mounted
      ? `宿主机还没有工具链：${binDir} 不存在。请先运行 ${SETUP_TOOLING_COMMAND}，再重建/重启项目容器（容器会自动只读挂载到 ${CONTAINER_TOOLING_MOUNT}）`
      : `宿主机工具链缺少必需项 ${[...requiredMissing, ...(nodeAvailable ? [] : ['便携版 Node 运行时'])].join(' / ')}：请运行 ${SETUP_TOOLING_COMMAND}（默认安装便携版 Node + claude）`

  return {
    tooling_dir: toolingDir,
    bin_dir: binDir,
    node_bin_dir: nodeBinDir,
    mounted,
    node_available: nodeAvailable,
    binaries,
    missing,
    ready,
    container_mount: CONTAINER_TOOLING_MOUNT,
    container_bin: CONTAINER_TOOLING_BIN,
    setup_command: SETUP_TOOLING_COMMAND,
    message,
  }
}

/** `docker run -v <tooling_dir>:/opt/pf-tools:ro` 的第二个参数（保持与 `/share` 同样的拼法） */
export function buildToolingMountArg(toolingDir: string): string {
  return `${toolingDir}:${CONTAINER_TOOLING_MOUNT}:ro`
}

/** 容器默认环境变量里的工具链指向（`PAPER_FACTORY_TOOLING_DIR=/opt/pf-tools`） */
export function containerToolingEnv(): Record<string, string> {
  return { [TOOLING_DIR_ENV]: CONTAINER_TOOLING_MOUNT }
}

/**
 * 容器内 PATH 的安全拼接：把工具链追加到**末尾**，镜像自带的 conda / venv 仍优先。
 * （shell 侧用 `export PATH="$PATH:<append>"` 调用，见 `containerExec.ts`。）
 */
export function buildContainerPathAppend(basePath?: string | null): string {
  const base = String(basePath ?? '').trim()
  if (!base) return CONTAINER_TOOLING_PATH_APPEND
  const trimmed = base.replace(/:+$/, '')
  if (trimmed.includes(CONTAINER_TOOLING_BIN)) return trimmed
  return `${trimmed}:${CONTAINER_TOOLING_PATH_APPEND}`
}
