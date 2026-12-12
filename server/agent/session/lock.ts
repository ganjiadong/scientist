/**
 * R3（§2「同一 session 同时只允许一个 in-flight turn」）· session 级互斥锁
 *
 * 语义：
 * - 同一个 `sessionId` 的回调**串行**执行（Promise 链，先进先出）；
 * - 不同 `sessionId` 互不阻塞（各自一条链）；
 * - 回调抛错不会卡住后续（链本身永远 resolve，错误只交给调用方）。
 *
 * 与 `pipelineEngine.run.isExecuting`（编排锁）并存：编排锁决定「谁在推进 run」，
 * 本锁决定「同一会话不能有两个 in-flight turn」。
 */

type ChainEntry = { tail: Promise<void> }

const chains = new Map<string, ChainEntry>()

/** 同一 session 串行执行 `fn`；返回的 Promise 保留 `fn` 的返回值与拒绝原因 */
export function withSessionLock<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
  const key = sessionId || '__default__'
  const prev = chains.get(key)
  const started = prev ? prev.tail.then(() => undefined) : Promise.resolve()
  const run: Promise<T> = started.then(() => fn())
  // 链尾永远不失败（异常只影响本次调用的调用方），并在无等待者时清理，避免内存泄漏
  const tail: Promise<void> = run.then(
    () => undefined,
    () => undefined,
  )
  const entry: ChainEntry = { tail }
  chains.set(key, entry)
  void tail.then(() => {
    if (chains.get(key) === entry) chains.delete(key)
  })
  return run
}

/** 当前有多少个 session 持有锁链（测试 / 观测用） */
export function sessionLockCount(): number {
  return chains.size
}

/** 清空锁链（只给测试用；生产代码不要调用） */
export function resetSessionLocks(): void {
  chains.clear()
}
