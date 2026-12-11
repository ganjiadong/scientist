/**
 * R7（§3.9）· R5「上下文与成本」卡片（本步 tokens / 压缩次数 / 成本 + run 累计成本曲线）
 *
 * 从 `PipelinePage.tsx` 原样搬出（只搬不改，DOM 结构一致）。
 */
import type { PipelineStepArtifact } from '../../api/types'

export default function ContextCostCard({
  step,
  steps,
}: {
  step: PipelineStepArtifact
  steps: PipelineStepArtifact[]
}) {
  return (
      <div className="mt-1.5 rounded border border-line bg-surface/50 px-2.5 py-1.5">
        <div className="mb-1 text-[10px] font-semibold text-ink-900">上下文与成本</div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-[10px] text-ink-700 tabular-nums">
          <span>估算 tokens {step.context_estimated_tokens ?? '—'}</span>
          <span>
            实际输入 {step.prompt_tokens ?? step.usage?.input_tokens ?? 0}
          </span>
          <span>输出 {step.completion_tokens ?? step.usage?.output_tokens ?? 0}</span>
          <span>
            缓存 {step.cached_tokens ?? step.usage?.cached_input_tokens ?? 0}
          </span>
          <span>压缩 {step.compactions ?? 0} 次</span>
          <span className="text-emerald-300">
            ${(step.cost_usd ?? 0).toFixed(4)}
            {step.cost_estimated ? ' · 估算计价' : ''}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 font-mono text-[9px] text-ink-500 tabular-nums">
          <span>
            run 累计 $
            {steps.reduce((sum, item) => sum + (item.cost_usd ?? 0), 0).toFixed(4)}
          </span>
          <span>
            {(() => {
              let cumulative = 0
              const curve = steps.map((item) => {
                cumulative += item.cost_usd ?? 0
                return cumulative
              })
              if (curve.length === 0) return '（无成本数据）'
              const max = Math.max(...curve, 0.0001)
              const blocks = '▁▂▃▄▅▆▇█'
              return curve
                .map(
                  (value) =>
                    blocks[
                      Math.min(blocks.length - 1, Math.floor((value / max) * (blocks.length - 1)))
                    ],
                )
                .join('')
            })()}
          </span>
        </div>
      </div>
  )
}
