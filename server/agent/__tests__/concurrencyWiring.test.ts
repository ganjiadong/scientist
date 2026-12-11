/**
 * R8b · 并发闸门包住真实调用（§3.5）
 *
 * 1. `agentLoop` 的每次 `callLlm` 走 `MAX_CONCURRENT_LLM` 闸（上限 1 → 串行；放开 → 并行）；
 * 2. `exec_command` 的 `exec.run` 走 `MAX_CONCURRENT_CPU_TASKS` 闸（CPU 类工作）；
 * 3. `spawn_subagent` 的整个子运行走 `MAX_CONCURRENT_BRANCHES` 闸。
 *
 * 默认值不被改动：测试只在用例内 `configureGlobalGates({...})`，结束时恢复 env 默认。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { runAgentStep } from '../agentLoop'
import { execCommandTool } from '../tools/execCommand'
import { SubagentRuntime } from '../subagents/runtime'
import { configureGlobalGates, GLOBAL_GATES } from '../concurrency'
import { FAKE_CFG, makeFakeLlm, makeStepInput, makeTempWorkspace, makeToolContext, toolCall } from './helpers'
import type { AgentExecCapability, AgentExecSnapshot, AgentLlmCall } from '../types'
import { budgetForGroup } from '../types'

function tracker(): { enter: () => void; leave: () => void; peak: number; reset: () => void } {
  let active = 0
  const state = {
    peak: 0,
    enter: () => {
      active += 1
      state.peak = Math.max(state.peak, active)
    },
    leave: () => {
      active = Math.max(0, active - 1)
    },
    reset: () => {
      active = 0
      state.peak = 0
    },
  }
  return state
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function execSnapshot(taskId: string): AgentExecSnapshot {
  return {
    task_id: taskId,
    status: 'succeeded',
    exit_code: 0,
    stdout: '',
    stderr: '',
    tail: '',
    next_offset: 0,
    cwd: '/workspace',
  }
}

test('concurrencyWiring: LLM 调用过闸（上限 1 串行 / 放开后并行）', async () => {
  const temp = makeTempWorkspace()
  const count = tracker()
  try {
    const fake = makeFakeLlm(() => ({ text: '做完了', delayMs: 20 }))
    const gated: AgentLlmCall = async (cfg, messages, options) => {
      count.enter()
      try {
        return await fake.call(cfg, messages, options)
      } finally {
        count.leave()
      }
    }
    const runOnce = () =>
      runAgentStep(
        makeStepInput(temp, fake, {
          llmCall: gated,
          signal: new AbortController().signal,
        }),
      )

    configureGlobalGates({ llm: 1 })
    await Promise.all([runOnce(), runOnce()])
    assert.equal(count.peak, 1, '上限=1 时两次 LLM 调用必须串行')
    assert.equal(fake.requests.length >= 2, true)

    count.reset()
    configureGlobalGates({ llm: 4 })
    await Promise.all([runOnce(), runOnce()])
    assert.equal(count.peak, 2, '上限放开后两次 LLM 调用应真正并行')
  } finally {
    configureGlobalGates()
    temp.cleanup()
  }
})

test('concurrencyWiring: exec_command 的 exec.run 过 CPU 闸', async () => {
  const temp = makeTempWorkspace()
  const count = tracker()
  try {
    const exec: AgentExecCapability = {
      run: async (request) => {
        count.enter()
        try {
          await sleep(25)
          return execSnapshot(`task_${request.cmd.length}`)
        } finally {
          count.leave()
        }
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
    const callTool = (id: string, cmd: string) => {
      const call = toolCall(id, 'exec_command', { cmd })
      return execCommandTool.handler({ cmd }, makeToolContext(temp, call, { exec }))
    }

    configureGlobalGates({ cpu: 1 })
    const [a, b] = await Promise.all([callTool('c1', 'python prep.py'), callTool('c2', 'python prep2.py')])
    assert.equal(a.ok, true)
    assert.equal(b.ok, true)
    assert.equal(count.peak, 1, 'CPU 闸上限=1 时两个 exec 必须串行')

    count.reset()
    configureGlobalGates({ cpu: 4 })
    await Promise.all([callTool('c3', 'python prep3.py'), callTool('c4', 'python prep4.py')])
    assert.equal(count.peak, 2, 'CPU 闸放开后两个 exec 应并行')
  } finally {
    configureGlobalGates()
    temp.cleanup()
  }
})

test('concurrencyWiring: spawn_subagent 的整个子运行过分支闸', async () => {
  const count = tracker()
  try {
    const planFor = (scopeId: string) => ({
      role_id: 'ablation_coder',
      scope_id: scopeId,
      task: '做实验',
      inputs: [],
      acceptance: [{ kind: 'metric_at_least', spec: { metric: 'val_score', min: 0.8 } }],
      budget: budgetForGroup('coding'),
      depth: 2,
      runtime_profile_name: 'yolo',
    })
    const makeRuntime = (scopeId: string) =>
      new SubagentRuntime({
        depth: 1,
        validate: () => ({ ok: true, errors: [], plan: planFor(scopeId) }),
        run: async () => {
          count.enter()
          try {
            await sleep(25)
            return { status: 'succeeded', summary: 'ok', steps: 1, cost_usd: 0.01 }
          } finally {
            count.leave()
          }
        },
      })

    configureGlobalGates({ branches: 1 })
    const r1 = makeRuntime('idea_1')
    const r2 = makeRuntime('idea_2')
    await Promise.all([
      r1.spawn({ role_id: 'ablation_coder', scope_id: 'idea_1', task: 't', acceptance: [] }),
      r2.spawn({ role_id: 'ablation_coder', scope_id: 'idea_2', task: 't', acceptance: [] }),
    ])
    assert.equal(count.peak, 1, '分支闸上限=1 时两个子运行必须串行')

    count.reset()
    configureGlobalGates({ branches: 4 })
    const r3 = makeRuntime('idea_3')
    const r4 = makeRuntime('idea_4')
    await Promise.all([
      r3.spawn({ role_id: 'ablation_coder', scope_id: 'idea_3', task: 't', acceptance: [] }),
      r4.spawn({ role_id: 'ablation_coder', scope_id: 'idea_4', task: 't', acceptance: [] }),
    ])
    assert.equal(count.peak, 2, '分支闸放开后两个子运行应并行')
  } finally {
    configureGlobalGates()
  }
})

test('concurrencyWiring: 默认闸门仍是 8 / 2 / 4（env 语义不变）', () => {
  configureGlobalGates()
  assert.equal(FAKE_CFG.model, 'fake-model')
  assert.equal(GLOBAL_GATES.limits.llm, 8)
  assert.equal(GLOBAL_GATES.limits.branches, 2)
  assert.equal(GLOBAL_GATES.limits.cpu, 4)
})
