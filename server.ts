import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Duplex } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { spawnSync } from 'node:child_process'
import express, { type NextFunction, type Request, type Response } from 'express'
import { WebSocketServer, WebSocket } from 'ws'
import { AGENT_GROUP_VIEWS, AGENT_ROLES, AGENT_STAGE_VIEWS, DEFAULT_BINDING_KEY, ROLE_MAP } from './server/roles'
import { WorkspaceFileError } from './server/fileStore'
import { testLlmConnectivity } from './server/llmClient'
import { DynamicIpFilter } from './server/security'
import { HttpError, REDACTED_MARKER, ScientistStore } from './server/store'
import { probeEndpointModels } from './server/llm/probe'
import { isApprovalChoice, requiresHumanApproval } from './server/policy/approvals'
import { DockerSocketClient } from './server/terminal/dockerSocket'
import type { OpenTerminalResult, TerminalError } from './server/terminal/session'
import { clampDim, TerminalRegistry } from './server/terminal/session'
import { handleTerminalUpgrade, isTerminalEnabled, TERMINAL_ENABLED_ENV } from './server/terminal/upgrade'
import { buildCliTuiPlan, handleCliTuiUpgrade, prepareCliTuiHome } from './server/terminal/cliTui'
import { containerRefFromMountSession } from './server/pipeline/runnerIntegration'
import { resolveSandboxModeForRole } from './server/agent/runners/types'
import { AGENT_SESSIONS_MOUNT_PATH, createAgentSessionsRouter } from './server/routes/agentSessions'
import {
  handleAgentSessionEventsSocket,
  matchAgentSessionEventsPath,
  type AgentSessionSocketLike,
} from './server/agent/session/wsEvents'
import { probeAllRunners, probeRunnersInContainer } from './server/agent/runners/registry'
import {
  DEFAULT_AGENT_RUNNER_CONFIG,
  type AgentRunnerConfig,
  type AgentRunnerKind,
} from './server/agent/runners/types'
import type { AgentRoleParamConfig, PipelineExecutionMode } from './frontend/src/api/types'
import { getActiveGateway } from './server/llm/gateway'
import type { LlmCallConfig } from './server/llm/types'
import { ensureLlmGateway, shutdownLlmGateway } from './server/llm/gateway'
import { createHostMcpHooks, MCP_APPROVAL_TIMEOUT_MS } from './server/mcp/hostHooks'
import { inspectHostTooling } from './server/agent/runners/tooling'
import { RUNTIME_PROFILE_ENV, RUNTIME_PROFILE_PRESETS } from './server/agent/runtime/policy'
import { rollbackWorkspaceToSnapshot } from './server/agent/runners/workspaceSnapshot'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const frontendDir = path.resolve(rootDir, 'frontend')
const distDir = path.resolve(frontendDir, 'dist')

function loadDotEnvIfPresent(): void {
  const envPath = path.resolve(rootDir, '.env')
  if (!fs.existsSync(envPath)) return
  try {
    const raw = fs.readFileSync(envPath, 'utf-8')
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx <= 0) continue
      const key = trimmed.slice(0, eqIdx).trim()
      if (!key || process.env[key] !== undefined) continue
      let val = trimmed.slice(eqIdx + 1).trim()
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1)
      }
      process.env[key] = val
    }
  } catch (err) {
    console.warn('[Paper Factory] Failed to parse .env:', err)
  }
}

loadDotEnvIfPresent()

const PORT = Number(process.env.PORT || 3000)
const HOST = process.env.HOST || '0.0.0.0'

const store = new ScientistStore()
const ipFilter = new DynamicIpFilter(store.dataDir)

// R2（round-02）：容器内交互式终端。默认关闭（`PAPER_FACTORY_TERMINAL_ENABLED=0`），
// 关闭时 upgrade 一律 404 + destroy，且不建立任何 Docker socket 连接。
const terminalDocker = new DockerSocketClient()
const terminalRegistry = new TerminalRegistry({
  docker: terminalDocker,
  insertRow: (row) => store.db.insertTerminalSession(row),
  updateRow: (row) => store.db.updateTerminalSession(row),
  log: (message) => console.log(message),
})

/** Phase 7 · `.tooling` 只读状态缓存（3s）：前端轮询不该每次都打 fs */
let hostToolingCache: { at: number; value: ReturnType<typeof inspectHostTooling> } | null = null
function cachedHostTooling(): ReturnType<typeof inspectHostTooling> {
  const now = Date.now()
  if (hostToolingCache && now - hostToolingCache.at < 3_000) return hostToolingCache.value
  const value = inspectHostTooling()
  hostToolingCache = { at: now, value }
  return value
}

/** 二进制版本摘要缓存（60s / 每个路径只探一次；`--version` 上限 2s，失败就 null） */
const toolingVersionCache = new Map<string, { at: number; version: string | null }>()
function toolingVersionOf(binPath: string | null | undefined): string | null {
  const target = String(binPath ?? '').trim()
  if (!target) return null
  const hit = toolingVersionCache.get(target)
  if (hit && Date.now() - hit.at < 60_000) return hit.version
  let version: string | null = null
  try {
    const result = spawnSync(target, ['--version'], {
      timeout: 2_000,
      encoding: 'utf8',
      windowsHide: true,
    })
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

function createApiRouter(): express.Router {
  const router = express.Router()

  router.get('/health', async (req, res, next) => {
    try {
      const clientIp = ipFilter.resolveClientIp(req)
      const sec = ipFilter.getView(clientIp)
      const [dockerHealth, gpuSnap] = await Promise.all([
        store.dockerRuntime.checkHealth(),
        store.gpuMonitor.probe(),
      ])
      res.json({
        status: 'ok',
        pid: process.pid,
        sqlite_wal_enabled: true,
        storage_mode: 'sqlite-wal',
        allowed_cidrs_count: sec.allowed_cidrs.length,
        ip_whitelist_enabled: sec.enabled,
        config_loaded: true,
        journal_mode: store.db.journalMode,
        database: store.db.dbPath,
        db_migrated_from_json: store.migratedFromJson,
        version: '0.5.0',
        client_ip: clientIp,
        docker_available: dockerHealth.docker_available,
        docker_version: dockerHealth.docker_version,
        docker_error: dockerHealth.docker_error,
        nvidia_available: gpuSnap.nvidia_available,
        gpu_count: gpuSnap.devices.length,
      })
    } catch (err) {
      next(err)
    }
  })

  // ---------------------------------------------------------------------------
  // Phase 7 · CLI 运行时只读可观测性（前端 `CliRuntimeStatusCard`）
  //
  // 三块一眼可查：统一 LLM 网关（只有计数 / 最近事件，**不含任何令牌或上游密钥**）/
  // 宿主机 `.tooling` 工具链 / 当前审批档位（是否真的会挂起等人点击）。
  // ---------------------------------------------------------------------------
  router.get('/system/cli-runtime', (_req, res) => {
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
    res.json({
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
          })),
          {
            name: 'node',
            available: tooling.node_available,
            path: tooling.node_available ? path.join(tooling.node_bin_dir, 'node') : null,
            version: toolingVersionOf(tooling.node_available ? path.join(tooling.node_bin_dir, 'node') : null),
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
    })
  })

  router.get('/auth/me', (req, res) => {
    const clientIp = ipFilter.resolveClientIp(req)
    const sec = ipFilter.getView(clientIp)
    res.json({
      authenticated: true,
      subject: 'local-operator',
      client_ip: clientIp,
      ip_whitelist_enabled: sec.enabled,
    })
  })

  router.get('/gpu-leases', async (req, res, next) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true'
      res.json(await store.getGpuLeases(refresh))
    } catch (err) {
      next(err)
    }
  })

  // -------------------------------------------------------------------------
  // 动态 IP 访问控制（热更新，无需重启服务）
  // -------------------------------------------------------------------------
  router.get('/config/security', (req, res) => {
    const clientIp = ipFilter.resolveClientIp(req)
    res.json(ipFilter.getView(clientIp))
  })

  router.put('/config/security', (req, res) => {
    const clientIp = ipFilter.resolveClientIp(req)
    const updated = ipFilter.update(req.body ?? {}, clientIp)
    res.json(updated)
  })

  // -------------------------------------------------------------------------
  // Config Center: LLM Profiles & Connectivity Test
  // -------------------------------------------------------------------------
  router.get('/config/llm-profiles', (_req, res) => {
    const items = store.listProfiles()
    res.json({ items, count: items.length })
  })

  router.post('/config/llm-profiles/test', async (req, res, next) => {
    try {
      const body = req.body ?? {}
      const profileName = body.name ? String(body.name) : ''
      const stored = profileName ? store.getRawProfile(profileName) : undefined
      let apiKey = body.api_key !== undefined ? String(body.api_key) : ''
      if ((!apiKey || apiKey === REDACTED_MARKER) && stored) {
        apiKey = stored.raw_api_key
      }
      const result = await testLlmConnectivity({
        provider: String(body.provider || stored?.provider || 'openai'),
        base_url: String(body.base_url || stored?.base_url || ''),
        api_key: apiKey,
        model: String(body.model || stored?.model || ''),
        http_proxy:
          body.http_proxy !== undefined ? String(body.http_proxy) : (stored?.http_proxy ?? ''),
        timeout_sec: Number(body.timeout_sec ?? stored?.timeout_sec ?? 20),
      })
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.put('/config/llm-profiles/:name', async (req, res, next) => {
    try {
      // 保存时若窗口未填会**自动探测** `{base_url}/models` 回填（探测失败不影响保存）
      const saved = await store.saveProfile(req.params.name, req.body ?? {})
      res.json(saved)
    } catch (err) {
      next(err)
    }
  })

  /**
   * 端点能力探测（前端「探测」按钮）：顺带回填表单里的 `context_window`。
   *
   * 请求：`{ base_url, model?, api_key?, name? }`
   * - `api_key` 缺省（或传了脱敏标记）→ 用同名 / 同 base_url 的已存端点的 key；
   * - `base_url` / `model` 缺省 → 用该端点已存的。
   *
   * 响应（成功 200）：`{ ok: true, base_url, model, models: string[], detected, context_window, source_field }`
   * 响应（失败）：缺 `base_url` → 400 `{ detail }`；端点探测失败 → 502 `{ detail, ok: false, error, models: [] }`
   */
  router.post('/config/llm-profiles/probe', async (req, res, next) => {
    try {
      const body = req.body ?? {}
      const requested = String(body.base_url ?? '').trim()
      const byName = body.name ? store.getRawProfile(String(body.name)) : undefined
      const stored =
        byName ??
        (requested
          ? (store
              .listProfiles()
              .map((p) => store.getRawProfile(p.name))
              .find((p) => p && p.base_url.trim() === requested) ?? undefined)
          : undefined)
      let apiKey = body.api_key !== undefined ? String(body.api_key) : ''
      if ((!apiKey || apiKey === REDACTED_MARKER) && stored) apiKey = stored.raw_api_key
      const baseUrl = requested || String(stored?.base_url ?? '').trim()
      const model = String(body.model ?? stored?.model ?? '').trim()
      if (!baseUrl) throw new HttpError(400, 'base_url 不能为空：探测需要端点地址（如 http://host:8000/v1）')
      const probe = await probeEndpointModels({ base_url: baseUrl, api_key: apiKey, model })
      if (!probe.ok) {
        res.status(502).json({
          ok: false,
          detail: `端点探测失败：${probe.error ?? '未知错误'}`,
          error: probe.error ?? '未知错误',
          base_url: baseUrl,
          model,
          models: [],
        })
        return
      }
      res.json({
        ok: true,
        base_url: baseUrl,
        model,
        models: probe.models,
        detected: probe.detected ?? null,
        context_window: probe.detected?.context_window ?? null,
        source_field: probe.detected?.source_field ?? null,
      })
    } catch (err) {
      next(err)
    }
  })

  router.patch('/config/llm-profiles/:name/enabled', (req, res) => {
    const saved = store.setProfileEnabled(req.params.name, Boolean(req.body?.enabled))
    res.json(saved)
  })

  router.post('/config/llm-profiles/:name/duplicate', (req, res) => {
    const targetName = req.body?.name ? String(req.body.name) : undefined
    const cloned = store.duplicateProfile(req.params.name, targetName)
    res.status(201).json(cloned)
  })

  router.delete('/config/llm-profiles', (req, res) => {
    const name = String(req.query.name ?? '')
    store.deleteProfile(name)
    res.json({ detail: `已删除 LLM Profile: ${name}` })
  })

  router.get('/config/templates', (_req, res) => {
    const items = store.listTemplates()
    res.json({ items, count: items.length })
  })

  router.put('/config/templates/:name', (req, res) => {
    const saved = store.saveTemplate(req.params.name, req.body ?? {})
    res.json(saved)
  })

  router.delete('/config/templates', (req, res) => {
    const name = String(req.query.name ?? '')
    store.deleteTemplate(name)
    res.json({ detail: `已删除容器模板: ${name}` })
  })

  router.get('/config/storage', (_req, res) => {
    res.json(store.getStorageLayoutView())
  })

  router.get('/config/container-baseline', (_req, res) => {
    res.json(store.getBaselineConfig())
  })

  router.put('/config/container-baseline', (req, res) => {
    res.json(store.saveBaselineConfig(req.body ?? {}))
  })

  router.post('/storage/share/files/find', (req, res) => {
    const { glob_pattern = '*', rel_dir = '.', max_results = 400 } = req.body ?? {}
    res.json(store.findShareFiles(String(glob_pattern), String(rel_dir), Number(max_results)))
  })

  router.post('/storage/share/files/view', (req, res) => {
    const { rel_path, start_line = 1, end_line = 2000 } = req.body ?? {}
    res.json(store.viewShareFile(String(rel_path ?? ''), Number(start_line), Number(end_line)))
  })

  // -------------------------------------------------------------------------
  // Agent Roles, Global Model Bindings & Per-Role Prompt/Param Tuning
  // -------------------------------------------------------------------------
  router.get('/agent/roles', (_req, res) => {
    const bindings = store.getGlobalBindingsRecord()
    const roleParams = store.getGlobalRoleParamsRecord()
    res.json({
      items: AGENT_ROLES,
      count: AGENT_ROLES.length,
      groups: AGENT_GROUP_VIEWS,
      stages: AGENT_STAGE_VIEWS,
      bindings,
      role_params: roleParams,
      default_binding: bindings[DEFAULT_BINDING_KEY] ?? null,
      profiles: Array.from(store.profiles.keys()),
      profile_items: store.listProfiles(),
    })
  })

  /**
   * 每种 Runner 取「配置里出现的第一条同名配置」作为探测参数
   * （`binary` / `command_template` 可能是用户自定义路径，不能只用默认值）。
   */
  function runnerConfigCandidates(view: {
    default: { kind: string }
    groups: Record<string, { kind: string }>
    roles: Record<string, { kind: string }>
  }): Partial<Record<AgentRunnerKind, Partial<AgentRunnerConfig>>> {
    const configs: Partial<Record<AgentRunnerKind, Partial<AgentRunnerConfig>>> = {}
    const candidates: Array<{ kind: string; config: unknown }> = [
      { kind: view.default.kind, config: view.default },
      ...Object.values(view.groups).map((config) => ({ kind: config.kind, config })),
      ...Object.values(view.roles).map((config) => ({ kind: config.kind, config })),
    ]
    for (const candidate of candidates) {
      const kind = candidate.kind as AgentRunnerKind
      if (!configs[kind]) configs[kind] = candidate.config as Partial<AgentRunnerConfig>
    }
    return configs
  }

  // -------------------------------------------------------------------------
  // Runner 层（可插拔执行引擎）：能力探测 + 配置中心
  // -------------------------------------------------------------------------
  router.get('/runners', async (_req, res, next) => {
    try {
      const view = store.getRunnerConfigView()
      const configs = runnerConfigCandidates(view)
      const items = await probeAllRunners(configs)
      res.json({
        items,
        kinds: view.kinds,
        planned_kinds: view.planned_kinds,
        bindings: { default: view.default, groups: view.groups, roles: view.roles },
        env_default: view.env_default,
      })
    } catch (err) {
      next(err)
    }
  })

  // Runner 层：**项目容器内**的 CLI 探测（选 `in_container` 前的一次环境确认）。
  // 与 `/runners` 的区别：那个探宿主 PATH，这个探项目 1:1 容器里真正装了什么。
  router.get('/projects/:projectId/runners/probe', async (req, res, next) => {
    try {
      const target = await store.projectContainerProbeTarget(req.params.projectId)
      if (!target.container_ref || !target.container_running) {
        res.json({
          container_running: false,
          container_ref: target.container_ref,
          container_name: target.container_name,
          detail: target.detail,
          items: [],
        })
        return
      }
      const items = await probeRunnersInContainer(
        target.container_ref,
        runnerConfigCandidates(store.getRunnerConfigView()),
      )
      res.json({
        container_running: true,
        container_ref: target.container_ref,
        container_name: target.container_name,
        detail: target.detail,
        items,
      })
    } catch (err) {
      next(err)
    }
  })

  router.get('/config/runners', (_req, res) => {
    res.json(store.getRunnerConfigView())
  })

  router.put('/config/runners', (req, res, next) => {
    try {
      res.json(store.updateRunnerConfig(req.body ?? {}))
    } catch (err) {
      next(err)
    }
  })

  router.put('/config/agent-models', (req, res) => {
    store.updateGlobalBindings(req.body ?? {})
    const bindings = store.getGlobalBindingsRecord()
    const roleParams = store.getGlobalRoleParamsRecord()
    res.json({
      bindings,
      role_params: roleParams,
      default_binding: bindings[DEFAULT_BINDING_KEY] ?? null,
      profiles: Array.from(store.profiles.keys()),
      profile_items: store.listProfiles(),
      items: store.getAllRoleBindings(),
    })
  })

  // -------------------------------------------------------------------------
  // Projects, Proposals, Timeline
  // -------------------------------------------------------------------------
  router.get('/projects', (req, res) => {
    const limit = Number(req.query.limit ?? 200)
    const offset = Number(req.query.offset ?? 0)
    const all = Array.from(store.projects.values())
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((p) => store.toProjectView(p))
    res.json({ items: all.slice(offset, offset + limit), total: all.length, limit, offset })
  })

  router.post('/projects', async (req, res, next) => {
    try {
      const created = await store.createProject(req.body ?? {})
      res.status(201).json(created)
    } catch (err) {
      next(err)
    }
  })

  router.get('/projects/:projectId', (req, res) => {
    const project = store.requireProject(req.params.projectId)
    res.json(store.toProjectDetail(project))
  })

  router.patch('/projects/:projectId', async (req, res, next) => {
    try {
      const updated = await store.updateProject(req.params.projectId, req.body ?? {})
      res.json(updated)
    } catch (err) {
      next(err)
    }
  })

  router.post('/projects/:projectId/container/start', async (req, res, next) => {
    try {
      res.json(await store.startProjectContainer(req.params.projectId))
    } catch (err) {
      next(err)
    }
  })

  router.post('/projects/:projectId/container/stop', async (req, res, next) => {
    try {
      res.json(await store.stopProjectContainer(req.params.projectId))
    } catch (err) {
      next(err)
    }
  })

  router.post('/projects/:projectId/container/rebuild', async (req, res, next) => {
    try {
      res.json(await store.rebuildProjectContainer(req.params.projectId))
    } catch (err) {
      next(err)
    }
  })

  router.delete('/projects/:projectId', async (req, res, next) => {
    try {
      res.json(await store.deleteProject(req.params.projectId))
    } catch (err) {
      next(err)
    }
  })

  router.get('/projects/:projectId/proposals', (req, res) => {
    store.requireProject(req.params.projectId)
    const limit = Number(req.query.limit ?? 200)
    const offset = Number(req.query.offset ?? 0)
    const all = Array.from(store.proposals.values())
      .filter((p) => p.project_id === req.params.projectId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
    res.json({ items: all.slice(offset, offset + limit), total: all.length, limit, offset })
  })

  router.post('/projects/:projectId/proposals', (req, res) => {
    const created = store.createProposal(req.params.projectId, req.body ?? {})
    res.status(201).json(created)
  })

  router.patch('/projects/:projectId/proposals/:proposalId', (req, res) => {
    const updated = store.updateProposal(
      req.params.projectId,
      req.params.proposalId,
      req.body ?? {},
    )
    res.json(updated)
  })

  router.delete('/projects/:projectId/proposals/:proposalId', (req, res) => {
    store.deleteProposal(req.params.projectId, req.params.proposalId)
    res.json({ detail: `已删除方案: ${req.params.proposalId}` })
  })

  router.get('/projects/:projectId/timeline', (req, res) => {
    store.requireProject(req.params.projectId)
    const limit = Number(req.query.limit ?? 100)
    const offset = Number(req.query.offset ?? 0)
    const sessionId = req.query.session_id ? String(req.query.session_id) : null
    const filtered = store.timeline.filter(
      (ev) =>
        ev.project_id === req.params.projectId &&
        (!sessionId || ev.session_id === sessionId),
    )
    res.json({
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
      limit,
      offset,
    })
  })

  // Host research workspace endpoints removed; all agent & manual operations execute inside 1:1 project containers (/workspace & /share).

  // -------------------------------------------------------------------------
  // Sessions & Container Files / Exec
  // -------------------------------------------------------------------------
  router.get('/projects/:projectId/sessions', (req, res) => {
    store.requireProject(req.params.projectId)
    const limit = Number(req.query.limit ?? 50)
    const offset = Number(req.query.offset ?? 0)
    const all = Array.from(store.sessions.values())
      .filter((s) => s.project_id === req.params.projectId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((s) => store.toSessionView(s))
    res.json({ items: all.slice(offset, offset + limit), total: all.length, limit, offset })
  })

  router.post('/projects/:projectId/sessions', async (req, res, next) => {
    try {
      const created = await store.createSession(req.params.projectId, req.body ?? {})
      res.status(201).json(created)
    } catch (err) {
      next(err)
    }
  })

  router.get('/sessions/:sessionId', (req, res) => {
    const session = store.requireSession(req.params.sessionId)
    res.json(store.toSessionDetail(session))
  })

  router.post('/sessions/:sessionId/stop', async (req, res, next) => {
    try {
      const { remove_container = false, keep_workspace = true } = req.body ?? {}
      const result = await store.stopSession(
        req.params.sessionId,
        Boolean(remove_container),
        Boolean(keep_workspace),
      )
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.delete('/sessions/:sessionId', async (req, res, next) => {
    try {
      res.json(await store.deleteSession(req.params.sessionId))
    } catch (err) {
      next(err)
    }
  })

  router.get('/sessions/:sessionId/tasks', (req, res) => {
    store.requireSession(req.params.sessionId)
    const limit = Number(req.query.limit ?? 50)
    const offset = Number(req.query.offset ?? 0)
    const all = Array.from(store.tasks.values())
      .filter((t) => t.session_id === req.params.sessionId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((t) => store.toTaskView(t))
    res.json({ items: all.slice(offset, offset + limit), total: all.length, limit, offset })
  })

  router.post('/sessions/:sessionId/exec', async (req, res, next) => {
    try {
      const { cmd, cwd, wait_ms, source_role } = req.body ?? {}
      if (!cmd || !String(cmd).trim()) {
        res.status(422).json({ detail: '执行命令不能为空' })
        return
      }
      const snapshot = await store.execInSession(req.params.sessionId, {
        cmd: String(cmd),
        cwd: cwd ? String(cwd) : undefined,
        wait_ms: typeof wait_ms === 'number' ? wait_ms : undefined,
        source_role: source_role ? String(source_role) : 'terminal',
      })
      res.json(snapshot)
    } catch (err) {
      next(err)
    }
  })

  router.post('/tasks/:taskId/kill', async (req, res, next) => {
    try {
      res.json(await store.killTask(req.params.taskId))
    } catch (err) {
      next(err)
    }
  })

  router.get('/tasks/:taskId/logs', (req, res) => {
    const offset = Number(req.query.offset ?? 0)
    const limit = Number(req.query.limit ?? 1024 * 1024)
    res.json(store.readTaskLogs(req.params.taskId, offset, limit))
  })

  router.post('/sessions/:sessionId/files/view', (req, res) => {
    const session = store.requireSession(req.params.sessionId)
    const { rel_path, start_line = 1, end_line = 2000 } = req.body ?? {}
    res.json(session.workspace.viewFile(String(rel_path ?? ''), start_line, end_line))
  })

  router.post('/sessions/:sessionId/files/patch', (req, res) => {
    const session = store.requireSession(req.params.sessionId)
    const { rel_path, search_block = '', replace_block = '', create_if_missing = false } =
      req.body ?? {}
    const result = session.workspace.applyPatch(
      String(rel_path ?? ''),
      String(search_block),
      String(replace_block),
      Boolean(create_if_missing),
    )
    store.addTimeline(session.project_id, session.id, 'file_patched', {
      path: result.path,
      commit_sha: result.commit_sha,
      diff: result.diff,
    })
    res.json(result)
  })

  router.post('/sessions/:sessionId/files/find', (req, res) => {
    const session = store.requireSession(req.params.sessionId)
    const { glob_pattern = '*', rel_dir = '.', max_results = 400 } = req.body ?? {}
    res.json(session.workspace.findFiles(glob_pattern, rel_dir, max_results))
  })

  router.post('/sessions/:sessionId/files/grep', (req, res) => {
    const session = store.requireSession(req.params.sessionId)
    const { pattern = '', rel_dir = '.', max_results = 200 } = req.body ?? {}
    res.json(session.workspace.grepFiles(String(pattern), rel_dir, max_results))
  })

  router.post('/sessions/:sessionId/files/rollback', (req, res) => {
    const session = store.requireSession(req.params.sessionId)
    const { commit_sha = '', remove_untracked = true } = req.body ?? {}
    const result = session.workspace.rollback(String(commit_sha), Boolean(remove_untracked))
    store.addTimeline(session.project_id, session.id, 'file_rolled_back', {
      commit_sha: result.commit_sha,
    })
    res.json(result)
  })

  // -------------------------------------------------------------------------
  // Paper Factory 6-Stage Pipelines (CRUD / Pause / Restart / Chat / Files)
  // -------------------------------------------------------------------------
  router.get('/projects/:projectId/pipelines', (req, res) => {
    store.requireProject(req.params.projectId)
    const limit = Number(req.query.limit ?? 50)
    const offset = Number(req.query.offset ?? 0)
    const result = store.pipelines.listByProject(req.params.projectId, limit, offset)
    res.json({ items: result.items, total: result.total, limit, offset })
  })

  router.post('/projects/:projectId/pipelines', async (req, res, next) => {
    try {
      const detail = await store.createPipelineWithContainerBinding(
        req.params.projectId,
        req.body ?? {},
      )
      res.status(201).json(detail)
    } catch (err) {
      next(err)
    }
  })

  router.get('/pipelines/:runId', (req, res) => {
    const run = store.pipelines.get(req.params.runId)
    if (!run) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const eventsLimit = Number(req.query.events_limit ?? 400)
    res.json(store.pipelines.toDetail(run, store.getGlobalBindingsRecord(), eventsLimit))
  })

  router.patch('/pipelines/:runId', (req, res) => {
    res.json(store.updatePipeline(req.params.runId, req.body ?? {}))
  })

  router.delete('/pipelines/:runId', async (req, res, next) => {
    try {
      res.json(await store.deletePipeline(req.params.runId))
    } catch (err) {
      next(err)
    }
  })

  router.post('/pipelines/:runId/restart', async (req, res, next) => {
    try {
      const autoStart = Boolean(req.body?.auto_start)
      const cleanCodeWorkspace = Boolean(req.body?.clean_code_workspace)
      res.json(await store.restartPipeline(req.params.runId, autoStart, cleanCodeWorkspace))
    } catch (err) {
      next(err)
    }
  })

  router.post('/pipelines/:runId/files/view', (req, res) => {
    const ws = store.getTaskWorkspace(req.params.runId)
    const { rel_path, start_line = 1, end_line = 2000 } = req.body ?? {}
    res.json(ws.viewFile(String(rel_path ?? ''), start_line, end_line))
  })

  router.post('/pipelines/:runId/files/patch', (req, res) => {
    const ws = store.getTaskWorkspace(req.params.runId)
    const { rel_path, search_block = '', replace_block = '', create_if_missing = false } =
      req.body ?? {}
    const result = ws.applyPatch(
      String(rel_path ?? ''),
      String(search_block),
      String(replace_block),
      Boolean(create_if_missing),
    )
    store.markDirty()
    res.json(result)
  })

  router.post('/pipelines/:runId/files/find', (req, res) => {
    const ws = store.getTaskWorkspace(req.params.runId)
    const { glob_pattern = '*', rel_dir = '.', max_results = 400 } = req.body ?? {}
    res.json(ws.findFiles(glob_pattern, rel_dir, max_results))
  })

  router.post('/pipelines/:runId/files/grep', (req, res) => {
    const ws = store.getTaskWorkspace(req.params.runId)
    const { pattern = '', rel_dir = '.', max_results = 200 } = req.body ?? {}
    res.json(ws.grepFiles(String(pattern), rel_dir, max_results))
  })

  router.get('/pipelines/:runId/logs', (req, res) => {
    const fromSeq = Number(req.query.from_seq ?? 0)
    res.json(store.pipelines.getLogs(req.params.runId, fromSeq))
  })

  /**
   * Phase 5 · 步骤级 Git Snapshot 一键回滚（安全模型第 4 层）。
   *
   * 前置：步骤存在、有 `runner_meta.pre_snapshot_ref`、流水线不在运行中。
   * 回滚前会先把当前脏状态打成 `refs/pf/snapshots/pre-rollback-<ts>` 保险（返回 `safety_ref`）。
   */
  router.post('/pipelines/:runId/steps/:stepId/rollback', (req, res) => {
    const run = store.pipelines.get(req.params.runId)
    if (!run) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const step = run.steps.find((item) => item.step_id === req.params.stepId)
    if (!step) {
      res.status(404).json({ detail: `步骤不存在: ${req.params.stepId}` })
      return
    }
    const snapshotRef = String(step.runner_meta?.pre_snapshot_ref ?? '').trim()
    if (!snapshotRef) {
      res.status(400).json({
        detail: '该步骤没有 Git 快照（只读角色 / 非 Git 工作区步骤不产生回滚点）',
        reason: 'no_snapshot_ref',
      })
      return
    }
    if (run.status === 'running') {
      res.status(409).json({ detail: '流水线正在运行，先暂停或等本步结束后再回滚', reason: 'pipeline_running' })
      return
    }
    const result = rollbackWorkspaceToSnapshot(run.workspace_path ?? null, snapshotRef)
    if (!result.ok) {
      res.status(400).json({ detail: `回滚失败：${result.error ?? 'unknown'}`, reason: result.error ?? 'rollback_failed' })
      return
    }
    try {
      store.events.append({
        pipeline_id: run.id,
        type: 'workspace_rolled_back',
        payload: {
          step_id: step.step_id,
          role_id: step.role_id,
          stage: step.stage,
          snapshot_ref: snapshotRef,
          safety_ref: result.safetyRef,
          restored: result.restoredPaths.slice(0, 200),
          removed: result.removedPaths.slice(0, 200),
        },
      })
    } catch (err) {
      console.warn('[Paper Factory] 回滚事件写入失败（忽略）:', err)
    }
    res.json({
      ok: true,
      step_id: step.step_id,
      snapshot_ref: snapshotRef,
      safety_ref: result.safetyRef,
      restored_paths: result.restoredPaths,
      removed_paths: result.removedPaths,
    })
  })

  /**
   * R5（§3.9）：某一步的上下文层摘要（**只读，不返回全文**：层 id / tokens / 前 200 字符）。
   * 用于排查「模型到底看到了什么」。
   */
  router.get('/pipelines/:runId/context/:stepId', (req, res) => {
    const run = store.pipelines.get(req.params.runId)
    if (!run) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const snapshot = run.state.context_snapshots?.[req.params.stepId]
    if (!snapshot) {
      res.status(404).json({
        detail: `该步骤没有上下文快照: ${req.params.stepId}（R5 之前的历史步骤不记录）`,
      })
      return
    }
    res.json(snapshot)
  })

  router.patch('/pipelines/:runId/mode', (req, res) => {
    const mode = String(req.body?.execution_mode ?? '')
    if (mode !== 'auto' && mode !== 'manual') {
      res.status(422).json({ detail: `非法的 execution_mode: ${mode}` })
      return
    }
    const updated = store.pipelines.setExecutionMode(
      req.params.runId,
      mode as PipelineExecutionMode,
    )
    res.json(store.pipelines.toView(updated))
  })

  // Runner 层：步骤级 CLI 任务包（prompt.md / result.json）+ 脱敏后的等效复现命令。
  // 只读：run/step 不存在 → 404；builtin 步骤 runner_meta=null；文件缺失 → 对应字段 null（不 500）。
  router.get('/pipelines/:runId/steps/:stepId/cli-artifacts', (req, res, next) => {
    try {
      res.json(store.getStepCliArtifacts(req.params.runId, req.params.stepId))
    } catch (err) {
      next(err)
    }
  })

  // ---------------------------------------------------------------------------
  // R6b：策略审计 / 人工审批 / `/share` 显式搬运
  // ---------------------------------------------------------------------------

  router.get('/pipelines/:runId/approvals', (req, res) => {
    if (!store.pipelines.get(req.params.runId)) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    res.json(store.listRunApprovals(req.params.runId))
  })

  router.post('/pipelines/:runId/approvals/:approvalId/decision', (req, res, next) => {
    try {
      if (!store.pipelines.get(req.params.runId)) {
        throw new HttpError(404, `流水线会话不存在: ${req.params.runId}`)
      }
      const body = (req.body ?? {}) as { decision?: unknown; note?: unknown }
      if (!isApprovalChoice(body.decision)) {
        throw new HttpError(
          422,
          `非法的 decision: ${String(body.decision)}（允许 allow_once / allow_for_run / allow_rule / deny）`,
        )
      }
      const note = typeof body.note === 'string' ? body.note : undefined
      res.json(store.decideApproval(req.params.runId, req.params.approvalId, body.decision, note))
    } catch (err) {
      next(err)
    }
  })

  router.get('/pipelines/:runId/policy-decisions', (req, res) => {
    if (!store.pipelines.get(req.params.runId)) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const limit = Number(req.query.limit ?? 200)
    res.json(store.listPolicyDecisions(req.params.runId, Number.isFinite(limit) ? limit : 200))
  })

  router.post('/share/pull', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const remotePath = typeof body.remote_path === 'string' ? body.remote_path.trim() : ''
      const localPath = typeof body.local_path === 'string' ? body.local_path.trim() : ''
      const projectId = typeof body.project_id === 'string' ? body.project_id.trim() : ''
      if (!remotePath || !localPath) {
        throw new HttpError(422, 'remote_path 与 local_path 必填（均为相对路径）')
      }
      if (!projectId) throw new HttpError(422, 'project_id 必填')
      store.requireProject(projectId)
      const result = store.pullFromShareForProject(projectId, remotePath, localPath)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/share/push', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>
      const remotePath = typeof body.remote_path === 'string' ? body.remote_path.trim() : ''
      const localPath = typeof body.local_path === 'string' ? body.local_path.trim() : ''
      const projectId = typeof body.project_id === 'string' ? body.project_id.trim() : ''
      if (!remotePath || !localPath) {
        throw new HttpError(422, 'remote_path 与 local_path 必填（均为相对路径）')
      }
      if (!projectId) throw new HttpError(422, 'project_id 必填')
      store.requireProject(projectId)
      const note = typeof body.note === 'string' ? body.note : undefined
      const result = store.pushToShareForProject(projectId, localPath, remotePath, note)
      res.json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/pipelines/:runId/steps/:stepId/chat', async (req, res, next) => {
    try {
      const { message = '', revise_output = false } = req.body ?? {}
      const result = await store.pipelines.chatWithStep(
        req.params.runId,
        req.params.stepId,
        String(message),
        Boolean(revise_output),
      )
      res.json({
        run_id: req.params.runId,
        step: result.step,
        reply: result.reply,
      })
    } catch (err) {
      next(err)
    }
  })

  // R2B · steer：向正在运行 / 等待审阅的节点投递输入（user_message / system_note / goal_update）
  router.post('/pipelines/:runId/input', (req, res, next) => {
    try {
      const text = String(req.body?.text ?? '')
      const rawKind = req.body?.kind
      const kind =
        rawKind === 'system_note' || rawKind === 'goal_update' || rawKind === 'user_message'
          ? (rawKind as 'user_message' | 'system_note' | 'goal_update')
          : undefined
      const result = store.submitPipelineInput(req.params.runId, {
        text,
        ...(kind ? { kind } : {}),
      })
      res.status(202).json(result)
    } catch (err) {
      next(err)
    }
  })

  router.post('/pipelines/:runId/:action', (req, res) => {
    const action = req.params.action
    if (!['start', 'pause', 'resume', 'step', 'advance', 'cancel', 'retry'].includes(action)) {
      res.status(404).json({ detail: `未知控制动作: ${action}` })
      return
    }
    const updated = store.pipelines.control(
      req.params.runId,
      action as 'start' | 'pause' | 'resume' | 'step' | 'advance' | 'cancel' | 'retry',
    )
    res.json(store.pipelines.toView(updated))
  })

  router.patch('/pipelines/:runId/agent-models', (req, res) => {
    const run = store.pipelines.get(req.params.runId)
    if (!run) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const { overrides, group_overrides, prompt_overrides, reset } = req.body ?? {}
    const affected = new Set<string>()
    if (reset) {
      for (const k of Object.keys(run.overrides)) {
        affected.add(k)
        delete run.overrides[k]
      }
      for (const k of Object.keys(run.prompt_overrides)) {
        affected.add(k)
        delete run.prompt_overrides[k]
      }
    }
    if (group_overrides && typeof group_overrides === 'object') {
      for (const [groupKey, profileName] of Object.entries(group_overrides)) {
        const group = AGENT_GROUP_VIEWS.find((g) => g.key === groupKey)
        if (!group) throw new HttpError(422, `未知分组: ${groupKey}`)
        if (profileName && !store.profiles.has(String(profileName))) {
          throw new HttpError(422, `LLM Profile 不存在: ${profileName}`)
        }
        for (const roleId of group.role_ids) {
          affected.add(roleId)
          if (profileName) run.overrides[roleId] = String(profileName)
          else delete run.overrides[roleId]
        }
      }
    }
    if (overrides && typeof overrides === 'object') {
      for (const [roleId, profileName] of Object.entries(overrides)) {
        if (!ROLE_MAP.has(roleId)) throw new HttpError(422, `未注册的子 Agent 角色: ${roleId}`)
        if (profileName && !store.profiles.has(String(profileName))) {
          throw new HttpError(422, `LLM Profile 不存在: ${profileName}`)
        }
        affected.add(roleId)
        if (profileName) run.overrides[roleId] = String(profileName)
        else delete run.overrides[roleId]
      }
    }
    if (prompt_overrides && typeof prompt_overrides === 'object') {
      for (const [roleId, patch] of Object.entries(
        prompt_overrides as Record<string, Partial<AgentRoleParamConfig> | null>,
      )) {
        if (!ROLE_MAP.has(roleId)) throw new HttpError(422, `未注册的子 Agent 角色: ${roleId}`)
        affected.add(roleId)
        if (patch === null) {
          delete run.prompt_overrides[roleId]
        } else {
          const prev = run.prompt_overrides[roleId] ?? {}
          const next: Partial<AgentRoleParamConfig> = { ...prev }
          if (patch.system_prompt !== undefined) next.system_prompt = patch.system_prompt
          if (patch.temperature !== undefined) {
            next.temperature = Math.max(0, Math.min(2, Number(patch.temperature)))
          }
          if (patch.max_tokens !== undefined) {
            next.max_tokens = Math.max(128, Math.min(32768, Math.round(Number(patch.max_tokens))))
          }
          run.prompt_overrides[roleId] = next
        }
      }
    }
    // Runner 层：同一入口也能改「单条流水线的 Runner 覆盖」（`null` = 清空）
    const runnerPatch = store.normalizePipelineRunnerOverrides(
      (req.body as { runner_overrides?: unknown } | null)?.runner_overrides,
    )
    if (runnerPatch !== null) {
      run.runner_overrides = runnerPatch
      const serialized = store.pipelines.serializeOne(run.id)
      if (serialized) store.db.upsertPipelineRecord(serialized)
    }
    const affectedList = Array.from(affected)
    if (affectedList.length > 0) {
      store.pipelines.recordModelSwitch(run, affectedList, 'local-operator')
    } else {
      store.markDirty()
    }
    res.json({
      run_id: run.id,
      overrides: { ...run.overrides },
      prompt_overrides: { ...run.prompt_overrides },
      runner_overrides: run.runner_overrides ?? {},
      affected_roles: affectedList,
      items: store.getAllRoleBindings(run.overrides, run.prompt_overrides),
    })
  })

  // -------------------------------------------------------------------------
  // R7（§3.7 / §3.4）：事件时间轴 / 回放 / 状态差异 / 工具调用（只读，只增端点）
  // -------------------------------------------------------------------------

  router.get('/pipelines/:runId/timeline', (req, res) => {
    if (!store.pipelines.get(req.params.runId)) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const fromSeq = Number(req.query.from_seq ?? 0)
    const limit = Number(req.query.limit ?? 100)
    res.json(
      store.listPipelineTimeline(
        req.params.runId,
        Number.isFinite(fromSeq) ? fromSeq : 0,
        Number.isFinite(limit) ? limit : 100,
      ),
    )
  })

  router.get('/pipelines/:runId/replay', (req, res) => {
    if (!store.pipelines.get(req.params.runId)) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const uptoSeq = Number(req.query.upto_seq ?? 0)
    res.json(store.replayPipeline(req.params.runId, Number.isFinite(uptoSeq) ? uptoSeq : 0))
  })

  router.get('/pipelines/:runId/replay/diff', (req, res) => {
    if (!store.pipelines.get(req.params.runId)) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const seqA = Number(req.query.seq_a ?? 0)
    const seqB = Number(req.query.seq_b ?? 0)
    if (!Number.isFinite(seqA) || !Number.isFinite(seqB)) {
      res.status(422).json({ detail: 'seq_a 与 seq_b 必须是数字' })
      return
    }
    res.json(store.replayDiff(req.params.runId, seqA, seqB))
  })

  router.get('/pipelines/:runId/tool-calls', (req, res) => {
    if (!store.pipelines.get(req.params.runId)) {
      res.status(404).json({ detail: `流水线会话不存在: ${req.params.runId}` })
      return
    }
    const rawOk = req.query.ok
    const ok =
      rawOk === undefined || rawOk === ''
        ? null
        : String(rawOk) === '1' || String(rawOk).toLowerCase() === 'true'
    const limit = Number(req.query.limit ?? 500)
    res.json(
      store.listRunToolCalls(req.params.runId, {
        node: typeof req.query.node === 'string' && req.query.node ? req.query.node : null,
        name: typeof req.query.name === 'string' && req.query.name ? req.query.name : null,
        ok,
        limit: Number.isFinite(limit) ? limit : 500,
      }),
    )
  })

  // Unmatched /api/v1/* must always return 404 JSON
  router.use((req, res) => {
    res.status(404).json({ detail: `Not Found: ${req.originalUrl}` })
  })

  return router
}

async function startServer(): Promise<void> {
  // R7（§3.6 第 3 步）：容器对账（已有逻辑保留）
  await store.reconcileContainers().catch((err) => {
    console.warn('[Paper Factory] Container reconciliation warning:', err)
  })
  // R7（§3.6 第 2/4/5/6 步）：孤儿 exec 任务 → orphaned（并 kill）；running run → paused
  // （reason=服务重启中断）；过期审批 → denied。**明确禁止自动续跑**。
  await store.runStartupReconcile().catch((err) => {
    console.warn('[Paper Factory] Startup reconcile warning:', err)
  })
  const app = express()
  app.set('trust proxy', true)

  // 最外层动态 IP 白名单过滤（默认关闭，开启/修改实时生效，无需重启服务）
  app.use((req, res, next) => {
    const check = ipFilter.isAllowed(req)
    if (check.allowed) {
      next()
      return
    }
    if (req.path.startsWith('/api')) {
      res.status(403).json({
        detail: `forbidden: source address not allowed (${check.clientIp})`,
        client_ip: check.clientIp,
      })
      return
    }
    res
      .status(403)
      .type('html')
      .send(
        `<!doctype html><meta charset="utf-8"><title>403 Forbidden</title>` +
          `<body style="background:#090D14;color:#F1F5F9;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">` +
          `<div style="max-width:460px;padding:24px;border:1px solid #1F2A3C;border-radius:12px;background:#111722">` +
          `<h2 style="margin:0 0 8px;color:#F87171">来源 IP 不在访问白名单内</h2>` +
          `<p style="margin:0;color:#94A3B8;font-size:14px">当前请求来源 IP：<code>${check.clientIp}</code>。请在部署机 <code>${ipFilter.configPath}</code> 中添加该 CIDR 或临时关闭白名单，保存后即刻生效无需重启。</p>` +
          `</div></body>`,
      )
  })

  app.use(express.json({ limit: '10mb' }))
  // R7（§3.8）：Prometheus 文本指标（手写序列化，零依赖）
  app.get('/metrics', (_req, res) => {
    res.type('text/plain; version=0.0.4; charset=utf-8')
    res.send(store.metricsText())
  })

  // R4（§4）：Agent 会话控制面。**必须挂在 `/api/v1` 路由之前**：
  // createApiRouter() 内部末尾有 `router.use` 的 404 兜底（server.ts:923），
  // 挂在它之后会被那条兜底吃掉，所有 /api/v1/agent-sessions/* 都变 404。
  app.use(AGENT_SESSIONS_MOUNT_PATH, createAgentSessionsRouter(store.agentSessions))
  app.use('/api/v1', createApiRouter())

  // Error handler for API errors
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ detail: err.detail })
      return
    }
    if (err instanceof WorkspaceFileError) {
      res.status(err.status).json({ detail: err.message })
      return
    }
    if (err && typeof err === 'object' && 'status' in err && 'message' in err) {
      const typed = err as { status: number; message: string }
      res.status(typed.status).json({ detail: typed.message })
      return
    }
    console.error('[Paper Factory API Error]', err)
    res.status(500).json({ detail: '服务器内部错误' })
  })

  const server = http.createServer(app)

  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const check = ipFilter.isAllowed(req)
    if (!check.allowed) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    const taskMatch = /^\/api\/v1\/tasks\/([^/]+)\/logs\/ws$/.exec(url.pathname)
    if (taskMatch) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        handleTaskLogSocket(ws, decodeURIComponent(taskMatch[1]), url)
      })
      return
    }
    const pipeMatch = /^\/api\/v1\/pipelines\/([^/]+)\/logs\/ws$/.exec(url.pathname)
    if (pipeMatch) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        handlePipelineLogSocket(ws, decodeURIComponent(pipeMatch[1]), url)
      })
      return
    }
    // R4（§5.1）：Agent 会话事件流（沿用 IP 白名单与 `wss`；帧协议在 `server/agent/session/wsEvents.ts`）
    const agentSessionId = matchAgentSessionEventsPath(url.pathname)
    if (agentSessionId) {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const fromSeqRaw = Number(url.searchParams.get('from_seq') ?? 0)
        handleAgentSessionEventsSocket(ws as unknown as AgentSessionSocketLike, {
          sessionId: agentSessionId,
          manager: store.agentSessions,
          fromSeq: Number.isFinite(fromSeqRaw) ? Math.max(0, fromSeqRaw) : 0,
        })
      })
      return
    }
    // Phase 3：Agent 会话的 CLI 原生 TUI 接管（容器 PTY 里跑真实 codex / claude / dsh）
    const cliTuiHandled = handleCliTuiUpgrade({
      pathname: url.pathname,
      enabled: isTerminalEnabled(),
      socket,
      resolveTarget: (agentSessionId) => agentSessionTuiContainerRef(agentSessionId),
      accept: (agentSessionId, containerRef) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          handleAgentSessionTuiSocket(ws, agentSessionId, containerRef, url, ipFilter.resolveClientIp(req))
        })
      },
      log: (message) => console.log(message),
    })
    if (cliTuiHandled) return

    // R2（§5.2）：容器内交互式终端；开关关闭时该路径一律 404 + destroy（不泄露端点存在）
    const terminalHandled = handleTerminalUpgrade({
      pathname: url.pathname,
      enabled: isTerminalEnabled(),
      socket,
      resolveContainerId: (sessionId) => {
        const session = store.sessions.get(sessionId)
        const containerId = session?.container_id
        return typeof containerId === 'string' && containerId.length > 0 ? containerId : null
      },
      accept: (sessionId, containerId) => {
        wss.handleUpgrade(req, socket, head, (ws) => {
          handleTerminalSocket(ws, sessionId, containerId, url, ipFilter.resolveClientIp(req))
        })
      },
      log: (message) => console.log(message),
    })
    if (terminalHandled) return
    socket.destroy()
  })

  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(path.join(distDir, 'index.html'))
  if (isProd) {
    app.use('/assets', express.static(path.join(distDir, 'assets')))
    app.use(express.static(distDir))
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api')) {
        res.status(404).json({ detail: `Not Found: ${req.path}` })
        return
      }
      res.sendFile(path.join(distDir, 'index.html'))
    })
  } else {
    const { createServer: createViteServer } = await import('vite')
    const vite = await createViteServer({
      configFile: path.resolve(frontendDir, 'vite.config.ts'),
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    })
    app.use(vite.middlewares)
  }

  let shuttingDown = false
  const shutdown = (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[Paper Factory] Received ${signal} (pid=${process.pid}), shutting down...`)
    // R2：关闭时统一 terminate 所有终端 exec（温和 exit\n → 关流，不触碰容器）
    // Phase 2：关闭常驻 LLM 网关（吊销所有 pf_gw_ 令牌）
    void shutdownLlmGateway()
    try {
      terminalRegistry.shutdownAll('server_shutdown')
    } catch (err) {
      console.error('[Paper Factory] 关闭终端会话失败:', err)
    }
    const forceTimer = setTimeout(() => {
      ipFilter.stopWatcher()
      store.close()
      process.exit(0)
    }, 3000)
    forceTimer.unref()

    for (const client of wss.clients) {
      try {
        client.terminate()
      } catch {
        /* ignore */
      }
    }
    wss.close()
    server.close(() => {
      clearTimeout(forceTimer)
      ipFilter.stopWatcher()
      store.close()
      process.exit(0)
    })
    server.closeAllConnections?.()
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `[Paper Factory] ERROR: 端口 ${HOST}:${PORT} 已被占用 (EADDRINUSE, pid=${process.pid})。` +
          `请先停止占用该端口的旧进程（例如执行 ./deploy.sh stop 或排查 ss -ltnp / lsof），或在 .env 中修改 PORT。`,
      )
    } else {
      console.error(`[Paper Factory] Server listen error (pid=${process.pid}):`, err)
    }
    ipFilter.stopWatcher()
    store.close()
    process.exit(1)
  })

  server.listen(PORT, HOST, () => {
    console.log(
      `[Paper Factory] Server listening on http://${HOST}:${PORT} (pid=${process.pid}, storageRoot=${store.storageLayout.storage_root})`,
    )
    console.log(
      isTerminalEnabled()
        ? `[Paper Factory] 交互终端: 已启用（${TERMINAL_ENABLED_ENV}=${process.env[TERMINAL_ENABLED_ENV] ?? '1'}, dockerSocket=${terminalDocker.socketPath}）`
        : `[Paper Factory] 交互终端: 已关闭（${TERMINAL_ENABLED_ENV}=0，/api/v1/sessions/:id/terminal/ws 返回 404）`,
    )
    // Phase 2：常驻统一 LLM 网关（容器零密钥暴露 + 单一真相 token 计量）。
    // 起不来不影响服务启动：Runner 会自动回落到「直连端点 / 临时桥接」的老路径。
    //
    // Phase 5：同时注入 MCP 宿主钩子 —— `pf_get_stage_context` / `pf_share_pull` /
    // `pf_report_blocked` 从这里真正接上 store（流水线 goal / 步骤 / 证据台账、共享目录、事件流）。
    // Phase 6：`pf_request_approval` 挂起等人工 —— 复用 `store.approvals`（落库 + 等待者 +
    // 会话级放行缓存），决策入口仍是 `POST /api/v1/agent-sessions/:id/approvals/:id/decision`。
    const mcpHooks = createHostMcpHooks(store, {
      shareRoot: store.getStorageLayoutView().shared_root,
      log: (message) => console.log(message),
    })
    void ensureLlmGateway({ mcp: mcpHooks })
      .then((gateway) => {
        console.log(
          `[Paper Factory] LLM 网关: http://${gateway.host}:${gateway.port}` +
            `（容器内 http://host.docker.internal:${gateway.port}，CLI 只持有 pf_gw_ 临时令牌）`,
        )
        console.log(
          `[Paper Factory] MCP: enabled (/mcp，5 工具：pf_submit_result / pf_get_stage_context /` +
            ' pf_share_pull / pf_report_blocked / pf_request_approval）',
        )
      })
      .catch((err) => {
        console.error('[Paper Factory] LLM 网关启动失败（CLI 回落到直连端点）:', err)
      })
  })
}

/**
 * R2（§5.2）：`/api/v1/sessions/:sessionId/terminal/ws` 的帧协议实现。
 *
 * 下行：`ready` / `data` / `exit` / `error` / `heartbeat`（心跳沿用 `handleTaskLogSocket` 的 15s 风格）
 * 上行：`input` / `resize` / `ping`
 *
 * `data` 用 `StringDecoder` 解码：PTY 输出按字节切，直接 `toString` 会把多字节 UTF-8 字符劈成两半。
 */
function handleTerminalSocket(
  ws: WebSocket,
  sessionId: string,
  containerId: string,
  url: URL,
  clientIp: string,
): void {
  const cols = clampDim(url.searchParams.get('cols'), 80)
  const rows = clampDim(url.searchParams.get('rows'), 24)
  const decoder = new StringDecoder('utf8')
  let termId: string | null = null
  let stream: Duplex | null = null
  let closed = false

  const send = (payload: Record<string, unknown>): void => {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      /* ignore send on closing socket */
    }
  }

  const fail = (message: string, closeCode = 4400): void => {
    send({ type: 'error', message })
    try {
      ws.close(closeCode, message.slice(0, 100))
    } catch {
      /* ignore */
    }
  }

  const heartbeat = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) send({ type: 'heartbeat', ts: Date.now() })
  }, 15000)

  /** WS 断开（或初始化失败）时收尾：关 exec，心跳停止；**不触碰容器**。 */
  const teardown = (reason: string): void => {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    const current = termId
    termId = null
    stream = null
    if (current) terminalRegistry.close(current, reason)
  }

  ws.on('close', () => teardown('client_closed'))
  ws.on('error', () => teardown('client_error'))

  ws.on('message', (raw) => {
    const current = termId
    if (!current) return
    let frame: { type?: string; data?: string; cols?: number; rows?: number }
    try {
      frame = JSON.parse(String(raw)) as typeof frame
    } catch {
      return
    }
    if (frame.type === 'input') {
      const data = typeof frame.data === 'string' ? frame.data : ''
      const active = stream
      if (!data || !active) return
      terminalRegistry.noteInput(current, Buffer.byteLength(data))
      try {
        active.write(Buffer.from(data, 'utf8'))
      } catch {
        /* ignore write on closed exec stream */
      }
      return
    }
    if (frame.type === 'resize') {
      void terminalRegistry.resize(current, Number(frame.cols), Number(frame.rows))
      return
    }
    if (frame.type === 'ping') {
      terminalRegistry.touch(current)
      send({ type: 'heartbeat', ts: Date.now() })
    }
  })

  void (async () => {
    try {
      const alive = await store.dockerRuntime.isContainerRunning(containerId)
      if (!alive) {
        fail(`底层容器未运行（${containerId}），请先启动容器`, 4409)
        teardown('container_not_running')
        return
      }

      let opened: OpenTerminalResult
      try {
        opened = await terminalRegistry.open({ sessionId, containerId, cols, rows, clientIp })
      } catch (err) {
        const typed = err as TerminalError
        fail(typed?.message ?? '打开终端失败')
        teardown('open_failed')
        return
      }
      if (closed || ws.readyState !== WebSocket.OPEN) {
        terminalRegistry.close(opened.termId, 'client_gone')
        return
      }

      termId = opened.termId
      stream = opened.stream
      send({
        type: 'ready',
        term_id: opened.termId,
        shell: opened.shell,
        cols: opened.cols,
        rows: opened.rows,
        // tty=true 为路线 A（真 PTY）；路线 B 降级实现会发 false，前端据此显示「降级模式」
        tty: true,
      })

      opened.stream.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        if (termId) terminalRegistry.noteOutput(termId, buf.length)
        const text = decoder.write(buf)
        if (text) send({ type: 'data', data: text })
      })
      opened.stream.on('error', (err: Error) => {
        send({ type: 'error', message: `终端流错误：${err.message}` })
      })
      opened.stream.on('close', () => {
        const current = termId
        void (async () => {
          const code = current ? await terminalRegistry.exitCode(current) : null
          const tail = decoder.end()
          if (tail) send({ type: 'data', data: tail })
          send({ type: 'exit', code })
          if (current) terminalRegistry.close(current, 'shell_exit')
          if (closed) return
          closed = true
          clearInterval(heartbeat)
          termId = null
          stream = null
          try {
            ws.close(1000, 'shell exited')
          } catch {
            /* ignore */
          }
        })()
      })
    } catch (err) {
      console.error('[Paper Factory] 终端会话初始化失败:', err)
      fail('终端会话初始化失败')
      teardown('init_failed')
    }
  })()
}
/**
 * Phase 3 · Agent 会话 → 真实容器引用。
 *
 * 坑：`agent_sessions.container_id` 存的是 Paper Factory 的挂载会话 id（`sess_...`），
 * 真实 Docker 引用在挂载会话的 `container_id` / `effective_config.container_name` 上
 * （解析逻辑复用 `pipeline/runnerIntegration.containerRefFromMountSession`）。
 */
function agentSessionTuiContainerRef(agentSessionId: string): string | null {
  try {
    const record = store.agentSessions.requireSession(agentSessionId)
    const mountId = String(record.container_id ?? '').trim()
    if (!mountId) return null
    const ref = containerRefFromMountSession(store.sessions.get(mountId))
    if (!ref) return null
    return ref.container_id || ref.ref
  } catch {
    return null
  }
}

/**
 * Phase 3 · CLI 原生 TUI 接管 socket（`GET /api/v1/agent-sessions/:id/tui/ws`）。
 *
 * 与 `handleTerminalSocket` 的差异只有三点：
 * 1. 启动命令来自 `buildCliTuiPlan()`（`codex resume` / `claude --resume` / `dsh --resume`）；
 * 2. 环境里只有本连接专属的 `pf_gw_<random>` 令牌（真实上游 key 不出宿主）；
 * 3. 连接结束 → `revoke()` 令牌，并把网关统计的本次 token 用量累加回会话 `usage`。
 *
 * 帧协议与终端完全一致：下行 `ready` / `data` / `exit` / `error` / `heartbeat`，
 * 上行 `input` / `resize` / `ping`（前端 `CliRawTuiTerminal` 复用 xterm 组件）。
 */
function handleAgentSessionTuiSocket(
  ws: WebSocket,
  agentSessionId: string,
  containerRef: string,
  url: URL,
  clientIp: string,
): void {
  const cols = clampDim(url.searchParams.get('cols'), 80)
  const rows = clampDim(url.searchParams.get('rows'), 24)
  const decoder = new StringDecoder('utf8')
  let termId: string | null = null
  let stream: Duplex | null = null
  let closed = false
  let token: { revoke: () => void; usage: () => { input_tokens: number; output_tokens: number } } | null = null

  const send = (payload: Record<string, unknown>): void => {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(payload))
    } catch {
      /* ignore send on closing socket */
    }
  }

  const fail = (message: string, closeCode = 4400): void => {
    send({ type: 'error', message })
    try {
      ws.close(closeCode, message.slice(0, 100))
    } catch {
      /* ignore */
    }
  }

  /** 收尾：吊销网关令牌 → 记 usage → 关 exec（**绝不停容器**） */
  const settle = (reason: string): void => {
    const active = token
    token = null
    if (active) {
      try {
        const usage = active.usage()
        if (usage.input_tokens > 0 || usage.output_tokens > 0) {
          store.agentSessions.registry.updateUsage(agentSessionId, {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
          })
        }
      } catch (err) {
        console.error('[cli-tui] TUI 用量回写失败（忽略）:', err)
      }
      try {
        active.revoke()
      } catch {
        /* 幂等 */
      }
    }
    const current = termId
    termId = null
    stream = null
    if (current) terminalRegistry.close(current, reason)
  }

  const heartbeat = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) send({ type: 'heartbeat', ts: Date.now() })
  }, 15000)

  const teardown = (reason: string): void => {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    settle(reason)
  }

  ws.on('close', () => teardown('client_closed'))
  ws.on('error', () => teardown('client_error'))

  ws.on('message', (raw) => {
    const current = termId
    if (!current) return
    let frame: { type?: string; data?: string; cols?: number; rows?: number }
    try {
      frame = JSON.parse(String(raw)) as typeof frame
    } catch {
      return
    }
    if (frame.type === 'input') {
      const data = typeof frame.data === 'string' ? frame.data : ''
      const active = stream
      if (!data || !active) return
      terminalRegistry.noteInput(current, Buffer.byteLength(data))
      try {
        active.write(Buffer.from(data, 'utf8'))
      } catch {
        /* ignore write on closed exec stream */
      }
      return
    }
    if (frame.type === 'resize') {
      void terminalRegistry.resize(current, Number(frame.cols), Number(frame.rows))
      return
    }
    if (frame.type === 'ping') {
      terminalRegistry.touch(current)
      send({ type: 'heartbeat', ts: Date.now() })
    }
  })

  void (async () => {
    try {
      const alive = await store.dockerRuntime.isContainerRunning(containerRef)
      if (!alive) {
        fail(`底层容器未运行（${containerRef}），请先启动项目容器`, 4409)
        teardown('container_not_running')
        return
      }

      const record = store.agentSessions.requireSession(agentSessionId)
      const runnerConfig = store.agentSessions.effectiveRunnerConfig(record)
      let llmConfig: LlmCallConfig | null = null
      try {
        llmConfig = store.resolveRoleExecution(record.role_id, {}, {}).llmConfig
      } catch (err) {
        console.error('[cli-tui] 解析角色 LLM 端点失败（TUI 将用占位 key）:', err)
      }

      // 统一网关：给本次 TUI 连接签发一次性 `pf_gw_` 令牌（容器零真实密钥）
      let gateway = getActiveGateway()
      if (!gateway) {
        gateway = await ensureLlmGateway().catch(() => null)
      }
      const lease =
        gateway && llmConfig
          ? gateway.issueSessionToken({
              sessionId: agentSessionId,
              runId: record.pipeline_id ?? null,
              stepId: 'tui',
              profile: llmConfig,
              // Phase 4：TUI 里 CLI 也可以调 MCP 工具；这里是它的身份上下文
              roleId: record.role_id ?? null,
              stage: record.stage ?? null,
              workspacePath: record.workspace_path ?? null,
              resultPath: null,
              outputSchema: null,
              readOnly: false,
              model: llmConfig.model ?? null,
            })
          : null
      token = lease ? { revoke: lease.revoke, usage: lease.usage } : null
      const plan = buildCliTuiPlan({
        session: {
          agentSessionId,
          runnerKind: runnerConfig.kind,
          cliSessionId: record.cli_session_id ?? null,
          model: llmConfig?.model ?? null,
          provider: llmConfig?.provider ?? null,
          sandbox: resolveSandboxModeForRole(record.role_id, runnerConfig),
        },
        gatewayBaseUrl: gateway ? gateway.baseUrl(true) : null,
        token: lease?.token ?? null,
        ...(runnerConfig.env_overrides ? { extraEnv: runnerConfig.env_overrides } : {}),
      })
      if (!plan) {
        fail('该会话的执行引擎不支持原生 TUI 接管（仅 codex / claude_code / dsh）')
        teardown('runner_unsupported')
        return
      }
      // Phase 4（补 Phase 3 审查缺口）：进 TUI 之前把 `cli_home` 备好 ——
      // 目录先建出来（全新会话第一次接管时还不存在），并把 codex 的 config.toml
      // 按**当前**网关重写一遍（服务重启后端口会变，旧文件会让 CLI 一连就报错）。
      // 失败只告警不阻断：最差是没有预置配置，TUI 仍要能开。
      const preparedHome = prepareCliTuiHome({
        workspacePath: record.workspace_path ?? '',
        agentSessionId,
        kind: plan.kind,
        gatewayBaseUrl: gateway ? gateway.baseUrl(true) : null,
        model: llmConfig?.model ?? null,
        provider: llmConfig?.provider ?? null,
        token: lease?.token ?? null,
      })
      if (preparedHome.error) {
        console.warn(`[cli-tui] cli_home 准备告警（继续接管）：${preparedHome.error}`)
      }

      let opened: OpenTerminalResult
      try {
        opened = await terminalRegistry.open({
          sessionId: agentSessionId,
          containerId: containerRef,
          cols,
          rows,
          clientIp,
          cmd: plan.cmd,
          env: Object.entries(plan.env).map(([key, value]) => `${key}=${value}`),
        })
      } catch (err) {
        const typed = err as TerminalError
        fail(typed?.message ?? '打开 CLI TUI 失败')
        teardown('open_failed')
        return
      }
      if (closed || ws.readyState !== WebSocket.OPEN) {
        terminalRegistry.close(opened.termId, 'client_gone')
        return
      }

      termId = opened.termId
      stream = opened.stream
      send({
        type: 'ready',
        term_id: opened.termId,
        shell: opened.shell,
        cols: opened.cols,
        rows: opened.rows,
        tty: true,
        kind: plan.kind,
        label: plan.label,
        resume: plan.resume,
        cli_session_id: record.cli_session_id ?? null,
      })

      opened.stream.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        if (termId) terminalRegistry.noteOutput(termId, buf.length)
        const text = decoder.write(buf)
        if (text) send({ type: 'data', data: text })
      })
      opened.stream.on('error', (err: Error) => {
        send({ type: 'error', message: `CLI TUI 流错误：${err.message}` })
      })
      opened.stream.on('close', () => {
        const current = termId
        void (async () => {
          const code = current ? await terminalRegistry.exitCode(current) : null
          const tail = decoder.end()
          if (tail) send({ type: 'data', data: tail })
          send({ type: 'exit', code })
          teardown('cli_exit')
          try {
            ws.close(1000, 'cli exited')
          } catch {
            /* ignore */
          }
        })()
      })
    } catch (err) {
      console.error('[Paper Factory] CLI TUI 会话初始化失败:', err)
      fail('CLI TUI 会话初始化失败')
      teardown('init_failed')
    }
  })()
}

function handleTaskLogSocket(ws: WebSocket, taskId: string, url: URL): void {
  const task = store.tasks.get(taskId)
  if (!task) {
    ws.close(4404, 'Task not found')
    return
  }

  const offsetParam = url.searchParams.get('offset')
  const tailParam = Number(url.searchParams.get('tail_bytes') ?? 204800)
  const initialBuf = store.getTaskLogBuffer(task)
  let cursor =
    offsetParam !== null && !Number.isNaN(Number(offsetParam)) && Number(offsetParam) >= 0
      ? Math.min(Number(offsetParam), initialBuf.length)
      : Math.max(0, initialBuf.length - Math.max(0, tailParam))

  const flush = () => {
    if (ws.readyState !== WebSocket.OPEN) return
    const buf = store.getTaskLogBuffer(task)
    if (buf.length > cursor) {
      const chunk = buf.subarray(cursor).toString('utf-8')
      const prev = cursor
      cursor = buf.length
      ws.send(JSON.stringify({ type: 'log', data: chunk, offset: prev, next_offset: cursor }))
    }
    const isTerminal = task.status !== 'running' && task.status !== 'pending'
    if (isTerminal && cursor >= buf.length) {
      ws.send(
        JSON.stringify({
          type: 'eof',
          status: task.status,
          exit_code: task.exit_code,
          next_offset: cursor,
        }),
      )
      task.listeners.delete(flush)
      ws.close()
    }
  }

  task.listeners.add(flush)
  const heartbeat = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'heartbeat', next_offset: cursor }))
    }
  }, 15000)

  ws.on('close', () => {
    clearInterval(heartbeat)
    task.listeners.delete(flush)
  })

  flush()
}

function handlePipelineLogSocket(ws: WebSocket, runId: string, url: URL): void {
  const run = store.pipelines.get(runId)
  if (!run) {
    ws.close(4404, 'Pipeline not found')
    return
  }

  const fromParam = Number(url.searchParams.get('from_seq') ?? 0)
  let cursorSeq = Number.isNaN(fromParam) ? 0 : Math.max(0, fromParam)

  const flush = () => {
    if (ws.readyState !== WebSocket.OPEN) return
    const fresh = run.logEntries.filter((entry) => entry.seq > cursorSeq)
    if (fresh.length > 0) {
      cursorSeq = fresh[fresh.length - 1].seq
      ws.send(JSON.stringify({ type: 'log', entries: fresh, next_seq: cursorSeq }))
    }
  }

  run.logListeners.add(flush)
  const heartbeat = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'heartbeat', next_seq: cursorSeq }))
    }
  }, 15000)

  ws.on('close', () => {
    clearInterval(heartbeat)
    run.logListeners.delete(flush)
  })

  flush()
}

void startServer()
