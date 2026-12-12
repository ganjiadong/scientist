/**
 * R2 · 终端 WS upgrade 分流单测（不启动 express / 不连 docker）。
 *
 * 覆盖：正则匹配、开关（`PAPER_FACTORY_TERMINAL_ENABLED`，默认 0）、未知 sessionId → 404、
 * 已接受时走 accept 分支。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  decideTerminalUpgrade,
  handleTerminalUpgrade,
  isTerminalEnabled,
  matchTerminalPath,
  TERMINAL_ENABLED_ENV,
} from '../terminal/upgrade'

function createSocket(): {
  socket: { write: (chunk: string) => boolean; destroy: () => void }
  state: { writes: string[]; destroyed: boolean }
} {
  const state = { writes: [] as string[], destroyed: false }
  return {
    state,
    socket: {
      write: (chunk: string): boolean => {
        state.writes.push(chunk)
        return true
      },
      destroy: (): void => {
        state.destroyed = true
      },
    },
  }
}

test('matchTerminalPath：只匹配 /api/v1/sessions/:id/terminal/ws', () => {
  assert.equal(matchTerminalPath('/api/v1/sessions/sess-1/terminal/ws'), 'sess-1')
  assert.equal(matchTerminalPath('/api/v1/sessions/sess%2D2/terminal/ws'), 'sess-2')
  assert.equal(matchTerminalPath('/api/v1/tasks/t1/logs/ws'), null)
  assert.equal(matchTerminalPath('/api/v1/pipelines/p1/logs/ws'), null)
  assert.equal(matchTerminalPath('/api/v1/sessions/sess-1/terminal/ws/'), null)
  assert.equal(matchTerminalPath('/api/v1/sessions/sess-1/terminal/wsx'), null)
  assert.equal(matchTerminalPath('/api/v1/sessions/a/b/terminal/ws'), null)
})

test('isTerminalEnabled：默认关闭，仅 1/true/yes/on 开启', () => {
  assert.equal(isTerminalEnabled({}), false)
  assert.equal(isTerminalEnabled({ [TERMINAL_ENABLED_ENV]: '' }), false)
  assert.equal(isTerminalEnabled({ [TERMINAL_ENABLED_ENV]: '0' }), false)
  assert.equal(isTerminalEnabled({ [TERMINAL_ENABLED_ENV]: 'false' }), false)
  assert.equal(isTerminalEnabled({ [TERMINAL_ENABLED_ENV]: '1' }), true)
  assert.equal(isTerminalEnabled({ [TERMINAL_ENABLED_ENV]: ' TRUE ' }), true)
  assert.equal(isTerminalEnabled({ [TERMINAL_ENABLED_ENV]: 'on' }), true)
})

test('开关关闭：404 + destroy，不进入 accept', () => {
  const { socket, state } = createSocket()
  let accepted = 0
  const handled = handleTerminalUpgrade({
    pathname: '/api/v1/sessions/sess-1/terminal/ws',
    enabled: false,
    socket,
    resolveContainerId: () => 'ctr-1',
    accept: () => {
      accepted += 1
    },
  })
  assert.equal(handled, true)
  assert.equal(accepted, 0)
  assert.equal(state.destroyed, true)
  assert.equal(state.writes.length, 1)
  assert.match(state.writes[0] ?? '', /^HTTP\/1\.1 404 Not Found\r\n/)
})

test('未知 sessionId（或无容器）：404 + destroy', () => {
  const { socket, state } = createSocket()
  let accepted = 0
  const handled = handleTerminalUpgrade({
    pathname: '/api/v1/sessions/missing/terminal/ws',
    enabled: true,
    socket,
    resolveContainerId: () => null,
    accept: () => {
      accepted += 1
    },
  })
  assert.equal(handled, true)
  assert.equal(accepted, 0)
  assert.equal(state.destroyed, true)
  assert.match(state.writes[0] ?? '', /404 Not Found/)

  const decision = decideTerminalUpgrade({
    pathname: '/api/v1/sessions/missing/terminal/ws',
    enabled: true,
    resolveContainerId: () => null,
  })
  assert.deepEqual(decision, { kind: 'rejected', status: 404, reason: 'session_container_missing' })
})

test('命中且 session 有效：交给 accept（不写 socket）', () => {
  const { socket, state } = createSocket()
  const accepted: Array<{ sessionId: string; containerId: string }> = []
  const handled = handleTerminalUpgrade({
    pathname: '/api/v1/sessions/sess-9/terminal/ws',
    enabled: true,
    socket,
    resolveContainerId: (sessionId) => (sessionId === 'sess-9' ? 'ctr-9' : null),
    accept: (sessionId, containerId) => {
      accepted.push({ sessionId, containerId })
    },
  })
  assert.equal(handled, true)
  assert.deepEqual(accepted, [{ sessionId: 'sess-9', containerId: 'ctr-9' }])
  assert.equal(state.destroyed, false)
  assert.equal(state.writes.length, 0)
})

test('非终端路径：不接管、不写 socket', () => {
  const { socket, state } = createSocket()
  const handled = handleTerminalUpgrade({
    pathname: '/api/v1/tasks/task-1/logs/ws',
    enabled: true,
    socket,
    resolveContainerId: () => 'ctr-1',
    accept: () => {
      throw new Error('不应进入 accept')
    },
  })
  assert.equal(handled, false)
  assert.equal(state.writes.length, 0)
  assert.equal(state.destroyed, false)
})

test('decideTerminalUpgrade：开关关闭时即使路径不匹配也不接管', () => {
  assert.deepEqual(
    decideTerminalUpgrade({
      pathname: '/api/v1/tasks/t1/logs/ws',
      enabled: false,
      resolveContainerId: () => 'ctr-1',
    }),
    { kind: 'not_terminal' },
  )
  assert.deepEqual(
    decideTerminalUpgrade({
      pathname: '/api/v1/sessions/s1/terminal/ws',
      enabled: false,
      resolveContainerId: () => 'ctr-1',
    }),
    { kind: 'rejected', status: 404, reason: 'terminal_disabled' },
  )
})
