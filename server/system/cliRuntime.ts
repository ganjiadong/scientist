/**
 * Phase 7–8 · CLI 运行时只读可观测性（`/api/v1/system/cli-runtime` 与 `/cli-diagnostics` 的同源组装）
 *
 * 为什么单独成模块（而不是写在 `server.ts` 里）：
 * 1. `server.ts` 是进程入口（import 即 listen），端点逻辑放进去就没法单测；
 * 2. `cli-runtime` 与 `cli-diagnostics` 必须**同源**——诊断快照里内嵌的运行时视图
 *    和前端卡片看到的必须是同一份组装逻辑，否则排障时会「两边对不上」。
 *
 * 安全边界（两条硬约束）：
 * - 只回**数量 / 名称 / 状态**，绝不回 `pf_gw_*` 令牌原文、上游 `api_key`、会话消息正文；
 * - 宿主机绝对路径只出现在 `.tooling.root_dir` / `binaries[].path`（这是用户自己机器上的
 *   工具链位置，本来就是给人看的排障信息），其余一律不回。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_AGENT_RUNNER_CONFIG } from '../agent/runners/types'
import { inspectHostTooling } from '../agent/runners/tooling'
import { RUNTIME_PROFILE_ENV, RUNTIME_PROFILE_PRESETS } from '../agent/runtime/policy'
import { getActiveGateway, type LlmGatewayStats } from '../llm/gateway'
import { MCP_APPROVAL_TIMEOUT_MS } from '../mcp/hostHooks'
import { requiresHumanApproval } from '../policy/approvals'

// ---------------------------------------------------------------------------
// 依赖（窄接口：便于单测直接给假 store，不依赖整个 ScientistStore）
// ---------------------------------------------------------------------------

export interface CliRuntimeRunnerConfigView {
  kind?: string | null
  execution_target?: string | null
  sandbox?: string | null
}

export interface CliRuntimeRunnerView {
  default?: CliRuntimeRunnerConfigView | null
  env_default?: string | null
}

export interface CliRuntimeSessionRow {
  session_id?: string | null
  id?: string | null
  mode?: string | null
  runner_kind?: string | null
  status?: string | null
  usage?: { input_tokens?: number | null; output_tokens?: number | null } | null
}

export interface CliRuntimeDataSource {
  getRunnerConfigView(): CliRuntimeRunnerView
  agentSessions?: {
    listSessions(filter?: { limit?: number }): CliRuntimeSessionRow[]
  } | null
}

// ---------------------------------------------------------------------------
// 宿主机 `.tooling`（3s 状态缓存 + 60s 版本缓存，避免前端轮询把 fs / 进程打爆）
// ---------------------------------------------------------------------------

let hostToolingCache: { at: number; value: ReturnType<typeof inspectHostTooling> } | null = null

export function cachedHostTooling(): ReturnType<typeof inspectHostTooling> {
  const now = Date.now()
  if (hostToolingCache && now - hostToolingCache.at < 3_000) return hostToolingCache.value
  const value = inspectHostTooling()
  hostToolingCache = { at: now, value }
  return value
}

/** 二进制版本摘要缓存（60s / 每个路径只探一次；`--version` 上限 2s，失败就 null） */
const toolingVersionCache = new Map<string, { at: number; version: string | null }>()

export function toolingVersionOf(binPath: string | null | undefined): string | null {
  const target = String(binPath ?? '').trim()
  if (!target) return null
  const hit = toolingVersionCache.get(target)
  if (hit && Date.now() - hit.at < 60_000) return hit.version
  let version: string | null = null
  try {
    const result = spawnSync(target, ['--version'], { timeout: 2_000, encoding: 'utf8', windowsHide: true })
    const line = String(result.stdout ?? result.stderr ?? '')
      .trim()
      .split(/\r?\n/)[0]
    version = (line ?? '').trim().slice(0, 80) || null
  } catch {
    version = null
  }
  toolingVersionCache.set(target, { at: Date.now(), version })
  return version
}

/** 清缓存（测试 / 手动刷新用） */
export function resetCliRuntimeCaches(): void {
  hostToolingCache = null
  toolingVersionCache.clear()
}

// ---------------------------------------------------------------------------
// 应用版本（诊断快照用；读一次 package.json 就缓存）
// ---------------------------------------------------------------------------

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
let appVersionCache: string | null = null

export function appVersion(): string {
  if (appVersionCache) return appVersionCache
  try {
    const raw = fs.readFileSync(path.resolve(MODULE_DIR, '..', '..', 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as { version?: unknown }
    appVersionCache = String(parsed.version ?? '0.0.0')
  } catch {
    appVersionCache = '0.0.0'
  }
  return appVersionCache
}

// ---------------------------------------------------------------------------
// `GET /api/v1/system/cli-runtime`
// ---------------------------------------------------------------------------

export interface CliRuntimeToolingView {
  root_dir: string
  exists: boolean
  bin_dir: string
  container_mount_path: string
  ready: boolean
  node_available: boolean
  setup_command: string
  message: string
  binaries: Array<{
    name: string
    available: boolean
    path: string | null
    version: string | null
    /** 默认必需项（claude / node）；可选项缺失不影响 ready */
    required: boolean
  }>
}

export interface CliRuntimePolicyView {
  profile_env: string
  approval_policy: string
  sandbox_mode: string
  mcp_approval_suspends: boolean
  mcp_approval_timeout_ms: number
}

export interface CliRuntimeView {
  gateway: LlmGatewayStats | { running: false }
  tooling: CliRuntimeToolingView
  runtime_policy: CliRuntimePolicyView
  default_runner: {
    kind: string
    execution_target: string | null
    sandbox: string | null
    env_default: string | null
  }
  generated_at: string
}

export function buildCliRuntimeView(store: CliRuntimeDataSource): CliRuntimeView {
  const gateway = getActiveGateway()
  const tooling = cachedHostTooling()
  const profileName = String(process.env[RUNTIME_PROFILE_ENV] ?? 'yolo')
    .trim()
    .toLowerCase()
  const preset = RUNTIME_PROFILE_PRESETS[profileName] ?? RUNTIME_PROFILE_PRESETS['yolo']
  const approvalPolicy = preset?.approval_policy ?? 'never'
  const envTimeoutMs = Number(process.env.PAPER_FACTORY_MCP_APPROVAL_TIMEOUT_MS ?? '')
  const runnerView = store.getRunnerConfigView()
  const defaultRunner = runnerView.default ?? null
  const nodeBinary = tooling.node_available ? path.join(tooling.node_bin_dir, 'node') : null

  return {
    gateway: gateway?.getStats() ?? { running: false },
    tooling: {
      root_dir: tooling.tooling_dir,
      exists: tooling.mounted,
      bin_dir: tooling.bin_dir,
      container_mount_path: tooling.container_mount,
      ready: tooling.ready,
      node_available: tooling.node_available,
      setup_command: tooling.setup_command,
      message: tooling.message,
      binaries: [
        ...tooling.binaries.map((item) => ({
          name: item.name,
          available: item.available,
          path: item.path,
          version: toolingVersionOf(item.path),
          required: item.required,
        })),
        {
          name: 'node',
          available: tooling.node_available,
          path: nodeBinary,
          version: toolingVersionOf(nodeBinary),
          required: true,
        },
      ],
    },
    runtime_policy: {
      profile_env: profileName,
      approval_policy: approvalPolicy,
      sandbox_mode: preset?.sandbox_mode ?? 'danger_full_access',
      // 只有 untrusted / on_request 才会真的挂起（strict = granular 不挂起）
      mcp_approval_suspends: requiresHumanApproval(approvalPolicy),
      mcp_approval_timeout_ms:
        Number.isFinite(envTimeoutMs) && envTimeoutMs > 0 ? envTimeoutMs : MCP_APPROVAL_TIMEOUT_MS,
    },
    default_runner: {
      kind: defaultRunner?.kind ?? DEFAULT_AGENT_RUNNER_CONFIG.kind,
      execution_target: defaultRunner?.execution_target ?? null,
      sandbox: defaultRunner?.sandbox ?? null,
      env_default: runnerView.env_default ?? null,
    },
    generated_at: new Date().toISOString(),
  }
}

// ---------------------------------------------------------------------------
// `GET /api/v1/system/cli-diagnostics`
// ---------------------------------------------------------------------------

/** 单个会话摘要：**只有**这几个字段（绝不带消息正文 / 环境变量 / 令牌） */
export interface CliDiagnosticsSessionRow {
  session_id: string
  mode: string
  runner_kind: string
  status: string
  input_tokens: number
  output_tokens: number
}

export interface CliDiagnosticsView {
  version: string
  node_version: string
  platform: string
  generated_at: string
  cli_runtime: CliRuntimeView
  active_sessions_summary: {
    total: number
    by_status: Record<string, number>
    by_runner: Record<string, number>
    sessions: CliDiagnosticsSessionRow[]
  }
}

/** 诊断快照里最多列出多少个会话（再多就看不出重点了） */
export const CLI_DIAGNOSTICS_MAX_SESSIONS = 20

function countBy(rows: CliDiagnosticsSessionRow[], pick: (row: CliDiagnosticsSessionRow) => string): Record<string, number> {
  const counter: Record<string, number> = {}
  for (const row of rows) {
    const key = pick(row) || 'unknown'
    counter[key] = (counter[key] ?? 0) + 1
  }
  return counter
}

export function buildCliDiagnostics(store: CliRuntimeDataSource): CliDiagnosticsView {
  let rows: CliDiagnosticsSessionRow[] = []
  try {
    const sessions = store.agentSessions?.listSessions?.({ limit: CLI_DIAGNOSTICS_MAX_SESSIONS }) ?? []
    rows = sessions.map((session) => ({
      session_id: String(session.session_id ?? session.id ?? ''),
      mode: String(session.mode ?? 'unknown'),
      runner_kind: String(session.runner_kind ?? 'unknown'),
      status: String(session.status ?? 'unknown'),
      input_tokens: Math.max(0, Math.round(Number(session.usage?.input_tokens ?? 0))),
      output_tokens: Math.max(0, Math.round(Number(session.usage?.output_tokens ?? 0))),
    }))
  } catch {
    // 会话层异常不该让诊断接口整体 500（排障时更要能拿到别的信息）
    rows = []
  }

  return {
    version: appVersion(),
    node_version: process.version,
    platform: process.platform,
    generated_at: new Date().toISOString(),
    cli_runtime: buildCliRuntimeView(store),
    active_sessions_summary: {
      total: rows.length,
      by_status: countBy(rows, (row) => row.status),
      by_runner: countBy(rows, (row) => row.runner_kind),
      sessions: rows,
    },
  }
}
