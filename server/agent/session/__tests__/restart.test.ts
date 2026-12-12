/**
 * R4（`round-04` §1 `restart`）· `restart` 派生新会话
 *
 * 覆盖 `keep_transcript` 两分支与 `clean_workspace`：
 * - `true`：复制旧 transcript，`usage` 归零、`turn_count=0`；
 * - `false`：新会话没有任何消息；
 * - `clean_workspace:true`：调用宿主的工作区复位能力；
 * - 运行中 `restart` → 409（规格要求先 `stop`）；
 * - 旧会话 `closed_at` 落库，新会话 `parent_session_id` 指向旧 id。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionLifecycleError } from '../lifecycle'
import { makeSessionDb, makeSessionManager } from './harness'

async function seedSession(
  manager: ReturnType<typeof makeSessionManager>['manager'],
  text = '把 workspace/train.py 的 batch size 改成 32',
) {
  const session = await manager.createSession({
    projectId: 'proj_1',
    roleId: 'subset_coder',
    stage: 2,
    mode: 'standalone',
  })
  manager.sendInput(session.id, { text })
  await manager.waitForIdle(session.id)
  return session
}

test('restart{keep_transcript:true}：复制消息、usage 归零、turn_count=0、parent 指向旧会话', async () => {
  const temp = makeSessionDb('pf-restart-copy-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const old = await seedSession(manager)
    const oldRow = manager.requireSession(old.id)
    assert.ok(oldRow.usage.input_tokens > 0, '旧会话应当已有用量')
    assert.equal(oldRow.turn_count, 1)
    const oldMessages = manager.messages(old.id, { limit: 100 })
    assert.ok(oldMessages.items.length > 0)

    const result = manager.restartSession(old.id, { keepTranscript: true })
    assert.equal(result.previous_session_id, old.id)
    assert.ok(result.copied_messages > 0)
    assert.equal(result.session.parent_session_id, old.id)
    assert.equal(result.session.status, 'created')
    assert.equal(result.session.mode, 'standalone')

    // usage / turn_count 归零（预算重置）
    assert.deepEqual(result.session.usage, {
      input_tokens: 0,
      output_tokens: 0,
      tool_calls: 0,
      wall_ms: 0,
    })
    assert.equal(result.session.turn_count, 0)

    // transcript 复制过去了（条数、内容一致；system 不落库也复制）
    const copied = manager.messages(result.session.session_id, { limit: 100 })
    assert.equal(copied.items.length, oldMessages.items.length)
    assert.deepEqual(
      copied.items.map((item) => `${item.role}:${item.content}`),
      oldMessages.items.map((item) => `${item.role}:${item.content}`),
    )

    // 旧会话已关闭
    const oldAfter = manager.requireSession(old.id)
    assert.equal(oldAfter.status, 'stopped')
    assert.ok(oldAfter.closed_at)
  } finally {
    temp.cleanup()
  }
})

test('restart{keep_transcript:false}：新会话没有任何消息（turn_count=0）', async () => {
  const temp = makeSessionDb('pf-restart-fresh-')
  try {
    const { manager } = makeSessionManager(temp.db)
    const old = await seedSession(manager)
    const result = manager.restartSession(old.id)
    assert.equal(result.copied_messages, 0)
    assert.equal(result.session.turn_count, 0)
    assert.equal(manager.messages(result.session.session_id, { limit: 100 }).items.length, 0)
    assert.equal(result.session.parent_session_id, old.id)
  } finally {
    temp.cleanup()
  }
})

test('restart{clean_workspace:true}：调用宿主的工作区复位能力', async () => {
  const temp = makeSessionDb('pf-restart-clean-')
  try {
    const resets: string[] = []
    const { manager } = makeSessionManager(temp.db, {
      deps: {
        resetWorkspace: (session) => {
          resets.push(session.id)
          return true
        },
      },
    })
    const old = await seedSession(manager)
    const result = manager.restartSession(old.id, { cleanWorkspace: true })
    assert.equal(result.workspace_reset, true)
    assert.deepEqual(resets, [old.id])

    // 不传 clean_workspace 时不复位
    const second = manager.restartSession(result.session.session_id)
    assert.equal(second.workspace_reset, false)
    assert.deepEqual(resets, [old.id])
  } finally {
    temp.cleanup()
  }
})

test('restart：运行中 → 409（要求先 stop）', async () => {
  const temp = makeSessionDb('pf-restart-busy-')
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
    assert.throws(
      () => manager.restartSession(session.id, { keepTranscript: true }),
      (err: unknown) => {
        assert.ok(err instanceof SessionLifecycleError)
        assert.equal(err.status, 409)
        return true
      },
    )
    release!()
    await manager.waitForIdle(session.id)
  } finally {
    temp.cleanup()
  }
})

test('restart：attached 会话会通知编排器「该节点重做」', async () => {
  const temp = makeSessionDb('pf-restart-attached-')
  try {
    const restarts: Array<{ previous: string; next: string }> = []
    const { manager } = makeSessionManager(temp.db, {
      deps: {
        onAttachedRestart: (previous, next) => {
          restarts.push({ previous: previous.id, next: next.id })
        },
      },
    })
    const session = await manager.createSession({
      projectId: 'proj_1',
      pipelineId: 'run_1',
      roleId: 'subset_coder',
      stage: 2,
      nodeId: 'subset_coder',
      scopeKey: '__run__',
      attemptNo: 1,
      mode: 'attached',
    })
    const result = manager.restartSession(session.id)
    assert.deepEqual(restarts, [{ previous: session.id, next: result.session.session_id }])
    // attempt_no 不漂移：派生会话沿用同一个序号（新的 attempt 由编排器的 beginAttempt 决定）
    assert.equal(result.session.attempt_no, 1)
  } finally {
    temp.cleanup()
  }
})
