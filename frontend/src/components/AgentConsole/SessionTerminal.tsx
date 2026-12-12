import { useEffect, useState } from 'react'
import { Loader2, Terminal as TerminalIcon } from 'lucide-react'

import { listSessions } from '../../api'
import { errorText } from '../../api/client'
import type { AgentSessionView } from '../../api/types'
import InteractiveTerminal from '../InteractiveTerminal'

export interface SessionTerminalProps {
  session: AgentSessionView
  /**
   * 已解析好的**容器会话** id（`/api/v1/sessions/:id/terminal/ws` 的 `:id`）。
   * 上游（工作台）知道当前项目 1:1 容器会话时直接传，省一次查表。
   */
  containerSessionId?: string | null
}

/**
 * R2 的 `InteractiveTerminal` 挂载点：`sessionId` 必须是**容器会话 id**，
 * 而 Agent 会话只持有 `container_id`（Docker 容器 id），所以这里做一次解析：
 *
 * 1. 上游给了 `containerSessionId` → 直接用；
 * 2. 否则按 `session.container_id` 在 `GET /projects/:id/sessions` 里找 `container_id` 相同的
 *    容器会话（`server.ts` 的 upgrade 分流也是拿 `store.sessions.get(sessionId).container_id`
 *    去 exec 的，两边口径一致）；
 * 3. 都解析不到 → 显示提示，不建连（避免必然失败的 exec）。
 *
 * 终端开关是服务端 `PAPER_FACTORY_TERMINAL_ENABLED`（默认关闭，关闭时 upgrade 直接 404）。
 */
export function SessionTerminal({ session, containerSessionId }: SessionTerminalProps) {
  const [resolved, setResolved] = useState<string | null>(containerSessionId ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const containerId = session.container_id
  const projectId = session.project_id

  useEffect(() => {
    if (containerSessionId) {
      setResolved(containerSessionId)
      setError(null)
      setLoading(false)
      return
    }
    if (!containerId) {
      setResolved(null)
      setLoading(false)
      return
    }
    let disposed = false
    setLoading(true)
    setError(null)
    void (async () => {
      try {
        const page = await listSessions(projectId, 100)
        if (disposed) return
        const match = page.items.find((item) => item.container_id === containerId)
        setResolved(match?.id ?? null)
        if (!match) {
          setError(`未找到容器 ${containerId.slice(0, 12)} 对应的容器会话（先在「项目与容器」启动一次容器）`)
        }
      } catch (caught) {
        if (!disposed) setError(errorText(caught))
      } finally {
        if (!disposed) setLoading(false)
      }
    })()
    return () => {
      disposed = true
    }
  }, [containerId, containerSessionId, projectId])

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center gap-1.5 rounded-md border border-line bg-console-bg p-3 text-[11px] text-ink-500">
        <Loader2 className="h-3 w-3 animate-spin" />
        解析该会话绑定的容器会话…
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-ink-500">
        <span className="chip border-line bg-surface font-mono">
          <TerminalIcon className="h-3 w-3" />
          {resolved ? `容器会话 ${resolved.slice(0, 10)}` : '未绑定容器会话'}
        </span>
        {containerId && (
          <span className="truncate font-mono text-ink-300" title={containerId}>
            container {containerId.slice(0, 12)}
          </span>
        )}
        {session.workspace_path && (
          <span className="truncate font-mono text-ink-300" title={session.workspace_path}>
            {session.workspace_path}
          </span>
        )}
        <span className="ml-auto">
          需要服务端开启 <code className="font-mono text-sky-300">PAPER_FACTORY_TERMINAL_ENABLED</code>
        </span>
      </div>

      {error && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-200">
          {error}
        </div>
      )}

      <div className="min-h-[240px] flex-1">
        <InteractiveTerminal sessionId={resolved ?? ''} containerReady={Boolean(resolved)} />
      </div>
    </div>
  )
}

export default SessionTerminal
