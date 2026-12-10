import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  Boxes,
  KeyRound,
  Loader2,
  Plus,
  Save,
  Settings2,
  Trash2,
} from 'lucide-react'

import {
  deleteLlmProfile,
  deleteTemplate,
  fetchAgentRoles,
  listLlmProfiles,
  listTemplates,
  saveLlmProfile,
  saveAgentModelBindings,
  saveTemplate,
} from '../api'
import { ApiError, errorText } from '../api/client'
import type {
  AgentGroupKey,
  AgentRoleListResponse,
  ContainerTemplateView,
  LLMProfileView,
  MountLayer,
  MountMode,
  MountRule,
  MountViolationDetail,
} from '../api/types'
import EnvEditor from '../components/EnvEditor'
import type { ToastApi } from '../components/Toast'
import { cx } from '../lib/format'

export interface ConfigCenterPageProps {
  toast: ToastApi
  onConfigChanged: () => void
}

type Tab = 'llm' | 'templates' | 'agents'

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
  base_url: '',
  api_key: '',
  model: '',
  http_proxy: '',
  timeout_sec: 600,
  extraParamsText: '{}',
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

/**
 * 全局配置中心：LLM Profile 与容器模板。
 * 单条保存走 `PUT /api/v1/config/{llm-profiles,templates}/{name}`，
 * 因此不会像「整体替换」那样误删其他条目；`***REDACTED***` 占位符回传时后端保留原密文。
 */
export function ConfigCenterPage({ toast, onConfigChanged }: ConfigCenterPageProps) {
  const [tab, setTab] = useState<Tab>('llm')
  const [profiles, setProfiles] = useState<LLMProfileView[]>([])
  const [templates, setTemplates] = useState<ContainerTemplateView[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [violations, setViolations] = useState<MountViolationDetail | null>(null)

  const [llmDraft, setLlmDraft] = useState<LlmDraft>(EMPTY_LLM)
  const [llmIsNew, setLlmIsNew] = useState(true)
  const [templateDraft, setTemplateDraft] = useState<TemplateDraft>(EMPTY_TEMPLATE)
  const [templateIsNew, setTemplateIsNew] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [profileResponse, templateResponse] = await Promise.all([
        listLlmProfiles(),
        listTemplates(),
      ])
      setProfiles(profileResponse.items)
      setTemplates(templateResponse.items)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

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
      await saveLlmProfile(name, {
        provider: llmDraft.provider,
        base_url: llmDraft.base_url,
        api_key: llmDraft.api_key,
        model: llmDraft.model,
        http_proxy: llmDraft.http_proxy,
        timeout_sec: llmDraft.timeout_sec,
        extra_params: extraParams,
      })
      toast.push(`已保存 LLM Profile：${name}`, 'success')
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

  const removeLlm = async () => {
    const name = llmDraft.name.trim()
    if (!name) return
    setSaving(true)
    try {
      await deleteLlmProfile(name)
      toast.push(`已删除 LLM Profile：${name}`, 'success')
      setLlmDraft(EMPTY_LLM)
      setLlmIsNew(true)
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
      // 挂载白名单越界：后端返回 422 + detail.violations，这里要显式列出来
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

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 flex-1 flex-col p-3">
        <div className="mb-2 flex items-center gap-2">
          <Settings2 className="h-4 w-4 text-ink-500" />
          <h1 className="text-sm font-semibold text-ink-900">全局配置中心</h1>
          <div className="ml-2 flex items-center gap-0.5 rounded-lg bg-canvas p-0.5">
            <button
              type="button"
              className={cx('tab', tab === 'llm' && 'tab-active')}
              onClick={() => setTab('llm')}
            >
              <KeyRound className="h-3.5 w-3.5" />
              LLM Profiles
            </button>
            <button
              type="button"
              className={cx('tab', tab === 'templates' && 'tab-active')}
              onClick={() => setTab('templates')}
            >
              <Boxes className="h-3.5 w-3.5" />
              容器模板
            </button>
            <button
              type="button"
              className={cx('tab', tab === 'agents' && 'tab-active')}
              onClick={() => setTab('agents')}
            >
              <Bot className="h-3.5 w-3.5" />
              Agent 模型默认映射
            </button>
          </div>
          <span className="text-[11px] text-ink-500">
            单条保存（PUT .../{'{name}'}）；`***REDACTED***` 占位符回传不会覆盖原密文
          </span>
          <button type="button" className="btn ml-auto !py-1" onClick={() => void load()} disabled={loading}>
            {loading ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
            重新加载
          </button>
        </div>

        {error && (
          <div className="mb-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-1.5 text-[11px] text-rose-800">
            {error}
          </div>
        )}

        {violations && (
          <div className="mb-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
            <div className="mb-1 flex items-center gap-1 font-semibold">
              <AlertTriangle className="h-3.5 w-3.5" />
              挂载宿主机路径不在 mount_whitelist 允许范围内（后端 422）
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
              <div className="mt-1 text-amber-800/80">
                允许的宿主机根目录：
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
        ) : (
        <div className="flex min-h-0 flex-1 gap-2">
          {/* 列表 */}
          <div className="flex w-56 shrink-0 flex-col gap-2">
            <button
              type="button"
              className="btn w-full justify-center !py-1"
              onClick={() => {
                if (tab === 'llm') {
                  setLlmDraft(EMPTY_LLM)
                  setLlmIsNew(true)
                } else {
                  setTemplateDraft(EMPTY_TEMPLATE)
                  setTemplateIsNew(true)
                }
              }}
            >
              <Plus className="h-3 w-3" />
              新建{tab === 'llm' ? ' Profile' : '模板'}
            </button>
            <div className="card min-h-0 flex-1 overflow-auto p-1">
              {tab === 'llm'
                ? profiles.map((profile) => (
                    <button
                      key={profile.name}
                      type="button"
                      onClick={() => {
                        setLlmDraft(llmToDraft(profile))
                        setLlmIsNew(false)
                      }}
                      className={cx(
                        'block w-full truncate rounded px-2 py-1.5 text-left text-[11px]',
                        llmDraft.name === profile.name && !llmIsNew
                          ? 'bg-ink-900 text-white'
                          : 'hover:bg-canvas',
                      )}
                    >
                      <div className="truncate font-medium">{profile.name}</div>
                      <div
                        className={cx(
                          'truncate text-[10px]',
                          llmDraft.name === profile.name && !llmIsNew
                            ? 'text-white/60'
                            : 'text-ink-500',
                        )}
                      >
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
                        'block w-full truncate rounded px-2 py-1.5 text-left text-[11px]',
                        templateDraft.name === template.name && !templateIsNew
                          ? 'bg-ink-900 text-white'
                          : 'hover:bg-canvas',
                      )}
                    >
                      <div className="truncate font-medium">{template.name}</div>
                      <div
                        className={cx(
                          'truncate text-[10px]',
                          templateDraft.name === template.name && !templateIsNew
                            ? 'text-white/60'
                            : 'text-ink-500',
                        )}
                      >
                        {template.image}
                      </div>
                    </button>
                  ))}
              {((tab === 'llm' && profiles.length === 0) ||
                (tab === 'templates' && templates.length === 0)) && (
                <div className="p-2 text-[11px] text-ink-500">暂无条目</div>
              )}
            </div>
          </div>

          {/* 编辑器 */}
          <div className="card min-h-0 flex-1 overflow-auto p-3">
            {tab === 'llm' ? (
              <div className="space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="label">名称（URL 路径）</label>
                    <input
                      className="input font-mono text-[11px]"
                      value={llmDraft.name}
                      readOnly={!llmIsNew}
                      onChange={(event) => setLlmDraft({ ...llmDraft, name: event.target.value })}
                      placeholder="default"
                    />
                  </div>
                  <div>
                    <label className="label">provider</label>
                    <input
                      className="input"
                      value={llmDraft.provider}
                      onChange={(event) => setLlmDraft({ ...llmDraft, provider: event.target.value })}
                    />
                  </div>
                  <div>
                    <label className="label">base_url</label>
                    <input
                      className="input font-mono text-[11px]"
                      value={llmDraft.base_url}
                      onChange={(event) => setLlmDraft({ ...llmDraft, base_url: event.target.value })}
                    />
                  </div>
                  <div>
                    <label className="label">model</label>
                    <input
                      className="input font-mono text-[11px]"
                      value={llmDraft.model}
                      onChange={(event) => setLlmDraft({ ...llmDraft, model: event.target.value })}
                    />
                  </div>
                  <div>
                    <label className="label">api_key（占位符回传即保留原值）</label>
                    <input
                      className="input font-mono text-[11px]"
                      type="password"
                      value={llmDraft.api_key}
                      onChange={(event) => setLlmDraft({ ...llmDraft, api_key: event.target.value })}
                    />
                  </div>
                  <div>
                    <label className="label">http_proxy</label>
                    <input
                      className="input font-mono text-[11px]"
                      value={llmDraft.http_proxy}
                      onChange={(event) =>
                        setLlmDraft({ ...llmDraft, http_proxy: event.target.value })
                      }
                    />
                  </div>
                  <div>
                    <label className="label">timeout_sec</label>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      value={llmDraft.timeout_sec}
                      onChange={(event) =>
                        setLlmDraft({ ...llmDraft, timeout_sec: Number(event.target.value) || 1 })
                      }
                    />
                  </div>
                </div>
                <div>
                  <label className="label">extra_params（JSON）</label>
                  <textarea
                    className="input h-28 resize-y font-mono text-[11px]"
                    value={llmDraft.extraParamsText}
                    onChange={(event) =>
                      setLlmDraft({ ...llmDraft, extraParamsText: event.target.value })
                    }
                  />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={saving}
                    onClick={() => void saveLlm()}
                  >
                    {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
                    保存此 Profile
                  </button>
                  {!llmIsNew && (
                    <button
                      type="button"
                      className="btn btn-danger"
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
                    <label className="label">名称（URL 路径）</label>
                    <input
                      className="input font-mono text-[11px]"
                      value={templateDraft.name}
                      readOnly={!templateIsNew}
                      onChange={(event) =>
                        setTemplateDraft({ ...templateDraft, name: event.target.value })
                      }
                      placeholder="gpu-py311"
                    />
                  </div>
                  <div className="col-span-2">
                    <label className="label">image</label>
                    <input
                      className="input font-mono text-[11px]"
                      value={templateDraft.image}
                      onChange={(event) =>
                        setTemplateDraft({ ...templateDraft, image: event.target.value })
                      }
                      placeholder="pytorch/pytorch:2.3.0-cuda12.1-cudnn8-runtime"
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
                      className="input"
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

                {/* mounts 表格 */}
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
                          placeholder="宿主机路径（需在 mount_whitelist 内）"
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

                <div className="flex items-center gap-2">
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
                      className="btn btn-danger"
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
        )}
      </div>
    </div>
  )
}


// ---------------------------------------------------------------------------
// 阶段4：Agent 模型默认映射（4 个能力分组批量设定 + 23/26 个角色逐条选配）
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
      `已把「${label}」${roleIds.length} 个角色预填为 ${profile || '（跟随全局兜底）'}，别忘了点「保存映射」`,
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
      const saved = await saveAgentModelBindings({ bindings, replace: true })
      toast.push(`已保存全局角色→模型映射（兜底：${saved.default_binding ?? '未设置'}）`, 'success')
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
      <div className="card p-2">
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold text-ink-900">能力分组一键批量设定</span>
          <span className="text-[10px] text-ink-500">
            先选 Profile → 点「应用」预填该组全部角色 → 最后统一「保存映射」
          </span>
          <span className="ml-auto text-[10px] text-ink-500">
            可用 LLM Profile：{profiles.length} 个
          </span>
        </div>
        <div className="grid grid-cols-4 gap-2">
          {AGENT_GROUPS.map((group) => (
            <div key={group.key} className="space-y-1">
              <div className="text-[10px] text-ink-500">{group.label}</div>
              <div className="flex gap-1">
                <select
                  className="input !py-0.5 font-mono text-[10px]"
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
                  className="btn !px-1.5 !py-0.5 text-[10px]"
                  onClick={() => applyGroup(group.key)}
                >
                  应用
                </button>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-[10px] text-ink-500">全局兜底默认模型</span>
          <select
            className="input !w-56 !py-0.5 font-mono text-[10px]"
            value={defaultDraft}
            onChange={(event) => setDefaultDraft(event.target.value)}
          >
            <option value="">（未设置：自动使用首个可用 Profile）</option>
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
            保存映射
          </button>
        </div>
      </div>

      <div className="card min-h-0 flex-1 overflow-auto p-2">
        {stages.map((stage) => (
          <details key={stage.stage} open className="mb-1 rounded border border-line">
            <summary className="cursor-pointer px-2 py-1 text-[11px] font-semibold text-ink-700">
              {stage.label} · {stage.role_ids.length} 个角色
            </summary>
            <div className="space-y-0.5 px-1 pb-1">
              {rolesByStage
                .filter((role) => role.stage === stage.stage)
                .map((role) => (
                  <div
                    key={role.role_id}
                    className="flex items-center gap-2 rounded px-2 py-1 hover:bg-canvas"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-[11px] font-medium text-ink-900">
                          {role.display_name}
                        </span>
                        <span className="font-mono text-[9px] text-ink-400">{role.role_id}</span>
                        <span className="chip border-line bg-canvas !px-1 !py-0 text-[9px]">
                          {role.group_label}
                        </span>
                        <span className="chip border-line bg-canvas !px-1 !py-0 text-[9px]">
                          {role.workspace_scope}
                        </span>
                      </div>
                      <div className="truncate text-[10px] text-ink-500">{role.description}</div>
                    </div>
                    <select
                      className="input !w-56 !py-0.5 font-mono text-[10px]"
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
                ))}
            </div>
          </details>
        ))}
        {!meta && <div className="p-2 text-[11px] text-ink-500">正在加载角色注册表…</div>}
        {meta && profiles.length === 0 && (
          <div className="p-2 text-[11px] text-amber-700">
            还没有 LLM Profile：请先在「LLM Profiles」页签创建 Profile，再回来做角色映射。
          </div>
        )}
      </div>
    </div>
  )
}

export default ConfigCenterPage
