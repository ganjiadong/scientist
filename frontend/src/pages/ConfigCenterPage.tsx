import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  Bot,
  Boxes,
  CheckCircle2,
  Copy,
  Cpu,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  KeyRound,
  Loader2,
  Plus,
  Power,
  PowerOff,
  RefreshCw,
  RotateCcw,
  Save,
  Settings2,
  Shield,
  ShieldCheck,
  ShieldOff,
  Sliders,
  Terminal,
  Trash2,
  XCircle,
} from 'lucide-react'

import {
  deleteLlmProfile,
  deleteTemplate,
  duplicateLlmProfile,
  fetchAgentRoles,
  fetchContainerBaseline,
  fetchGpuLeases,
  fetchRunnerConfig,
  fetchSecurityPolicy,
  fetchStorageLayout,
  listLlmProfiles,
  listTemplates,
  probeLlmProfile,
  saveAgentModelBindings,
  saveContainerBaseline,
  saveLlmProfile,
  saveRunnerConfig,
  saveTemplate,
  setLlmProfileEnabled,
  testLlmProfile,
  updateSecurityPolicy,
} from '../api'
import { errorText } from '../api/client'
import type {
  AgentGroupKey,
  AgentRoleListResponse,
  AgentRoleParamConfig,
  AgentRunnerConfigStateView,
  AgentRunnerConfigView,
  ContainerBaselineConfig,
  ContainerTemplateView,
  GpuLeaseView,
  LLMProfileView,
  LlmProbeResponse,
  LlmTestResponse,
  SecurityPolicyView,
  StorageLayoutView,
} from '../api/types'
import EnvEditor from '../components/EnvEditor'
import Modal from '../components/Modal'
import type { ToastApi } from '../components/Toast'
import RoleRunnerBinding from '../components/RoleRunnerBinding'
import RunnerConfigPanel from '../components/RunnerConfigPanel'
import CliRuntimeStatusCard from '../components/CliRuntimeStatusCard'
import { cx, formatTime } from '../lib/format'

export interface ConfigCenterPageProps {
  toast: ToastApi
  onConfigChanged: () => void
}

type Tab = 'llm' | 'runners' | 'templates' | 'agents' | 'security'

/** 本地模型快捷预设（点击只填 provider + base_url，不动已填的名称） */
const LOCAL_MODEL_PRESETS: Array<{ label: string; provider: string; base_url: string; hint: string }> = [
  {
    label: 'vLLM 本地',
    provider: 'openai',
    base_url: 'http://127.0.0.1:8000/v1',
    hint: 'vLLM OpenAI 兼容服务（默认端口 8000）',
  },
  {
    label: 'Ollama 本地',
    provider: 'openai',
    base_url: 'http://127.0.0.1:11434/v1',
    hint: 'Ollama OpenAI 兼容接口（默认端口 11434）',
  },
  {
    label: 'LM Studio',
    provider: 'openai',
    base_url: 'http://127.0.0.1:1234/v1',
    hint: 'LM Studio 本地服务（默认端口 1234）',
  },
  {
    label: 'SGLang 本地',
    provider: 'openai',
    base_url: 'http://127.0.0.1:30000/v1',
    hint: 'SGLang OpenAI 兼容服务（默认端口 30000）',
  },
]

interface LlmDraft {
  name: string
  provider: string
  base_url: string
  api_key: string
  model: string
  http_proxy: string
  timeout_sec: number
  /** context_window 输入（字符串草稿，留空 = 自动探测 / 默认 128000 → 不提交该字段） */
  contextWindowText: string
  /** max_tokens 输入（字符串草稿，留空 = 自动（窗口余量）→ 提交 null） */
  maxTokensText: string
  extraParamsText: string
  enabled: boolean
}

interface TemplateDraft {
  name: string
  image: string
  gpu_ids: string
  shm_size: string
  mem_limit: string
  timeout_sec: number
  shell_prefix: string
  default_cwd: string
  env: Record<string, string>
  secret_env: Record<string, string>
}

const EMPTY_LLM: LlmDraft = {
  name: '',
  provider: 'openai',
  base_url: 'https://mobius.sea-group.org/v1',
  api_key: '',
  model: '',
  http_proxy: '',
  timeout_sec: 120,
  contextWindowText: '',
  maxTokensText: '',
  extraParamsText: '{"temperature": 0.2}',
  enabled: true,
}

const EMPTY_TEMPLATE: TemplateDraft = {
  name: '',
  image: '',
  gpu_ids: '',
  shm_size: '16g',
  mem_limit: '',
  timeout_sec: 3600,
  shell_prefix: '',
  default_cwd: '/workspace',
  env: {},
  secret_env: {},
}

function llmToDraft(profile: LLMProfileView): LlmDraft {
  return {
    name: profile.name,
    provider: profile.provider,
    base_url: profile.base_url,
    api_key: profile.api_key,
    model: profile.model,
    http_proxy: profile.http_proxy,
    timeout_sec: profile.timeout_sec,
    contextWindowText: profile.context_window == null ? '' : String(profile.context_window),
    maxTokensText: profile.max_tokens == null ? '' : String(profile.max_tokens),
    extraParamsText: JSON.stringify(profile.extra_params ?? {}, null, 2),
    enabled: profile.enabled !== false,
  }
}

/** max_tokens 输入解析：留空 → null（自动：窗口余量）；非法 → 内联错误文案 */
function parseMaxTokensInput(text: string): { value: number | null; error: string | null } {
  const trimmed = text.trim()
  if (!trimmed) return { value: null, error: null }
  const invalid = 'max_tokens 需为正整数（≥ 1，仅数字）'
  if (!/^\d+$/.test(trimmed)) return { value: null, error: invalid }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 1) return { value: null, error: invalid }
  if (parsed > 4_000_000) return { value: null, error: 'max_tokens 不能超过 4000000' }
  return { value: parsed, error: null }
}

/** context_window 输入解析：留空 → undefined（保存时由后端自动探测回填）；非法 → 内联错误文案 */
function parseContextWindowInput(text: string): { value: number | undefined; error: string | null } {
  const trimmed = text.trim()
  if (!trimmed) return { value: undefined, error: null }
  const invalid = 'context_window 需为正整数（≥ 1，仅数字）'
  if (!/^\d+$/.test(trimmed)) return { value: undefined, error: invalid }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < 1) return { value: undefined, error: invalid }
  if (parsed > 4_000_000) return { value: undefined, error: 'context_window 不能超过 4000000' }
  return { value: parsed, error: null }
}

/** 列表展示文案：未设置显示「out 自动」 */
function formatMaxTokensLabel(maxTokens: number | null | undefined): string {
  return maxTokens == null ? 'out 自动' : `out ${maxTokens}`
}

function templateToDraft(template: ContainerTemplateView): TemplateDraft {
  return {
    name: template.name,
    image: template.image,
    gpu_ids: template.gpu_ids.join(','),
    shm_size: template.shm_size,
    mem_limit: template.mem_limit ?? '',
    timeout_sec: template.timeout_sec,
    shell_prefix: template.shell_prefix,
    default_cwd: template.default_cwd,
    env: { ...template.env },
    secret_env: { ...template.secret_env },
  }
}

export function ConfigCenterPage({ toast, onConfigChanged }: ConfigCenterPageProps) {
  const [tab, setTab] = useState<Tab>('llm')
  const [profiles, setProfiles] = useState<LLMProfileView[]>([])
  const [templates, setTemplates] = useState<ContainerTemplateView[]>([])
  const [gpuLeases, setGpuLeases] = useState<GpuLeaseView | null>(null)
  const [storageLayout, setStorageLayout] = useState<StorageLayoutView | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [llmDraft, setLlmDraft] = useState<LlmDraft>(EMPTY_LLM)
  const [llmIsNew, setLlmIsNew] = useState(true)
  const [showKey, setShowKey] = useState(false)
  const [testingLlm, setTestingLlm] = useState(false)
  const [testResult, setTestResult] = useState<LlmTestResponse | null>(null)
  const [togglingProfile, setTogglingProfile] = useState(false)
  const [probingLlm, setProbingLlm] = useState(false)
  const [probeResult, setProbeResult] = useState<LlmProbeResponse | null>(null)

  /** context_window / max_tokens 输入实时校验（无额外状态：直接由草稿字符串派生） */
  const contextWindowParsed = parseContextWindowInput(llmDraft.contextWindowText)
  const maxTokensParsed = parseMaxTokensInput(llmDraft.maxTokensText)

  /** 探测返回的模型列表不含当前 Model ID 时给黄色提示（不阻塞保存） */
  const probeModelMismatch = useMemo(() => {
    const model = llmDraft.model.trim().toLowerCase()
    const models = probeResult?.models ?? []
    if (!probeResult || !model || models.length === 0) return null
    return models.some((item) => item.toLowerCase() === model) ? null : models
  }, [probeResult, llmDraft.model])

  /** 当前编辑端点对应的服务端视图（详情里展示 ctx / out，复制后自动沿用） */
  const selectedLlmProfile = useMemo(
    () => profiles.find((item) => item.name === llmDraft.name) ?? null,
    [profiles, llmDraft.name],
  )

  const [dupSourceName, setDupSourceName] = useState<string | null>(null)
  const [dupTargetName, setDupTargetName] = useState('')
  const [duplicating, setDuplicating] = useState(false)

  const [templateDraft, setTemplateDraft] = useState<TemplateDraft>(EMPTY_TEMPLATE)
  const [templateIsNew, setTemplateIsNew] = useState(true)
  const [baselineDraft, setBaselineDraft] = useState<ContainerBaselineConfig>({
    default_proxy: {
      http_proxy: '',
      https_proxy: '',
      all_proxy: '',
      no_proxy: 'localhost,127.0.0.1,host.docker.internal',
    },
    pids_limit: 512,
    drop_all_caps: true,
    no_new_privileges: true,
    add_host_gateway: true,
    default_shm_size: '16g',
    default_mem_limit: null,
    auto_start_on_project_create: true,
  })
  const [savingBaseline, setSavingBaseline] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [profileResponse, templateResponse, leaseResponse, storageResponse, baselineResponse] =
        await Promise.all([
          listLlmProfiles(),
          listTemplates(),
          fetchGpuLeases(),
          fetchStorageLayout(),
          fetchContainerBaseline(),
        ])
      setProfiles(profileResponse.items)
      setTemplates(templateResponse.items)
      setGpuLeases(leaseResponse)
      setStorageLayout(storageResponse)
      setBaselineDraft(baselineResponse)
      if (profileResponse.items.length > 0 && llmIsNew && !llmDraft.name) {
        setLlmDraft(llmToDraft(profileResponse.items[0]))
        setLlmIsNew(false)
      }
      if (templateResponse.items.length > 0 && templateIsNew && !templateDraft.name) {
        setTemplateDraft(templateToDraft(templateResponse.items[0]))
        setTemplateIsNew(false)
      }
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [llmDraft.name, llmIsNew, templateDraft.name, templateIsNew])

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const saveBaseline = async () => {
    setSavingBaseline(true)
    try {
      const updated = await saveContainerBaseline(baselineDraft)
      setBaselineDraft(updated)
      toast.push('容器默认安全加固与网络代理基线已保存', 'success')
      onConfigChanged()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setSavingBaseline(false)
    }
  }

  // ------------------------------------------------------------- LLM Profile
  const saveLlm = async () => {
    const name = llmDraft.name.trim()
    if (!name) {
      toast.push('请填写 Profile 名称', 'error')
      return
    }
    // context_window：留空 → 保存时由后端自动探测回填；非整数 / ≤0 / >4_000_000 前端拦截
    if (contextWindowParsed.error) {
      toast.push(contextWindowParsed.error, 'error')
      return
    }
    // max_tokens：留空 → null（自动：窗口余量）；非整数 / ≤0 / >4_000_000 前端拦截
    if (maxTokensParsed.error) {
      toast.push(maxTokensParsed.error, 'error')
      return
    }
    let extraParams: Record<string, unknown> = {}
    try {
      extraParams = llmDraft.extraParamsText.trim()
        ? (JSON.parse(llmDraft.extraParamsText) as Record<string, unknown>)
        : {}
    } catch {
      toast.push('extra_params 不是合法 JSON', 'error')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const saved = await saveLlmProfile(name, {
        provider: llmDraft.provider,
        base_url: llmDraft.base_url,
        api_key: llmDraft.api_key,
        model: llmDraft.model,
        http_proxy: llmDraft.http_proxy,
        timeout_sec: llmDraft.timeout_sec,
        // 留空 → 不提交该字段，由后端自动探测回填（探测不到则默认 128000）
        ...(contextWindowParsed.value == null
          ? {}
          : { context_window: contextWindowParsed.value }),
        // 留空 → null = 自动（窗口余量，模型能出多少出多少）
        max_tokens: maxTokensParsed.value,
        extra_params: extraParams,
        enabled: llmDraft.enabled,
      })
      toast.push(`已保存 LLM Profile：${name}`, 'success')
      setLlmDraft(llmToDraft(saved))
      setLlmIsNew(false)
      await load()
      onConfigChanged()
    } catch (caught) {
      setError(errorText(caught))
      toast.push(errorText(caught), 'error')
    } finally {
      setSaving(false)
    }
  }

  const runLlmTest = async () => {
    setTestingLlm(true)
    setTestResult(null)
    try {
      const res = await testLlmProfile({
        name: llmIsNew ? undefined : llmDraft.name.trim(),
        provider: llmDraft.provider,
        base_url: llmDraft.base_url,
        api_key: llmDraft.api_key,
        model: llmDraft.model,
        http_proxy: llmDraft.http_proxy,
        timeout_sec: llmDraft.timeout_sec,
      })
      setTestResult(res)
      toast.push(res.message, res.ok ? 'success' : 'error')
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setTestingLlm(false)
    }
  }

  /** 探测端点：识别上下文窗口，并用返回的模型列表校验 Model ID（POST /llm-profiles/probe） */
  const runLlmProbe = async () => {
    const baseUrl = llmDraft.base_url.trim()
    if (!baseUrl) {
      toast.push('请先填写 Base URL 再探测', 'error')
      return
    }
    setProbingLlm(true)
    setProbeResult(null)
    try {
      const res = await probeLlmProfile({
        base_url: baseUrl,
        model: llmDraft.model.trim() || undefined,
        api_key: llmDraft.api_key,
      })
      setProbeResult(res)
      const window = res.detected?.context_window
      if (typeof window === 'number' && window > 0) {
        setLlmDraft((previous) => ({ ...previous, contextWindowText: String(window) }))
        toast.push(
          `已识别：窗口 ${window}（${res.detected?.source_field ?? '—'}）`,
          'success',
        )
      } else {
        toast.push('端点已连通，但未探测到上下文窗口（可手动填写后保存）', 'info')
      }
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setProbingLlm(false)
    }
  }

  const removeLlm = async () => {
    const name = llmDraft.name.trim()
    if (!name) return
    setSaving(true)
    try {
      await deleteLlmProfile(name)
      toast.push(`已删除 LLM Profile：${name}`, 'success')
      setLlmDraft(EMPTY_LLM)
      setLlmIsNew(true)
      setTestResult(null)
      setProbeResult(null)
      await load()
      onConfigChanged()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setSaving(false)
    }
  }

  const toggleProfileEnabled = async (name: string, nextEnabled: boolean) => {
    setTogglingProfile(true)
    try {
      const updated = await setLlmProfileEnabled(name, nextEnabled)
      toast.push(
        updated.enabled
          ? `已启用 LLM 端点：${updated.name}`
          : `已停用 LLM 端点：${updated.name}（绑定该端点的 Agent 运行时将自动回退至启用端点）`,
        updated.enabled ? 'success' : 'info',
      )
      if (!llmIsNew && llmDraft.name === updated.name) {
        setLlmDraft(llmToDraft(updated))
      }
      await load()
      onConfigChanged()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setTogglingProfile(false)
    }
  }

  const openDuplicateModal = (sourceName: string) => {
    setDupSourceName(sourceName)
    setDupTargetName(`${sourceName}-copy`)
  }

  const submitDuplicate = async () => {
    if (!dupSourceName) return
    setDuplicating(true)
    try {
      const cloned = await duplicateLlmProfile(dupSourceName, dupTargetName.trim() || undefined)
      toast.push(`已复制端点「${dupSourceName}」为「${cloned.name}」`, 'success')
      setDupSourceName(null)
      setDupTargetName('')
      setLlmDraft(llmToDraft(cloned))
      setLlmIsNew(false)
      setTestResult(null)
      setProbeResult(null)
      await load()
      onConfigChanged()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setDuplicating(false)
    }
  }

  // ------------------------------------------------------------- 容器模板
  const saveTemplateDraft = async () => {
    const name = templateDraft.name.trim()
    if (!name) {
      toast.push('请填写模板名称', 'error')
      return
    }
    setSaving(true)
    setError(null)
    try {
      await saveTemplate(name, {
        image: templateDraft.image,
        gpu_ids: templateDraft.gpu_ids
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
        shm_size: templateDraft.shm_size,
        mem_limit: templateDraft.mem_limit.trim() || null,
        timeout_sec: templateDraft.timeout_sec,
        shell_prefix: templateDraft.shell_prefix,
        default_cwd: templateDraft.default_cwd,
        mounts: [],
        env: templateDraft.env,
        secret_env: templateDraft.secret_env,
      })
      toast.push(`已保存容器模板：${name}`, 'success')
      setTemplateIsNew(false)
      await load()
      onConfigChanged()
    } catch (caught) {
      setError(errorText(caught))
      toast.push(errorText(caught), 'error')
    } finally {
      setSaving(false)
    }
  }

  const removeTemplate = async () => {
    const name = templateDraft.name.trim()
    if (!name) return
    setSaving(true)
    try {
      await deleteTemplate(name)
      toast.push(`已删除容器模板：${name}`, 'success')
      setTemplateDraft(EMPTY_TEMPLATE)
      setTemplateIsNew(true)
      await load()
      onConfigChanged()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Settings2 className="h-4 w-4 text-sky-400" />
        <h1 className="text-sm font-semibold text-ink-900">配置中心与访问控制</h1>
        <div className="ml-2 flex items-center gap-0.5 rounded-lg border border-line bg-canvas p-0.5">
          <button
            type="button"
            className={cx('tab', tab === 'llm' && 'tab-active')}
            onClick={() => setTab('llm')}
          >
            <KeyRound className="h-3.5 w-3.5" />
            LLM 端点配置
          </button>
          <button
            type="button"
            className={cx('tab', tab === 'runners' && 'tab-active')}
            onClick={() => setTab('runners')}
          >
            <Terminal className="h-3.5 w-3.5" />
            CLI 运行时
          </button>
          <button
            type="button"
            className={cx('tab', tab === 'templates' && 'tab-active')}
            onClick={() => setTab('templates')}
          >
            <Boxes className="h-3.5 w-3.5" />
            容器模板与 GPU
          </button>
          <button
            type="button"
            className={cx('tab', tab === 'agents' && 'tab-active')}
            onClick={() => setTab('agents')}
          >
            <Bot className="h-3.5 w-3.5" />
            Agent 模型与 Prompt
          </button>
          <button
            type="button"
            className={cx('tab', tab === 'security' && 'tab-active')}
            onClick={() => setTab('security')}
          >
            <Shield className="h-3.5 w-3.5" />
            访问控制（IP 白名单）
          </button>
        </div>

        <button
          type="button"
          className="btn ml-auto !py-1"
          onClick={() => void load()}
          disabled={loading}
        >
          {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
          刷新
        </button>
      </div>

      {error && (
        <div className="mb-2 rounded-md border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[11px] text-rose-300">
          {error}
        </div>
      )}

      <CliRuntimeStatusCard className="mb-2" />

      {tab === 'runners' ? (
        <RunnerConfigPanel toast={toast} onConfigChanged={onConfigChanged} />
      ) : tab === 'agents' ? (
        <AgentModelTab toast={toast} onConfigChanged={onConfigChanged} />
      ) : tab === 'security' ? (
        <SecurityTab toast={toast} onConfigChanged={onConfigChanged} />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          {tab === 'templates' && (
            <div className="space-y-2">
              {gpuLeases && (
                <div className="card space-y-2 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Cpu className="h-3.5 w-3.5 text-sky-400" />
                    <span className="text-xs font-semibold text-ink-900">GPU 硬件卡池</span>
                    {gpuLeases.driver_version && (
                      <span className="chip border-line bg-surface font-mono text-[10px] text-ink-700">
                        Driver {gpuLeases.driver_version}
                      </span>
                    )}
                    {gpuLeases.cuda_version && (
                      <span className="chip border-line bg-surface font-mono text-[10px] text-ink-700">
                        CUDA {gpuLeases.cuda_version}
                      </span>
                    )}
                    {gpuLeases.nvidia_available ? (
                      <span className="ml-auto font-mono text-[10px] text-ink-500">
                        外部占卡阈值 ≥ {gpuLeases.external_busy_threshold_mb} MiB
                      </span>
                    ) : (
                      <span className="ml-auto font-mono text-[10px] text-amber-300">
                        未检测到可用 NVIDIA GPU
                      </span>
                    )}
                  </div>

                  {!gpuLeases.nvidia_available && gpuLeases.probe_error && (
                    <div className="rounded border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-200">
                      nvidia-smi 探测异常：{gpuLeases.probe_error}（可使用 CPU 模式调试容器 `cpu-debug`）
                    </div>
                  )}

                  {gpuLeases.devices.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {gpuLeases.devices.map((d) => {
                        const isExternal = d.busy_reason === 'external'
                        const isPlatform = d.busy_reason === 'platform' || (d.busy && !isExternal)
                        const topExt = d.external_processes?.[0]
                        return (
                          <div
                            key={d.id}
                            className={cx(
                              'rounded border px-2 py-1 font-mono text-[11px] tabular-nums',
                              isExternal
                                ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                                : isPlatform
                                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                                  : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300',
                            )}
                          >
                            <span>
                              GPU {d.id} ({d.name}):{' '}
                              {isExternal
                                ? `外部占用${topExt ? ` PID ${topExt.pid}` : ''}`
                                : isPlatform
                                  ? `平台占用 (${d.owner_session_id?.slice(0, 8)})`
                                  : '空闲'}
                            </span>
                            <span className="ml-2 text-[10px] opacity-80">
                              {d.memory_used_mb}/{d.memory_total_mb} MiB
                              {d.utilization_pct !== null ? ` · ${d.utilization_pct}%` : ''}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {storageLayout && (
                <div className="card space-y-2 px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <HardDrive className="h-3.5 w-3.5 text-sky-400" />
                    <span className="text-xs font-semibold text-ink-900">
                      磁盘根目录自动布局（.env 驱动） &amp; SQLite 持久化
                    </span>
                    <span className="chip border-sky-500/35 bg-sky-500/15 font-mono text-[10px] text-sky-300">
                      {storageLayout.env_var_name} = {storageLayout.storage_root}
                    </span>
                    <span className="chip border-emerald-500/35 bg-emerald-500/15 font-mono text-[10px] text-emerald-300">
                      <Database className="h-3 w-3" />
                      SQLite ({storageLayout.journal_mode.toUpperCase()})
                    </span>
                    {storageLayout.migrated_from_json && (
                      <span className="chip border-violet-500/35 bg-violet-500/15 font-mono text-[10px] text-violet-300">
                        已从旧 JSON 自动迁移
                      </span>
                    )}
                    <span className="ml-auto font-mono text-[10px] text-ink-500 tabular-nums">
                      项目 {storageLayout.record_counts.projects} · 容器 {storageLayout.record_counts.sessions} · 流水线{' '}
                      {storageLayout.record_counts.pipelines} · Exec {storageLayout.record_counts.exec_tasks}
                    </span>
                  </div>
                  <p className="text-[11px] text-ink-500">
                    宿主机通过 <code className="font-mono text-sky-300">{storageLayout.env_var_name}</code> 指定根目录，启动时自动检查并创建{' '}
                    <code className="font-mono text-sky-300">share/</code> 与 <code className="font-mono text-sky-300">tasks/</code>，元数据及密钥存入{' '}
                    <code className="font-mono text-emerald-300">{storageLayout.db_path}</code>（仅存宿主机，绝不挂载进容器）。
                  </p>
                  <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                    {storageLayout.paths.map((item) => (
                      <div
                        key={item.key}
                        className="rounded border border-line bg-canvas/80 px-2.5 py-1.5 text-[11px]"
                      >
                        <div className="flex items-center gap-1.5">
                          <FolderOpen className="h-3 w-3 shrink-0 text-sky-400" />
                          <span className="font-medium text-ink-900">{item.label}</span>
                          {item.container_path && (
                            <span className="chip border-sky-500/35 bg-sky-500/15 !py-0 font-mono text-[9px] text-sky-300">
                              容器 {item.container_path}
                            </span>
                          )}
                          <span
                            className={cx(
                              'ml-auto rounded px-1 py-0.5 text-[9px]',
                              !item.exists
                                ? 'bg-rose-500/15 text-rose-300'
                                : item.writable
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : 'bg-amber-500/15 text-amber-300',
                            )}
                          >
                            {!item.exists ? '缺失' : item.writable ? '可读写' : '只读'}
                          </span>
                        </div>
                        <div
                          className="mt-1 truncate font-mono text-[10px] text-ink-500"
                          title={item.host_path}
                        >
                          {item.host_path}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 容器默认安全加固与网络代理基线 */}
              <details className="card px-3 py-2">
                <summary className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-ink-900">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                  <span>容器默认安全加固与网络代理基线（新项目默认继承）</span>
                  <span className="ml-auto font-mono text-[10px] font-normal text-ink-500">
                    pids_limit={baselineDraft.pids_limit} · shm={baselineDraft.default_shm_size} ·{' '}
                    {baselineDraft.drop_all_caps ? 'cap-drop=ALL' : 'default-caps'}
                  </span>
                </summary>
                <div className="mt-2.5 space-y-2.5 border-t border-line pt-2.5">
                  <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
                    <div>
                      <label className="label">默认 HTTP_PROXY</label>
                      <input
                        className="input font-mono text-[10px]"
                        value={baselineDraft.default_proxy.http_proxy}
                        onChange={(e) =>
                          setBaselineDraft({
                            ...baselineDraft,
                            default_proxy: { ...baselineDraft.default_proxy, http_proxy: e.target.value },
                          })
                        }
                        placeholder="http://host.docker.internal:7890"
                      />
                    </div>
                    <div>
                      <label className="label">默认 HTTPS_PROXY</label>
                      <input
                        className="input font-mono text-[10px]"
                        value={baselineDraft.default_proxy.https_proxy}
                        onChange={(e) =>
                          setBaselineDraft({
                            ...baselineDraft,
                            default_proxy: { ...baselineDraft.default_proxy, https_proxy: e.target.value },
                          })
                        }
                        placeholder="http://host.docker.internal:7890"
                      />
                    </div>
                    <div>
                      <label className="label">默认 ALL_PROXY</label>
                      <input
                        className="input font-mono text-[10px]"
                        value={baselineDraft.default_proxy.all_proxy}
                        onChange={(e) =>
                          setBaselineDraft({
                            ...baselineDraft,
                            default_proxy: { ...baselineDraft.default_proxy, all_proxy: e.target.value },
                          })
                        }
                        placeholder="socks5://host.docker.internal:7890"
                      />
                    </div>
                    <div>
                      <label className="label">默认 NO_PROXY</label>
                      <input
                        className="input font-mono text-[10px]"
                        value={baselineDraft.default_proxy.no_proxy}
                        onChange={(e) =>
                          setBaselineDraft({
                            ...baselineDraft,
                            default_proxy: { ...baselineDraft.default_proxy, no_proxy: e.target.value },
                          })
                        }
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className="label">pids_limit（防 fork 炸弹）</label>
                      <input
                        className="input font-mono text-[11px]"
                        type="number"
                        min={64}
                        max={8192}
                        value={baselineDraft.pids_limit}
                        onChange={(e) =>
                          setBaselineDraft({ ...baselineDraft, pids_limit: Number(e.target.value) || 512 })
                        }
                      />
                    </div>
                    <div>
                      <label className="label">默认 shm_size</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={baselineDraft.default_shm_size}
                        onChange={(e) =>
                          setBaselineDraft({ ...baselineDraft, default_shm_size: e.target.value })
                        }
                      />
                    </div>
                    <div>
                      <label className="label">默认 mem_limit（留空不限制）</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={baselineDraft.default_mem_limit ?? ''}
                        onChange={(e) =>
                          setBaselineDraft({
                            ...baselineDraft,
                            default_mem_limit: e.target.value.trim() || null,
                          })
                        }
                        placeholder="如 64g"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-4 text-[11px] text-ink-700">
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={baselineDraft.drop_all_caps}
                        onChange={(e) =>
                          setBaselineDraft({ ...baselineDraft, drop_all_caps: e.target.checked })
                        }
                      />
                      <span className="font-mono">--cap-drop=ALL</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={baselineDraft.no_new_privileges}
                        onChange={(e) =>
                          setBaselineDraft({ ...baselineDraft, no_new_privileges: e.target.checked })
                        }
                      />
                      <span className="font-mono">--security-opt=no-new-privileges:true</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={baselineDraft.add_host_gateway}
                        onChange={(e) =>
                          setBaselineDraft({ ...baselineDraft, add_host_gateway: e.target.checked })
                        }
                      />
                      <span className="font-mono">--add-host=host.docker.internal:host-gateway</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={baselineDraft.auto_start_on_project_create}
                        onChange={(e) =>
                          setBaselineDraft({
                            ...baselineDraft,
                            auto_start_on_project_create: e.target.checked,
                          })
                        }
                      />
                      <span>新建项目时默认自动启动容器</span>
                    </label>
                    <button
                      type="button"
                      className="btn btn-primary ml-auto !py-1"
                      disabled={savingBaseline}
                      onClick={() => void saveBaseline()}
                    >
                      {savingBaseline ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Save className="h-3 w-3" />
                      )}
                      保存安全与代理基线
                    </button>
                  </div>
                </div>
              </details>
            </div>
          )}

          <div className="flex min-h-0 flex-1 gap-2">
            {/* 左侧列表 */}
            <div className="flex w-64 shrink-0 flex-col gap-2">
              <button
                type="button"
                className="btn w-full justify-center !py-1.5"
                onClick={() => {
                  if (tab === 'llm') {
                    setLlmDraft(EMPTY_LLM)
                    setLlmIsNew(true)
                    setTestResult(null)
                    setProbeResult(null)
                  } else {
                    setTemplateDraft(EMPTY_TEMPLATE)
                    setTemplateIsNew(true)
                  }
                }}
              >
                <Plus className="h-3 w-3" />
                新建{tab === 'llm' ? '端点 Profile' : '容器模板'}
              </button>
              <div className="card min-h-0 flex-1 space-y-0.5 overflow-auto p-1.5">
                {tab === 'llm'
                  ? profiles.map((profile) => {
                      const isDisabled = profile.enabled === false
                      return (
                        <button
                          key={profile.name}
                          type="button"
                          onClick={() => {
                            setLlmDraft(llmToDraft(profile))
                            setLlmIsNew(false)
                            setTestResult(null)
                            setProbeResult(null)
                          }}
                          className={cx(
                            'block w-full rounded px-2.5 py-2 text-left text-[11px] transition',
                            llmDraft.name === profile.name && !llmIsNew
                              ? 'bg-sky-500/15 text-sky-200 ring-1 ring-sky-500/35'
                              : 'text-ink-700 hover:bg-surface',
                            isDisabled && 'opacity-70',
                          )}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="truncate font-mono font-semibold">{profile.name}</span>
                            <div className="flex shrink-0 items-center gap-1">
                              {isDisabled && (
                                <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1 py-0 text-[9px] text-amber-300">
                                  已停用
                                </span>
                              )}
                              <span
                                className={cx(
                                  'h-1.5 w-1.5 rounded-full',
                                  isDisabled
                                    ? 'bg-slate-500'
                                    : profile.has_api_key
                                      ? 'bg-emerald-400'
                                      : 'bg-amber-400',
                                )}
                                title={
                                  isDisabled
                                    ? '端点已停用'
                                    : profile.has_api_key
                                      ? '已配置 API Key'
                                      : '未配置 API Key（本地 Ollama/vLLM 端点可免密直连，云端端点需填写 Key）'
                                }
                              />
                            </div>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[10px] text-ink-500">
                            {profile.model || profile.provider}
                          </div>
                          <div
                            className="truncate font-mono text-[10px] text-ink-500"
                            title={`context_window ${profile.context_window ?? '自动'} · max_tokens ${profile.max_tokens ?? '自动（窗口余量）'}`}
                          >
                            ctx {profile.context_window ?? '默认'} · {formatMaxTokensLabel(profile.max_tokens)}
                          </div>
                        </button>
                      )
                    })
                  : templates.map((template) => (
                      <button
                        key={template.name}
                        type="button"
                        onClick={() => {
                          setTemplateDraft(templateToDraft(template))
                          setTemplateIsNew(false)
                        }}
                        className={cx(
                          'block w-full rounded px-2.5 py-2 text-left text-[11px] transition',
                          templateDraft.name === template.name && !templateIsNew
                            ? 'bg-sky-500/15 text-sky-200 ring-1 ring-sky-500/35'
                            : 'text-ink-700 hover:bg-surface',
                        )}
                      >
                        <div className="truncate font-mono font-semibold">{template.name}</div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-ink-500">
                          {template.image}
                        </div>
                      </button>
                    ))}
              </div>
            </div>

            {/* 右侧编辑器 */}
            <div className="card min-h-0 flex-1 overflow-auto p-4">
              {tab === 'llm' ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
                    <div>
                      <div className="flex items-center gap-2 text-xs font-semibold text-ink-900">
                        <span>{llmIsNew ? '新建 LLM 端点 Profile' : `编辑端点：${llmDraft.name}`}</span>
                        {!llmIsNew && (
                          <span
                            className={cx(
                              'chip !py-0 text-[10px]',
                              llmDraft.enabled
                                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                : 'border-amber-500/40 bg-amber-500/15 text-amber-300',
                            )}
                          >
                            {llmDraft.enabled ? '启用中' : '已停用'}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-ink-500">
                        支持启用/停用切换与一键复制端点；停用后绑定该端点的 Agent 将自动回退至默认启用端点。
                      </div>
                      {!llmIsNew && selectedLlmProfile && (
                        <div
                          className="mt-0.5 font-mono text-[10px] text-ink-500"
                          title={
                            selectedLlmProfile.max_tokens == null
                              ? 'max_tokens 自动：窗口余量（模型能出多少出多少）'
                              : `max_tokens = ${selectedLlmProfile.max_tokens}`
                          }
                        >
                          ctx {selectedLlmProfile.context_window ?? '默认'} ·{' '}
                          {formatMaxTokensLabel(selectedLlmProfile.max_tokens)}
                        </div>
                      )}
                    </div>
                    {!llmIsNew && (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          className={cx(
                            'btn !py-1 text-[11px]',
                            llmDraft.enabled
                              ? 'border-amber-500/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                              : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25',
                          )}
                          disabled={togglingProfile}
                          onClick={() =>
                            void toggleProfileEnabled(llmDraft.name, !llmDraft.enabled)
                          }
                        >
                          {togglingProfile ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : llmDraft.enabled ? (
                            <PowerOff className="h-3 w-3" />
                          ) : (
                            <Power className="h-3 w-3" />
                          )}
                          {llmDraft.enabled ? '停用端点' : '启用端点'}
                        </button>
                        <button
                          type="button"
                          className="btn !py-1 text-[11px]"
                          disabled={saving || duplicating}
                          onClick={() => openDuplicateModal(llmDraft.name)}
                        >
                          <Copy className="h-3 w-3 text-sky-400" />
                          复制端点
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="rounded border border-line bg-canvas/40 px-2 py-1.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[10px] text-ink-500">本地模型快捷预设</span>
                      {LOCAL_MODEL_PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          className="btn !px-2 !py-0.5 text-[10px]"
                          title={preset.hint}
                          onClick={() =>
                            setLlmDraft((previous) => ({
                              ...previous,
                              provider: preset.provider,
                              base_url: preset.base_url,
                            }))
                          }
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                    <div className="mt-1 text-[10px] leading-tight text-ink-500">
                      本地模型可留空 API Key，CLI Runner 会自动注入本地占位值；
                      <span className="font-mono"> claude_code </span>
                      使用 OpenAI 兼容本地端点时会自动启用内置协议桥接（OpenAI→Anthropic）。
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="label">Profile 标识名称</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={llmDraft.name}
                        readOnly={!llmIsNew}
                        onChange={(event) => setLlmDraft({ ...llmDraft, name: event.target.value })}
                        placeholder="qwen4-35b-a3b"
                      />
                    </div>
                    <div>
                      <label className="label">协议 Provider</label>
                      <select
                        className="input font-mono text-[11px]"
                        value={llmDraft.provider}
                        onChange={(event) => setLlmDraft({ ...llmDraft, provider: event.target.value })}
                      >
                        <option value="openai">openai (OpenAI-compatible /v1)</option>
                        <option value="anthropic">anthropic</option>
                      </select>
                    </div>
                    <div>
                      <label className="label">Base URL</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={llmDraft.base_url}
                        onChange={(event) => setLlmDraft({ ...llmDraft, base_url: event.target.value })}
                        placeholder="https://mobius.sea-group.org/v1"
                      />
                    </div>
                    <div>
                      <label className="label">Model ID</label>
                      <div className="flex gap-1">
                        <input
                          className="input flex-1 font-mono text-[11px]"
                          value={llmDraft.model}
                          onChange={(event) => setLlmDraft({ ...llmDraft, model: event.target.value })}
                          placeholder="Qwen4-35B-A3B"
                        />
                        <button
                          type="button"
                          className="btn shrink-0 !px-2 text-[11px]"
                          disabled={probingLlm || !llmDraft.base_url.trim()}
                          onClick={() => void runLlmProbe()}
                          title="探测该端点：自动识别上下文窗口，并列出可用模型用于校验 Model ID"
                        >
                          {probingLlm ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3.5 w-3.5 text-sky-400" />
                          )}
                          探测
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="label">API Key（密文落盘，回传 ***REDACTED*** 时保留原值）</label>
                      <div className="flex gap-1">
                        <input
                          className="input flex-1 font-mono text-[11px]"
                          type={showKey ? 'text' : 'password'}
                          value={llmDraft.api_key}
                          onChange={(event) => setLlmDraft({ ...llmDraft, api_key: event.target.value })}
                          placeholder="sk-..."
                        />
                        <button
                          type="button"
                          className="btn !px-2"
                          onClick={() => setShowKey((v) => !v)}
                          title={showKey ? '隐藏' : '显示'}
                        >
                          {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                    </div>
                    <div>
                      <label className="label">超时时间 (秒)</label>
                      <input
                        className="input font-mono tabular-nums"
                        type="number"
                        min={5}
                        max={1200}
                        value={llmDraft.timeout_sec}
                        onChange={(event) =>
                          setLlmDraft({ ...llmDraft, timeout_sec: Number(event.target.value) || 60 })
                        }
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="label">HTTP Proxy（可选，支持 http:// 或 https:// 代理访问外网端点）</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={llmDraft.http_proxy}
                        onChange={(event) => setLlmDraft({ ...llmDraft, http_proxy: event.target.value })}
                        placeholder="http://127.0.0.1:7890（留空则直接连接或读取系统环境代理）"
                      />
                    </div>
                    <div>
                      <label className="label">上下文窗口（context_window）</label>
                      <input
                        className="input font-mono tabular-nums"
                        type="number"
                        min={1}
                        max={4000000}
                        step={1}
                        value={llmDraft.contextWindowText}
                        onChange={(event) =>
                          setLlmDraft({ ...llmDraft, contextWindowText: event.target.value })
                        }
                        placeholder="留空 = 自动探测 / 默认 128000"
                      />
                      <div
                        className={cx(
                          'mt-1 text-[10px] leading-tight',
                          contextWindowParsed.error ? 'text-rose-300' : 'text-ink-500',
                        )}
                      >
                        {contextWindowParsed.error ??
                          (contextWindowParsed.value == null
                            ? '留空 = 保存时自动探测（探测不到则用默认 128000）'
                            : `窗口 ${contextWindowParsed.value} tokens`)}
                      </div>
                    </div>
                    <div>
                      <label className="label">最大输出 tokens（max_tokens）</label>
                      <input
                        className="input font-mono tabular-nums"
                        type="number"
                        min={1}
                        max={4000000}
                        step={1}
                        value={llmDraft.maxTokensText}
                        onChange={(event) =>
                          setLlmDraft({ ...llmDraft, maxTokensText: event.target.value })
                        }
                        placeholder="留空 = 自动（窗口余量）"
                      />
                      <div
                        className={cx(
                          'mt-1 text-[10px] leading-tight',
                          maxTokensParsed.error ? 'text-rose-300' : 'text-ink-500',
                        )}
                      >
                        {maxTokensParsed.error ??
                          (maxTokensParsed.value == null
                            ? '留空 = 自动（窗口余量；模型能出多少出多少）'
                            : `输出上限 ${maxTokensParsed.value} tokens`)}
                      </div>
                    </div>
                    {probeModelMismatch && (
                      <div className="col-span-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                        <div className="flex items-start gap-2">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                          <div className="min-w-0 flex-1">
                            Model ID「{llmDraft.model.trim()}」不在该端点返回的模型列表里（仍可保存）：
                            <span className="ml-1 font-mono text-[10px] text-amber-300/90">
                              {probeModelMismatch.slice(0, 6).join(' / ')}
                              {probeModelMismatch.length > 6 ? ' …' : ''}
                            </span>
                          </div>
                        </div>
                      </div>
                    )}
                    {probeResult && (
                      <div className="col-span-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-200">
                        <div className="flex items-start gap-2">
                          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="font-semibold">
                              {probeResult.detected?.context_window != null
                                ? `已识别：窗口 ${probeResult.detected.context_window}（${probeResult.detected.source_field ?? '—'}）`
                                : '端点已连通，但未探测到上下文窗口（可手动填写）'}
                            </div>
                            <div className="font-mono text-[10px] opacity-80">
                              可用模型 {probeResult.models.length} 个
                              {probeResult.models.length > 0
                                ? `：${probeResult.models.slice(0, 4).join(' / ')}${
                                    probeResult.models.length > 4 ? ' …' : ''
                                  }`
                                : ''}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  <div>
                    <label className="label">extra_params（JSON）</label>
                    <textarea
                      className="input h-24 resize-y font-mono text-[11px]"
                      value={llmDraft.extraParamsText}
                      onChange={(event) =>
                        setLlmDraft({ ...llmDraft, extraParamsText: event.target.value })
                      }
                    />
                  </div>

                  {testResult && (
                    <div
                      className={cx(
                        'flex items-start gap-2 rounded-md border px-3 py-2 text-[11px]',
                        testResult.ok
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                          : 'border-rose-500/40 bg-rose-500/15 text-rose-200',
                      )}
                    >
                      {testResult.ok ? (
                        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                      ) : (
                        <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                      )}
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="font-semibold">{testResult.message}</div>
                        <div className="font-mono text-[10px] opacity-80">
                          HTTP {testResult.status_code ?? '—'} · 耗时 {testResult.latency_ms} ms
                          {testResult.model_echo ? ` · 响应模型 ${testResult.model_echo}` : ''}
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={saving}
                      onClick={() => void saveLlm()}
                    >
                      {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                      保存此端点
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={testingLlm || !llmDraft.base_url.trim() || !llmDraft.model.trim()}
                      onClick={() => void runLlmTest()}
                    >
                      {testingLlm ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Activity className="h-3 w-3 text-sky-400" />
                      )}
                      测试端点连通性
                    </button>
                    {!llmIsNew && (
                      <button
                        type="button"
                        className="btn btn-danger ml-auto"
                        disabled={saving}
                        onClick={() => void removeLlm()}
                      >
                        <Trash2 className="h-3 w-3" />
                        删除
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label className="label">模板名称</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={templateDraft.name}
                        readOnly={!templateIsNew}
                        onChange={(event) =>
                          setTemplateDraft({ ...templateDraft, name: event.target.value })
                        }
                        placeholder="pytorch-cu121"
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="label">容器镜像</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={templateDraft.image}
                        onChange={(event) =>
                          setTemplateDraft({ ...templateDraft, image: event.target.value })
                        }
                        placeholder="pytorch/pytorch:2.3.0-cuda12.1-cudnn8-devel"
                      />
                    </div>
                    <div>
                      <label className="label">gpu_ids（逗号分隔）</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={templateDraft.gpu_ids}
                        onChange={(event) =>
                          setTemplateDraft({ ...templateDraft, gpu_ids: event.target.value })
                        }
                        placeholder="0,1"
                      />
                    </div>
                    <div>
                      <label className="label">shm_size</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={templateDraft.shm_size}
                        onChange={(event) =>
                          setTemplateDraft({ ...templateDraft, shm_size: event.target.value })
                        }
                      />
                    </div>
                    <div>
                      <label className="label">mem_limit（空=不限制）</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={templateDraft.mem_limit}
                        onChange={(event) =>
                          setTemplateDraft({ ...templateDraft, mem_limit: event.target.value })
                        }
                        placeholder="64g"
                      />
                    </div>
                    <div>
                      <label className="label">timeout_sec</label>
                      <input
                        className="input font-mono"
                        type="number"
                        min={1}
                        value={templateDraft.timeout_sec}
                        onChange={(event) =>
                          setTemplateDraft({
                            ...templateDraft,
                            timeout_sec: Number(event.target.value) || 1,
                          })
                        }
                      />
                    </div>
                    <div>
                      <label className="label">default_cwd</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={templateDraft.default_cwd}
                        onChange={(event) =>
                          setTemplateDraft({ ...templateDraft, default_cwd: event.target.value })
                        }
                      />
                    </div>
                    <div className="col-span-3">
                      <label className="label">shell_prefix（环境激活前缀）</label>
                      <input
                        className="input font-mono text-[11px]"
                        value={templateDraft.shell_prefix}
                        onChange={(event) =>
                          setTemplateDraft({ ...templateDraft, shell_prefix: event.target.value })
                        }
                        placeholder="source /opt/conda/etc/profile.d/conda.sh && conda activate py310 && "
                      />
                    </div>
                  </div>

                  <div className="rounded-md border border-sky-500/30 bg-sky-500/5 px-3 py-2 text-[11px]">
                    <div className="font-semibold text-ink-900">容器目录挂载（自动托管）</div>
                    <p className="mt-0.5 text-ink-500">
                      新建项目时系统自动创建 1:1 <code className="font-mono text-sky-300">tasks/&lt;project_id&gt;/</code> 目录与专属容器，自动从 <code className="font-mono text-sky-300">.env</code> 存储根目录挂载：
                    </p>
                    <div className="mt-1.5 grid gap-1 font-mono text-[10px] text-ink-700">
                      <div>
                        • <span className="text-violet-300">/share</span> (rw) ←{' '}
                        {storageLayout?.shared_root ?? './storage/share'}（跨任务共享 HuggingFace 缓存与数据集）
                      </div>
                      <div>
                        • <span className="text-sky-300">/workspace</span> (rw) ←{' '}
                        {storageLayout?.tasks_root ?? './storage/tasks'}/&lt;project_id&gt;（项目 1:1 独立任务目录）
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <EnvEditor
                      label="env（普通环境变量）"
                      value={templateDraft.env}
                      onChange={(env) => setTemplateDraft({ ...templateDraft, env })}
                    />
                    <EnvEditor
                      label="secret_env（加密存储、返回脱敏）"
                      secret
                      value={templateDraft.secret_env}
                      onChange={(secret_env) => setTemplateDraft({ ...templateDraft, secret_env })}
                    />
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={saving}
                      onClick={() => void saveTemplateDraft()}
                    >
                      {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                      保存此模板
                    </button>
                    {!templateIsNew && (
                      <button
                        type="button"
                        className="btn btn-danger ml-auto"
                        disabled={saving}
                        onClick={() => void removeTemplate()}
                      >
                        <Trash2 className="h-3 w-3" />
                        删除
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 复制 LLM 端点弹窗 */}
      <Modal
        open={dupSourceName !== null}
        title="复制 LLM 端点"
        description="将完整复制该端点的 Provider、Base URL、Model、Proxy、超时与 API Key（服务端内部安全克隆），仅使用新的标识名称"
        onClose={() => setDupSourceName(null)}
        footer={
          <>
            <button
              type="button"
              className="btn"
              disabled={duplicating}
              onClick={() => setDupSourceName(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={duplicating || !dupTargetName.trim()}
              onClick={() => void submitDuplicate()}
            >
              {duplicating ? <Loader2 className="h-3 w-3 animate-spin" /> : <Copy className="h-3 w-3" />}
              创建副本
            </button>
          </>
        }
      >
        <div className="space-y-2">
          <div className="text-[11px] text-ink-500">
            源端点：<code className="font-mono text-sky-300">{dupSourceName}</code>
          </div>
          <div>
            <label className="label">新端点标识名称</label>
            <input
              className="input font-mono text-xs"
              value={dupTargetName}
              onChange={(event) => setDupTargetName(event.target.value)}
              placeholder={`${dupSourceName ?? 'endpoint'}-copy`}
            />
          </div>
        </div>
      </Modal>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Agent 模型映射与逐角色 Prompt / 超参数微调
// ---------------------------------------------------------------------------
const AGENT_GROUPS: Array<{ key: AgentGroupKey; label: string }> = [
  { key: 'ideation', label: '调研与构思组' },
  { key: 'coding', label: '编程与实验组' },
  { key: 'review', label: '评审组' },
  { key: 'writing', label: '写作与终审组' },
]

function AgentModelTab({
  toast,
  onConfigChanged,
}: {
  toast: ToastApi
  onConfigChanged: () => void
}) {
  const [meta, setMeta] = useState<AgentRoleListResponse | null>(null)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [paramDraft, setParamDraft] = useState<Record<string, Partial<AgentRoleParamConfig>>>({})
  const [expandedRole, setExpandedRole] = useState<string | null>(null)
  const [defaultDraft, setDefaultDraft] = useState('')
  const [groupDraft, setGroupDraft] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [runnerState, setRunnerState] = useState<AgentRunnerConfigStateView | null>(null)
  const [runnerDraft, setRunnerDraft] = useState<Record<string, AgentRunnerConfigView | null>>({})
  const [savingRunners, setSavingRunners] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const response = await fetchAgentRoles()
      setMeta(response)
      const next: Record<string, string> = {}
      response.items.forEach((role) => {
        const bound = response.bindings[role.role_id]
        next[role.role_id] = typeof bound === 'string' ? bound : ''
      })
      setDraft(next)
      setParamDraft(response.role_params ?? {})
      setDefaultDraft(response.default_binding ?? '')
      setGroupDraft({})
      // Runner 层：与模型绑定同屏展示（失败不影响模型配置的加载）
      try {
        const runner = await fetchRunnerConfig()
        setRunnerState({ default: runner.default, groups: runner.groups, roles: runner.roles })
        setRunnerDraft({ ...runner.roles })
      } catch {
        setRunnerState(null)
      }
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    void load()
  }, [load])

  const profileItems = useMemo(() => {
    if (meta?.profile_items && meta.profile_items.length > 0) return meta.profile_items
    return (meta?.profiles ?? []).map((name) => ({
      name,
      enabled: true,
    }))
  }, [meta])

  const disabledProfileSet = useMemo(
    () => new Set(profileItems.filter((item) => item.enabled === false).map((item) => item.name)),
    [profileItems],
  )

  const fallbackEnabledProfile = useMemo(() => {
    if (defaultDraft && !disabledProfileSet.has(defaultDraft)) return defaultDraft
    const firstEnabled = profileItems.find((item) => item.enabled !== false)
    return firstEnabled?.name ?? null
  }, [defaultDraft, disabledProfileSet, profileItems])

  const applyGroup = (group: AgentGroupKey) => {
    const profile = groupDraft[group] ?? ''
    const roleIds = meta?.groups.find((item) => item.key === group)?.role_ids ?? []
    if (roleIds.length === 0) return
    setDraft((previous) => {
      const next = { ...previous }
      roleIds.forEach((roleId) => {
        next[roleId] = profile
      })
      return next
    })
    const label = AGENT_GROUPS.find((item) => item.key === group)?.label ?? group
    toast.push(
      `已预填「${label}」${roleIds.length} 个角色为 ${profile || '（跟随全局兜底）'}，请点击「保存全部设置」`,
      'info',
    )
  }

  const save = async () => {
    setSaving(true)
    try {
      const bindings: Record<string, string | null> = {}
      Object.entries(draft).forEach(([roleId, profile]) => {
        bindings[roleId] = profile || null
      })
      bindings['__default__'] = defaultDraft || null

      const roleParamsPayload: Record<string, Partial<AgentRoleParamConfig> | null> = {}
      meta?.items.forEach((role) => {
        const custom = paramDraft[role.role_id]
        if (
          !custom ||
          ((custom.system_prompt === undefined || custom.system_prompt === role.default_system_prompt) &&
            (custom.temperature === undefined || custom.temperature === role.default_temperature))
        ) {
          roleParamsPayload[role.role_id] = null
        } else {
          roleParamsPayload[role.role_id] = custom
        }
      })

      const saved = await saveAgentModelBindings({
        bindings,
        role_params: roleParamsPayload,
        replace: true,
      })
      toast.push(`已保存 26 个 Agent 模型与参数配置（兜底：${saved.default_binding ?? '未设置'}）`, 'success')
      await load()
      onConfigChanged()
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  /** 某角色当前生效端点的协议（用于 Runner×Model 联合视图的「自动桥接」提示） */
  const providerOfRole = (roleId: string): string | null => {
    const binding = draft[roleId] ?? ''
    const effectiveName = binding && !disabledProfileSet.has(binding) ? binding : fallbackEnabledProfile
    const profile = profileItems.find((item) => item.name === effectiveName)
    // 兜底分支里的 profile_items 可能只有 name/enabled（缺 provider）
    const provider = (profile as { provider?: string } | undefined)?.provider
    return provider ?? null
  }

  const saveRunners = async () => {
    setSavingRunners(true)
    try {
      const roles: Record<string, AgentRunnerConfigView | null> = {}
      ;(meta?.items ?? []).forEach((role) => {
        roles[role.role_id] = runnerDraft[role.role_id] ?? null
      })
      const saved = await saveRunnerConfig({ roles })
      setRunnerState({ default: saved.default, groups: saved.groups, roles: saved.roles })
      setRunnerDraft({ ...saved.roles })
      toast.push('已保存 26 个角色的 Runner 绑定', 'success')
      onConfigChanged()
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setSavingRunners(false)
    }
  }

  const stages = meta?.stages ?? []
  const rolesByStage = meta?.items ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="card p-3">
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-ink-900">能力分组批量映射与全局兜底</span>
          <span className="text-[10px] text-ink-500">
            可按分组一键设定模型，并可对下方每个子 Agent 单独微调 System Prompt / Temperature
          </span>
          <span className="w-full text-[10px] text-ink-500">
            输出上限由 LLM 端点决定，不再按角色设置
          </span>
        </div>
        <div className="grid grid-cols-4 gap-2">
          {AGENT_GROUPS.map((group) => (
            <div key={group.key} className="space-y-1">
              <div className="text-[10px] text-ink-500">{group.label}</div>
              <div className="flex gap-1">
                <select
                  className="input !py-1 font-mono text-[10px]"
                  value={groupDraft[group.key] ?? ''}
                  onChange={(event) =>
                    setGroupDraft((previous) => ({
                      ...previous,
                      [group.key]: event.target.value,
                    }))
                  }
                >
                  <option value="">（跟随兜底）</option>
                  {profileItems.map((item) => (
                    <option key={item.name} value={item.name}>
                      {item.name}
                      {item.enabled === false ? ' (已停用)' : ''}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn !px-2 !py-1 text-[10px]"
                  onClick={() => applyGroup(group.key)}
                >
                  应用
                </button>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <span className="text-[11px] text-ink-500">全局兜底模型</span>
          <select
            className="input !w-56 !py-1 font-mono text-[11px]"
            value={defaultDraft}
            onChange={(event) => setDefaultDraft(event.target.value)}
          >
            <option value="">（未设置：自动使用首个启用端点）</option>
            {profileItems.map((item) => (
              <option key={item.name} value={item.name}>
                {item.name}
                {item.enabled === false ? ' (已停用)' : ''}
              </option>
            ))}
          </select>
          {defaultDraft && disabledProfileSet.has(defaultDraft) && (
            <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-200">
              <AlertTriangle className="h-3 w-3 text-amber-400" />
              原默认端点「{defaultDraft}」已停用，将回退至「{fallbackEnabledProfile ?? '无可用启用端点'}」
            </span>
          )}
          <button type="button" className="btn !py-1" onClick={() => void load()} disabled={loading}>
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            重新加载
          </button>
          <button
            type="button"
            className="btn !py-1"
            onClick={() => void saveRunners()}
            disabled={savingRunners || !meta}
            title="保存每个角色的 Runner 覆盖（保持「继承」的角色不会被写入覆盖）"
          >
            {savingRunners ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
            保存 Runner 绑定
          </button>
          <button
            type="button"
            className="btn btn-primary ml-auto !py-1"
            onClick={() => void save()}
            disabled={saving || !meta}
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
            保存全部设置
          </button>
        </div>
      </div>

      <div className="card min-h-0 flex-1 overflow-auto p-2.5">
        {stages.map((stage) => (
          <details key={stage.stage} open className="mb-2 rounded border border-line bg-canvas/40">
            <summary className="cursor-pointer px-2.5 py-1.5 text-[11px] font-semibold text-ink-900">
              {stage.label} · {stage.role_ids.length} 个角色
            </summary>
            <div className="space-y-1 px-2 pb-2">
              {rolesByStage
                .filter((role) => role.stage === stage.stage)
                .map((role) => {
                  const custom = paramDraft[role.role_id] ?? {}
                  const currentPrompt = custom.system_prompt ?? role.default_system_prompt
                  const currentTemp = custom.temperature ?? role.default_temperature
                  const isCustom =
                    currentPrompt !== role.default_system_prompt ||
                    currentTemp !== role.default_temperature
                  const isOpen = expandedRole === role.role_id
                  const selectedBinding = draft[role.role_id] ?? ''
                  const isConfiguredDisabled =
                    Boolean(selectedBinding) && disabledProfileSet.has(selectedBinding)

                  return (
                    <div
                      key={role.role_id}
                      className={cx(
                        'rounded border bg-panel px-2.5 py-1.5',
                        isConfiguredDisabled ? 'border-amber-500/45' : 'border-line/80',
                      )}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] font-semibold text-ink-900">
                              {role.display_name}
                            </span>
                            <span className="font-mono text-[10px] text-ink-300">{role.role_id}</span>
                            <span className="text-[10px] text-ink-500">· {role.group_label}</span>
                            {isCustom && (
                              <span className="chip border-sky-500/35 bg-sky-500/15 text-[9px] text-sky-300">
                                已微调 Prompt/参数
                              </span>
                            )}
                            {isConfiguredDisabled && (
                              <span className="chip border-amber-500/45 bg-amber-500/15 text-[9px] text-amber-200">
                                <AlertTriangle className="h-2.5 w-2.5 text-amber-400" />
                                原端点「{selectedBinding}」已停用 → 回退至「
                                {fallbackEnabledProfile ?? '无可用启用端点'}」
                              </span>
                            )}
                          </div>
                          <div className="truncate text-[10px] text-ink-500">{role.description}</div>
                        </div>

                        <button
                          type="button"
                          className="btn !px-2 !py-1 text-[10px]"
                          onClick={() => setExpandedRole(isOpen ? null : role.role_id)}
                        >
                          <Sliders className="h-3 w-3 text-sky-400" />
                          {isOpen ? '收起参数' : '提示词/参数'}
                        </button>

                        <select
                          className={cx(
                            'input !w-56 !py-1 font-mono text-[10px]',
                            isConfiguredDisabled && 'border-amber-500/50 text-amber-200',
                          )}
                          value={selectedBinding}
                          onChange={(event) =>
                            setDraft((previous) => ({
                              ...previous,
                              [role.role_id]: event.target.value,
                            }))
                          }
                        >
                          <option value="">（跟随全局兜底）</option>
                          {profileItems.map((item) => (
                            <option key={item.name} value={item.name}>
                              {item.name}
                              {item.enabled === false ? ' (已停用)' : ''}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-1.5 border-t border-line/60 pt-1">
                        <span className="text-[9px] uppercase tracking-wide text-ink-500">Runner</span>
                        <RoleRunnerBinding
                          roleId={role.role_id}
                          group={role.group}
                          state={runnerState}
                          draft={runnerDraft[role.role_id] ?? null}
                          provider={providerOfRole(role.role_id)}
                          onChange={(next) =>
                            setRunnerDraft((previous) => ({ ...previous, [role.role_id]: next }))
                          }
                        />
                      </div>

                      {isOpen && (
                        <div className="mt-2 space-y-2 border-t border-line pt-2">
                          <div>
                            <div className="mb-1 flex items-center justify-between">
                              <label className="label !mb-0">System Prompt</label>
                              <button
                                type="button"
                                className="btn btn-ghost !px-1.5 !py-0.5 text-[10px]"
                                onClick={() =>
                                  setParamDraft((prev) => ({
                                    ...prev,
                                    [role.role_id]: {
                                      system_prompt: role.default_system_prompt,
                                      temperature: role.default_temperature,
                                    },
                                  }))
                                }
                              >
                                <RotateCcw className="h-2.5 w-2.5" />
                                恢复默认
                              </button>
                            </div>
                            <textarea
                              className="input h-20 resize-y font-mono text-[11px]"
                              value={currentPrompt}
                              onChange={(event) =>
                                setParamDraft((prev) => ({
                                  ...prev,
                                  [role.role_id]: {
                                    ...prev[role.role_id],
                                    system_prompt: event.target.value,
                                  },
                                }))
                              }
                            />
                          </div>
                          <div>
                            <label className="label">Temperature ({currentTemp})</label>
                            <input
                              className="w-full accent-sky-400"
                              type="range"
                              min={0}
                              max={1.5}
                              step={0.05}
                              value={currentTemp}
                              onChange={(event) =>
                                setParamDraft((prev) => ({
                                  ...prev,
                                  [role.role_id]: {
                                    ...prev[role.role_id],
                                    temperature: Number(event.target.value),
                                  },
                                }))
                              }
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
            </div>
          </details>
        ))}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 动态 IP 访问白名单（默认关闭，热配置无需重启）
// ---------------------------------------------------------------------------
function SecurityTab({
  toast,
  onConfigChanged,
}: {
  toast: ToastApi
  onConfigChanged: () => void
}) {
  const [policy, setPolicy] = useState<SecurityPolicyView | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [cidrsText, setCidrsText] = useState('')
  const [trustProxy, setTrustProxy] = useState(false)
  const [proxiesText, setProxiesText] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    try {
      const view = await fetchSecurityPolicy()
      setPolicy(view)
      setEnabled(view.enabled)
      setCidrsText(view.allowed_cidrs.join('\n'))
      setTrustProxy(view.trust_proxy_headers)
      setProxiesText(view.trusted_proxies.join('\n'))
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    }
  }, [toast])

  useEffect(() => {
    void load()
  }, [load])

  const addCurrentIp = () => {
    if (!policy?.client_ip) return
    const cidr = policy.client_ip.includes(':') ? `${policy.client_ip}/128` : `${policy.client_ip}/32`
    const lines = cidrsText
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (!lines.includes(cidr) && !lines.includes(policy.client_ip)) {
      setCidrsText([...lines, cidr].join('\n'))
    }
  }

  const save = async () => {
    setSaving(true)
    try {
      const updated = await updateSecurityPolicy({
        enabled,
        allowed_cidrs: cidrsText
          .split(/\r?\n|,/)
          .map((s) => s.trim())
          .filter(Boolean),
        trust_proxy_headers: trustProxy,
        trusted_proxies: proxiesText
          .split(/\r?\n|,/)
          .map((s) => s.trim())
          .filter(Boolean),
      })
      setPolicy(updated)
      toast.push(
        updated.enabled
          ? `IP 白名单已实时开启（${updated.allowed_cidrs.length} 条规则，无需重启服务）`
          : 'IP 白名单已实时关闭（允许所有来源访问，无需重启服务）',
        'success',
      )
      onConfigChanged()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-2">
      <div className="card flex flex-col gap-3 overflow-auto p-4">
        <div className="flex items-start justify-between gap-3 border-b border-line pb-3">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-ink-900">
              {enabled ? (
                <Shield className="h-4 w-4 text-emerald-400" />
              ) : (
                <ShieldOff className="h-4 w-4 text-ink-500" />
              )}
              动态访问 IP 过滤（默认关闭）
            </div>
            <p className="mt-1 text-[11px] text-ink-500">
              无账号密码门槛。通过界面保存或直接修改服务器文件{' '}
              <code className="font-mono text-sky-300">{policy?.config_path ?? '.meta/security.json'}</code>
              ，策略均立即热生效，无需重启服务。
            </p>
          </div>

          <button
            type="button"
            onClick={() => setEnabled((v) => !v)}
            className={cx(
              'shrink-0 rounded-md border px-3 py-1.5 text-xs font-semibold transition',
              enabled
                ? 'border-emerald-500/45 bg-emerald-500/20 text-emerald-300'
                : 'border-line bg-surface text-ink-500',
            )}
          >
            {enabled ? '已开启拦截' : '已关闭（全部放行）'}
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface/60 px-3 py-2 text-[11px]">
          <span>
            当前请求来源 IP：
            <code className="ml-1 font-mono font-semibold text-sky-300">
              {policy?.client_ip ?? '—'}
            </code>
          </span>
          <button type="button" className="btn !py-1 text-[11px]" onClick={addCurrentIp}>
            <Plus className="h-3 w-3" />
            一键加入当前 IP
          </button>
        </div>

        <div>
          <label className="label">允许的 IP / CIDR 列表（每行一条）</label>
          <textarea
            className="input h-32 resize-y font-mono text-[11px]"
            value={cidrsText}
            onChange={(event) => setCidrsText(event.target.value)}
            placeholder={'127.0.0.1/32\n192.168.1.0/24\n10.0.0.0/8'}
          />
        </div>

        <div className="space-y-2 rounded-md border border-line bg-surface/40 p-2.5">
          <label className="flex items-center gap-2 text-[11px] text-ink-700">
            <input
              type="checkbox"
              checked={trustProxy}
              onChange={(event) => setTrustProxy(event.target.checked)}
            />
            信任上游反代头（仅当连接来自 trusted_proxies 时解析 X-Forwarded-For）
          </label>
          {trustProxy && (
            <div>
              <label className="label">trusted_proxies CIDR（每行一条）</label>
              <textarea
                className="input h-16 resize-y font-mono text-[11px]"
                value={proxiesText}
                onChange={(event) => setProxiesText(event.target.value)}
              />
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => void save()}
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
            应用并热更新策略
          </button>
          <button type="button" className="btn" onClick={() => void load()}>
            <RefreshCw className="h-3 w-3" />
            从磁盘重读
          </button>
        </div>
      </div>

      <div className="card flex flex-col overflow-hidden p-4">
        <div className="mb-2 flex items-center justify-between border-b border-line pb-2">
          <span className="text-xs font-semibold text-ink-900">近期拦截审计记录</span>
          <span className="font-mono text-[11px] text-ink-500 tabular-nums">
            {policy?.blocked_recent.length ?? 0} 条
          </span>
        </div>
        <div className="min-h-0 flex-1 space-y-1 overflow-auto">
          {(!policy || policy.blocked_recent.length === 0) && (
            <div className="py-8 text-center text-xs text-ink-500">
              暂无 IP 拦截记录（{enabled ? '白名单已生效运行中' : '当前白名单处于关闭状态'}）
            </div>
          )}
          {policy?.blocked_recent.map((ev, idx) => (
            <div
              key={`${ev.timestamp}-${ev.ip}-${idx}`}
              className="flex items-center gap-2 rounded border border-rose-500/25 bg-rose-500/10 px-2.5 py-1.5 font-mono text-[11px] text-rose-200"
            >
              <span className="font-semibold text-rose-300">{ev.ip}</span>
              <span className="text-ink-500">{ev.method}</span>
              <span className="truncate text-ink-700">{ev.path}</span>
              <span className="ml-auto shrink-0 text-[10px] text-ink-500">
                {formatTime(ev.timestamp)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

export default ConfigCenterPage
