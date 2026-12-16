import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  CornerUpLeft,
  FilePlus2,
  Folder,
  FolderTree,
  GitCommitHorizontal,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  X,
} from 'lucide-react'

import type { PatchPayload } from '../api'
import { errorText } from '../api/client'
import type {
  ApplyPatchResult,
  FindEntry,
  FindResult,
  GrepResult,
  ViewFileResult,
} from '../api/types'
import { cx, formatBytes, stripLineNumbers } from '../lib/format'
import DiffCard from './DiffCard'

export interface FileExplorerProps {
  rootLabel: string
  hint?: string
  onList: (relDir: string, pattern: string) => Promise<FindResult>
  onView: (relPath: string) => Promise<ViewFileResult>
  /** 保存能力；`readOnly` 模式下可省略 */
  onSave?: (payload: PatchPayload) => Promise<ApplyPatchResult>
  onGrep?: (pattern: string) => Promise<GrepResult>
  onSaved?: (result: ApplyPatchResult) => void
  onRollback?: (commitSha: string) => Promise<void>
  disabled?: boolean
  /** 只读预览（跨任务共享目录 /share 等）：隐藏新建、保存、回滚，内容区不可编辑 */
  readOnly?: boolean
}

/** 任一相对路径段以 `.` 开头即视为隐藏文件/目录（.pf / .git / .env …） */
function isHiddenPath(relPath: string): boolean {
  return relPath.split('/').some((segment) => segment.startsWith('.'))
}

function parentDirOf(relDir: string): string {
  const normalized = relDir.trim().replace(/^\/+|\/+$/g, '')
  if (!normalized || normalized === '.') return ''
  const parts = normalized.split('/')
  parts.pop()
  return parts.join('/')
}

/**
 * 通用文件浏览器（宿主机调研区与容器工作区共用）：
 * `find` 列目录 → `view` 带行号查看 → `apply_patch` 保存（search_block = 原文，保证唯一命中）。
 */
export function FileExplorer({
  rootLabel,
  hint,
  onList,
  onView,
  onSave,
  onGrep,
  onSaved,
  onRollback,
  disabled = false,
  readOnly = false,
}: FileExplorerProps) {
  // 输入框保持空串以展示中文 placeholder；实际请求时回退到 `.` / `*`
  const [relDir, setRelDir] = useState('')
  const [pattern, setPattern] = useState('')
  const [entries, setEntries] = useState<FindResult | null>(null)
  const [listing, setListing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [selected, setSelected] = useState<string | null>(null)
  const [view, setView] = useState<ViewFileResult | null>(null)
  const [original, setOriginal] = useState('')
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)

  const [grepPattern, setGrepPattern] = useState('')
  const [grep, setGrep] = useState<GrepResult | null>(null)
  const [grepping, setGrepping] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [createPath, setCreatePath] = useState('')
  const [createBody, setCreateBody] = useState('')

  // 回滚入口（替代原时间线 file_patched 事件上的回滚按钮，D1-b）
  const [lastSave, setLastSave] = useState<ApplyPatchResult | null>(null)
  const [manualSha, setManualSha] = useState('')
  const [rolling, setRolling] = useState(false)

  const refresh = useCallback(
    async (dir = relDir, glob = pattern) => {
      if (disabled) return
      setListing(true)
      setError(null)
      try {
        const result = await onList(dir.trim() || '.', glob.trim() || '*')
        setEntries(result)
      } catch (caught) {
        setError(errorText(caught))
      } finally {
        setListing(false)
      }
    },
    [disabled, onList, pattern, relDir],
  )

  useEffect(() => {
    if (disabled) {
      setEntries(null)
      setView(null)
      setSelected(null)
      return
    }
    void refresh('.', '*')
    // 仅在可用性切换时自动列一次目录，避免输入过程中反复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [disabled])

  const openFile = async (relPath: string) => {
    setSelected(relPath)
    setError(null)
    try {
      const result = await onView(relPath)
      setView(result)
      const text = stripLineNumbers(result.content)
      setOriginal(text)
      setDraft(text)
    } catch (caught) {
      setView(null)
      setOriginal('')
      setDraft('')
      setError(errorText(caught))
    }
  }

  /** 点击目录进入目录；点击文件才走查看/编辑 */
  const openEntry = (entry: FindEntry) => {
    if (entry.is_dir) {
      setRelDir(entry.path)
      void refresh(entry.path, pattern)
      return
    }
    void openFile(entry.path)
  }

  /** 返回上级目录（根目录时隐藏按钮） */
  const canGoUp = Boolean(relDir.trim() && relDir.trim() !== '.')
  const goUp = () => {
    const parent = parentDirOf(relDir)
    setRelDir(parent)
    void refresh(parent || '.', pattern)
  }

  const runGrep = async () => {
    if (!onGrep || !grepPattern.trim()) return
    setGrepping(true)
    setError(null)
    try {
      setGrep(await onGrep(grepPattern.trim()))
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setGrepping(false)
    }
  }

  const save = async () => {
    if (!selected || !view || !onSave || readOnly) return
    setSaving(true)
    setError(null)
    try {
      const result = await onSave({
        rel_path: selected,
        search_block: original,
        replace_block: draft,
        create_if_missing: false,
      })
      setOriginal(draft)
      setLastSave(result)
      onSaved?.(result)
      void refresh()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  /** 回滚整个 /workspace 到某个 git 快照（相当于原时间线的 file_patched 回滚）。 */
  const rollbackTo = async (commitSha: string) => {
    const sha = commitSha.trim()
    if (!onRollback || !sha || readOnly) return
    setRolling(true)
    setError(null)
    try {
      await onRollback(sha)
      setLastSave(null)
      setManualSha('')
      if (selected) await openFile(selected)
      await refresh()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setRolling(false)
    }
  }

  const create = async () => {
    const relPath = createPath.trim()
    if (!relPath || !onSave || readOnly) return
    setSaving(true)
    setError(null)
    try {
      const result = await onSave({
        rel_path: relPath,
        search_block: '',
        replace_block: createBody,
        create_if_missing: true,
      })
      onSaved?.(result)
      setCreateOpen(false)
      setCreatePath('')
      setCreateBody('')
      await refresh()
      await openFile(relPath)
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setSaving(false)
    }
  }

  const dirty = view !== null && draft !== original
  /** 单文件超出查看上限时只能预览（与 readOnly 模式叠加） */
  const truncatedPreview = view ? view.truncated : false
  const previewOnly = readOnly || truncatedPreview
  /** 不展示 `.pf/`、`.git/`、`.env` 等隐藏文件/目录 */
  const visibleEntries = useMemo(
    () => (entries?.entries ?? []).filter((entry) => !isHiddenPath(entry.path)),
    [entries],
  )
  /** 全文检索结果同样不展示隐藏文件 */
  const visibleGrepMatches = useMemo(
    () => (grep?.matches ?? []).filter((match) => !isHiddenPath(match.path)),
    [grep],
  )

  return (
    <div className="flex h-full min-h-0 gap-2">
      {/* 左：文件树 + 检索 */}
      <div className="flex w-64 shrink-0 flex-col gap-2">
        <div className="card p-2">
          <div className="mb-1 flex items-center gap-1 text-sm font-medium text-ink-700">
            <FolderTree className="h-3.5 w-3.5" />
            <span className="truncate" title={rootLabel}>
              {rootLabel}
            </span>
          </div>
          <div className="space-y-1.5">
            <input
              className="input !py-1 font-mono text-sm"
              value={relDir}
              onChange={(event) => setRelDir(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void refresh()
                }
              }}
              placeholder="目录（默认 .）"
              title="相对目录（默认 .）；回车立即刷新"
            />
            <div className="flex gap-1.5">
              <input
                className="input min-w-0 flex-1 !py-1 font-mono text-sm"
                value={pattern}
                onChange={(event) => setPattern(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void refresh()
                  }
                }}
                placeholder="筛选（如 *.py）"
                title="glob 模式（如 *.py）；回车立即刷新"
              />
              {canGoUp && (
                <button
                  type="button"
                  className="btn !px-2 !py-1"
                  onClick={goUp}
                  disabled={disabled || listing}
                  aria-label="返回上级目录"
                  title="返回上级目录"
                >
                  <CornerUpLeft className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                className="btn !px-2 !py-1"
                onClick={() => void refresh()}
                disabled={disabled || listing}
                aria-label="刷新目录"
              >
                <RefreshCw className={cx('h-3.5 w-3.5', listing && 'animate-spin')} />
              </button>
              {!readOnly && (
                <button
                  type="button"
                  className="btn !px-2 !py-1"
                  onClick={() => setCreateOpen(true)}
                  disabled={disabled}
                  aria-label="新建文件"
                >
                  <FilePlus2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
          {hint && <p className="mt-1 text-xs leading-snug text-ink-500">{hint}</p>}
        </div>

        <div className="card min-h-0 flex-1 overflow-auto p-1">
          {disabled && <div className="p-2 text-sm text-ink-500">当前上下文不可用</div>}
          {!disabled && !entries && <div className="p-2 text-sm text-ink-500">加载中…</div>}
          {entries && visibleEntries.length === 0 && (
            <div className="p-2 text-sm text-ink-500">
              {entries.entries.length > 0 ? '目录为空（已隐藏 .* 文件/目录）' : '目录为空'}
            </div>
          )}
          {visibleEntries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              onClick={() => openEntry(entry)}
              className={cx(
                'flex w-full items-center gap-1 truncate rounded px-1.5 py-1 text-left font-mono text-sm transition',
                selected === entry.path
                  ? 'bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/30'
                  : 'text-ink-700 hover:bg-surface',
              )}
              title={entry.is_dir ? `进入目录 ${entry.path}` : entry.path}
            >
              {entry.is_dir && <Folder className="h-3.5 w-3.5 shrink-0 text-sky-400/80" />}
              <span className="truncate">{entry.path}</span>
              <span
                className={cx(
                  'ml-auto shrink-0 text-xs',
                  selected === entry.path ? 'text-sky-300/70' : 'text-ink-300',
                )}
              >
                {entry.is_dir ? '目录' : formatBytes(entry.size_bytes)}
              </span>
            </button>
          ))}
          {entries?.truncated && (
            <div className="px-1.5 py-1 text-xs text-amber-400">结果已截断</div>
          )}
        </div>

        {onGrep && (
          <div className="card p-2">
            <div className="mb-1 flex items-center gap-1">
              <Search className="h-3.5 w-3.5 text-ink-500" />
              <span className="text-sm font-medium text-ink-700">全文检索</span>
            </div>
            <div className="flex gap-1">
              <input
                className="input !py-1 font-mono text-sm"
                value={grepPattern}
                onChange={(event) => setGrepPattern(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void runGrep()
                }}
                placeholder="regex，如 lr|epoch"
              />
              <button
                type="button"
                className="btn !px-1.5 !py-1"
                onClick={() => void runGrep()}
                disabled={grepping}
              >
                <Search className={cx('h-3 w-3', grepping && 'animate-pulse')} />
              </button>
            </div>
            {grep && (
              <div className="mt-1 max-h-40 overflow-auto rounded border border-line">
                {visibleGrepMatches.length === 0 && (
                  <div className="px-1.5 py-1 text-xs text-ink-500">无命中</div>
                )}
                {visibleGrepMatches.map((match) => (
                  <button
                    key={`${match.path}-${match.line_number}-${match.text.slice(0, 8)}`}
                    type="button"
                    className="block w-full truncate px-1.5 py-0.5 text-left font-mono text-xs text-ink-700 hover:bg-canvas"
                    onClick={() => void openFile(match.path)}
                    title={`${match.path}:${match.line_number}`}
                  >
                    <span className="text-ink-500">
                      {match.path}:{match.line_number}
                    </span>{' '}
                    {match.text.trim()}
                  </button>
                ))}
                <div className="px-1.5 py-0.5 text-xs text-ink-300">引擎 {grep.engine}</div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 右：查看 / 编辑 */}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="card flex items-center gap-2 px-3 py-2">
          <span className="truncate font-mono text-sm text-ink-700" title={selected ?? ''}>
            {selected ?? '未选择文件'}
          </span>
          {readOnly && (
            <span className="chip shrink-0 border-amber-500/40 bg-amber-500/15 text-amber-200">
              只读预览
            </span>
          )}
          {view && (
            <span className="shrink-0 text-xs text-ink-500">
              {view.total_lines} 行 · {formatBytes(view.size_bytes)}
              {truncatedPreview ? ' · 只读（超出单次查看上限）' : ''}
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            {dirty && !readOnly && <span className="text-xs text-amber-400">未保存</span>}
            {!readOnly && onSave && (
              <button
                type="button"
                className="btn btn-primary !py-1.5"
                disabled={!view || !dirty || saving || truncatedPreview}
                onClick={() => void save()}
              >
                <Save className={cx('h-3.5 w-3.5', saving && 'animate-pulse')} />
                保存
              </button>
            )}
          </div>
        </div>

        {onRollback && !readOnly && (
          <div className="card flex flex-wrap items-center gap-1 px-2 py-1.5">
            <GitCommitHorizontal className="h-3.5 w-3.5 text-ink-500" />
            <span className="text-sm font-medium text-ink-700">回滚 /workspace</span>
            <input
              className="input !w-44 !py-0.5 font-mono text-xs"
              value={manualSha}
              onChange={(event) => setManualSha(event.target.value)}
              placeholder="commit sha"
              title="回滚整个 /workspace 到该 git 快照（含上一次保存的快照）"
            />
            <button
              type="button"
              className="btn !py-0.5"
              disabled={rolling || !manualSha.trim()}
              onClick={() => void rollbackTo(manualSha)}
            >
              <RotateCcw className={cx('h-3 w-3', rolling && 'animate-spin')} />
              回滚到此快照
            </button>
            {lastSave?.commit_sha && (
              <span className="text-xs text-ink-500">
                最近保存快照{' '}
                <code className="font-mono text-sky-300">{lastSave.commit_sha.slice(0, 10)}</code>
              </span>
            )}
          </div>
        )}

        {onRollback && !readOnly && lastSave?.commit_sha && (
          <DiffCard
            path={lastSave.path}
            diff={lastSave.diff}
            commitSha={lastSave.commit_sha}
            busy={rolling}
            onRollback={(sha) => void rollbackTo(sha)}
          />
        )}

        {error && (
          <div className="flex items-start gap-1 rounded-md border border-rose-500/40 bg-rose-500/15 px-2 py-1.5 text-sm text-rose-300">
            <X className="mt-0.5 h-3 w-3 shrink-0" />
            <span className="whitespace-pre-wrap break-words">{error}</span>
          </div>
        )}

        {createOpen && !readOnly && (
          <div className="card space-y-1 px-2 py-2">
            <div className="flex items-center gap-1">
              <span className="text-sm font-medium text-ink-700">新建文件</span>
              <button
                type="button"
                className="btn btn-ghost ml-auto !px-1 !py-0.5"
                onClick={() => setCreateOpen(false)}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
            <input
              className="input font-mono text-sm"
              placeholder="相对路径，如 notes/idea.md"
              value={createPath}
              onChange={(event) => setCreatePath(event.target.value)}
            />
            <textarea
              className="input h-24 resize-y font-mono text-sm"
              placeholder="初始内容（可留空）"
              value={createBody}
              onChange={(event) => setCreateBody(event.target.value)}
            />
            <div className="flex justify-end">
              <button
                type="button"
                className="btn btn-primary !py-1"
                disabled={saving || !createPath.trim()}
                onClick={() => void create()}
              >
                创建
              </button>
            </div>
          </div>
        )}

        <div className="card min-h-0 flex-1 overflow-hidden">
          <textarea
            className="h-full w-full resize-none border-0 bg-console-bg p-3 font-mono text-sm leading-[1.6] text-ink-900 outline-none placeholder:text-ink-300"
            spellCheck={false}
            value={draft}
            placeholder={readOnly ? '从左侧选择一个文件查看（只读）' : '从左侧选择一个文件查看/编辑'}
            readOnly={!view || previewOnly}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
      </div>
    </div>
  )
}

export default FileExplorer
