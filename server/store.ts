import crypto from 'node:crypto'
import path from 'node:path'
import type {
  AgentGroupKey,
  AgentModelSource,
  AgentRoleBindingView,
  AgentRoleParamConfig,
  ContainerTemplateView,
  EffectiveConfigView,
  ExecTaskView,
  GpuDeviceView,
  GpuLeaseView,
  LLMProfilePayload,
  LLMProfileView,
  MountRule,
  PipelineCreateRequest,
  PipelineDetailResponse,
  ProjectDetailResponse,
  ProjectView,
  ProposalView,
  SessionCreateRequest,
  SessionDetailResponse,
  SessionStopResponse,
  SessionView,
  TaskKillResult,
  TaskLogsResponse,
  TaskSnapshot,
  TimelineEventView,
} from '../frontend/src/api/types'
import { VirtualFileWorkspace, type SerializedWorkspace } from './fileStore'
import { type LlmCallConfig } from './llmClient'
import { atomicWriteJson, getDataDir, readJsonSafe } from './persistence'
import {
  PipelineEngine,
  type ContainerHookAction,
  type PipelineRecord,
  type ResolvedRoleExecution,
  type SerializedPipelineRecord,
} from './pipelineEngine'
import { AGENT_GROUP_VIEWS, AGENT_ROLES, DEFAULT_BINDING_KEY, ROLE_MAP } from './roles'

export const REDACTED_MARKER = '***REDACTED***'
export const ALLOWED_MOUNT_ROOTS = ['/data', './data/projects', '/workspace']

function nowIso(): string {
  return new Date().toISOString()
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`
}

export interface StoredProfile extends LLMProfileView {
  raw_api_key: string
}

export interface StoredTemplate extends ContainerTemplateView {
  raw_secret_env: Record<string, string>
}

export interface StoredProject extends ProjectView {
  researchWorkspace: VirtualFileWorkspace
}

export interface StoredSession extends SessionView {
  effective_config: EffectiveConfigView
  gpu_ids: string[]
  allow_shell: boolean
  workspace: VirtualFileWorkspace
}

export interface StoredTask extends ExecTaskView {
  project_id: string
  logChunks: Buffer[]
  logSize: number
  listeners: Set<() => void>
  timer: ReturnType<typeof setTimeout> | null
}

export class HttpError extends Error {
  readonly status: number
  readonly detail: unknown
  constructor(status: number, detail: unknown) {
    super(typeof detail === 'string' ? detail : `HTTP ${status}`)
    this.status = status
    this.detail = detail
  }
}

interface DiskState {
  version: number
  profiles: StoredProfile[]
  templates: StoredTemplate[]
  agentBindings: Record<string, string>
  roleParams: Record<string, Partial<AgentRoleParamConfig>>
  projects: Array<ProjectView & { researchWorkspace: SerializedWorkspace }>
  proposals: ProposalView[]
  sessions: Array<
    SessionView & {
      effective_config: EffectiveConfigView
      gpu_ids: string[]
      allow_shell: boolean
      workspace: SerializedWorkspace
    }
  >
  tasks: Array<ExecTaskView & { project_id: string; logText: string }>
  timeline: TimelineEventView[]
  pipelines: SerializedPipelineRecord[]
}

export class ScientistStore {
  readonly dataDir: string
  readonly stateFilePath: string
  readonly profiles = new Map<string, StoredProfile>()
  readonly templates = new Map<string, StoredTemplate>()
  readonly agentBindings = new Map<string, string>()
  readonly roleParams = new Map<string, Partial<AgentRoleParamConfig>>()
  readonly projects = new Map<string, StoredProject>()
  readonly proposals = new Map<string, ProposalView>()
  readonly sessions = new Map<string, StoredSession>()
  readonly tasks = new Map<string, StoredTask>()
  readonly timeline: TimelineEventView[] = []
  readonly pipelines: PipelineEngine
  private persistTimer: ReturnType<typeof setTimeout> | null = null

  constructor(dataDir = getDataDir()) {
    this.dataDir = dataDir
    this.stateFilePath = path.join(dataDir, 'state.json')
    this.pipelines = new PipelineEngine({
      resolveRoleExecution: (roleId, overrides, promptOverrides) =>
        this.resolveRoleExecution(roleId, overrides, promptOverrides),
      onContainerAction: (sessionId, action) => this.handlePipelineContainerAction(sessionId, action),
      getSessionDetail: (sessionId) => {
        const found = this.sessions.get(sessionId)
        return found ? this.toSessionDetail(found) : null
      },
      onDirty: () => this.schedulePersist(),
    })

    const loaded = this.loadFromDisk()
    if (!loaded) {
      this.seedDefaults()
      this.persistNow()
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistNow()
    }, 250)
  }

  persistNow(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
    }
    const payload: DiskState = {
      version: 2,
      profiles: Array.from(this.profiles.values()),
      templates: Array.from(this.templates.values()),
      agentBindings: Object.fromEntries(this.agentBindings.entries()),
      roleParams: Object.fromEntries(this.roleParams.entries()),
      projects: Array.from(this.projects.values()).map((p) => ({
        ...this.toProjectView(p),
        researchWorkspace: p.researchWorkspace.serialize(),
      })),
      proposals: Array.from(this.proposals.values()),
      sessions: Array.from(this.sessions.values()).map((s) => ({
        ...this.toSessionView(s),
        effective_config: s.effective_config,
        gpu_ids: [...s.gpu_ids],
        allow_shell: s.allow_shell,
        workspace: s.workspace.serialize(),
      })),
      tasks: Array.from(this.tasks.values())
        .slice(-200)
        .map((t) => ({
          ...this.toTaskView(t),
          project_id: t.project_id,
          status: t.status === 'running' ? 'killed' : t.status,
          logText: this.getTaskLogBuffer(t).toString('utf-8').slice(-65536),
        })),
      timeline: this.timeline.slice(0, 500),
      pipelines: this.pipelines.serializeAll(),
    }
    atomicWriteJson(this.stateFilePath, payload)
  }

  private loadFromDisk(): boolean {
    const disk = readJsonSafe<DiskState>(this.stateFilePath)
    if (!disk || !Array.isArray(disk.profiles)) return false

    this.profiles.clear()
    for (const p of disk.profiles) {
      this.profiles.set(p.name, {
        ...p,
        has_api_key: Boolean(p.raw_api_key),
        api_key: p.raw_api_key ? REDACTED_MARKER : '',
      })
    }
    // Ensure pre-seeded Mobius endpoints exist even if loading an older state snapshot
    this.ensureMobiusProfiles()

    this.templates.clear()
    for (const t of disk.templates ?? []) {
      this.templates.set(t.name, t)
    }

    this.agentBindings.clear()
    for (const [k, v] of Object.entries(disk.agentBindings ?? {})) {
      this.agentBindings.set(k, v)
    }

    this.roleParams.clear()
    for (const [k, v] of Object.entries(disk.roleParams ?? {})) {
      this.roleParams.set(k, v)
    }

    this.projects.clear()
    for (const p of disk.projects ?? []) {
      this.projects.set(p.id, {
        ...p,
        researchWorkspace: VirtualFileWorkspace.fromSerialized(p.researchWorkspace),
      })
    }

    this.proposals.clear()
    for (const prop of disk.proposals ?? []) {
      this.proposals.set(prop.id, prop)
    }

    this.sessions.clear()
    for (const s of disk.sessions ?? []) {
      this.sessions.set(s.id, {
        ...s,
        pipeline_run_id: s.pipeline_run_id ?? null,
        workspace: VirtualFileWorkspace.fromSerialized(s.workspace),
      })
    }

    this.tasks.clear()
    for (const t of disk.tasks ?? []) {
      const buf = Buffer.from(t.logText ?? '', 'utf-8')
      this.tasks.set(t.id, {
        ...t,
        logChunks: buf.length ? [buf] : [],
        logSize: buf.length,
        listeners: new Set(),
        timer: null,
      })
    }

    this.timeline.length = 0
    for (const ev of disk.timeline ?? []) {
      this.timeline.push(ev)
    }

    this.pipelines.loadSerialized(disk.pipelines ?? [])
    return true
  }

  private ensureMobiusProfiles(): void {
    const defaultMobiusKey = (process.env.MOBIUS_API_KEY || '').trim()
    if (!this.profiles.has('qwen4-35b-a3b')) {
      this.profiles.set('qwen4-35b-a3b', {
        name: 'qwen4-35b-a3b',
        provider: 'openai',
        base_url: 'https://mobius.sea-group.org/v1',
        api_key: defaultMobiusKey ? REDACTED_MARKER : '',
        has_api_key: Boolean(defaultMobiusKey),
        raw_api_key: defaultMobiusKey,
        model: 'Qwen4-35B-A3B',
        http_proxy: '',
        timeout_sec: 120,
        extra_params: { temperature: 0.2 },
      })
    }
    if (!this.profiles.has('qwen3.8-27b')) {
      this.profiles.set('qwen3.8-27b', {
        name: 'qwen3.8-27b',
        provider: 'openai',
        base_url: 'https://mobius.sea-group.org/v1',
        api_key: defaultMobiusKey ? REDACTED_MARKER : '',
        has_api_key: Boolean(defaultMobiusKey),
        raw_api_key: defaultMobiusKey,
        model: 'Qwen3.8-27B',
        http_proxy: '',
        timeout_sec: 120,
        extra_params: { temperature: 0.2 },
      })
    }
  }

  private seedDefaults(): void {
    // 1. Pre-seeded Mobius Qwen endpoints (no hardcoded secrets; reads optional MOBIUS_API_KEY env)
    this.ensureMobiusProfiles()

    // 2. Container Templates
    this.templates.set('pytorch-cu121', {
      name: 'pytorch-cu121',
      image: 'pytorch/pytorch:2.3.0-cuda12.1-cudnn8-devel',
      gpu_ids: ['0'],
      shm_size: '16g',
      mem_limit: '64g',
      timeout_sec: 7200,
      shell_prefix: '',
      default_cwd: '/workspace',
      mounts: [
        { host_path: '/data/datasets', container_path: '/datasets', mode: 'ro', layer: 'dataset' },
        { host_path: '/data/cache', container_path: '/cache', mode: 'rw', layer: 'cache' },
      ],
      env: { PYTHONUNBUFFERED: '1', CUDA_DEVICE_ORDER: 'PCI_BUS_ID' },
      secret_env: { WANDB_API_KEY: '', HF_TOKEN: '' },
      raw_secret_env: { WANDB_API_KEY: '', HF_TOKEN: '' },
    })
    this.templates.set('cpu-debug', {
      name: 'cpu-debug',
      image: 'python:3.11-slim',
      gpu_ids: [],
      shm_size: '1g',
      mem_limit: null,
      timeout_sec: 1800,
      shell_prefix: '',
      default_cwd: '/workspace',
      mounts: [],
      env: {},
      secret_env: {},
      raw_secret_env: {},
    })

    // 3. Default agent model binding -> qwen4-35b-a3b
    this.agentBindings.set(DEFAULT_BINDING_KEY, 'qwen4-35b-a3b')

    // 4. Sample Project + Proposal + Linked Container Session + Pipeline
    const project = this.createProject({
      name: 'Adaptive-Sparse-Attention',
      description: '面向长上下文 Transformer 的动态路由块稀疏注意力研究与自动化消融验证。',
      default_template: 'pytorch-cu121',
      default_llm_profile: 'qwen4-35b-a3b',
    })

    const proposal = this.createProposal(project.id, {
      title: 'DR-BSA：动态路由块稀疏注意力方案 v1',
      doc_path: 'research/proposals/dr_bsa_v1.md',
      status: 'approved',
    })

    const session = this.createSession(project.id, {
      template: 'pytorch-cu121',
      source_proposal_id: proposal.id,
      gpu_ids: ['0'],
    })

    const storedSession = this.requireSession(session.id)
    const task = this.createTaskRecord(storedSession, 'python train.py --mode baseline --epochs 3', '/workspace')
    this.appendTaskLog(
      task,
      '\x1b[36m[ScientistTwo Container Runtime]\x1b[0m container=' +
        (session.container_id ?? 'sim') +
        ' cwd=/workspace\r\n' +
        'PyTorch 2.3.0+cu121 | CUDA Device 0: Simulated A100-80GB\r\n' +
        'Epoch 1/3 | loss=1.4821 | val_score=0.714 | mem=11.4GB\r\n' +
        'Epoch 2/3 | loss=1.1054 | val_score=0.758 | mem=11.4GB\r\n' +
        'Epoch 3/3 | loss=0.9240 | val_score=0.782 | mem=11.4GB\r\n' +
        '\x1b[32m[Done] Baseline checkpoint saved to checkpoints/baseline.pt (exit=0)\x1b[0m\r\n',
    )
    task.status = 'succeeded'
    task.exit_code = 0
    task.finished_at = nowIso()

    const pipe = this.pipelines.create({
      project_id: project.id,
      title: 'DR-BSA 六阶段自动科研流水线',
      problem_statement:
        '设计一种低显存开销、可泛化的动态路由块稀疏注意力算子，并在 32k 长上下文基准上严格超越 Dense Baseline。',
      execution_mode: 'manual',
      linked_session_id: storedSession.id,
      step_mode: false,
    })
    storedSession.pipeline_run_id = pipe.id
  }

  private handlePipelineContainerAction(sessionId: string, action: ContainerHookAction): void {
    const session = this.sessions.get(sessionId)
    if (!session || session.status !== 'running') return
    if (action.type === 'patch' && action.rel_path && action.content !== undefined) {
      const res = session.workspace.applyPatch(action.rel_path, '', action.content, true)
      this.addTimeline(session.project_id, session.id, 'file_patched', {
        path: res.path,
        commit_sha: res.commit_sha,
        by_role: action.role_id,
      })
      this.schedulePersist()
    } else if (action.type === 'exec' && action.cmd) {
      this.execInSession(session.id, { cmd: action.cmd })
    }
  }

  // -------------------------------------------------------------------------
  // Timeline
  // -------------------------------------------------------------------------
  addTimeline(
    projectId: string,
    sessionId: string | null,
    eventType: string,
    payload: Record<string, unknown>,
  ): TimelineEventView {
    const evt: TimelineEventView = {
      id: newId('ev'),
      project_id: projectId,
      session_id: sessionId,
      event_type: eventType,
      payload,
      created_at: nowIso(),
    }
    this.timeline.unshift(evt)
    if (this.timeline.length > 600) {
      this.timeline.length = 600
    }
    this.schedulePersist()
    return evt
  }

  // -------------------------------------------------------------------------
  // Config: LLM Profiles
  // -------------------------------------------------------------------------
  listProfiles(): LLMProfileView[] {
    return Array.from(this.profiles.values()).map((p) => this.maskProfile(p))
  }

  private maskProfile(p: StoredProfile): LLMProfileView {
    return {
      name: p.name,
      provider: p.provider,
      base_url: p.base_url,
      api_key: p.raw_api_key ? REDACTED_MARKER : '',
      has_api_key: Boolean(p.raw_api_key),
      model: p.model,
      http_proxy: p.http_proxy,
      timeout_sec: p.timeout_sec,
      extra_params: { ...p.extra_params },
    }
  }

  getRawProfile(name: string): StoredProfile | undefined {
    return this.profiles.get(name)
  }

  saveProfile(name: string, payload: LLMProfilePayload): LLMProfileView {
    const cleanName = name.trim()
    if (!cleanName) throw new HttpError(422, 'Profile 名称不能为空')
    const existing = this.profiles.get(cleanName)
    let nextKey = existing?.raw_api_key ?? ''
    if (payload.api_key !== undefined) {
      if (payload.api_key !== REDACTED_MARKER) {
        nextKey = payload.api_key.trim()
      }
    }
    const updated: StoredProfile = {
      name: cleanName,
      provider: payload.provider ?? existing?.provider ?? 'openai',
      base_url: payload.base_url ?? existing?.base_url ?? '',
      api_key: nextKey ? REDACTED_MARKER : '',
      has_api_key: Boolean(nextKey),
      raw_api_key: nextKey,
      model: payload.model ?? existing?.model ?? '',
      http_proxy: payload.http_proxy ?? existing?.http_proxy ?? '',
      timeout_sec: payload.timeout_sec ?? existing?.timeout_sec ?? 120,
      extra_params: payload.extra_params ?? existing?.extra_params ?? {},
    }
    this.profiles.set(cleanName, updated)
    this.schedulePersist()
    return this.maskProfile(updated)
  }

  deleteProfile(name: string): void {
    if (!this.profiles.has(name)) {
      throw new HttpError(404, `LLM Profile 不存在: ${name}`)
    }
    this.profiles.delete(name)
    this.schedulePersist()
  }

  // -------------------------------------------------------------------------
  // Config: Container Templates
  // -------------------------------------------------------------------------
  listTemplates(): ContainerTemplateView[] {
    return Array.from(this.templates.values()).map((t) => this.maskTemplate(t))
  }

  private maskTemplate(t: StoredTemplate): ContainerTemplateView {
    const maskedSecrets: Record<string, string> = {}
    for (const [k, v] of Object.entries(t.raw_secret_env)) {
      maskedSecrets[k] = v ? REDACTED_MARKER : ''
    }
    return {
      name: t.name,
      image: t.image,
      gpu_ids: [...t.gpu_ids],
      shm_size: t.shm_size,
      mem_limit: t.mem_limit,
      timeout_sec: t.timeout_sec,
      shell_prefix: t.shell_prefix,
      default_cwd: t.default_cwd,
      mounts: t.mounts.map((m) => ({ ...m })),
      env: { ...t.env },
      secret_env: maskedSecrets,
    }
  }

  private validateMounts(templateName: string, mounts: MountRule[]): void {
    const violations: Array<{
      template: string
      host_path: string
      container_path: string
      reason: string
    }> = []
    for (const m of mounts) {
      const normalized = m.host_path.trim()
      const allowed = ALLOWED_MOUNT_ROOTS.some(
        (root) => normalized === root || normalized.startsWith(`${root}/`),
      )
      if (!allowed) {
        violations.push({
          template: templateName,
          host_path: m.host_path,
          container_path: m.container_path,
          reason: '宿主机路径不在 mount_whitelist 允许范围内',
        })
      }
    }
    if (violations.length > 0) {
      throw new HttpError(422, {
        message: '挂载路径越界：存在不在白名单内的宿主机路径',
        allowed_roots: ALLOWED_MOUNT_ROOTS,
        violations,
      })
    }
  }

  saveTemplate(name: string, payload: Partial<ContainerTemplateView>): ContainerTemplateView {
    const cleanName = name.trim()
    if (!cleanName) throw new HttpError(422, '模板名称不能为空')
    const existing = this.templates.get(cleanName)
    const mounts = payload.mounts ?? existing?.mounts ?? []
    this.validateMounts(cleanName, mounts)

    const nextSecrets: Record<string, string> = { ...(existing?.raw_secret_env ?? {}) }
    if (payload.secret_env !== undefined) {
      const rebuilt: Record<string, string> = {}
      for (const [k, v] of Object.entries(payload.secret_env)) {
        if (v === REDACTED_MARKER && existing?.raw_secret_env[k] !== undefined) {
          rebuilt[k] = existing.raw_secret_env[k]
        } else {
          rebuilt[k] = v
        }
      }
      Object.keys(nextSecrets).forEach((k) => delete nextSecrets[k])
      Object.assign(nextSecrets, rebuilt)
    }

    const updated: StoredTemplate = {
      name: cleanName,
      image: payload.image ?? existing?.image ?? 'python:3.11-slim',
      gpu_ids: payload.gpu_ids ?? existing?.gpu_ids ?? [],
      shm_size: payload.shm_size ?? existing?.shm_size ?? '16g',
      mem_limit: payload.mem_limit !== undefined ? payload.mem_limit : (existing?.mem_limit ?? null),
      timeout_sec: payload.timeout_sec ?? existing?.timeout_sec ?? 3600,
      shell_prefix: payload.shell_prefix ?? existing?.shell_prefix ?? '',
      default_cwd: payload.default_cwd ?? existing?.default_cwd ?? '/workspace',
      mounts: mounts.map((m) => ({ ...m })),
      env: payload.env ?? existing?.env ?? {},
      secret_env: {},
      raw_secret_env: nextSecrets,
    }
    this.templates.set(cleanName, updated)
    this.schedulePersist()
    return this.maskTemplate(updated)
  }

  deleteTemplate(name: string): void {
    if (!this.templates.has(name)) {
      throw new HttpError(404, `容器模板不存在: ${name}`)
    }
    this.templates.delete(name)
    this.schedulePersist()
  }

  // -------------------------------------------------------------------------
  // Agent Model Bindings & Per-Role Prompt/Param Tuning
  // -------------------------------------------------------------------------
  getGlobalBindingsRecord(): Record<string, string | null> {
    const out: Record<string, string | null> = {}
    for (const [k, v] of this.agentBindings.entries()) {
      out[k] = v
    }
    return out
  }

  getGlobalRoleParamsRecord(): Record<string, Partial<AgentRoleParamConfig>> {
    const out: Record<string, Partial<AgentRoleParamConfig>> = {}
    for (const [k, v] of this.roleParams.entries()) {
      out[k] = { ...v }
    }
    return out
  }

  resolveRoleExecution(
    roleId: string,
    overrides: Record<string, string | null> = {},
    promptOverrides: Record<string, Partial<AgentRoleParamConfig>> = {},
  ): ResolvedRoleExecution {
    const role = ROLE_MAP.get(roleId)
    let profileName: string | null = null
    let source: AgentModelSource = 'unbound'

    const sessionOverride = overrides[roleId]
    if (sessionOverride && this.profiles.has(sessionOverride)) {
      profileName = sessionOverride
      source = 'session_override'
    } else if (this.agentBindings.has(roleId)) {
      const bound = this.agentBindings.get(roleId) ?? null
      if (bound && this.profiles.has(bound)) {
        profileName = bound
        source = 'global_default'
      }
    } else if (this.agentBindings.has(DEFAULT_BINDING_KEY)) {
      const fallback = this.agentBindings.get(DEFAULT_BINDING_KEY) ?? null
      if (fallback && this.profiles.has(fallback)) {
        profileName = fallback
        source = 'fallback'
      }
    } else {
      const first = this.profiles.keys().next().value as string | undefined
      if (first) {
        profileName = first
        source = 'fallback'
      }
    }

    const profile = profileName ? this.profiles.get(profileName) : undefined
    const globalParam = this.roleParams.get(roleId)
    const sessionParam = promptOverrides[roleId]

    const defaultPrompt = role?.default_system_prompt ?? `你是 ${roleId}。`
    const defaultTemp = role?.default_temperature ?? 0.2
    const defaultTokens = role?.default_max_tokens ?? 2048

    const systemPrompt =
      sessionParam?.system_prompt ?? globalParam?.system_prompt ?? defaultPrompt
    const temperature =
      sessionParam?.temperature ?? globalParam?.temperature ?? defaultTemp
    const maxTokens =
      sessionParam?.max_tokens ?? globalParam?.max_tokens ?? defaultTokens

    const promptOverridden = Boolean(
      (sessionParam?.system_prompt && sessionParam.system_prompt !== defaultPrompt) ||
        (globalParam?.system_prompt && globalParam.system_prompt !== defaultPrompt) ||
        sessionParam?.temperature !== undefined ||
        globalParam?.temperature !== undefined ||
        sessionParam?.max_tokens !== undefined ||
        globalParam?.max_tokens !== undefined,
    )

    const binding: AgentRoleBindingView = {
      role_id: roleId,
      display_name: role?.display_name ?? roleId,
      stage: role?.stage ?? 1,
      group: (role?.group ?? 'ideation') as AgentGroupKey,
      llm_profile_name: profile?.name ?? null,
      model: profile?.model ?? '',
      provider: profile?.provider ?? '',
      has_api_key: Boolean(profile?.raw_api_key),
      source,
      system_prompt: systemPrompt,
      temperature,
      max_tokens: maxTokens,
      prompt_overridden: promptOverridden,
    }

    const llmConfig: LlmCallConfig | null = profile
      ? {
          provider: profile.provider,
          base_url: profile.base_url,
          api_key: profile.raw_api_key,
          model: profile.model,
          timeout_sec: profile.timeout_sec,
          extra_params: profile.extra_params,
        }
      : null

    return { binding, llmConfig }
  }

  resolveAgentModel(
    roleId: string,
    overrides: Record<string, string | null> = {},
    promptOverrides: Record<string, Partial<AgentRoleParamConfig>> = {},
  ): AgentRoleBindingView {
    return this.resolveRoleExecution(roleId, overrides, promptOverrides).binding
  }

  updateGlobalBindings(payload: {
    bindings?: Record<string, string | null> | null
    group_bindings?: Record<string, string | null> | null
    role_params?: Record<string, Partial<AgentRoleParamConfig> | null> | null
    replace?: boolean
  }): void {
    if (payload.replace) {
      this.agentBindings.clear()
    }
    if (payload.group_bindings) {
      for (const [groupKey, profileName] of Object.entries(payload.group_bindings)) {
        const group = AGENT_GROUP_VIEWS.find((g) => g.key === groupKey)
        if (!group) throw new HttpError(422, `未知分组: ${groupKey}`)
        if (profileName && !this.profiles.has(profileName)) {
          throw new HttpError(422, `LLM Profile 不存在: ${profileName}`)
        }
        for (const roleId of group.role_ids) {
          if (profileName) this.agentBindings.set(roleId, profileName)
          else this.agentBindings.delete(roleId)
        }
      }
    }
    if (payload.bindings) {
      for (const [key, profileName] of Object.entries(payload.bindings)) {
        if (key !== DEFAULT_BINDING_KEY && !ROLE_MAP.has(key)) {
          throw new HttpError(422, `未注册的子 Agent 角色: ${key}`)
        }
        if (profileName && !this.profiles.has(profileName)) {
          throw new HttpError(422, `LLM Profile 不存在: ${profileName}`)
        }
        if (profileName) this.agentBindings.set(key, profileName)
        else this.agentBindings.delete(key)
      }
    }
    if (payload.role_params) {
      for (const [roleId, paramPatch] of Object.entries(payload.role_params)) {
        if (!ROLE_MAP.has(roleId)) {
          throw new HttpError(422, `未注册的子 Agent 角色: ${roleId}`)
        }
        if (paramPatch === null) {
          this.roleParams.delete(roleId)
        } else {
          const prev = this.roleParams.get(roleId) ?? {}
          const next: Partial<AgentRoleParamConfig> = { ...prev }
          if (paramPatch.system_prompt !== undefined) next.system_prompt = paramPatch.system_prompt
          if (paramPatch.temperature !== undefined) {
            next.temperature = Math.max(0, Math.min(2, Number(paramPatch.temperature)))
          }
          if (paramPatch.max_tokens !== undefined) {
            next.max_tokens = Math.max(128, Math.min(32768, Math.round(Number(paramPatch.max_tokens))))
          }
          this.roleParams.set(roleId, next)
        }
      }
    }
    this.schedulePersist()
  }

  // -------------------------------------------------------------------------
  // Projects & Proposals
  // -------------------------------------------------------------------------
  createProject(payload: {
    name: string
    description?: string
    default_template?: string | null
    default_llm_profile?: string | null
  }): ProjectDetailResponse {
    const cleanName = payload.name.trim()
    if (!cleanName) throw new HttpError(422, '项目名称不能为空')
    const id = newId('proj')
    const now = nowIso()
    const rootPath = `./data/projects/${id}`
    const researchWorkspace = new VirtualFileWorkspace(`${rootPath}/research`, {
      'README.md':
        `# ${cleanName}\n\n` +
        `${payload.description || '科研自动化实验调研工作区。'}\n\n` +
        '## 目录结构\n- `proposals/`：研究方案与假设文档\n- `notes/`：文献调研与实验记录\n',
      'proposals/dr_bsa_v1.md':
        '# 动态路由块稀疏注意力 (DR-BSA)\n\n' +
        '## 1. 核心假设\n在 32k 长序列推理中，通过轻量级路由头动态选择 Top-K 注意力块，可在保持 >99% 全注意力精度的同时降低 60% 显存占用。\n\n' +
        '## 2. 评测指标\n- Primary Metric: `val_score` (LongBench / RULER 平均分)\n- Efficiency: 峰值显存 (GB) 与吞吐量 (tokens/s)\n',
      'notes/literature_notes.md':
        '# 文献笔记\n\n' +
        '- FlashAttention-2: IO-aware exact attention，但时间复杂度仍为 O(N^2)。\n' +
        '- Sliding Window / Sink Attention: 固定稀疏模式在跨段落检索任务上掉点明显。\n',
    })

    const stored: StoredProject = {
      id,
      name: cleanName,
      description: payload.description ?? '',
      default_template: payload.default_template ?? null,
      default_llm_profile: payload.default_llm_profile ?? null,
      root_path: rootPath,
      created_at: now,
      updated_at: now,
      researchWorkspace,
    }
    this.projects.set(id, stored)
    this.addTimeline(id, null, 'project_created', { name: cleanName })
    this.schedulePersist()
    return this.toProjectDetail(stored)
  }

  toProjectView(p: StoredProject): ProjectView {
    return {
      id: p.id,
      name: p.name,
      description: p.description,
      default_template: p.default_template,
      default_llm_profile: p.default_llm_profile,
      root_path: p.root_path,
      created_at: p.created_at,
      updated_at: p.updated_at,
    }
  }

  toProjectDetail(p: StoredProject): ProjectDetailResponse {
    return {
      ...this.toProjectView(p),
      workspace: {
        research_root: `${p.root_path}/research`,
        experiments_root: `${p.root_path}/experiments`,
        directories: ['research', 'research/proposals', 'research/notes', 'experiments'],
      },
    }
  }

  requireProject(projectId: string): StoredProject {
    const found = this.projects.get(projectId)
    if (!found) throw new HttpError(404, `项目不存在: ${projectId}`)
    return found
  }

  createProposal(
    projectId: string,
    payload: { title: string; doc_path?: string; status?: string },
  ): ProposalView {
    this.requireProject(projectId)
    const id = newId('prop')
    const proposal: ProposalView = {
      id,
      project_id: projectId,
      title: payload.title.trim() || '未命名方案',
      doc_path: payload.doc_path?.trim() || `research/proposals/${id}.md`,
      status: payload.status || 'draft',
      created_at: nowIso(),
    }
    this.proposals.set(id, proposal)
    this.addTimeline(projectId, null, 'proposal_created', {
      proposal_id: id,
      title: proposal.title,
    })
    this.schedulePersist()
    return proposal
  }

  updateProposal(
    projectId: string,
    proposalId: string,
    payload: { title?: string; doc_path?: string; status?: string },
  ): ProposalView {
    const proposal = this.proposals.get(proposalId)
    if (!proposal || proposal.project_id !== projectId) {
      throw new HttpError(404, `方案不存在: ${proposalId}`)
    }
    if (payload.title !== undefined) proposal.title = payload.title
    if (payload.doc_path !== undefined) proposal.doc_path = payload.doc_path
    if (payload.status !== undefined) proposal.status = payload.status
    this.addTimeline(projectId, null, 'proposal_updated', {
      proposal_id: proposalId,
      status: proposal.status,
    })
    this.schedulePersist()
    return proposal
  }

  // -------------------------------------------------------------------------
  // Sessions & GPU Leases
  // -------------------------------------------------------------------------
  private assertGpusAvailable(gpuIds: string[]): void {
    if (gpuIds.length === 0) return
    const leases = this.getGpuLeases()
    const conflicts = gpuIds.filter((gid) => Boolean(leases.owners[gid]))
    if (conflicts.length > 0) {
      const owners = conflicts.map((gid) => `GPU ${gid} (已被 ${leases.owners[gid]} 占用)`).join('，')
      throw new HttpError(409, `GPU 占卡冲突：${owners}。请改选空闲显卡或先停止占用容器。`)
    }
  }

  createSession(projectId: string, payload: SessionCreateRequest): SessionDetailResponse {
    const project = this.requireProject(projectId)
    const tplName = payload.template || project.default_template || 'pytorch-cu121'
    const tpl = this.templates.get(tplName) ?? this.templates.values().next().value
    const gpuIds = payload.gpu_ids ?? tpl?.gpu_ids ?? []
    this.assertGpusAvailable(gpuIds)

    const id = newId('exp')
    const now = nowIso()
    const effectiveConfig: EffectiveConfigView = {
      image: payload.image || tpl?.image || 'python:3.11-slim',
      gpu_ids: [...gpuIds],
      shm_size: tpl?.shm_size ?? '16g',
      mem_limit: tpl?.mem_limit ?? null,
      timeout_sec: tpl?.timeout_sec ?? 3600,
      shell_prefix: payload.shell_prefix ?? tpl?.shell_prefix ?? '',
      default_cwd: tpl?.default_cwd ?? '/workspace',
      mounts: tpl?.mounts ?? [],
      env: { ...(tpl?.env ?? {}), ...(payload.env ?? {}) },
    }

    const workspacePath = `${project.root_path}/experiments/${id}`
    const workspace = new VirtualFileWorkspace(workspacePath, {
      'train.py':
        'import argparse\n\n' +
        'def main():\n' +
        '    parser = argparse.ArgumentParser()\n' +
        '    parser.add_argument("--mode", default="dr_bsa")\n' +
        '    parser.add_argument("--epochs", type=int, default=3)\n' +
        '    args = parser.parse_args()\n' +
        '    print(f"Running {args.mode} for {args.epochs} epochs...")\n' +
        '    for ep in range(1, args.epochs + 1):\n' +
        '        score = 0.78 + ep * 0.028\n' +
        '        print(f"Epoch {ep}/{args.epochs} | val_score={score:.4f}")\n\n' +
        'if __name__ == "__main__":\n' +
        '    main()\n',
      'model/sparse_router.py':
        'class DynamicBlockRouter:\n' +
        '    """动态路由块稀疏注意力路由器（实验原型）"""\n\n' +
        '    def __init__(self, block_size: int = 64, top_k: int = 8, temperature: float = 1.0):\n' +
        '        self.block_size = block_size\n' +
        '        self.top_k = top_k\n' +
        '        self.temperature = temperature\n\n' +
        '    def select_blocks(self, scores):\n' +
        '        return sorted(range(len(scores)), key=lambda i: scores[i], reverse=True)[: self.top_k]\n',
      'configs/exp.yaml':
        'model: dr_bsa_v1\nblock_size: 64\ntop_k: 8\nlr: 3.0e-4\nbatch_size: 16\n',
    })

    const stored: StoredSession = {
      id,
      project_id: projectId,
      source_proposal_id: payload.source_proposal_id ?? null,
      parent_exp_id: payload.parent_exp_id ?? null,
      pipeline_run_id: payload.pipeline_run_id ?? null,
      container_id: `scs_${id.slice(-8)}_${crypto.randomBytes(3).toString('hex')}`,
      status: 'running',
      workspace_path: workspacePath,
      created_at: now,
      updated_at: now,
      effective_config: effectiveConfig,
      gpu_ids: [...gpuIds],
      allow_shell: true,
      workspace,
    }
    this.sessions.set(id, stored)
    this.addTimeline(projectId, id, 'session_started', {
      session_id: id,
      image: effectiveConfig.image,
      gpu_ids: gpuIds,
    })
    this.schedulePersist()
    return this.toSessionDetail(stored)
  }

  createPipelineWithContainerBinding(
    projectId: string,
    body: PipelineCreateRequest,
  ): PipelineDetailResponse {
    this.requireProject(projectId)
    const title = String(body.title ?? '').trim()
    if (!title) {
      throw new HttpError(422, '流水线标题不能为空')
    }

    let linkedSessionId: string | null = null
    let createdSession: StoredSession | null = null
    const binding = body.container_binding

    if (binding?.mode === 'bind_existing' && binding.existing_session_id) {
      const existing = this.requireSession(binding.existing_session_id)
      if (existing.project_id !== projectId) {
        throw new HttpError(422, '所选容器会话不属于当前项目')
      }
      linkedSessionId = existing.id
    } else if (binding?.mode === 'auto_create') {
      const detail = this.createSession(projectId, {
        template: binding.template ?? undefined,
        image: binding.image ?? undefined,
        gpu_ids: binding.gpu_ids ?? undefined,
      })
      linkedSessionId = detail.id
      createdSession = this.requireSession(detail.id)
    }

    const pipe = this.pipelines.create({
      project_id: projectId,
      title,
      problem_statement: String(body.problem_statement ?? ''),
      execution_mode: body.execution_mode === 'manual' ? 'manual' : 'auto',
      step_mode: Boolean(body.step_mode),
      linked_session_id: linkedSessionId,
      budget_config: body.budget_config ?? null,
      agent_model_overrides: body.agent_model_overrides ?? null,
      prompt_overrides: body.prompt_overrides ?? null,
      stub_script: body.stub_script ?? null,
    })

    if (linkedSessionId) {
      const sess = createdSession ?? this.requireSession(linkedSessionId)
      sess.pipeline_run_id = pipe.id
      sess.updated_at = nowIso()
    }

    this.schedulePersist()
    return this.pipelines.toDetail(pipe, this.getGlobalBindingsRecord())
  }

  requireSession(sessionId: string): StoredSession {
    const found = this.sessions.get(sessionId)
    if (!found) throw new HttpError(404, `实验会话不存在: ${sessionId}`)
    return found
  }

  toSessionView(s: StoredSession): SessionView {
    return {
      id: s.id,
      project_id: s.project_id,
      source_proposal_id: s.source_proposal_id,
      parent_exp_id: s.parent_exp_id,
      pipeline_run_id: s.pipeline_run_id,
      container_id: s.container_id,
      status: s.status,
      workspace_path: s.workspace_path,
      created_at: s.created_at,
      updated_at: s.updated_at,
    }
  }

  toSessionDetail(s: StoredSession): SessionDetailResponse {
    return {
      ...this.toSessionView(s),
      effective_config: { ...s.effective_config },
      workspace: {
        path: s.workspace_path,
        files_count: s.workspace.listRawFiles().length,
      },
      gpu_ids: [...s.gpu_ids],
      allow_shell: s.allow_shell,
    }
  }

  stopSession(sessionId: string, removeContainer = false, keepWorkspace = true): SessionStopResponse {
    const session = this.requireSession(sessionId)
    const released = [...session.gpu_ids]
    session.gpu_ids = []
    session.status = 'stopped'
    session.updated_at = nowIso()
    if (removeContainer) {
      session.container_id = null
    }
    this.addTimeline(session.project_id, session.id, 'session_stopped', {
      session_id: session.id,
      released_gpus: released,
    })
    this.schedulePersist()
    return {
      session_id: session.id,
      status: session.status,
      container_id: session.container_id,
      released_gpus: released,
      workspace_kept: keepWorkspace,
    }
  }

  deleteSession(sessionId: string): SessionStopResponse {
    const result = this.stopSession(sessionId, true, false)
    this.sessions.delete(sessionId)
    for (const run of this.pipelines.listAll()) {
      if (run.linked_session_id === sessionId) {
        run.linked_session_id = null
      }
    }
    this.schedulePersist()
    return result
  }

  getGpuLeases(): GpuLeaseView {
    const owners: Record<string, string> = {}
    const ownerPipelines: Record<string, string | null> = {}
    const leases: Record<string, string[]> = {}
    for (const s of this.sessions.values()) {
      if (s.status === 'running' && s.gpu_ids.length > 0) {
        leases[s.id] = [...s.gpu_ids]
        for (const gpu of s.gpu_ids) {
          owners[gpu] = s.id
          ownerPipelines[gpu] = s.pipeline_run_id ?? null
        }
      }
    }

    const baseDevices = [
      { id: '0', name: 'NVIDIA A100-SXM4-80GB', memory_gb: 80 },
      { id: '1', name: 'NVIDIA A100-SXM4-80GB', memory_gb: 80 },
      { id: '2', name: 'NVIDIA A100-SXM4-80GB', memory_gb: 80 },
      { id: '3', name: 'NVIDIA A100-SXM4-80GB', memory_gb: 80 },
    ]
    const devices: GpuDeviceView[] = baseDevices.map((d) => ({
      id: d.id,
      name: d.name,
      memory_gb: d.memory_gb,
      busy: Boolean(owners[d.id]),
      owner_session_id: owners[d.id] ?? null,
      owner_pipeline_id: ownerPipelines[d.id] ?? null,
    }))

    return {
      enabled: true,
      owners,
      leases,
      devices,
      device_count: devices.length,
    }
  }

  // -------------------------------------------------------------------------
  // Command Execution & Streaming Logs
  // -------------------------------------------------------------------------
  createTaskRecord(session: StoredSession, command: string, cwd: string): StoredTask {
    const id = newId('task')
    const now = nowIso()
    const task: StoredTask = {
      id,
      session_id: session.id,
      project_id: session.project_id,
      command,
      cwd,
      status: 'running',
      exit_code: null,
      log_path: `${session.workspace_path ?? '/workspace'}/.logs/${id}.log`,
      pgid: 10000 + Math.floor(Math.random() * 40000),
      started_at: now,
      finished_at: null,
      created_at: now,
      logChunks: [],
      logSize: 0,
      listeners: new Set(),
      timer: null,
    }
    this.tasks.set(id, task)
    return task
  }

  appendTaskLog(task: StoredTask, text: string): void {
    const buf = Buffer.from(text, 'utf-8')
    task.logChunks.push(buf)
    task.logSize += buf.length
    task.listeners.forEach((fn) => fn())
  }

  getTaskLogBuffer(task: StoredTask): Buffer {
    return Buffer.concat(task.logChunks)
  }

  private buildSimulatedLines(session: StoredSession, cmd: string, cwd: string): string[] {
    const trimmed = cmd.trim()
    const lines: string[] = [`\x1b[38;5;244m[${cwd}] $ ${trimmed}\x1b[0m\r\n`]
    if (trimmed === 'pwd') {
      lines.push(`${cwd}\r\n`)
    } else if (trimmed.startsWith('ls')) {
      const files = session.workspace.listRawFiles()
      lines.push((files.length ? files.join('\r\n') : '(empty workspace)') + '\r\n')
    } else if (trimmed.startsWith('echo ')) {
      lines.push(trimmed.slice(5).replace(/^['"]|['"]$/g, '') + '\r\n')
    } else if (trimmed === 'env') {
      const env = session.effective_config.env ?? {}
      for (const [k, v] of Object.entries(env)) {
        lines.push(`${k}=${v}\r\n`)
      }
      lines.push(`CUDA_VISIBLE_DEVICES=${session.gpu_ids.join(',') || 'none'}\r\n`)
    } else if (trimmed.startsWith('nvidia-smi')) {
      lines.push('+-----------------------------------------------------------------------------+\r\n')
      lines.push('| NVIDIA-SMI 550.54 (Container GPU View)        CUDA Version: 12.1            |\r\n')
      const gpus = session.gpu_ids.length ? session.gpu_ids : ['none']
      for (const gid of gpus) {
        lines.push(`| GPU ${gid}: NVIDIA A100-SXM4-80GB | Mem: 11420MiB / 81920MiB | Util: 42%      |\r\n`)
      }
      lines.push('+-----------------------------------------------------------------------------+\r\n')
    } else if (trimmed.startsWith('cat ')) {
      const target = trimmed.slice(4).trim()
      try {
        const view = session.workspace.viewFile(target, 1, 200)
        lines.push(view.content.replace(/\n/g, '\r\n') + '\r\n')
      } catch {
        lines.push(`cat: ${target}: No such file or directory\r\n`)
      }
    } else if (trimmed.includes('python') || trimmed.includes('pytest')) {
      lines.push('Initializing container Python 3.11 environment...\r\n')
      lines.push('Loaded workspace config: configs/exp.yaml\r\n')
      lines.push('Step 1/3 | loss=1.204 | val_score=0.812\r\n')
      lines.push('Step 2/3 | loss=0.985 | val_score=0.847\r\n')
      lines.push('Step 3/3 | loss=0.842 | val_score=0.871\r\n')
      lines.push('\x1b[32mCompleted successfully (exit_code=0)\x1b[0m\r\n')
    } else {
      lines.push(`[container:${session.container_id ?? 'sim'}] Executed command in container sandbox.\r\n`)
      lines.push('\x1b[32mDone (exit_code=0)\x1b[0m\r\n')
    }
    return lines
  }

  execInSession(
    sessionId: string,
    payload: { cmd: string; cwd?: string; wait_ms?: number },
  ): TaskSnapshot {
    const session = this.requireSession(sessionId)
    if (session.status !== 'running') {
      throw new HttpError(409, `会话当前状态为 ${session.status}，无法执行命令`)
    }
    const cwd = payload.cwd || session.effective_config.default_cwd || '/workspace'
    const task = this.createTaskRecord(session, payload.cmd, cwd)
    this.addTimeline(session.project_id, session.id, 'exec_started', {
      task_id: task.id,
      command: payload.cmd,
      cwd,
    })

    const lines = this.buildSimulatedLines(session, payload.cmd, cwd)
    let index = 0
    const emitNext = () => {
      if (task.status !== 'running') return
      if (index < lines.length) {
        this.appendTaskLog(task, lines[index])
        index += 1
        task.timer = setTimeout(emitNext, 140)
      } else {
        task.timer = null
        task.status = 'succeeded'
        task.exit_code = 0
        task.finished_at = nowIso()
        task.listeners.forEach((fn) => fn())
        this.addTimeline(session.project_id, session.id, 'exec_finished', {
          task_id: task.id,
          command: task.command,
          status: task.status,
          exit_code: task.exit_code,
        })
        this.schedulePersist()
      }
    }

    if (lines.length > 0) {
      this.appendTaskLog(task, lines[0])
      index = 1
    }
    task.timer = setTimeout(emitNext, 160)

    return this.toTaskSnapshot(task)
  }

  toTaskView(task: StoredTask): ExecTaskView {
    return {
      id: task.id,
      session_id: task.session_id,
      command: task.command,
      cwd: task.cwd,
      status: task.status,
      exit_code: task.exit_code,
      log_path: task.log_path,
      pgid: task.pgid,
      started_at: task.started_at,
      finished_at: task.finished_at,
      created_at: task.created_at,
    }
  }

  toTaskSnapshot(task: StoredTask): TaskSnapshot {
    const full = this.getTaskLogBuffer(task)
    const tail = full.subarray(Math.max(0, full.length - 4096)).toString('utf-8')
    return {
      task_id: task.id,
      session_id: task.session_id,
      project_id: task.project_id,
      command: task.command,
      cwd: task.cwd,
      status: task.status,
      exit_code: task.exit_code,
      pgid: task.pgid,
      log_path: task.log_path,
      next_offset: full.length,
      tail,
      started_at: task.started_at,
      finished_at: task.finished_at,
    }
  }

  killTask(taskId: string): TaskKillResult {
    const task = this.tasks.get(taskId)
    if (!task) throw new HttpError(404, `任务不存在: ${taskId}`)
    if (task.timer) {
      clearTimeout(task.timer)
      task.timer = null
    }
    const wasRunning = task.status === 'running'
    if (wasRunning) {
      task.status = 'killed'
      task.exit_code = -15
      task.finished_at = nowIso()
      this.appendTaskLog(task, '\r\n\x1b[31m[SIGTERM] Task terminated by user.\x1b[0m\r\n')
      this.schedulePersist()
    }
    return {
      task_id: task.id,
      status: task.status,
      exit_code: task.exit_code,
      pgid: task.pgid,
      terminated: wasRunning,
      signal: wasRunning ? 'SIGTERM' : null,
      reason: wasRunning ? '已向进程组发送 SIGTERM' : '任务已处于终态',
    }
  }

  readTaskLogs(taskId: string, offset = 0, limit = 1024 * 1024): TaskLogsResponse {
    const task = this.tasks.get(taskId)
    if (!task) throw new HttpError(404, `任务不存在: ${taskId}`)
    const full = this.getTaskLogBuffer(task)
    const safeOffset = Math.max(0, Math.min(offset, full.length))
    const end = Math.min(full.length, safeOffset + Math.max(1, limit))
    const slice = full.subarray(safeOffset, end).toString('utf-8')
    const isTerminal = task.status !== 'running' && task.status !== 'pending'
    return {
      task_id: task.id,
      status: task.status,
      exit_code: task.exit_code,
      log_path: task.log_path,
      data: slice,
      offset: safeOffset,
      next_offset: end,
      eof: isTerminal && end >= full.length,
      size: full.length,
    }
  }

  getAllRoleBindings(
    overrides: Record<string, string | null> = {},
    promptOverrides: Record<string, Partial<AgentRoleParamConfig>> = {},
  ): AgentRoleBindingView[] {
    return AGENT_ROLES.map((role) =>
      this.resolveAgentModel(role.role_id, overrides, promptOverrides),
    )
  }

  markDirty(): void {
    this.schedulePersist()
  }
}
