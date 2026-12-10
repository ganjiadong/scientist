import type { ReactNode } from 'react'
import { X } from 'lucide-react'

import { cx } from '../lib/format'

export function Modal({
  open,
  title,
  description,
  onClose,
  children,
  footer,
  width = 'max-w-2xl',
}: {
  open: boolean
  title: string
  description?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: string
}) {
  if (!open) return null
  return (
    <div className="fixed inset-0 z-40 flex items-start justify-center overflow-y-auto bg-black/65 p-6 backdrop-blur-sm">
      <div className={cx('card w-full', width)}>
        <div className="flex items-start justify-between border-b border-line px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-ink-900">{title}</h2>
            {description && <p className="mt-0.5 text-xs text-ink-500">{description}</p>}
          </div>
          <button type="button" className="btn btn-ghost !p-1" onClick={onClose} aria-label="关闭">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto px-4 py-3">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2.5">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
}

export function Drawer({
  open,
  title,
  subtitle,
  onClose,
  children,
  footer,
}: {
  open: boolean
  title: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
}) {
  if (!open) return null
  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/65 backdrop-blur-sm">
      <div className="flex h-full w-full max-w-3xl flex-col border-l border-line bg-panel shadow-2xl">
        <div className="flex items-start justify-between border-b border-line px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-ink-900">{title}</h2>
            {subtitle && (
              <p className="mt-0.5 break-all font-mono text-[11px] text-ink-500">{subtitle}</p>
            )}
          </div>
          <button type="button" className="btn btn-ghost !p-1" onClick={onClose} aria-label="关闭">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-4 py-3">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2.5">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
}

export default Modal
