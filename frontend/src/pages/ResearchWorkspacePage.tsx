import { useState } from 'react'
import { Microscope, ShieldCheck } from 'lucide-react'

import { hostFindFiles, hostGrep, hostPatchFile, hostViewFile } from '../api'
import type { ApplyPatchResult } from '../api/types'
import DiffCard from '../components/DiffCard'
import FileExplorer from '../components/FileExplorer'
import { Drawer } from '../components/Modal'
import type { ToastApi } from '../components/Toast'
import { formatTime } from '../lib/format'

export interface ResearchWorkspacePageProps {
  projectId: string | null
  toast: ToastApi
}

/**
 * 宿主机受控调研区：`research/` 目录的只读友好文件浏览器（可写文件、**禁止**任意 Shell）。
 * 保存走 `apply_patch`，成功后用抽屉展示 unified diff 与 Git 快照 `commit_sha`。
 */
export function ResearchWorkspacePage({ projectId, toast }: ResearchWorkspacePageProps) {
  const [lastPatch, setLastPatch] = useState<ApplyPatchResult | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)

  if (!projectId) {
    return <div className="card m-3 p-4 text-xs text-ink-500">请先在「项目与研究树」选择一个项目。</div>
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
        <Microscope className="h-4 w-4 text-amber-300" />
        <span className="text-xs font-semibold text-amber-200">
          宿主机受控调研区（免容器、禁用 Shell）
        </span>
        <span className="text-[11px] text-amber-200/75">
          根目录锁死在 <code className="font-mono text-amber-100">research/</code>；仅开放 view / find / grep /
          apply_patch / rollback，命令执行已被策略禁止。
        </span>
        <span className="ml-auto inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-300">
          <ShieldCheck className="h-3 w-3" />
          路径穿越与软链逃逸均被拦截
        </span>
      </div>

      <div className="min-h-0 flex-1">
        <FileExplorer
          rootLabel={`projects/${projectId.slice(0, 8)}/research`}
          hint="相对路径以 research/ 为根；编辑保存时会自动生成 Git 快照"
          onList={(relDir, pattern) => hostFindFiles(projectId, pattern, relDir)}
          onView={(relPath) => hostViewFile(projectId, relPath, 1, 20000)}
          onSave={(payload) => hostPatchFile(projectId, payload)}
          onGrep={(pattern) => hostGrep(projectId, pattern)}
          onSaved={(result) => {
            setLastPatch(result)
            setDrawerOpen(true)
            toast.push(
              `${result.created ? '已新建' : '已保存'} ${result.path}${
                result.commit_sha ? ` · commit ${result.commit_sha.slice(0, 10)}` : '（无快照）'
              }`,
              'success',
            )
          }}
        />
      </div>

      <Drawer
        open={drawerOpen && lastPatch !== null}
        title="文件已写入（unified diff）"
        subtitle={lastPatch ? `${lastPatch.path} · ${formatTime(new Date().toISOString())}` : ''}
        onClose={() => setDrawerOpen(false)}
        footer={
          <button type="button" className="btn" onClick={() => setDrawerOpen(false)}>
            关闭
          </button>
        }
      >
        {lastPatch && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-3 text-[11px] text-ink-500">
              <span>行数 {lastPatch.lines_before} → {lastPatch.lines_after}</span>
              <span>
                快照 commit:{' '}
                <code className="font-mono text-ink-700">{lastPatch.commit_sha ?? '—'}</code>
              </span>
              {lastPatch.snapshot_skipped_reason && (
                <span className="text-amber-600">未快照：{lastPatch.snapshot_skipped_reason}</span>
              )}
            </div>
            <DiffCard
              path={lastPatch.path}
              diff={lastPatch.diff}
              commitSha={lastPatch.commit_sha}
              defaultOpen
            />
          </div>
        )}
      </Drawer>
    </div>
  )
}

export default ResearchWorkspacePage
