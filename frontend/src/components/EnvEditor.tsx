import { useEffect, useMemo, useState } from 'react'
import { ClipboardPaste, Eye, EyeOff, Plus, Trash2 } from 'lucide-react'

import { cx, parseEnvText } from '../lib/format'

interface EnvRow {
  key: string
  value: string
}

function toRows(record: Record<string, string>): EnvRow[] {
  return Object.entries(record).map(([key, value]) => ({ key, value }))
}

function toRecord(rows: EnvRow[]): Record<string, string> {
  const result: Record<string, string> = {}
  rows.forEach((row) => {
    const key = row.key.trim()
    if (!key) return
    result[key] = row.value
  })
  return result
}

export interface EnvEditorProps {
  label: string
  hint?: string
  value: Record<string, string>
  onChange: (next: Record<string, string>) => void
  /** 敏感值默认打码显示（仍可手动展开，回传值不受影响） */
  secret?: boolean
  /** 展示「粘贴 .env 文本块」入口 */
  pasteBlock?: boolean
}

/**
 * 环境变量编辑器：Key-Value 逐行编辑 + `.env` 文本块一键粘贴解析。
 * 空 Key 行会被忽略，因此「点添加再填」不会污染提交内容。
 */
export function EnvEditor({
  label,
  hint,
  value,
  onChange,
  secret = false,
  pasteBlock = true,
}: EnvEditorProps) {
  const [rows, setRows] = useState<EnvRow[]>(() => toRows(value))
  const [reveal, setReveal] = useState(false)
  const [bulk, setBulk] = useState('')
  const [showBulk, setShowBulk] = useState(false)

  const incoming = useMemo(() => JSON.stringify(value), [value])
  const current = useMemo(() => JSON.stringify(toRecord(rows)), [rows])

  // 外部值变化（切换模板 / 保存后回填）时同步一次，避免误覆盖用户正在编辑的行
  useEffect(() => {
    if (incoming !== current) {
      setRows(toRows(value))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incoming])

  const commit = (next: EnvRow[]) => {
    setRows(next)
    onChange(toRecord(next))
  }

  const addRow = () => commit([...rows, { key: '', value: '' }])

  const updateRow = (index: number, patch: Partial<EnvRow>) => {
    commit(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)))
  }

  const removeRow = (index: number) => {
    commit(rows.filter((_, position) => position !== index))
  }

  const applyBulk = () => {
    const parsed = parseEnvText(bulk)
    if (!Object.keys(parsed).length) return
    commit(toRows({ ...toRecord(rows), ...parsed }))
    setBulk('')
    setShowBulk(false)
  }

  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="label !mb-0">{label}</span>
        <div className="flex items-center gap-1">
          {secret && (
            <button
              type="button"
              className="btn btn-ghost !px-1.5 !py-0.5 text-[11px]"
              onClick={() => setReveal((value) => !value)}
            >
              {reveal ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
              {reveal ? '隐藏' : '显示'}
            </button>
          )}
          {pasteBlock && (
            <button
              type="button"
              className="btn btn-ghost !px-1.5 !py-0.5 text-[11px]"
              onClick={() => setShowBulk((value) => !value)}
            >
              <ClipboardPaste className="h-3 w-3" />
              粘贴 .env
            </button>
          )}
          <button type="button" className="btn btn-ghost !px-1.5 !py-0.5 text-[11px]" onClick={addRow}>
            <Plus className="h-3 w-3" />
            添加
          </button>
        </div>
      </div>
      {hint && <p className="mb-1 text-[11px] text-ink-500">{hint}</p>}

      {showBulk && (
        <div className="mb-2 rounded-md border border-line bg-canvas p-2">
          <textarea
            className="input h-24 resize-y font-mono text-[11px]"
            placeholder={'HF_TOKEN=hf_xxx\nCUDA_VISIBLE_DEVICES=0'}
            value={bulk}
            onChange={(event) => setBulk(event.target.value)}
          />
          <div className="mt-1.5 flex justify-end gap-1.5">
            <button type="button" className="btn" onClick={() => setShowBulk(false)}>
              取消
            </button>
            <button type="button" className="btn btn-primary" onClick={applyBulk}>
              解析并合并
            </button>
          </div>
        </div>
      )}

      <div className="space-y-1">
        {rows.length === 0 && (
          <div className="rounded-md border border-dashed border-line px-2 py-1.5 text-[11px] text-ink-500">
            暂无条目
          </div>
        )}
        {rows.map((row, index) => (
          <div key={`${index}-${row.key}`} className="flex items-center gap-1">
            <input
              className={cx('input !w-2/5 font-mono text-[11px]')}
              placeholder="KEY"
              value={row.key}
              onChange={(event) => updateRow(index, { key: event.target.value })}
            />
            <input
              className="input flex-1 font-mono text-[11px]"
              placeholder="VALUE"
              type={secret && !reveal ? 'password' : 'text'}
              value={row.value}
              onChange={(event) => updateRow(index, { value: event.target.value })}
            />
            <button
              type="button"
              className="btn btn-ghost !px-1.5 !py-1"
              onClick={() => removeRow(index)}
              aria-label="删除该行"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

export default EnvEditor
