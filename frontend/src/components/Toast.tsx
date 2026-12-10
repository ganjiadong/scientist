import { useCallback, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react'

import { cx } from '../lib/format'

export type ToastTone = 'info' | 'success' | 'error'

export interface ToastItem {
  id: number
  text: string
  tone: ToastTone
}

export interface ToastApi {
  items: ToastItem[]
  push: (text: string, tone?: ToastTone) => void
  dismiss: (id: number) => void
}

/** 极简 Toast 队列：成功/失败/提示统一走这里，避免各页面自己造轮子。 */
export function useToasts(): ToastApi {
  const [items, setItems] = useState<ToastItem[]>([])

  const dismiss = useCallback((id: number) => {
    setItems((previous) => previous.filter((item) => item.id !== id))
  }, [])

  const push = useCallback(
    (text: string, tone: ToastTone = 'info') => {
      const id = Date.now() + Math.random()
      setItems((previous) => [...previous.slice(-3), { id, text, tone }])
      window.setTimeout(() => dismiss(id), tone === 'error' ? 9000 : 4500)
    },
    [dismiss],
  )

  return useMemo(() => ({ items, push, dismiss }), [items, push, dismiss])
}

const TONE_STYLE: Record<ToastTone, { icon: typeof Info; className: string }> = {
  info: { icon: Info, className: 'border-line bg-surface text-ink-900' },
  success: {
    icon: CheckCircle2,
    className: 'border-emerald-500/40 bg-emerald-950/90 text-emerald-200',
  },
  error: {
    icon: AlertTriangle,
    className: 'border-rose-500/45 bg-rose-950/90 text-rose-200',
  },
}

export function ToastStack({ toasts }: { toasts: ToastApi }) {
  if (!toasts.items.length) return null
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[380px] flex-col gap-2">
      {toasts.items.map((item) => {
        const tone = TONE_STYLE[item.tone]
        const Icon = tone.icon
        return (
          <div
            key={item.id}
            className={cx(
              'pointer-events-auto flex items-start gap-2 rounded-lg border px-3 py-2 text-xs shadow-card',
              tone.className,
            )}
          >
            <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="flex-1 whitespace-pre-wrap break-words leading-relaxed">{item.text}</div>
            <button
              type="button"
              onClick={() => toasts.dismiss(item.id)}
              className="shrink-0 rounded p-0.5 opacity-60 transition hover:opacity-100"
              aria-label="关闭提示"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )
      })}
    </div>
  )
}

export default ToastStack
