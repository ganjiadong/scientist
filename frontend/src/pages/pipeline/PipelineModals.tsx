/**
 * 流水线页的三个确认弹窗（编辑 / 重启 / 删除）。
 *
 * 从 `PipelinePage.tsx` 抽出，保持受控组件语义：状态与请求仍由页面持有。
 */
import { AlertTriangle, Loader2, RotateCcw, Trash2 } from 'lucide-react'

import type { PipelineBudgetConfig, PipelineExecutionMode } from '../../api/types'
import { Modal } from '../../components/Modal'
import { BUDGET_FIELDS } from './budgetPresets'

export interface EditPipelineDraft {
  title: string
  problem_statement: string
  execution_mode: PipelineExecutionMode
  step_mode: boolean
  budget_config: PipelineBudgetConfig
}

export interface EditPipelineModalProps {
  open: boolean
  saving: boolean
  draft: EditPipelineDraft
  onChange: (next: EditPipelineDraft) => void
  onClose: () => void
  onSubmit: () => void
}

export function EditPipelineModal({
  open,
  saving,
  draft,
  onChange,
  onClose,
  onSubmit,
}: EditPipelineModalProps) {
  return (
    <Modal
      open={open}
      title="编辑流水线任务"
      description="修改任务标题、研究问题陈述、推进模式及预算参数"
      onClose={onClose}
      width="max-w-2xl"
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={saving || !draft.title.trim()}
            onClick={onSubmit}
          >
            {saving && <Loader2 className="h-3 w-3 animate-spin" />}
            保存修改
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div>
          <label className="label">任务标题</label>
          <input
            className="input"
            value={draft.title}
            onChange={(event) => onChange({ ...draft, title: event.target.value })}
          />
        </div>
        <div>
          <label className="label">研究问题 / 问题陈述</label>
          <textarea
            className="input h-20 resize-y text-xs"
            value={draft.problem_statement}
            onChange={(event) => onChange({ ...draft, problem_statement: event.target.value })}
          />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="label">推进模式</label>
            <select
              className="input text-xs"
              value={draft.execution_mode}
              onChange={(event) =>
                onChange({ ...draft, execution_mode: event.target.value as PipelineExecutionMode })
              }
            >
              <option value="manual">手动审阅对话模式（Manual）</option>
              <option value="auto">全自动模式（Auto）</option>
            </select>
          </div>
          <label className="flex cursor-pointer items-center gap-2 pt-5 text-xs text-ink-700">
            <input
              type="checkbox"
              checked={draft.step_mode}
              onChange={(event) => onChange({ ...draft, step_mode: event.target.checked })}
            />
            <span>启用 Stage 级单步断点</span>
          </label>
        </div>
        <details>
          <summary className="cursor-pointer text-[11px] font-medium text-ink-700">
            预算参数（硬预算守卫）
          </summary>
          <div className="mt-1.5 grid grid-cols-4 gap-1.5">
            {BUDGET_FIELDS.map((field) => (
              <label key={field.key} className="block">
                <span className="text-[10px] text-ink-500">{field.label}</span>
                <input
                  className="input !py-0.5"
                  type="number"
                  step={field.step ?? 1}
                  min={0}
                  value={Number(draft.budget_config[field.key] ?? 0)}
                  onChange={(event) =>
                    onChange({
                      ...draft,
                      budget_config: {
                        ...draft.budget_config,
                        [field.key]: Number(event.target.value),
                      },
                    })
                  }
                />
              </label>
            ))}
          </div>
        </details>
      </div>
    </Modal>
  )
}

export interface RestartPipelineModalProps {
  open: boolean
  busy: boolean
  title: string | null | undefined
  workspacePath: string | null | undefined
  cleanCode: boolean
  autoStart: boolean
  onCleanCodeChange: (value: boolean) => void
  onAutoStartChange: (value: boolean) => void
  onClose: () => void
  onConfirm: () => void
}

export function RestartPipelineModal({
  open,
  busy,
  title,
  workspacePath,
  cleanCode,
  autoStart,
  onCleanCodeChange,
  onAutoStartChange,
  onClose,
  onConfirm,
}: RestartPipelineModalProps) {
  return (
    <Modal
      open={open}
      title="确认重启流水线任务"
      description="将清空该任务全部历史会话、步骤产出与日志记录"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn border-amber-400/50 bg-amber-500 font-semibold text-slate-950 hover:bg-amber-400"
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <RotateCcw className="h-3 w-3" />}
            确认清空并重启
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex items-start gap-2.5 rounded-md border border-amber-500/45 bg-amber-500/10 p-3 text-xs text-amber-100">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="space-y-1">
            <div className="font-semibold">即将重置任务「{title}」</div>
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-amber-200/90">
              <li>清空全部历史步骤产出、Agent 多轮对话记录、CoE 报告与实时日志；</li>
              <li>
                保持项目 1:1 隔离容器继续绑定，跨任务共享缓存 <code className="font-mono">/share</code>{' '}
                不受影响；
              </li>
              <li>
                清空 <code className="font-mono">{workspacePath}</code> 下的{' '}
                <code className="font-mono">stages/</code>、<code className="font-mono">artifacts/</code>、{' '}
                <code className="font-mono">logs/</code> 阶段产物并重建标准目录结构。
              </li>
            </ul>
          </div>
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-700">
          <input
            type="checkbox"
            checked={cleanCode}
            onChange={(event) => onCleanCodeChange(event.target.checked)}
          />
          <span>
            同时清空 <code className="font-mono text-amber-300">workspace/</code> 实验代码与{' '}
            <code className="font-mono text-amber-300">research/</code>（勾选将彻底擦除代码沙箱文件）
          </span>
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-700">
          <input
            type="checkbox"
            checked={autoStart}
            onChange={(event) => onAutoStartChange(event.target.checked)}
          />
          <span>清空重置完成后立即从 Stage 1 重新启动流水线</span>
        </label>
      </div>
    </Modal>
  )
}

export interface DeletePipelineModalProps {
  open: boolean
  busy: boolean
  title: string | null | undefined
  workspacePath: string | null | undefined
  onClose: () => void
  onConfirm: () => void
}

export function DeletePipelineModal({
  open,
  busy,
  title,
  workspacePath,
  onClose,
  onConfirm,
}: DeletePipelineModalProps) {
  return (
    <Modal
      open={open}
      title="确认删除流水线任务"
      description="此操作不可恢复"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-danger" disabled={busy} onClick={onConfirm}>
            {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
            确认彻底删除
          </button>
        </>
      }
    >
      <div className="flex items-start gap-2.5 rounded-md border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
        <div className="space-y-1">
          <div className="font-semibold">即将删除流水线任务「{title}」</div>
          <p className="text-[11px] leading-relaxed text-rose-200/85">
            删除将终止任务运行、清理绑定容器会话及任务独立工作目录{' '}
            <code className="font-mono">{workspacePath}</code> 下的全部历史文件。
          </p>
        </div>
      </div>
    </Modal>
  )
}
