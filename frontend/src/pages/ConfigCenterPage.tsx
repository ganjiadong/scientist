import { useCallback, useEffect, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  Bot,
  Boxes,
  CheckCircle2,
  Cpu,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Settings2,
  Shield,
  ShieldOff,
  Sliders,
  Trash2,
  XCircle,
} from 'lucide-react'

import {
  deleteLlmProfile,
  deleteTemplate,
  fetchAgentRoles,
  fetchGpuLeases,
  fetchMountPolicy,
  fetchSecurityPolicy,
  listLlmProfiles,
  listTemplates,
  saveAgentModelBindings,
  saveLlmProfile,
  saveTemplate,
  testLlmProfile,
  updateMountPolicy,
  updateSecurityPolicy,
} from '../api'
import { ApiError, errorText } from '../api/client'
import type {
  AgentGroupKey,
  AgentRoleListResponse,
  AgentRoleParamConfig,
  ContainerTemplateView,
  GpuLeaseView,
  LLMProfileView,
  LlmTestResponse,
  MountLayer,
  MountMode,
  MountPolicyView,
  MountRule,
  MountViolationDetail,
  SecurityPolicyView,
} from '../api/types'
import EnvEditor from '../components/EnvEditor'
import type { ToastApi } from '../components/Toast'
import { cx, formatTime } from '../lib/format'

export interface ConfigCenterPageProps {
  toast: ToastApi
  onConfigChanged: () => void
}

type Tab = 'llm' | 'templates' | 'agents' | 'security'

interface LlmDraft {
  name: string
  provider: string
  base_url: string
  api_key: string
  model: string
  http_proxy: string
  timeout_sec: number
  extraParamsText: string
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
  mounts: MountRule[]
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
  extraParamsText: '{"temperature": 0.2}',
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
  mounts: [],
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
    extraParamsText: JSON.stringify(profile.extra_params ?? {}, null, 2),
  }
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
    mounts: template.mounts.map((mount) => ({ ...mount })),
    env: { ...template.env },
    secret_env: { ...template.secret_env },
  }
}

export function ConfigCenterPage({ toast, onConfigChanged }: ConfigCenterPageProps) {
  const [tab, setTab] = useState<Tab>('llm')
  const [profiles, setProfiles] = useState<LLMProfileView[]>([])
  const [templates, setTemplates] = useState<ContainerTemplateView[]>([])
  const [gpuLeases, setGpuLeases] = useState<GpuLeaseView | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [violations, setViolations] = useState<MountViolationDetail | null>(null)

  const [llmDraft, setLlmDraft] = useState<LlmDraft>(EMPTY_LLM)
  const [llmIsNew, setLlmIsNew] = useState(true)
  const [showKey, setShowKey] = useState(false)
  const [testingLlm, setTestingLlm] = useState(false)
  const [testResult, setTestResult] = useState<LlmTestResponse | null>(null)

  const [templateDraft, setTemplateDraft] = useState<TemplateDraft>(EMPTY_TEMPLATE)
  const [templateIsNew, setTemplateIsNew] = useState(true)

  const [mountPolicy, setMountPolicy] = useState<MountPolicyView | null>(null)
  const [mountRootsDraft, setMountRootsDraft] = useState<string[]>([])
  const [newMountRoot, setNewMountRoot] = useState('')
  const [savingMounts, setSavingMounts] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [profileResponse, templateResponse, leaseResponse, mountResponse] = await Promise.all([
        listLlmProfiles(),
        listTemplates(),
        fetchGpuLeases(),
        fetchMountPolicy(),
      ])
      setProfiles(profileResponse.items)
      setTemplates(templateResponse.items)
      setGpuLeases(leaseResponse)
      setMountPolicy(mountResponse)
      setMountRootsDraft(mountResponse.allowed_roots)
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

  // ------------------------------------------------------------- LLM Profile
  const saveLlm = async () => {
    const name = llmDraft.name.trim()
    if (!name) {
      toast.push('请填写 Profile 名称', 'error')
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
        extra_params: extraParams,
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
      await load()
      onConfigChanged()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setSaving(false)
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
    setViolations(null)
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
        mounts: templateDraft.mounts.filter((mount) => mount.host_path && mount.container_path),
        env: templateDraft.env,
        secret_env: templateDraft.secret_env,
      })
      toast.push(`已保存容器模板：${name}`, 'success')
      setTemplateIsNew(false)
      await load()
      onConfigChanged()
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 422 && caught.detailObject) {
        const detail = caught.detailObject as unknown as MountViolationDetail
        if (Array.isArray(detail.violations)) {
          setViolations(detail)
        }
      }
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

  const updateMount = (index: number, patch: Partial<MountRule>) => {
    setTemplateDraft((draft) => ({
      ...draft,
      mounts: draft.mounts.map((mount, position) =>
        position === index ? { ...mount, ...patch } : mount,
      ),
    }))
  }

  // ------------------------------------------------------------- 挂载目录白名单
  const addMountRoot = () => {
    const candidate = newMountRoot.trim()
    if (!candidate) return
    if (mountRootsDraft.includes(candidate)) {
      toast.push('该宿主机路径已在白名单中', 'info')
      return
    }
    setMountRootsDraft((prev) => [...prev, candidate])
    setNewMountRoot('')
  }

  const removeMountRoot = (target: string) => {
    setMountRootsDraft((prev) => prev.filter((item) => item !== target))
  }

  const saveMountPolicyDraft = async () => {
    setSavingMounts(true)
    try {
      const updated = await updateMountPolicy({ allowed_roots: mountRootsDraft })
      setMountPolicy(updated)
      setMountRootsDraft(updated.allowed_roots)
      toast.push(`已更新宿主机挂载白名单（共 ${updated.allowed_roots.length} 个根目录）`, 'success')
      onConfigChanged()
    } catch (caught) {
      toast.push(errorText(caught), 'error')
    } finally {
      setSavingMounts(false)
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

      {violations && (
        <div className="mb-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
          <div className="mb-1 flex items-center gap-1 font-semibold">
            <AlertTriangle className="h-3.5 w-3.5" />
            挂载宿主机路径不在允许范围内（后端 422）
          </div>
          <ul className="space-y-0.5">
            {violations.violations.map((violation) => (
              <li key={`${violation.template}-${violation.container_path}-${violation.host_path}`}>
                <code className="font-mono">{violation.host_path}</code> →{' '}
                <code className="font-mono">{violation.container_path}</code> · {violation.reason}
              </li>
            ))}
          </ul>
          {violations.allowed_roots?.length > 0 && (
            <div className="mt-1 text-amber-300/80">
              允许根目录：
              {violations.allowed_roots.map((root) => (
                <code key={root} className="ml-1 font-mono">
                  {root}
                </code>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'agents' ? (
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

              {mountPolicy && (
                <div className="card space-y-2 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <FolderOpen className="h-3.5 w-3.5 text-sky-400" />
                    <span className="text-xs font-semibold text-ink-900">宿主机挂载目录白名单</span>
                    <span className="text-[11px] text-ink-500">
                      容器绑定宿主机数据集或缓存目录前会校验是否在以下允许根路径内（同步持久化至{' '}
                      <code className="font-mono text-sky-300">{mountPolicy.config_path}</code>）
                    </span>
                    <button
                      type="button"
                      className="btn btn-primary ml-auto !px-2.5 !py-1 text-[11px]"
                      disabled={savingMounts}
                      onClick={() => void saveMountPolicyDraft()}
                    >
                      {savingMounts ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Save className="h-3 w-3" />
                      )}
                      保存白名单
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {mountRootsDraft.map((root) => {
                      const status = mountPolicy.root_statuses.find((item) => item.path === root)
                      const isLocked = status?.locked || root === mountPolicy.projects_root
                      const fromEnv = status?.from_env || mountPolicy.env_roots.includes(root)
                      return (
                        <div
                          key={root}
                          className="flex items-center gap-1.5 rounded border border-line bg-canvas px-2 py-1 font-mono text-[11px]"
                        >
                          <span className="text-ink-900">{root}</span>
                          {isLocked && (
                            <span
                              className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-1 py-0.5 text-[9px] text-sky-300"
                              title="平台项目工作区根目录，不可移除"
                            >
                              <Lock className="h-2.5 w-2.5" />
                              系统锁定
                            </span>
                          )}
                          {fromEnv && (
                            <span className="rounded bg-surface px-1 py-0.5 text-[9px] text-ink-500">
                              .env
                            </span>
                          )}
                          {status && (
                            <span
                              className={cx(
                                'rounded px-1 py-0.5 text-[9px]',
                                !status.exists
                                  ? 'bg-rose-500/15 text-rose-300'
                                  : status.writable
                                    ? 'bg-emerald-500/15 text-emerald-300'
                                    : 'bg-amber-500/15 text-amber-300',
                              )}
                            >
                              {!status.exists ? '不存在' : status.writable ? '可读写' : '只读'}
                            </span>
                          )}
                          {!isLocked && (
                            <button
                              type="button"
                              className="text-ink-500 transition hover:text-rose-300"
                              onClick={() => removeMountRoot(root)}
                              title="从白名单移除"
                              aria-label={`移除 ${root}`}
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      className="input flex-1 !py-1 font-mono text-[11px]"
                      placeholder="输入宿主机绝对路径或相对路径，例如 /mnt/datasets 或 /home/user/.cache/huggingface"
                      value={newMountRoot}
                      onChange={(event) => setNewMountRoot(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          addMountRoot()
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn !py-1 text-[11px]"
                      onClick={addMountRoot}
                      disabled={!newMountRoot.trim()}
                    >
                      <Plus className="h-3 w-3" />
                      添加路径
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex min-h-0 flex-1 gap-2">
            {/* 左侧列表 */}
            <div className="flex w-60 shrink-0 flex-col gap-2">
              <button
                type="button"
                className="btn w-full justify-center !py-1.5"
                onClick={() => {
                  if (tab === 'llm') {
                    setLlmDraft(EMPTY_LLM)
                    setLlmIsNew(true)
                    setTestResult(null)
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
                  ? profiles.map((profile) => (
                      <button
                        key={profile.name}
                        type="button"
                        onClick={() => {
                          setLlmDraft(llmToDraft(profile))
                          setLlmIsNew(false)
                          setTestResult(null)
                        }}
                        className={cx(
                          'block w-full rounded px-2.5 py-2 text-left text-[11px] transition',
                          llmDraft.name === profile.name && !llmIsNew
                            ? 'bg-sky-500/15 text-sky-200 ring-1 ring-sky-500/35'
                            : 'text-ink-700 hover:bg-surface',
                        )}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="truncate font-mono font-semibold">{profile.name}</span>
                          <span
                            className={cx(
                              'h-1.5 w-1.5 shrink-0 rounded-full',
                              profile.has_api_key ? 'bg-emerald-400' : 'bg-amber-400',
                            )}
                            title={
                              profile.has_api_key
                                ? '已配置 API Key'
                                : '未配置 API Key（本地 Ollama/vLLM 端点可免密直连，云端端点需填写 Key）'
                            }
                          />
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-ink-500">
                          {profile.model || profile.provider}
                        </div>
                      </button>
                    ))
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
                      <div className="text-xs font-semibold text-ink-900">
                        {llmIsNew ? '新建 LLM 端点 Profile' : `编辑端点：${llmDraft.name}`}
                      </div>
                      <div className="text-[11px] text-ink-500">
                        实机严格模式：流水线与对话直接向配置端点发起真实模型推理；本地 Ollama / vLLM / SGLang 等端点可留空 API Key。
                      </div>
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
                      <input
                        className="input font-mono text-[11px]"
                        value={llmDraft.model}
                        onChange={(event) => setLlmDraft({ ...llmDraft, model: event.target.value })}
                        placeholder="Qwen4-35B-A3B"
                      />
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

                  <div>
                    <div className="mb-1 flex items-center justify-between">
                      <span className="label !mb-0">mounts（三层挂载）</span>
                      <button
                        type="button"
                        className="btn !px-1.5 !py-0.5 text-[11px]"
                        onClick={() =>
                          setTemplateDraft((draft) => ({
                            ...draft,
                            mounts: [
                              ...draft.mounts,
                              {
                                host_path: '',
                                container_path: '/datasets',
                                mode: 'ro' as MountMode,
                                layer: 'dataset' as MountLayer,
                              },
                            ],
                          }))
                        }
                      >
                        <Plus className="h-3 w-3" />
                        添加挂载
                      </button>
                    </div>
                    <div className="space-y-1">
                      {templateDraft.mounts.length === 0 && (
                        <div className="rounded-md border border-dashed border-line px-2 py-1.5 text-[11px] text-ink-500">
                          暂无挂载规则
                        </div>
                      )}
                      {templateDraft.mounts.map((mount, index) => (
                        <div key={`${index}-${mount.container_path}`} className="flex items-center gap-1">
                          <input
                            className="input flex-1 font-mono text-[11px]"
                            placeholder="宿主机路径（/data/...）"
                            value={mount.host_path}
                            onChange={(event) => updateMount(index, { host_path: event.target.value })}
                          />
                          <input
                            className="input !w-36 font-mono text-[11px]"
                            placeholder="/container/path"
                            value={mount.container_path}
                            onChange={(event) =>
                              updateMount(index, { container_path: event.target.value })
                            }
                          />
                          <select
                            className="input !w-16"
                            value={mount.mode}
                            onChange={(event) =>
                              updateMount(index, { mode: event.target.value as MountMode })
                            }
                          >
                            <option value="ro">ro</option>
                            <option value="rw">rw</option>
                          </select>
                          <select
                            className="input !w-24"
                            value={mount.layer}
                            onChange={(event) =>
                              updateMount(index, { layer: event.target.value as MountLayer })
                            }
                          >
                            <option value="dataset">dataset</option>
                            <option value="workspace">workspace</option>
                            <option value="cache">cache</option>
                          </select>
                          <button
                            type="button"
                            className="btn btn-ghost !px-1.5 !py-1"
                            onClick={() =>
                              setTemplateDraft((draft) => ({
                                ...draft,
                                mounts: draft.mounts.filter((_, position) => position !== index),
                              }))
                            }
                            aria-label="删除挂载"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      ))}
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
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    void load()
  }, [load])

  const profiles = meta?.profiles ?? []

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
            (custom.temperature === undefined || custom.temperature === role.default_temperature) &&
            (custom.max_tokens === undefined || custom.max_tokens === role.default_max_tokens))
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

  const stages = meta?.stages ?? []
  const rolesByStage = meta?.items ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="card p-3">
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-ink-900">能力分组批量映射与全局兜底</span>
          <span className="text-[10px] text-ink-500">
            可按分组一键设定模型，并可对下方每个子 Agent 单独微调 System Prompt / Temperature / Max Tokens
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
                  {profiles.map((name) => (
                    <option key={name} value={name}>
                      {name}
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
            <option value="">（未设置：自动使用首个 Profile）</option>
            {profiles.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <button type="button" className="btn !py-1" onClick={() => void load()} disabled={loading}>
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            重新加载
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
                  const currentTokens = custom.max_tokens ?? role.default_max_tokens
                  const isCustom =
                    currentPrompt !== role.default_system_prompt ||
                    currentTemp !== role.default_temperature ||
                    currentTokens !== role.default_max_tokens
                  const isOpen = expandedRole === role.role_id

                  return (
                    <div
                      key={role.role_id}
                      className="rounded border border-line/80 bg-panel px-2.5 py-1.5"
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
                          className="input !w-52 !py-1 font-mono text-[10px]"
                          value={draft[role.role_id] ?? ''}
                          onChange={(event) =>
                            setDraft((previous) => ({
                              ...previous,
                              [role.role_id]: event.target.value,
                            }))
                          }
                        >
                          <option value="">（跟随全局兜底）</option>
                          {profiles.map((name) => (
                            <option key={name} value={name}>
                              {name}
                            </option>
                          ))}
                        </select>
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
                                      max_tokens: role.default_max_tokens,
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
                          <div className="grid grid-cols-2 gap-3">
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
                            <div>
                              <label className="label">Max Tokens</label>
                              <input
                                className="input font-mono text-[11px]"
                                type="number"
                                min={128}
                                max={32768}
                                step={128}
                                value={currentTokens}
                                onChange={(event) =>
                                  setParamDraft((prev) => ({
                                    ...prev,
                                    [role.role_id]: {
                                      ...prev[role.role_id],
                                      max_tokens: Number(event.target.value) || 2048,
                                    },
                                  }))
                                }
                              />
                            </div>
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
              <code className="font-mono text-sky-300">{policy?.config_path ?? './data/security.json'}</code>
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
