/**
 * 流水线级「运行时覆盖」弹窗：Runner 热切换（全局默认 / 4 个分组 / 任意单角色）。
 *
 * - 保存调用 `updatePipeline(runId, { runner_overrides })`；「清空流水线覆盖」传 `null` 回到继承配置中心；
 * - 从「待处理事项」横幅进入时自动高亮失败/阻塞角色，并提供「保存并立即重试」一键闭环。
 */
import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Loader2, RotateCcw, Save, Search, Sliders } from 'lucide-react'

import type {
  AgentRoleListResponse,
  AgentRunnerConfigStateView,
  AgentRunnerConfigView,
  AgentRunnerExecutionTargetView,
  AgentRunnerKindView,
  AgentRunnerOverridesView,
  PipelineDetailResponse,
} from '../../api/types'
import { Modal } from '../../components/Modal'
import RoleRunnerBinding from '../../components/RoleRunnerBinding'
import {
  EXECUTION_TARGET_OPTIONS,
  RUNNER_BATCH_GROUPS,
  RUNNER_KIND_OPTIONS,
  runnerKindLabel,
} from '../../components/runnerMeta'
import { cx } from '../../lib/format'
import { mergeRunnerState } from './runnerLabel'

export interface PipelineRunnerModalProps {
  open: boolean
  detail: PipelineDetailResponse | null
  /** 配置中心的全局 Runner 绑定（用于展示「继承后的生效值」） */
  globalState: AgentRunnerConfigStateView | null
  roles: AgentRoleListResponse | null
  /** 自动定位并高亮的角色（失败 / 阻塞角色） */
  highlightRoleId?: string | null
  saving?: boolean
  onClose: () => void
  onSave: (overrides: AgentRunnerOverridesView | null) => void | Promise<void>
  /** 「保存并立即重试」：保存成功后触发一次 retry */
  onSaveAndRetry?: (overrides: AgentRunnerOverridesView | null) => void | Promise<void>
}

function pickOverrides(args: {
  defaultKind: AgentRunnerKindView | ''
  defaultTarget: AgentRunnerExecutionTargetView
  groups: Record<string, AgentRunnerConfigView | null>
  roles: Record<string, AgentRunnerConfigView | null>
}): AgentRunnerOverridesView | null {
  const overrides: AgentRunnerOverridesView = {}
  if (args.defaultKind) {
    overrides.default = { kind: args.defaultKind, execution_target: args.defaultTarget }
  }
  const groups: Record<string, AgentRunnerConfigView> = {}
  Object.entries(args.groups).forEach(([key, value]) => {
    if (value) groups[key] = value
  })
  if (Object.keys(groups).length > 0) overrides.groups = groups

  const roles: Record<string, AgentRunnerConfigView> = {}
  Object.entries(args.roles).forEach(([key, value]) => {
    if (value) roles[key] = value
  })
  if (Object.keys(roles).length > 0) overrides.roles = roles

  return Object.keys(overrides).length > 0 ? overrides : null
}

export default function PipelineRunnerModal({
  open,
  detail,
  globalState,
  roles,
  highlightRoleId,
  saving = false,
  onClose,
  onSave,
  onSaveAndRetry,
}: PipelineRunnerModalProps) {
  const [defaultKind, setDefaultKind] = useState<AgentRunnerKindView | ''>('')
  const [defaultTarget, setDefaultTarget] = useState<AgentRunnerExecutionTargetView>('host_workspace')
  const [groups, setGroups] = useState<Record<string, AgentRunnerConfigView | null>>({})
  const [roleDrafts, setRoleDrafts] = useState<Record<string, AgentRunnerConfigView | null>>({})
  const [filter, setFilter] = useState('')

  /** 打开时把流水线现有覆盖灌进草稿 */
  useEffect(() => {
    if (!open) return
    const overrides = detail?.runner_overrides ?? null
    setDefaultKind((overrides?.default?.kind ?? '') as AgentRunnerKindView | '')
    setDefaultTarget(overrides?.default?.execution_target ?? 'host_workspace')
    const groupSeed: Record<string, AgentRunnerConfigView | null> = {}
    RUNNER_BATCH_GROUPS.forEach((group) => {
      groupSeed[group.key] = overrides?.groups?.[group.key] ?? null
    })
    setGroups(groupSeed)
    setRoleDrafts({ ...(overrides?.roles ?? {}) })
    setFilter('')
  }, [open, detail])

  const draftOverrides = useMemo(
    () => pickOverrides({ defaultKind, defaultTarget, groups, roles: roleDrafts }),
    [defaultKind, defaultTarget, groups, roleDrafts],
  )

  /** 合并后的预览状态：分组/单角色继承链一眼可见 */
  const previewState = useMemo(
    () => mergeRunnerState(globalState, draftOverrides),
    [globalState, draftOverrides],
  )

  const roleItems = useMemo(() => {
    const items = roles?.items ?? []
    const keyword = filter.trim().toLowerCase()
    if (!keyword) return items
    return items.filter(
      (role) =>
        role.role_id.toLowerCase().includes(keyword) ||
        role.display_name.toLowerCase().includes(keyword) ||
        role.group_label.toLowerCase().includes(keyword),
    )
  }, [roles, filter])

  const overriddenRoleCount = Object.values(roleDrafts).filter(Boolean).length
  const overriddenGroupCount = Object.values(groups).filter(Boolean).length

  const submit = (alsoRetry: boolean) => {
    const payload = draftOverrides
    if (alsoRetry && onSaveAndRetry) void onSaveAndRetry(payload)
    else void onSave(payload)
  }

  return (
    <Modal
      open={open}
      title="运行时覆盖（CLI Runner 热切换）"
      description="只影响本流水线后续步骤；清空后回到配置中心的全局绑定"
      onClose={onClose}
      width="max-w-4xl"
      footer={
        <>
          <button
            type="button"
            className="btn"
            disabled={saving}
            onClick={() => void onSave(null)}
            title="删除本流水线的全部 Runner 覆盖，恢复继承配置中心"
          >
            <RotateCcw className="h-3 w-3" /> 清空流水线覆盖
          </button>
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          {highlightRoleId && onSaveAndRetry && (
            <button
              type="button"
              className="btn border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400"
              disabled={saving}
              onClick={() => submit(true)}
            >
              {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
              保存并立即重试
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving}
            onClick={() => submit(false)}
          >
            {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
            保存覆盖
          </button>
        </>
      }
    >
      <div className="max-h-[70vh] space-y-3 overflow-auto pr-1">
        <div className="rounded border border-line bg-canvas/40 px-2.5 py-2 text-[11px] text-ink-500">
          生效顺序：<span className="font-mono text-ink-700">流水线[角色] &gt; 流水线[分组] &gt; 配置中心[角色] &gt; 配置中心[分组] &gt; 默认 &gt; 默认引擎 claude_code</span>
          。当前草稿：默认{defaultKind ? `=${runnerKindLabel(defaultKind)}` : '=继承'} · 分组覆盖 {overriddenGroupCount} 项 · 单角色覆盖 {overriddenRoleCount} 项
        </div>

        {/* 全局默认槽位 */}
        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="label">本流水线默认 Runner</span>
            <select
              className="input !py-1 font-mono text-[11px]"
              value={defaultKind}
              onChange={(event) => setDefaultKind(event.target.value as AgentRunnerKindView | '')}
            >
              <option value="">继承配置中心（{runnerKindLabel(previewState?.default?.kind)}）</option>
              {RUNNER_KIND_OPTIONS.map((option) => (
                <option key={option.kind} value={option.kind}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="label">默认执行位置</span>
            <select
              className="input !py-1 font-mono text-[11px]"
              disabled={!defaultKind}
              value={defaultTarget}
              onChange={(event) =>
                setDefaultTarget(event.target.value as AgentRunnerExecutionTargetView)
              }
            >
              {EXECUTION_TARGET_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* 4 个分组 */}
        <div>
          <div className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold text-ink-900">
            <Sliders className="h-3 w-3 text-sky-400" /> 按能力分组覆盖
          </div>
          <div className="space-y-1">
            {RUNNER_BATCH_GROUPS.map((group) => {
              const draft = groups[group.key] ?? null
              return (
                <div
                  key={group.key}
                  className="flex flex-wrap items-center gap-2 rounded border border-line bg-panel px-2.5 py-1"
                >
                  <span className="min-w-[7rem] text-[11px] font-medium text-ink-900">
                    {group.label}
                  </span>
                  <select
                    className="input !w-44 !py-0.5 font-mono text-[10px]"
                    value={draft?.kind ?? ''}
                    onChange={(event) => {
                      const value = event.target.value
                      setGroups((previous) => ({
                        ...previous,
                        [group.key]: value
                          ? {
                              ...(draft ?? {}),
                              kind: value as AgentRunnerKindView,
                            }
                          : null,
                      }))
                    }}
                  >
                    <option value="">（继承）</option>
                    {RUNNER_KIND_OPTIONS.map((option) => (
                      <option key={option.kind} value={option.kind}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <select
                    className="input !w-28 !py-0.5 font-mono text-[10px]"
                    disabled={!draft}
                    value={draft?.execution_target ?? 'host_workspace'}
                    onChange={(event) =>
                      setGroups((previous) => ({
                        ...previous,
                        [group.key]: draft
                          ? {
                              ...draft,
                              execution_target: event.target.value as AgentRunnerExecutionTargetView,
                            }
                          : null,
                      }))
                    }
                  >
                    {EXECUTION_TARGET_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <span className="ml-auto font-mono text-[10px] text-ink-500">{group.hint}</span>
                </div>
              )
            })}
          </div>
        </div>

        {/* 单角色 */}
        <div>
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-semibold text-ink-900">单角色覆盖（26 个角色）</span>
            <div className="ml-auto flex items-center gap-1">
              <Search className="h-3 w-3 text-ink-500" />
              <input
                className="input !w-44 !py-0.5 text-[10px]"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder="按角色 id / 名称过滤"
              />
            </div>
          </div>
          {highlightRoleId && (
            <div className="mb-1.5 flex items-center gap-1.5 rounded border border-rose-500/45 bg-rose-500/15 px-2 py-1 text-[10px] text-rose-200">
              <AlertTriangle className="h-3 w-3" />
              已定位到本次失败 / 阻塞的角色：
              <span className="font-mono">{highlightRoleId}</span>
              ，切换 Runner 后点「保存并立即重试」即可闭环。
            </div>
          )}
          <div className="max-h-72 space-y-1 overflow-auto rounded border border-line bg-panel/60 p-1.5">
            {roleItems.map((role) => (
              <div
                key={role.role_id}
                className={cx(
                  'flex flex-wrap items-center gap-2 rounded px-1.5 py-1',
                  role.role_id === highlightRoleId
                    ? 'border border-rose-500/45 bg-rose-500/10'
                    : 'border border-transparent',
                )}
              >
                <span className="min-w-[9rem] truncate text-[11px] text-ink-900">
                  {role.display_name}
                  <span className="ml-1 font-mono text-[10px] text-ink-300">{role.role_id}</span>
                </span>
                <RoleRunnerBinding
                  roleId={role.role_id}
                  group={role.group}
                  state={previewState}
                  draft={roleDrafts[role.role_id] ?? null}
                  onChange={(next) =>
                    setRoleDrafts((previous) => ({ ...previous, [role.role_id]: next }))
                  }
                />
              </div>
            ))}
            {roleItems.length === 0 && (
              <div className="py-3 text-center text-[11px] text-ink-500">没有匹配的角色</div>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}
