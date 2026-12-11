/**
 * R2B · yolo 不打断（§3.2 / §4.1 / §6.1）
 *
 * 断言：
 * - `never` 档下 `rm -rf /` **不产生 awaiting_approval / policy_pending**
 * - 工具结果里带 justification（拒绝即回灌模型）
 * - `docker exec` 根本没有被交给容器执行能力（策略先拦）
 * - 被允许的 `pip install` 正常执行（yolo ≠ 全部拒绝）
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { runAgentStep } from '../agentLoop'
import { createRuntimeToolPolicy, YOLO } from '../runtime/policy'
import type { AgentExecCapability, AgentExecSnapshot } from '../types'
import { makeEventSink, makeFakeLlm, makeStepInput, makeTempWorkspace, requestText, toolCall } from './helpers'

function snapshot(taskId: string, cmd: string): AgentExecSnapshot {
  return {
    task_id: taskId,
    status: 'succeeded',
    exit_code: 0,
    stdout: `ran: ${cmd}\n`,
    stderr: '',
    tail: `ran: ${cmd}\n`,
    next_offset: 0,
    cwd: '/workspace',
  }
}

test('yoloNoPrompt: never 档下高危命令被拒并回灌，不弹审批，docker exec 未被执行', async () => {
  const temp = makeTempWorkspace()
  try {
    const execRequests: string[] = []
    const exec: AgentExecCapability = {
      run: async (request) => {
        execRequests.push(request.cmd)
        return snapshot(`task_${execRequests.length}`, request.cmd)
      },
      readOutput: async (request) => ({
        task_id: request.task_id,
        status: 'succeeded',
        exit_code: 0,
        data: '',
        offset: 0,
        next_offset: 0,
        eof: true,
        size: 0,
      }),
      stop: async (request) => ({
        task_id: request.task_id,
        status: 'killed',
        exit_code: -15,
        terminated: true,
        signal: 'SIGTERM',
      }),
    }

    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'exec_command', { cmd: 'rm -rf /' })] },
      { tool_calls: [toolCall('call_2', 'exec_command', { cmd: 'docker exec -it abc sh' })] },
      { tool_calls: [toolCall('call_3', 'exec_command', { cmd: 'pip install numpy' })] },
      {
        tool_calls: [
          toolCall('call_4', 'submit_result', {
            summary: '高危命令被策略拒绝，已改走受允许的依赖安装',
            primary_metric_value: 0.8,
          }),
        ],
      },
    ])

    const sink = makeEventSink()
    const result = await runAgentStep(
      makeStepInput(temp, llm, {
        policy: createRuntimeToolPolicy(YOLO),
        exec,
        onEvent: sink.onEvent,
      }),
    )

    assert.equal(result.finished, true)
    assert.equal(result.finish_reason, 'submit_result')

    // ① 两条高危命令都被策略拒绝（工具错误 + justification）
    const rmRecord = result.toolCalls[0]
    assert.equal(rmRecord.ok, false)
    assert.equal(rmRecord.error_kind, 'policy_forbidden')
    assert.equal(rmRecord.policy?.decision, 'forbidden')
    assert.match(rmRecord.error ?? '', /策略拒绝执行/)
    assert.match(rmRecord.error ?? '', /回灌/)

    const dockerRecord = result.toolCalls[1]
    assert.equal(dockerRecord.ok, false)
    assert.equal(dockerRecord.error_kind, 'policy_forbidden')
    assert.match(dockerRecord.error ?? '', /嵌套调用 docker/)

    // ② 高危命令从未被交给容器执行能力
    assert.deepEqual(execRequests, ['pip install numpy'])

    // ③ 不产生任何审批挂起（yolo 不打断）
    const eventTypes = sink.events.map((event) => event.type)
    assert.equal(eventTypes.includes('policy_pending'), false)
    assert.equal(
      eventTypes.some((type) => type.includes('approval')),
      false,
      'yolo 档不得出现 awaiting_approval',
    )
    assert.equal(eventTypes.filter((type) => type === 'policy_forbidden').length, 2)

    // ④ 拒绝理由回灌给模型（下一轮能看到），且被允许的命令正常执行
    const secondRequest = requestText(llm.requests[1])
    assert.match(secondRequest, /\[tool_error\] exec_command call_id=call_1/)
    assert.match(secondRequest, /禁止递归删除根目录或家目录/)
    assert.equal(result.toolCalls[2].ok, true)
    assert.equal(result.toolCalls[2].exit_code, 0)
  } finally {
    temp.cleanup()
  }
})

test('yoloNoPrompt: 未命中规则的普通命令照常执行（否则 Agent 无法工作）', async () => {
  const temp = makeTempWorkspace()
  try {
    const execRequests: string[] = []
    const exec: AgentExecCapability = {
      run: async (request) => {
        execRequests.push(request.cmd)
        return snapshot('task_ok', request.cmd)
      },
      readOutput: async () => ({
        task_id: 'task_ok',
        status: 'succeeded',
        exit_code: 0,
        data: '',
        offset: 0,
        next_offset: 0,
        eof: true,
        size: 0,
      }),
      stop: async () => ({
        task_id: 'task_ok',
        status: 'killed',
        exit_code: -15,
        terminated: true,
        signal: 'SIGTERM',
      }),
    }
    const llm = makeFakeLlm([
      { tool_calls: [toolCall('call_1', 'exec_command', { cmd: 'python workspace/train.py' })] },
      { tool_calls: [toolCall('call_2', 'submit_result', { summary: '跑通了基线' })] },
    ])
    const result = await runAgentStep(
      makeStepInput(temp, llm, { policy: createRuntimeToolPolicy(YOLO), exec }),
    )
    assert.equal(result.toolCalls[0].ok, true)
    assert.deepEqual(execRequests, ['python workspace/train.py'])
  } finally {
    temp.cleanup()
  }
})
