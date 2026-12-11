/**
 * R7（§3.9）· attempt 表（R4；只读，按 attempt 倒序折叠展示）
 *
 * 从 `WorkflowBoard` 原样搬出：外层 `{attempts.length > 0 && (...)}` 的 DOM 完全一致，
 * 因此拆分前后的渲染结果相同。
 */
import { useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { PipelineAttemptView } from '../../api/types'
import { cx, formatTime } from '../../lib/format'

export default function AttemptTable({
  attempts,
  statusTone,
}: {
  attempts: PipelineAttemptView[]
  statusTone: (status: string) => string
}) {
  const [attemptsOpen, setAttemptsOpen] = useState(false)
  return (
    <>
      {attempts.length > 0 && (
      <div>
        <button
          type="button"
          className="flex items-center gap-1 text-[11px] text-ink-500 hover:text-ink-100"
          onClick={() => setAttemptsOpen((prev) => !prev)}
        >
          <ChevronRight className={cx('h-3 w-3 transition', attemptsOpen && 'rotate-90')} />
          attempt 记录（{attempts.length}）
        </button>
        {attemptsOpen && (
          <div className="mt-1 max-h-48 overflow-auto rounded border border-line">
            <table className="w-full text-left text-[10px]">
              <thead className="bg-surface text-ink-500">
                <tr>
                  <th className="px-1.5 py-0.5">#</th>
                  <th className="px-1.5 py-0.5">节点</th>
                  <th className="px-1.5 py-0.5">作用域</th>
                  <th className="px-1.5 py-0.5">状态</th>
                  <th className="px-1.5 py-0.5">开始</th>
                  <th className="px-1.5 py-0.5">工具</th>
                </tr>
              </thead>
              <tbody>
                {attempts.slice(-40).reverse().map((attempt) => (
                  <tr key={attempt.attempt_id} className="border-t border-line/60">
                    <td className="px-1.5 py-0.5 font-mono">{attempt.attempt_no}</td>
                    <td className="px-1.5 py-0.5 font-mono">{attempt.node_id}</td>
                    <td className="px-1.5 py-0.5 font-mono">{attempt.scope_key}</td>
                    <td className="px-1.5 py-0.5">
                      <span className={cx('rounded border px-1', statusTone(
                        attempt.status === 'succeeded'
                          ? 'completed'
                          : attempt.status === 'running'
                            ? 'running'
                            : attempt.status === 'interrupted'
                              ? 'pending'
                              : 'eliminated',
                      ))}>
                        {attempt.status}
                      </span>
                    </td>
                    <td className="px-1.5 py-0.5 opacity-70">{formatTime(attempt.started_at)}</td>
                    <td className="px-1.5 py-0.5 font-mono">{attempt.tool_call_count ?? 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )}
    </>
  )
}
