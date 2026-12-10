import { useState } from 'react'
import { KeyRound, Loader2, ShieldAlert } from 'lucide-react'

import { login } from '../api'
import { errorText } from '../api/client'

export interface LoginPageProps {
  ipBlocked: boolean
  onSuccess: () => void
}

/** 口令登录：服务端签发 HttpOnly Cookie（`scs_session`），前端不保存任何 Token。 */
export function LoginPage({ ipBlocked, onSuccess }: LoginPageProps) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!password) return
    setBusy(true)
    setError(null)
    try {
      await login(password)
      setPassword('')
      onSuccess()
    } catch (caught) {
      setError(errorText(caught))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full items-center justify-center bg-canvas px-4">
      <div className="w-full max-w-sm">
        <div className="mb-4 flex items-center gap-2">
          <span className="flex h-8 w-8 items-center justify-center rounded bg-ink-900 text-xs font-bold text-white">
            S2
          </span>
          <div>
            <h1 className="text-sm font-semibold text-ink-900">ScientistTwo</h1>
            <p className="text-[11px] text-ink-500">科研自动实验 Agent 平台 · 控制台</p>
          </div>
        </div>

        {ipBlocked && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-relaxed text-rose-800">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div>
              <p className="font-medium">来源 IP 不在服务器白名单内</p>
              <p className="mt-0.5 text-rose-700/80">
                请检查 <code className="font-mono">configs/server.yaml</code> 的
                <code className="font-mono"> security.allowed_cidrs</code>，或从可信网络访问。
              </p>
            </div>
          </div>
        )}

        <form className="card space-y-3 p-4" onSubmit={submit}>
          <div>
            <label className="label" htmlFor="password">
              访问口令
            </label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-300" />
              <input
                id="password"
                className="input !pl-7"
                type="password"
                autoFocus
                autoComplete="current-password"
                placeholder="请输入 server.yaml 中配置的口令"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
          </div>

          {error && (
            <p className="rounded-md border border-rose-200 bg-rose-50 px-2 py-1.5 text-[11px] text-rose-800">
              {error}
            </p>
          )}

          <button type="submit" className="btn btn-primary w-full justify-center" disabled={busy}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
            登录
          </button>

          <p className="text-[10px] leading-relaxed text-ink-500">
            登录成功后由服务端下发 <code className="font-mono">HttpOnly + SameSite=Lax</code>{' '}
            Cookie，前端不接触 Token；口令失败会按来源 IP 做 60 秒滑动窗口限速。
          </p>
        </form>
      </div>
    </div>
  )
}

export default LoginPage
