/**
 * 「26 角色」页签里的单个角色 Runner 绑定控件（Runner × Model 联合视图）。
 *
 * - 继承：不写入单角色覆盖，生效值来自分组 / 全局默认；
 * - 覆盖：写入 `roles[role_id]`，可选执行位置；
 * - 徽标说明生效来源（单角色 / 分组 / 默认）与自动桥接提示。
 */
import { Link2, Split, Zap } from 'lucide-react'

import type {
  AgentRunnerConfigStateView,
  AgentRunnerConfigView,
  AgentRunnerExecutionTargetView,
  AgentRunnerKindView,
} from '../api/types'
import { cx } from '../lib/format'
import {
  EXECUTION_TARGET_OPTIONS,
  RUNNER_KIND_OPTIONS,
  RUNNER_SOURCE_LABELS,
  effectiveRunnerFor,
  executionTargetLabel,
  needsAnthropicBridge,
  runnerKindLabel,
} from './runnerMeta'

export interface RoleRunnerBindingProps {
  roleId: string
  /** 角色所属能力分组（ideation / coding / review / writing） */
  group: string
  /** 全局 Runner 绑定状态（可能尚未加载） */
  state: AgentRunnerConfigStateView | null
  /** 该角色的草稿覆盖（null = 继承分组/默认） */
  draft: AgentRunnerConfigView | null
  /** 该角色当前生效的 LLM 端点协议（用于判断是否需要协议桥接） */
  provider?: string | null
  onChange: (next: AgentRunnerConfigView | null) => void
  disabled?: boolean
}

export default function RoleRunnerBinding({
  roleId,
  group,
  state,
  draft,
  provider,
  onChange,
  disabled = false,
}: RoleRunnerBindingProps) {
  // 生效值：草稿优先（保存前就能看到结果），没有草稿则按 分组 → 默认 解析
  const previewState: AgentRunnerConfigStateView | null = state
    ? { ...state, roles: { ...(state.roles ?? {}) } }
    : null
  if (previewState) {
    if (draft) previewState.roles[roleId] = draft
    else delete previewState.roles[roleId]
  }
  const effective = effectiveRunnerFor(previewState, roleId, group)
  const source = draft ? 'role' : effective.source
  const bridgeHint = needsAnthropicBridge(effective.config.kind, provider)

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span
        className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-[9px] text-ink-500"
        title="Runner 绑定的生效来源"
      >
        {source === 'role' ? (
          <Split className="h-2.5 w-2.5 text-sky-400" />
        ) : (
          <Link2 className="h-2.5 w-2.5 text-ink-500" />
        )}
        {RUNNER_SOURCE_LABELS[source]}
      </span>
      <select
        className="input !w-40 !py-0.5 font-mono text-[10px]"
        value={draft?.kind ?? ''}
        disabled={disabled}
        onChange={(event) => {
          const value = event.target.value
          onChange(
            value
              ? { ...(draft ?? {}), kind: value as AgentRunnerKindView }
              : null,
          )
        }}
        title={`Runner（当前生效：${runnerKindLabel(effective.config.kind)}）`}
      >
        <option value="">（继承分组/默认）</option>
        {RUNNER_KIND_OPTIONS.map((option) => (
          <option key={option.kind} value={option.kind}>
            {option.label}
          </option>
        ))}
      </select>
      <select
        className="input !w-28 !py-0.5 font-mono text-[10px]"
        value={draft?.execution_target ?? effective.config.execution_target ?? 'host_workspace'}
        disabled={disabled || !draft}
        onChange={(event) =>
          onChange(
            draft
              ? {
                  ...draft,
                  execution_target: event.target.value as AgentRunnerExecutionTargetView,
                }
              : null,
          )
        }
        title={draft ? '执行位置' : `执行位置继承自${RUNNER_SOURCE_LABELS[source]}`}
      >
        {EXECUTION_TARGET_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <span
        className={cx(
          'rounded border px-1.5 py-0.5 text-[9px]',
          draft
            ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
            : 'border-line bg-surface text-ink-500',
        )}
        title={`生效：${runnerKindLabel(effective.config.kind)} · ${executionTargetLabel(
          effective.config.execution_target,
        )}`}
      >
        {runnerKindLabel(effective.config.kind)}
      </span>
      {bridgeHint && (
        <span
          className="inline-flex items-center gap-1 rounded border border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 text-[9px] text-sky-200"
          title="该端点不是 anthropic 协议：执行时后端会自动启动 OpenAI→Anthropic 本地桥接"
        >
          <Zap className="h-2.5 w-2.5" />
          自动桥接（OpenAI→Anthropic）
        </span>
      )}
    </div>
  )
}
