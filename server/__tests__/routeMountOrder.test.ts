/**
 * 挂载顺序守卫（真机验收抓到的 bug 的回归测试）
 *
 * 事故：`app.use('/api/v1', createApiRouter())` 内部末尾有一条
 * `router.use((req,res)=>res.status(404)...)` 兜底；如果 agent-sessions 路由挂在
 * 它**之后**，所有 `/api/v1/agent-sessions/*` 都会被那条兜底吃掉变成 404。
 * 本地单测曾挂在自己构造的 express app 上，所以没发现；真机 curl 才暴露。
 *
 * 这里用源码顺序断言，成本极低，但能拦住「搬代码把挂载顺序搬回去」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const serverSrc = readFileSync(new URL('../../server.ts', import.meta.url), 'utf8')

test('agent-sessions 路由必须挂在 /api/v1 路由之前', () => {
  const agentSessionsMount = serverSrc.indexOf('app.use(AGENT_SESSIONS_MOUNT_PATH')
  const apiRouterMount = serverSrc.indexOf("app.use('/api/v1', createApiRouter())")

  assert.notEqual(agentSessionsMount, -1, 'server.ts 应挂载 AGENT_SESSIONS_MOUNT_PATH')
  assert.notEqual(apiRouterMount, -1, 'server.ts 应挂载 /api/v1 路由')
  assert.ok(
    agentSessionsMount < apiRouterMount,
    'AGENT_SESSIONS_MOUNT_PATH 必须在 /api/v1 之前挂载，否则被 createApiRouter 内的 404 兜底吃掉',
  )
})

test('createApiRouter 内确实有 404 兜底（说明为什么顺序重要）', () => {
  const notFoundAt = serverSrc.indexOf('Not Found: ${req.originalUrl}')
  assert.notEqual(notFoundAt, -1, '应存在 /api/v1 的 404 兜底')
  // 兜底写在 createApiRouter 内部，因此它的位置早于 app 挂载那一行
  assert.ok(
    notFoundAt < serverSrc.indexOf("app.use('/api/v1', createApiRouter())"),
    '404 兜底应位于 createApiRouter 定义内（早于 app 挂载行）',
  )
})
