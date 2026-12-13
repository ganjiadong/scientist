/**
 * 配置中心 · CLI 运行时（Runner 层）
 *
 * 三块内容：
 * 1. 顶部探测状态区：6 种 Runner 的实时探测结果（可用/未安装、二进制、版本、能力标签、诊断）；
 * 2. 全局默认 Runner：kind / 执行位置 / 沙箱 + 高级 CLI 参数（binary / extra_args / command_template / env_overrides）；
 * 3. 按 4 个角色分组批量覆盖（继承全局默认，或单独设定 kind + execution_target + sandbox）。
 *
 * 保存走 `PUT /api/v1/config/runners`（`null` 槽位 = 清空该覆盖，`replace` 只用于「一键恢复 builtin」）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Terminal,
  XCircle,
} from 'lucide-react'

import { fetchRunnerConfig, fetchRunners, saveRunnerConfig } from '../api'
import { errorText } from '../api/client'
import type {
  AgentRunnerConfigResponse,
  AgentRunnerConfigUpdate,
  AgentRunnerConfigView,
  AgentRunnerExecutionTargetView,
  AgentRunnerKindView,
  AgentRunnerProbeView,
  AgentRunnerSandboxView,
} from '../api/types'
import { cx } from '../lib/format'
import EnvEditor from './EnvEditor'
import type { ToastApi } from './Toast'
import {
  COMMAND_TEMPLATE_PLACEHOLDERS,
  EXECUTION_TARGET_OPTIONS,
  RUNNER_BATCH_GROUPS,
  RUNNER_KIND_OPTIONS,
  SANDBOX_OPTIONS,
  executionTargetLabel,
  featureTags,
  runnerKindLabel,
} from './runnerMeta'

export interface RunnerConfigPanelProps {
  toast: ToastApi
  onConfigChanged: () => void
}

const EMPTY_DEFAULT: AgentRunnerConfigView = { kind: 'builtin', execution_target: 'host_workspace' }

/** `extra_args` 文本 → 数组（支持用引号包住含空格的参数） */
export function splitArgsText(text: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        out.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current) out.push(current)
  return out
}

function cloneConfig(config: AgentRunnerConfigView | null | undefined): AgentRunnerConfigView | null {
  if (!config) return null
  const next: AgentRunnerConfigView = { kind: config.kind }
  if (config.execution_target) next.execution_target = config.execution_target
  if (config.binary) next.binary = config.binary
  if (config.extra_args && config.extra_args.length > 0) next.extra_args = [...config.extra_args]
  if (config.command_template) next.command_template = config.command_template
  if (config.sandbox) next.sandbox = config.sandbox
  if (config.env_overrides) next.env_overrides = { ...config.env_overrides }
  return next
}

/** 探测卡片 */
function RunnerProbeCard({ probe }: { probe: AgentRunnerProbeView }) {
  const tags = featureTags(probe.features)
  return (
    <div
      className={cx(
        'rounded border bg-panel px-2.5 py-2',
        probe.available ? 'border-emerald-500/35' : 'border-line/80',
      )}
    >
      <div className="flex items-center gap-1.5">
        {probe.available ? (
          <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-400" />
        ) : (
          <XCircle className="h-3 w-3 shrink-0 text-slate-500" />
        )}
        <span className="truncate text-[11px] font-semibold text-ink-900">{probe.display_name}</span>
        <span
          className={cx(
            'ml-auto shrink-0 rounded border px-1 py-0 text-[9px]',
            probe.available
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : 'border-slate-500/40 bg-slate-500/15 text-slate-300',
          )}
        >
          {probe.available ? '可用' : '未安装'}
        </span>
      </div>
      <div className="mt-1 truncate font-mono text-[10px] text-ink-500" title={probe.binary ?? '未找到二进制'}>
        {probe.binary ?? '—'}
        {probe.version ? ` · v${probe.version}` : ''}
      </div>
      {tags.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {tags.map((tag) => (
            <span
              key={tag}
              className="rounded border border-line bg-surface px-1 py-0 text-[9px] text-ink-700"
            >
              {tag}
            </span>
          ))}
        </div>
      )}
      {probe.message && (
        <div className="mt-1 line-clamp-2 text-[10px] leading-tight text-amber-300/90" title={probe.message}>
          {probe.message}
        </div>
      )}
    </div>
  )
}

export default function RunnerConfigPanel({ toast, onConfigChanged }: RunnerConfigPanelProps) {
  const [probes, setProbes] = useState<AgentRunnerProbeView[]>([])
  const [config, setConfig] = useState<AgentRunnerConfigResponse | null>(null)
  const [defaultDraft, setDefaultDraft] = useState<AgentRunnerConfigView>(EMPTY_DEFAULT)
  const [groupDrafts, setGroupDrafts] = useState<Record<string, AgentRunnerConfigView | null>>({})
  const [envDraft, setEnvDraft] = useState<Record<string, string>>({})
  const [extraArgsText, setExtraArgsText] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [probing, setProbing] = useState(false)
  const [saving, setSaving] = useState(false)

  const applyState = useCallback((state: AgentRunnerConfigResponse) => {
    const base = cloneConfig(state.default) ?? EMPTY_DEFAULT
    setDefaultDraft(base)
    setExtraArgsText((base.extra_args ?? []).join(' '))
    setEnvDraft(base.env_overrides ?? {})
    const groups: Record<string, AgentRunnerConfigView | null> = {}
    RUNNER_BATCH_GROUPS.forEach((group) => {
      groups[group.key] = cloneConfig(state.groups?.[group.key])
    })
    setGroupDrafts(groups)
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [list, state] = await Promise.all([fetchRunners(), fetchRunnerConfig()])
      setProbes(list.items)
      setConfig(state)
      applyState(state)
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setLoading(false)
    }
  }, [applyState, toast])

  useEffect(() => {
    void load()
  }, [load])

  const reprobe = async () => {
    setProbing(true)
    try {
      const list = await fetchRunners()
      setProbes(list.items)
      const online = list.items.filter((item) => item.available).length
      toast.push(`已重新探测：${online}/${list.items.length} 个 Runner 可用`, online > 0 ? 'success' : 'info')
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setProbing(false)
    }
  }

  const patchDefault = (patch: Partial<AgentRunnerConfigView>) => {
    setDefaultDraft((previous) => ({ ...previous, ...patch }))
  }

  const buildDefaultConfig = (): AgentRunnerConfigView => {
    const next: AgentRunnerConfigView = { kind: defaultDraft.kind }
    if (defaultDraft.execution_target) next.execution_target = defaultDraft.execution_target
    if (defaultDraft.sandbox) next.sandbox = defaultDraft.sandbox
    const binary = String(defaultDraft.binary ?? '').trim()
    if (binary) next.binary = binary
    const args = splitArgsText(extraArgsText)
    if (args.length > 0) next.extra_args = args
    const template = String(defaultDraft.command_template ?? '').trim()
    if (template) next.command_template = template
    if (Object.keys(envDraft).length > 0) next.env_overrides = { ...envDraft }
    return next
  }

  const save = async () => {
    setSaving(true)
    try {
      const groups: Record<string, AgentRunnerConfigView | null> = {}
      RUNNER_BATCH_GROUPS.forEach((group) => {
        const draft = groupDrafts[group.key]
        // 整份草稿回写：UI 未暴露的字段（binary / extra_args / command_template / env_overrides）不丢
        groups[group.key] = draft ? { ...draft } : null
      })
      const payload: AgentRunnerConfigUpdate = { default: buildDefaultConfig(), groups }
      const saved = await saveRunnerConfig(payload)
      setConfig(saved)
      applyState(saved)
      toast.push(`已保存运行时配置（默认：${runnerKindLabel(saved.default.kind)}）`, 'success')
      await reprobe()
      onConfigChanged()
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const resetToBuiltin = async () => {
    setSaving(true)
    try {
      const saved = await saveRunnerConfig({ replace: true, default: { kind: 'builtin' } })
      setConfig(saved)
      applyState(saved)
      toast.push('已恢复 builtin 默认（分组 / 单角色的 Runner 覆盖已清空）', 'success')
      await reprobe()
      onConfigChanged()
    } catch (error) {
      toast.push(errorText(error), 'error')
    } finally {
      setSaving(false)
    }
  }

  const probeByKind = useMemo(() => {
    const map = new Map<string, AgentRunnerProbeView>()
    probes.forEach((probe) => map.set(probe.kind, probe))
    return map
  }, [probes])

  const availableCount = probes.filter((probe) => probe.available).length
  const defaultProbe = probeByKind.get(defaultDraft.kind)
  const isCustomCli = defaultDraft.kind === 'custom_cli'
  const targetInContainer = defaultDraft.execution_target === 'in_container'

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto">
      {/* 顶部探测状态区 */}
      <div className="card p-3">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Terminal className="h-3.5 w-3.5 text-sky-400" />
          <span className="text-xs font-semibold text-ink-900">CLI 运行时探测</span>
          <span className="font-mono text-[10px] text-ink-500">
            {availableCount}/{probes.length || 6} 可用
          </span>
          {config?.env_default && (
            <span
              className="chip border-amber-500/40 bg-amber-500/15 text-[10px] text-amber-200"
              title="环境变量覆盖了全局默认槽位（优先于配置中心保存的值）"
            >
              <AlertTriangle className="h-2.5 w-2.5" />
              PAPER_FACTORY_DEFAULT_RUNNER = {config.env_default}
            </span>
          )}
          {config?.runners_disabled && (
            <span className="chip border-rose-500/45 bg-rose-500/15 text-[10px] text-rose-200">
              <AlertTriangle className="h-2.5 w-2.5" />
              PAPER_FACTORY_AGENT_RUNNERS=0：Runner 层已整层回滚到 builtin
            </span>
          )}
          <button
            type="button"
            className="btn ml-auto !py-1 text-[11px]"
            onClick={() => void reprobe()}
            disabled={probing || loading}
          >
            {probing ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            重新探测
          </button>
        </div>
        <div className="grid grid-cols-3 gap-2">
          {probes.map((probe) => (
            <RunnerProbeCard key={probe.kind} probe={probe} />
          ))}
          {probes.length === 0 && (
            <div className="col-span-3 py-4 text-center text-[11px] text-ink-500">
              {loading ? '正在探测本机 CLI…' : '暂无探测结果，点击「重新探测」'}
            </div>
          )}
        </div>
        <div className="mt-2 text-[10px] leading-tight text-ink-500">
          外部 CLI 使用本项目配置的 LLM 端点：临时环境只作用于该步骤子进程，不会写入宿主机
          <span className="font-mono"> ~/.codex </span>/
          <span className="font-mono">~/.claude</span>；本地模型可留空 API Key（自动注入占位值）。
        </div>
      </div>

      {/* 全局默认 Runner */}
      <div className="card p-3">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <Cpu className="h-3.5 w-3.5 text-sky-400" />
          <span className="text-xs font-semibold text-ink-900">全局默认 Runner</span>
          <span className="text-[10px] text-ink-500">
            未单独配置的分组 / 角色都用这一档；默认 builtin 等价于「不启用外部 CLI」
          </span>
          {defaultProbe && !defaultProbe.available && (
            <span className="chip border-amber-500/45 bg-amber-500/15 text-[10px] text-amber-200">
              <AlertTriangle className="h-2.5 w-2.5" />
              该 CLI 未安装，执行时会退回 builtin 并记录告警
            </span>
          )}
        </div>

        <div className="grid grid-cols-3 gap-2">
          <div>
            <label className="label">执行引擎 kind</label>
            <select
              className="input !py-1 font-mono text-[11px]"
              value={defaultDraft.kind}
              onChange={(event) => patchDefault({ kind: event.target.value as AgentRunnerKindView })}
            >
              {RUNNER_KIND_OPTIONS.map((option) => (
                <option key={option.kind} value={option.kind}>
                  {option.label}
                </option>
              ))}
            </select>
            <div className="mt-0.5 text-[10px] leading-tight text-ink-500">
              {RUNNER_KIND_OPTIONS.find((option) => option.kind === defaultDraft.kind)?.hint ?? ''}
            </div>
          </div>
          <div>
            <label className="label">执行位置 execution_target</label>
            <select
              className="input !py-1 font-mono text-[11px]"
              value={defaultDraft.execution_target ?? 'host_workspace'}
              onChange={(event) =>
                patchDefault({
                  execution_target: event.target.value as AgentRunnerExecutionTargetView,
                })
              }
            >
              {EXECUTION_TARGET_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <div className="mt-0.5 text-[10px] leading-tight text-ink-500">
              {targetInContainer
                ? '项目 1:1 容器内执行；本地回环端点会自动改写为 host.docker.internal'
                : '直接在当前宿主机工作区执行'}
            </div>
          </div>
          <div>
            <label className="label">沙箱 sandbox</label>
            <select
              className="input !py-1 font-mono text-[11px]"
              value={defaultDraft.sandbox ?? ''}
              onChange={(event) => {
                const value = event.target.value as AgentRunnerSandboxView | ''
                patchDefault({ sandbox: value ? value : undefined })
              }}
            >
              {SANDBOX_OPTIONS.map((option) => (
                <option key={option.value || 'auto'} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
            <div className="mt-0.5 text-[10px] leading-tight text-ink-500">
              只读角色始终按 read_only 执行，不受这里影响
            </div>
          </div>
        </div>

        <details
          className="mt-2 rounded border border-line bg-canvas/40 px-2 py-1.5"
          open={advancedOpen}
          onToggle={(event) => setAdvancedOpen((event.target as HTMLDetailsElement).open)}
        >
          <summary className="cursor-pointer text-[11px] font-semibold text-ink-900">高级 CLI 参数</summary>
          <div className="mt-2 space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="label">自定义可执行路径 binary（可选）</label>
                <input
                  className="input font-mono text-[11px]"
                  value={defaultDraft.binary ?? ''}
                  onChange={(event) => patchDefault({ binary: event.target.value })}
                  placeholder="留空 = 使用默认命令名（codex / claude / deepseek / antigravity）"
                />
              </div>
              <div>
                <label className="label">附加命令行参数 extra_args（空格分隔，可加引号）</label>
                <input
                  className="input font-mono text-[11px]"
                  value={extraArgsText}
                  onChange={(event) => setExtraArgsText(event.target.value)}
                  placeholder="--no-telemetry --max-turns 8"
                />
              </div>
            </div>
            {isCustomCli && (
              <div>
                <label className="label">命令模板 command_template（custom_cli 必填）</label>
                <textarea
                  className="input h-16 resize-y font-mono text-[11px]"
                  value={defaultDraft.command_template ?? ''}
                  onChange={(event) => patchDefault({ command_template: event.target.value })}
                  placeholder="my-agent --prompt {{prompt_file}} --out {{output_file}} --model {{model}}"
                />
                <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-ink-500">
                  可用占位符：
                  {COMMAND_TEMPLATE_PLACEHOLDERS.map((placeholder) => (
                    <span
                      key={placeholder}
                      className="rounded border border-line bg-surface px-1 py-0 font-mono text-[10px] text-ink-700"
                    >
                      {placeholder}
                    </span>
                  ))}
                </div>
              </div>
            )}
            <div>
              <EnvEditor
                label="环境变量覆盖 env_overrides"
                hint="只作用于该 Runner 的子进程；含 key / token / secret 的值会脱敏回显（*** 开头回写时保留原值）"
                value={envDraft}
                onChange={setEnvDraft}
                secret
              />
            </div>
          </div>
        </details>
      </div>

      {/* 4 个角色分组批量配置 */}
      <div className="card p-3">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-ink-900">按能力分组批量配置</span>
          <span className="text-[10px] text-ink-500">
            「继承全局默认」= 该分组不单独指定；覆盖只影响该分组内的角色
          </span>
        </div>
        <div className="space-y-1.5">
          {RUNNER_BATCH_GROUPS.map((group) => {
            const draft = groupDrafts[group.key] ?? null
            return (
              <div
                key={group.key}
                className="flex flex-wrap items-end gap-2 rounded border border-line bg-panel px-2.5 py-1.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[11px] font-semibold text-ink-900">{group.label}</div>
                  <div className="truncate text-[10px] text-ink-500">{group.hint}</div>
                </div>
                <select
                  className="input !w-44 !py-1 font-mono text-[10px]"
                  value={draft?.kind ?? ''}
                  onChange={(event) => {
                    const value = event.target.value
                    setGroupDrafts((previous) => ({
                      ...previous,
                      [group.key]: value
                        ? { kind: value as AgentRunnerKindView, execution_target: draft?.execution_target }
                        : null,
                    }))
                  }}
                >
                  <option value="">（继承全局默认）</option>
                  {RUNNER_KIND_OPTIONS.map((option) => (
                    <option key={option.kind} value={option.kind}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <select
                  className="input !w-32 !py-1 font-mono text-[10px]"
                  disabled={!draft}
                  value={draft?.execution_target ?? 'host_workspace'}
                  onChange={(event) =>
                    setGroupDrafts((previous) => ({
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
                <select
                  className="input !w-40 !py-1 font-mono text-[10px]"
                  disabled={!draft}
                  value={draft?.sandbox ?? ''}
                  onChange={(event) => {
                    const value = event.target.value as AgentRunnerSandboxView | ''
                    setGroupDrafts((previous) => ({
                      ...previous,
                      [group.key]: draft
                        ? { ...draft, sandbox: value ? value : undefined }
                        : null,
                    }))
                  }}
                >
                  {SANDBOX_OPTIONS.map((option) => (
                    <option key={option.value || 'auto'} value={option.value}>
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
                >
                  {draft
                    ? `${executionTargetLabel(draft.execution_target)} · ${runnerKindLabel(draft.kind)}`
                    : '继承默认'}
                </span>
              </div>
            )
          })}
        </div>
      </div>

      {/* 底部操作 */}
      <div className="card flex flex-wrap items-center gap-2 p-2.5">
        <span className="text-[10px] text-ink-500">
          保存后立即对后续步骤生效；运行中的流水线可用 `PATCH /api/v1/pipelines/:runId/agent-models`
          单独覆盖。
        </span>
        <button
          type="button"
          className="btn ml-auto !py-1"
          onClick={() => void resetToBuiltin()}
          disabled={saving || loading}
          title="清空全部分组/单角色 Runner 覆盖，并把默认槽位恢复为 builtin"
        >
          <RotateCcw className="h-3 w-3" />
          一键恢复 builtin 默认
        </button>
        <button
          type="button"
          className="btn btn-primary !py-1"
          onClick={() => void save()}
          disabled={saving || loading}
        >
          {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
          保存运行时配置
        </button>
      </div>
    </div>
  )
}
