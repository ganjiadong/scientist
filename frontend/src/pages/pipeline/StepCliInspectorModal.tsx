/**
 * 「查看 CLI 任务包」弹窗：真机排障的最后一格窗户。
 *
 * 内容：
 * - 顶部：本步的 Runner 概览（kind / 执行位置 / 容器 / 模型）+ **脱敏后的等效复现命令**（一键复制）；
 * - 两个页签：`prompt.md`（下发给 CLI 的完整任务包）与 `result.json`（结构化交付物），支持复制原文；
 * - 文件不存在时显示"未生成"而不是报错（只读会话任务包可能已被清理）。
 */
import { useCallback, useEffect, useState } from 'react'
import { Check, Copy, FileJson, FileText, History, Loader2, RefreshCw, Terminal } from 'lucide-react'

import { fetchStepCliArtifacts, rollbackPipelineStep } from '../../api'
import { errorText } from '../../api/client'
import type {
  PipelineRunnerMetaView,
  PipelineStepCliArtifactsResponse,
} from '../../api/types'
import Modal from '../../components/Modal'
import { cx } from '../../lib/format'
import { copyToClipboard } from '../../lib/clipboard'

export interface StepCliInspectorModalProps {
  open: boolean
  runId: string | null
  stepId: string | null
  /** 步骤摘要里已有的元数据（先渲染，避免打开瞬间空白） */
  runnerMeta?: PipelineRunnerMetaView | null
  onClose: () => void
  onToast?: (text: string, tone?: 'info' | 'success' | 'error') => void
}

type ArtifactTab = 'prompt' | 'result'


function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '0 B'
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

function CopyButton({
  text,
  label,
  onCopy,
  disabled,
}: {
  text: string
  label: string
  onCopy: (text: string, tag: string) => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
      disabled={disabled || !text}
      onClick={() => onCopy(text, label)}
      title={`复制${label}`}
    >
      <Copy className="h-3 w-3" />
      复制
    </button>
  )
}

export default function StepCliInspectorModal({
  open,
  runId,
  stepId,
  runnerMeta,
  onClose,
  onToast,
}: StepCliInspectorModalProps) {
  const [data, setData] = useState<PipelineStepCliArtifactsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<ArtifactTab>('prompt')
  const [copiedTag, setCopiedTag] = useState<string | null>(null)
  // Phase 5 · 步骤 Git 快照回滚（两段式确认：先摆出确认按钮，再真的打 API）
  const [rollbackState, setRollbackState] = useState<'idle' | 'confirm'>('idle')
  const [rollbacking, setRollbacking] = useState(false)
  const [rollbackMessage, setRollbackMessage] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!runId || !stepId) {
      setData(null)
      return
    }
    setLoading(true)
    try {
      setData(await fetchStepCliArtifacts(runId, stepId))
      setError(null)
    } catch (caught) {
      setData(null)
      setError(errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [runId, stepId])

  useEffect(() => {
    if (!open) return
    setTab('prompt')
    setCopiedTag(null)
    void load()
  }, [open, load])

  /** Phase 5：把工作区回滚到本步执行前（先摆确认按钮，第二下才真打 API） */
  const handleRollback = async () => {
    if (!runId || !stepId) return
    setRollbacking(true)
    setRollbackMessage(null)
    try {
      const result = await rollbackPipelineStep(runId, stepId)
      const restored = result.restored_paths.length
      const removed = result.removed_paths.length
      setRollbackMessage(
        `已回滚到本步之前：恢复 ${restored} 个路径 / 删除 ${removed} 个新增文件` +
          (result.safety_ref ? ` · 回滚前的改动已存为 ${result.safety_ref}` : ''),
      )
      onToast?.(`已回滚到「${stepId}」执行之前`, 'success')
      setRollbackState('idle')
      void load()
    } catch (err) {
      setRollbackMessage(`回滚失败：${errorText(err)}`)
      setRollbackState('idle')
    } finally {
      setRollbacking(false)
    }
  }

  const handleCopy = async (text: string, tag: string) => {
    const ok = await copyToClipboard(text)
    if (!ok) {
      onToast?.('复制失败：浏览器拒绝了剪贴板访问，请手动选中复制', 'error')
      return
    }
    setCopiedTag(tag)
    onToast?.('已复制到剪贴板', 'success')
    window.setTimeout(() => setCopiedTag((current) => (current === tag ? null : current)), 1500)
  }

  const meta = data?.runner_meta ?? runnerMeta ?? null
  const file = data ? (tab === 'prompt' ? data.prompt : data.result) : null
  const fileLabel = tab === 'prompt' ? 'prompt.md' : 'result.json'

  return (
    <Modal
      open={open}
      title="CLI 任务包与复现命令"
      description={
        stepId
          ? `步骤 ${stepId} · 外部 CLI 实际使用的任务包（已脱敏，不含 api_key / 桥接 token）`
          : undefined
      }
      onClose={onClose}
      width="max-w-4xl"
      footer={
        <>
          <button type="button" className="btn btn-ghost !py-1 text-[11px]" onClick={() => void load()}>
            <RefreshCw className={cx('h-3 w-3', loading && 'animate-spin')} />
            重新读取
          </button>
          <button type="button" className="btn !py-1 text-[11px]" onClick={onClose}>
            关闭
          </button>
        </>
      }
    >
      <div className="space-y-2.5">
        {meta && (
          <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
            <span className="chip border-sky-500/40 bg-sky-500/15 font-mono text-sky-300">
              {meta.kind}
            </span>
            <span className="chip border-line bg-surface font-mono text-ink-700">
              {meta.execution_target === 'in_container' ? '容器内执行' : '宿主工作区'}
            </span>
            {meta.container_ref && (
              <span className="chip border-line bg-surface font-mono text-ink-500" title="Docker 容器名/ID">
                {meta.container_ref}
              </span>
            )}
            {meta.model && (
              <span className="chip border-line bg-surface font-mono text-ink-500">{meta.model}</span>
            )}
            {meta.step_key && (
              <span className="chip border-line bg-surface font-mono text-ink-500" title="step_key">
                {meta.step_key}
              </span>
            )}
            {meta.warning && <span className="text-amber-300">{meta.warning}</span>}
          </div>
        )}

        {/* 等效复现命令 */}
        <div className="rounded-md border border-line bg-console-bg">
          <div className="flex items-center gap-1.5 border-b border-line px-2 py-1 text-[10px] text-ink-500">
            <Terminal className="h-3 w-3" />
            <span className="font-medium text-ink-700">等效复现命令</span>
            <span className="text-ink-500">（在任务工作区根目录执行；已脱敏）</span>
            <span className="ml-auto flex items-center gap-1">
              {copiedTag === 'repro' && <Check className="h-3 w-3 text-emerald-400" />}
              <CopyButton
                text={meta?.repro_command ?? ''}
                label="repro"
                onCopy={(text, tag) => void handleCopy(text, tag)}
              />
            </span>
          </div>
          <pre className="max-h-32 overflow-auto px-2 py-1.5 font-mono text-[10px] leading-relaxed text-ink-700">
            {meta?.repro_command || '（本步没有记录复现命令：Runner 未落盘任务包）'}
          </pre>
        </div>

        {/* Phase 5 · 步骤级 Git 快照：Diff 摘要 + 一键回滚（二次确认） */}
        {meta?.pre_snapshot_ref && (
          <div className="rounded-md border border-line bg-console-bg">
            <div className="flex items-center gap-1.5 border-b border-line px-2 py-1 text-[10px] text-ink-500">
              <History className="h-3 w-3" />
              <span className="font-medium text-ink-700">步骤 Git 快照</span>
              <span className="truncate font-mono text-ink-500" title={meta.pre_snapshot_ref}>
                {meta.pre_snapshot_ref}
              </span>
              <span className="ml-auto">
                {rollbackState === 'confirm' ? (
                  <span className="flex items-center gap-1">
                    <button
                      type="button"
                      className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px] !text-rose-300"
                      disabled={rollbacking}
                      onClick={() => void handleRollback()}
                    >
                      {rollbacking ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                      确认回滚
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
                      onClick={() => setRollbackState('idle')}
                    >
                      取消
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-ghost !px-1.5 !py-0.5 !text-[10px]"
                    onClick={() => setRollbackState('confirm')}
                    title="把工作区恢复到本步执行前（回滚前的脏改动会先打成保险快照）"
                  >
                    <History className="h-3 w-3" />
                    回滚到此步之前
                  </button>
                )}
              </span>
            </div>
            <pre className="max-h-32 overflow-auto px-2 py-1.5 font-mono text-[10px] leading-relaxed text-ink-700">
              {meta.post_diff_stat || '（本步之后工作区没有改动）'}
            </pre>
            {rollbackState === 'confirm' && (
              <div className="border-t border-line px-2 py-1 text-[10px] text-amber-300">
                回滚会覆盖本步之后的全部工作区改动（`.pf/` 平台目录不动）。确认前建议先看一眼上面的 Diff 摘要。
              </div>
            )}
            {rollbackMessage && (
              <div className="border-t border-line px-2 py-1 text-[10px] text-emerald-300">{rollbackMessage}</div>
            )}
          </div>
        )}

        {error && (
          <div className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1 text-[10px] text-rose-300">
            {error}
          </div>
        )}

        {/* 任务包页签 */}
        <div className="flex items-center gap-1 border-b border-line">
          {(['prompt', 'result'] as const).map((key) => {
            const active = tab === key
            const Icon = key === 'prompt' ? FileText : FileJson
            const count = key === 'prompt' ? data?.prompt : data?.result
            return (
              <button
                key={key}
                type="button"
                className={cx('tab !text-[11px]', active && 'tab-active')}
                onClick={() => setTab(key)}
              >
                <Icon className="h-3.5 w-3.5" />
                {key === 'prompt' ? 'prompt.md' : 'result.json'}
                {count === null && data ? <span className="text-ink-500">（未生成）</span> : null}
              </button>
            )
          })}
          {loading && <Loader2 className="ml-1 h-3 w-3 animate-spin text-ink-400" />}
          <span className="ml-auto flex items-center gap-1 text-[10px] text-ink-500">
            {file && (
              <>
                <span className="font-mono">{formatBytes(file.size)}</span>
                {file.truncated && <span className="text-amber-300">仅显示前 200KB</span>}
                <span className="font-mono">{file.path}</span>
              </>
            )}
            {copiedTag === 'file' && <Check className="h-3 w-3 text-emerald-400" />}
            <CopyButton
              text={file?.content ?? ''}
              label="file"
              onCopy={(text, tag) => void handleCopy(text, tag)}
              disabled={!file}
            />
          </span>
        </div>

        {file ? (
          <pre className="max-h-[46vh] overflow-auto rounded border border-line bg-console-bg p-2 font-mono text-[10px] leading-relaxed text-ink-700">
            {file.content}
          </pre>
        ) : (
          <div className="rounded border border-line bg-panel px-3 py-6 text-center text-[11px] text-ink-500">
            {loading
              ? `正在读取 ${fileLabel}…`
              : `没有 ${fileLabel}：本步可能没有外部 CLI 执行记录，或任务包已被清理。`}
          </div>
        )}
      </div>
    </Modal>
  )
}
