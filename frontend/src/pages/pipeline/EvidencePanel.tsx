/**
 * R7（§3.9）· R3 证据块（指标台账 + task_id + spill 日志 + repro 摘要）
 *
 * 只读展示；从 `PipelinePage.tsx` 原样搬出（DOM 结构未改）。
 */
import { ShieldCheck } from 'lucide-react'
import type { PipelineMetricView, PipelineStepArtifact } from '../../api/types'

export default function StepEvidencePanel({
  step,
  ledger,
}: {
  step: PipelineStepArtifact
  ledger: PipelineMetricView[]
}) {
  const metrics = ledger.filter((metric) => metric.attempt_id === step.step_id)
  const spillPaths = (step.tool_calls ?? [])
    .map((call) => call.spill_path)
    .filter((path): path is string => Boolean(path))
  const repro = (step.output?.repro ?? null) as Record<string, unknown> | null
  const gpuIds = repro && Array.isArray(repro.gpu_ids) ? (repro.gpu_ids as string[]) : []
  return (
    <details className="mt-1.5 rounded border border-emerald-500/30 bg-emerald-500/5 px-2.5 py-1.5">
      <summary className="cursor-pointer text-[10px] font-semibold text-emerald-300">
        <ShieldCheck className="mr-1 inline h-3 w-3" />
        证据（指标台账 {metrics.length} 条）
      </summary>
      <div className="mt-1 space-y-1">
        {metrics.length === 0 ? (
          <div className="text-[10px] text-ink-500">
            本步没有解析出指标：评测代码需要打印 [PF_METRIC] 或写
            artifacts/**/metrics.json。
          </div>
        ) : (
          metrics.map((metric) => (
            <div
              key={metric.metric_id}
              className="rounded border border-line bg-console-bg px-2 py-1 font-mono text-[10px]"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="chip !px-1 !py-0 text-[9px] border-emerald-500/40 bg-emerald-500/15 text-emerald-300">
                  {metric.name}
                </span>
                <span className="tabular-nums text-ink-900">{metric.value}</span>
                <span className="text-ink-500">split={metric.split}</span>
                <span className="text-ink-500">seed={metric.seed ?? 'null'}</span>
                <span className="text-ink-500">
                  {metric.higher_is_better ? '↑ 越大越好' : '↓ 越小越好'}
                </span>
                <span className="text-ink-500">
                  {metric.source === 'stdout_marker' ? 'stdout' : 'file'}
                </span>
              </div>
              <div className="mt-0.5 text-[9px] text-ink-500">
                task={metric.source_ref} · protocol {metric.protocol_hash.slice(0, 12)} · config{' '}
                {metric.config_hash.slice(0, 8)} · code {metric.code_git_sha.slice(0, 8) || 'n/a'} ·{' '}
                {metric.metric_id}
              </div>
            </div>
          ))
        )}
        {spillPaths.length > 0 && (
          <div className="text-[9px] text-ink-500">spill 日志：{spillPaths.join(', ')}</div>
        )}
        {repro ? (
          <div className="rounded border border-line bg-console-bg px-2 py-1 font-mono text-[9px] text-ink-500">
            <div className="text-ink-700">repro.json</div>
            <div>cmd: {String(repro.command ?? 'n/a')}</div>
            <div>
              sha: {String(repro.code_git_sha ?? '').slice(0, 12) || 'n/a'} · config:{' '}
              {String(repro.config_hash ?? '').slice(0, 12) || 'n/a'} · seed:{' '}
              {String(repro.seed ?? 'null')}
            </div>
            <div>
              image: {String(repro.image ?? 'n/a')} · gpu: {gpuIds.join(',') || 'n/a'} ·{' '}
              {String(repro.duration_sec ?? 0)}s
            </div>
          </div>
        ) : (
          <div className="text-[9px] text-ink-500">本步没有 repro.json（未产生指标）。</div>
        )}
      </div>
    </details>
  )
}
