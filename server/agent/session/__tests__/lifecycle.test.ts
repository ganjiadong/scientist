/**
 * R4（`round-04` §测试表）· 会话状态迁移全矩阵
 *
 * 覆盖：
 * - `SESSION_STATUSES × SESSION_ACTIONS` 全矩阵（合法边放行 / 非法边 409）；
 * - `stop` / `pause` 幂等；
 * - `pause` 不硬杀当前 turn（`pause_requested` → turn 结束才 `paused`）；
 * - 运行中 `start` / `resume` / `restart` → 409 `already_running`；`paused` 时 `input` → 409 `illegal_transition`。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import type { AgentStepInput } from '../../types'
import {
  SESSION_ACTIONS,
  SESSION_STATUSES,
  SessionLifecycleError,
  allowedActions,
  assertAction,
  canPerform,
  isBlockingStatus,
  type SessionAction,
} from '../lifecycle'
import type { SessionStatus } from '../types'
import { makeSessionDb, makeSessionManager } from './harness'

/** 规格书 §2 的状态机表（`start` 用 `resume` 区分「首轮 / 续跑」） */
const EXPECTED: Record<string, SessionStatus[]> = {
  start: ['created'],
  'start:resume': ['created', 'idle', 'paused', 'stopped', 'awaiting_input'],
  resume: ['paused', 'awaiting_input'],
  pause: ['created', 'running', 'idle', 'awaiting_input', 'paused'],
  stop: ['created', 'running', 'idle', 'awaiting_input', 'paused', 'stopped'],
  restart: ['created', 'idle', 'awaiting_input', 'paused', 'stopped', 'failed'],
  input: ['created', 'idle', 'awaiting_input', 'running'],
}

function assertLifecycleError(err: unknown, status: number, code?: string): true {
  assert.ok(err instanceof SessionLifecycleError, `期望 SessionLifecycleError，实际 ${String(err)}`)
  assert.equal(err.status, status)
  if (code) assert.equal(err.code, code)
  return true
}

test('lifecycle：状态迁移矩阵全展开（合法边放行、非法边 409）', () => {
  let legal = 0
  let illegal = 0
  for (const status of SESSION_STATUSES) {
    for (const action of SESSION_ACTIONS) {
      const keys = action === 'start' ? ['start', 'start:resume'] : [action]
      for (const key of keys) {
        const resume = key === 'start:resume'
        const expected = (EXPECTED[key] ?? []).includes(status)
        assert.equal(
          canPerform(status, action, { resume }),
          expected,
          `${status} × ${key} 期望 ${expected}`,
        )
        if (expected) {
          legal += 1
          assert.doesNotThrow(() => assertAction(status, action, { resume }))
        } else {
          illegal += 1
          assert.throws(
            () => assertAction(status, action, { resume }),
            (err: unknown) => assertLifecycleError(err, 409, 'illegal_transition'),
            `${status} × ${key} 应当 409`,
          )
        }
      }
    }
  }
  // 矩阵确实被完整覆盖（7 状态 × (6 动作 + start 的两条边) = 49）
  assert.equal(legal + illegal, SESSION_STATUSES.length * (SESSION_ACTIONS.length + 1))
  assert.ok(legal > 0 && illegal > 0)
})

test('lifecycle：allowedActions 与矩阵一致，终态只留唯一出口', () => {
  for (const status of SESSION_STATUSES) {
    const actions = allowedActions(status)
    for (const action of SESSION_ACTIONS) {
      const performable =
        canPerform(status, action) || (action === 'start' && canPerform(status, 'start', { resume: true }))
      assert.equal(actions.includes(action), performable, `${status} × ${action}`)
    }
  }
  assert.deepEqual(allowedActions('failed'), ['restart'])
  assert.deepEqual(allowedActions('stopped'), ['start', 'stop', 'restart'])
})

test('lifecycle：阻塞状态集合（编排器据此不推进节点）', () => {
  for (const status of SESSION_STATUSES) {
    assert.equal(
      isBlockingStatus(status),
      status === 'paused' || status === 'awaiting_input' || status === 'stopped',
      status,
    )
  }
})

test('lifecycle：SESSION_ACTIONS 与 router 白名单同源', () => {
  const actions: SessionAction[] = [...SESSION_ACTIONS]
  assert.deepEqual(actions, ['start', 'resume', 'pause', 'stop', 'restart', 'input'])
})

test('lifecycle（manager）：start → running；stop / pause 幂等', async () => {
  const temp = makeSessionDb('pf-lifecycle-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    assert.equal(session.status, 'created')

    const started = manager.startSession(session.id)
    assert.equal(started.status, 'running')
    await manager.waitForIdle(session.id)
    assert.equal(manager.requireSession(session.id).status, 'idle')

    // pause 幂等（paused → paused 放行且不改状态）
    assert.equal(manager.pauseSession(session.id).status, 'paused')
    assert.equal(manager.pauseSession(session.id).status, 'paused')

    // resume 回到 running，跑完回 idle
    assert.equal(manager.resumeSession(session.id).status, 'running')
    await manager.waitForIdle(session.id)
    assert.equal(manager.requireSession(session.id).status, 'idle')

    // stop 幂等（stopped → stopped 放行，`already_stopped=true`）
    const stopped = await manager.stopSession(session.id)
    assert.equal(stopped.session.status, 'stopped')
    assert.equal(stopped.already_stopped, false)
    assert.ok(stopped.session.closed_at)

    const again = await manager.stopSession(session.id)
    assert.equal(again.already_stopped, true)
    assert.equal(again.session.status, 'stopped')
  } finally {
    temp.cleanup()
  }
})

test('lifecycle（manager）：pause 不硬杀当前 turn，turn 结束才 paused', async () => {
  const temp = makeSessionDb('pf-lifecycle-pause-')
  try {
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { manager } = makeSessionManager(temp.db, {
      script: {
        onBeforeReturn: async () => {
          await gate
        },
      },
    })
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    manager.startSession(session.id)
    assert.equal(manager.requireSession(session.id).status, 'running')

    const paused = manager.pauseSession(session.id)
    assert.equal(paused.status, 'running', '当前 turn 不能被硬杀')
    assert.equal(paused.pause_requested, true)

    release!()
    await manager.waitForIdle(session.id)
    assert.equal(manager.requireSession(session.id).status, 'paused')
    assert.equal(manager.pauseIsRequested(session.id), false)
  } finally {
    temp.cleanup()
  }
})

test('lifecycle（manager）：运行中 start / resume / restart → 409 already_running', async () => {
  const temp = makeSessionDb('pf-lifecycle-busy-')
  try {
    let release: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { manager } = makeSessionManager(temp.db, {
      script: {
        onBeforeReturn: async () => {
          await gate
        },
      },
    })
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    manager.startSession(session.id)

    for (const call of [
      () => manager.startSession(session.id),
      () => manager.startSession(session.id, { resume: true }),
      () => manager.resumeSession(session.id),
      () => manager.restartSession(session.id),
    ]) {
      assert.throws(call, (err: unknown) => assertLifecycleError(err, 409))
    }
    release!()
    await manager.waitForIdle(session.id)
  } finally {
    temp.cleanup()
  }
})

test('lifecycle（manager）：paused 时 input / start（首轮语义）→ 409；resume 放行', async () => {
  const temp = makeSessionDb('pf-lifecycle-input-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    manager.pauseSession(session.id)
    assert.equal(manager.requireSession(session.id).status, 'paused')

    for (const call of [
      () => manager.sendInput(session.id, { text: '继续' }),
      () => manager.startSession(session.id),
    ]) {
      assert.throws(call, (err: unknown) => assertLifecycleError(err, 409, 'illegal_transition'))
    }

    manager.resumeSession(session.id)
    assert.equal(manager.requireSession(session.id).status, 'running')
    await manager.waitForIdle(session.id)
    assert.equal(manager.requireSession(session.id).status, 'idle')
  } finally {
    temp.cleanup()
  }
})

test('lifecycle（manager）：stop abort 当前 turn，且收尾把状态钉在 stopped', async () => {
  const temp = makeSessionDb('pf-lifecycle-stop-')
  try {
    let aborted: AbortSignal | null = null
    const { manager } = makeSessionManager(temp.db, {
      script: {
        onBeforeReturn: async (_index: number, input: AgentStepInput) => {
          aborted = input.signal
          await new Promise((resolve) => setTimeout(resolve, 30))
        },
      },
    })
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    manager.startSession(session.id)
    // 等 turn 真正进到 runStep（`startSession` 只是登记 in-flight，turn 在锁链上异步起跑）
    for (let i = 0; i < 50 && aborted === null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    assert.ok(aborted, 'turn 应当已经进入 runStep')
    await manager.stopSession(session.id)
    assert.equal((aborted as AbortSignal | null)?.aborted, true)
    await manager.waitForIdle(session.id)
    // 即使 turn 自己把状态落到 idle，收尾也要把它钉回 stopped
    assert.equal(manager.requireSession(session.id).status, 'stopped')
    assert.equal(manager.isInFlight(session.id), false)
  } finally {
    temp.cleanup()
  }
})

test('lifecycle（manager）：kill_container_procs 未接线时跳过并给出原因', async () => {
  const temp = makeSessionDb('pf-lifecycle-kill-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const session = await manager.createSession({
      projectId: 'proj_1',
      roleId: 'subset_coder',
      stage: 2,
      mode: 'standalone',
    })
    const stopped = await manager.stopSession(session.id, { killContainerProcs: true })
    assert.equal(stopped.kill_container_procs?.skipped, true)
    assert.equal(stopped.kill_container_procs?.reason, 'capability_not_wired')
  } finally {
    temp.cleanup()
  }
})
