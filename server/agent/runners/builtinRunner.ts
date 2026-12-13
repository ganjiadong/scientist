/**
 * `builtin` Runner：直接委托现有自研循环（`runAgentStep`）。
 *
 * 这一层存在的意义只有一个：**保证默认路径逐字节不变** —— 只要没有显式配置外部 CLI，
 * 流水线行为与引入 Runner 层之前完全一致。
 */
import { runAgentStep } from '../agentLoop'
import type { AgentStepInput, AgentStepResult } from '../types'
import type { AgentRunner, AgentRunnerConfig, RunnerProbeResult } from './types'
import { RUNNER_DISPLAY_NAMES } from './types'

export const builtinRunner: AgentRunner = {
  kind: 'builtin',

  async probe(): Promise<RunnerProbeResult> {
    return {
      kind: 'builtin',
      display_name: RUNNER_DISPLAY_NAMES.builtin,
      available: true,
      binary: null,
      version: 'in-process',
      message: '进程内 Agent 循环（默认；不依赖任何外部 CLI）',
      features: {
        host_workspace: true,
        in_container: true,
        structured_output: true,
        streaming_events: true,
        local_model_env: true,
        sandbox_control: true,
      },
      checked_at: new Date().toISOString(),
    }
  },

  async run(input: AgentStepInput, _config: AgentRunnerConfig): Promise<AgentStepResult> {
    return runAgentStep(input)
  },
}

export default builtinRunner
