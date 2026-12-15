/**
 * 「模型与 Prompt 热切换」弹窗。
 *
 * 旧版是右侧常驻的 380px 面板，挤压主工作区；现在从「更多操作 → 模型与 Prompt 设置」
 * 打开，保留按角色 / 按能力分组切换模型、微调 System Prompt 与 Temperature、一键重置。
 */
import { useMemo, useState } from 'react'
import { AlertTriangle, RotateCcw, Sliders } from 'lucide-react'

import { Modal } from '../../components/Modal'
import { cx } from '../../lib/format'
import type {
  AgentGroupKey,
  AgentRoleBindingView,
  AgentRoleListResponse,
  AgentRoleParamConfig,
  PipelineDetailResponse,
} from '../../api/types'

const GROUP_LABELS: Record<AgentGroupKey, string> = {
  ideation: '调研与构思组',
  coding: '编程与实验组',
  review: '评审组',
  writing: '写作与终审组',
}

const SOURCE_LABEL: Record<string, string> = {
  session_override: '会话覆盖',
  global_default: '全局默认',
  fallback: '兜底',
  unbound: '未绑定',
}

const SOURCE_STYLE: Record<string, string> = {
  session_override: 'border-violet-500/40 bg-violet-500/15 text-violet-300',
  global_default: 'border-sky-500/35 bg-sky-500/15 text-sky-300',
  fallback: 'border-line bg-surface text-ink-500',
  unbound: 'border-amber-500/35 bg-amber-500/15 text-amber-300',
}

export interface ModelPromptModalProps {
  open: boolean
  detail: PipelineDetailResponse | null
  roles: AgentRoleListResponse | null
  busy: boolean
  onClose: () => void
  onSwitchRole: (roleId: string, profile: string | null) => void
  onSwitchGroup: (group: AgentGroupKey, profile: string | null) => void
  onSavePromptOverride: (roleId: string, patch: Partial<AgentRoleParamConfig> | null) => void
  onResetAll: () => void
}

export default function ModelPromptModal({
  open,
  detail,
  roles,
  busy,
  onClose,
  onSwitchRole,
  onSwitchGroup,
  onSavePromptOverride,
  onResetAll,
}: ModelPromptModalProps) {
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null)
  const [promptDraft, setPromptDraft] = useState('')
  const [tempDraft, setTempDraft] = useState(0.3)

  const profileItems = useMemo(() => {
    if (roles?.profile_items && roles.profile_items.length > 0) return roles.profile_items
    return (roles?.profiles ?? []).map((name) => ({ name, enabled: true }))
  }, [roles])

  if (!detail) return null

  const overrides = detail.overrides ?? {}
  const groups = roles?.groups ?? []
  const effectiveByRole = new Map(detail.agent_models.map((item) => [item.role_id, item]))
  const overrideCount =
    Object.keys(overrides).length + Object.keys(detail.prompt_overrides ?? {}).length

  const groupSelection = (roleIds: string[]): string => {
    const values = roleIds.map((roleId) => effectiveByRole.get(roleId)?.llm_profile_name ?? '')
    const unique = new Set(values)
    return unique.size === 1 ? (values[0] ?? '') : ''
  }

  const stageIds = Array.from(new Set(detail.agent_models.map((item) => item.stage))).sort(
    (a, b) => a - b,
  )

  const openEditor = (item: AgentRoleBindingView) => {
    if (editingRoleId === item.role_id) {
      setEditingRoleId(null)
      return
    }
    setEditingRoleId(item.role_id)
    setPromptDraft(item.system_prompt)
    setTempDraft(item.temperature)
  }

  return (
    <Modal
      open={open}
      title="模型与 Prompt 热切换"
      description="切换会对下一次 Agent 调用立即生效；Prompt 与 Temperature 仅作用于本任务会话。"
      onClose={onClose}
      width="max-w-4xl"
      footer={
        <button
          type="button"
          className="btn"
          disabled={busy || overrideCount === 0}
          onClick={onResetAll}
          title="清空本会话全部模型与提示词覆盖"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          重置全部覆盖（{overrideCount}）
        </button>
      }
    >
      <div className="space-y-3">
        <div className="rounded-md border border-line bg-surface/40 p-3">
          <div className="mb-2 flex items-center gap-1.5 text-sm font-semibold text-ink-700">
            <Sliders className="h-4 w-4 text-violet-400" />
            按能力分组一键切换
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {groups.map((group) => (
              <label key={group.key} className="block">
                <span className="label">{GROUP_LABELS[group.key] ?? group.label}</span>
                <select
                  className="input font-mono"
                  value={groupSelection(group.role_ids)}
                  disabled={busy}
                  onChange={(event) => {
                    const value = event.target.value
                    onSwitchGroup(group.key, value === '' ? null : value)
                  }}
                >
                  <option value="">（跟随全局）</option>
                  {profileItems.map((profile) => (
                    <option key={profile.name} value={profile.name}>
                      {profile.name}
                      {profile.enabled === false ? ' (已停用)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
        </div>

        {stageIds.map((stage) => (
          <details key={stage} open className="rounded-md border border-line bg-panel">
            <summary className="cursor-pointer px-3 py-2 text-sm font-semibold text-ink-700 hover:bg-surface">
              Stage {stage} · {detail.agent_models.filter((item) => item.stage === stage).length} 个角色
            </summary>
            <div className="space-y-2 border-t border-line p-2">
              {detail.agent_models
                .filter((item) => item.stage === stage)
                .map((item) => {
                  const isEditing = editingRoleId === item.role_id
                  const hasPromptOverride = Boolean(detail.prompt_overrides?.[item.role_id])
                  return (
                    <div
                      key={item.role_id}
                      className="rounded-md border border-line/60 bg-surface/30 p-2 transition hover:border-line"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-sm font-medium text-ink-900">
                              {item.display_name}
                            </span>
                            {hasPromptOverride && (
                              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-xs text-amber-300">
                                Prompt 已调
                              </span>
                            )}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                            <span
                              className={cx(
                                'chip',
                                SOURCE_STYLE[item.source] ?? SOURCE_STYLE.fallback,
                              )}
                            >
                              {SOURCE_LABEL[item.source] ?? item.source}
                            </span>
                            <span className="truncate font-mono text-xs text-ink-500">
                              {item.llm_profile_name ?? '—'} · T={item.temperature}
                            </span>
                          </div>
                        </div>
                        <button
                          type="button"
                          className={cx('btn !py-1', isEditing && 'border-sky-400/50 text-sky-300')}
                          onClick={() => openEditor(item)}
                          title="微调当前会话该角色的 System Prompt 与参数"
                        >
                          调参
                        </button>
                        <select
                          className={cx(
                            'input !w-40 font-mono',
                            item.configured_profile_disabled && 'border-amber-500/50 text-amber-200',
                          )}
                          value={overrides[item.role_id] ?? ''}
                          disabled={busy}
                          onChange={(event) => {
                            const value = event.target.value
                            onSwitchRole(item.role_id, value === '' ? null : value)
                          }}
                          title="切换该角色模型（下一次调用生效）"
                        >
                          <option value="">跟随全局</option>
                          {profileItems.map((profile) => (
                            <option key={profile.name} value={profile.name}>
                              {profile.name}
                              {profile.enabled === false ? ' (已停用)' : ''}
                            </option>
                          ))}
                        </select>
                      </div>

                      {item.configured_profile_disabled && (
                        <div className="mt-1.5 flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-200">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                          <span className="truncate">
                            原绑定「{item.configured_profile_name ?? '—'}」已停用 → 自动回退至「
                            {item.llm_profile_name ?? '无可用启用端点'}」
                          </span>
                        </div>
                      )}

                      {isEditing && (
                        <div className="mt-2 space-y-2 rounded-md border border-line bg-console-bg p-2.5">
                          <label className="block">
                            <span className="label">会话级 System Prompt</span>
                            <textarea
                              className="input h-28 resize-y font-mono text-sm"
                              value={promptDraft}
                              onChange={(event) => setPromptDraft(event.target.value)}
                            />
                          </label>
                          <label className="block max-w-[12rem]">
                            <span className="label">Temperature</span>
                            <input
                              type="number"
                              step={0.05}
                              min={0}
                              max={2}
                              className="input font-mono"
                              value={tempDraft}
                              onChange={(event) => setTempDraft(Number(event.target.value))}
                            />
                          </label>
                          <div className="text-xs text-ink-500">
                            输出上限由 LLM 端点决定，不再按角色设置
                          </div>
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              className="btn"
                              disabled={busy}
                              onClick={() => {
                                onSavePromptOverride(item.role_id, null)
                                setEditingRoleId(null)
                              }}
                            >
                              恢复默认
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={busy}
                              onClick={() => {
                                onSavePromptOverride(item.role_id, {
                                  system_prompt: promptDraft,
                                  temperature: tempDraft,
                                })
                                setEditingRoleId(null)
                              }}
                            >
                              应用参数
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
            </div>
          </details>
        ))}
        {detail.agent_models.length === 0 && (
          <div className="p-3 text-sm text-ink-500">暂无角色（请先在配置中心创建 LLM Profile）</div>
        )}
      </div>
    </Modal>
  )
}
