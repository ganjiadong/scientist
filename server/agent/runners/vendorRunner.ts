/**
 * 「厂商 CLI」Runner 的公共实现（DeepSeek Harness / Antigravity 共用）。
 *
 * 两个 Runner 只有三处不同：默认二进制名、argv 形状、注入的环境变量前缀；
 * 其余（Prompt 交付、只读契约、容器/宿主机切换、JSONL/纯文本解析、结果校验）完全一致。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { AgentStepInput, AgentStepResult } from '../types'
import { probeBinaryVersion, splitBinaryArgs } from './childProcess'
import { buildCliStepResult } from './cliOutcome'
import { finalizeCliStep } from './cliFinalize'
import { prepareCliRun } from './cliRun'
import { createRunnerLocalModelEnv, scrubSecrets } from './localModelEnv'
import { extractAndValidateCliResult, stepKeyFor, writeCliPrompt } from './promptContract'
import type { AgentRunner, AgentRunnerConfig, AgentRunnerKind, RunnerProbeResult } from './types'
import { resolveSandboxModeForRole } from './types'
import { consumeVendorLine, createVendorAccumulator } from './vendorStream'

export interface VendorRunnerSpec {
  kind: AgentRunnerKind
  defaultBinary: string
  displayName: string
  /** probe 成功时的能力说明 */
  availableMessage: string
  /** 拼 CLI 参数（不含 binary / 命令名） */
  buildArgs: (args: {
    promptPath: string
    resultPath: string
    model?: string
    extraArgs?: string[]
  }) => string[]
}

/** 容器内用的命令名（`binary` 可能是宿主绝对路径或包装命令） */
export function containerCommandName(binary: string | undefined, fallback: string): string {
  const first = splitBinaryArgs(binary, fallback)[0] ?? fallback
  const base = path.basename(first.replace(/\\/g, '/'))
  return base || fallback
}

export function createVendorRunner(spec: VendorRunnerSpec): AgentRunner {
  return {
    kind: spec.kind,

    async probe(config: Partial<AgentRunnerConfig> = {}): Promise<RunnerProbeResult> {
      const binary = config.binary?.trim() || spec.defaultBinary
      const probed = probeBinaryVersion(binary, { args: ['--version'] })
      return {
        kind: spec.kind,
        display_name: spec.displayName,
        available: probed.available,
        binary: probed.binary,
        version: probed.version,
        message: probed.available
          ? spec.availableMessage
          : (probed.message ??
            `未找到 ${binary}：请安装 ${spec.displayName} 或配置 binary 路径（可用 extra_args 自定义参数）`),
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

    async run(input: AgentStepInput, runnerConfig: AgentRunnerConfig): Promise<AgentStepResult> {
      const stepKey = stepKeyFor({
        roleId: input.role.role_id,
        stage: input.run.stage ?? null,
        scopeKey: input.run.session_id ?? input.run.run_id,
      })
      const ctx = prepareCliRun(input, runnerConfig, stepKey)
      const readOnly = resolveSandboxModeForRole(input.role.role_id, runnerConfig) === 'read_only'

      const { paths, prompt } = writeCliPrompt(input, {
        workspaceRoot: ctx.workspaceRoot,
        runId: input.run.run_id,
        stepKey,
        view: ctx.inContainer ? 'container' : 'host',
        options: {
          runnerKind: spec.kind,
          model: input.cfg.model,
          baseUrl: ctx.effectiveBaseUrl,
          readOnly,
        },
      })
      try {
        fs.rmSync(paths.resultPath, { force: true })
      } catch {
        /* ignore */
      }

      const localEnv = await createRunnerLocalModelEnv({
        kind: spec.kind,
        cfg: input.cfg,
        baseUrlOverride: ctx.effectiveBaseUrl,
      })
      try {
        const args = spec.buildArgs({
          promptPath: ctx.viewPaths.promptPath,
          resultPath: ctx.viewPaths.resultPath,
          ...(input.cfg.model ? { model: input.cfg.model } : {}),
          ...(runnerConfig.extra_args ? { extraArgs: runnerConfig.extra_args } : {}),
        })
        const hostArgv = [...splitBinaryArgs(runnerConfig.binary, spec.defaultBinary), ...args]
        const containerArgv = [containerCommandName(runnerConfig.binary, spec.defaultBinary), ...args]
        const acc = createVendorAccumulator()
        const child = await ctx.run({
          hostArgv,
          containerArgv,
          injectedEnv: { ...localEnv.env, ...(runnerConfig.env_overrides ?? {}) },
          stdin: prompt,
          onStdoutLine: (line) =>
            consumeVendorLine(line, acc, {
              ...(input.onEvent ? { onEvent: input.onEvent } : {}),
              ...(input.onToken ? { onToken: input.onToken } : {}),
            }),
          onStderrLine: (line) => {
            input.onToken?.(`[${spec.kind}:stderr] ${scrubSecrets(line, [input.cfg.api_key])}\n`)
          },
        })
        const extraction = extractAndValidateCliResult({
          resultFilePath: paths.resultPath,
          rawFinalText: acc.finalText || child.stdout,
          role: input.role,
        })
        const finalized = await finalizeCliStep({
          input,
          child,
          extraction,
          finalText: acc.finalText || child.stdout,
          resultFilePath: paths.resultPath,
          readOnly,
          violations: ctx.readOnlyViolations,
          notes: [
            `target=${ctx.target}`,
            readOnly ? 'permission=read-only' : 'permission=workspace-write',
            ...(readOnly ? ['delivery=stdout-json(只读角色不写文件)'] : []),
          ],
          usage: acc.usage,
          ...(input.onToken ? { onToken: input.onToken } : {}),
        })
        return buildCliStepResult({
          input,
          runnerKind: spec.kind,
          paths,
          prompt,
          child,
          ...finalized,
          toolCalls: acc.toolCalls,
          turns: acc.turns,
          secrets: [input.cfg.api_key],
        })
      } finally {
        await localEnv.cleanup()
        ctx.cleanup()
      }
    },
  }
}
