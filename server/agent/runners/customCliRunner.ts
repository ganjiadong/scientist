/**
 * `custom_cli` Runner：用 `command_template` 驱动任意外部 CLI
 * （DeepSeek Harness / Antigravity CLI / 自研脚本 / 任意能读 Prompt 并写结果文件的程序）。
 *
 * 支持的占位符（宿主替换时**自动加引号**，避免路径里有空格）：
 * - `{{prompt_file}}`  任务包 `prompt.md` 的绝对路径
 * - `{{output_file}}`  结构化交付文件 `result.json` 的绝对路径
 * - `{{cwd}}`          工作区根目录
 * - `{{model}}`        当前角色绑定的模型 id
 * - `{{base_url}}`     当前角色绑定的 LLM 端点
 * - `{{prompt_file_rel}}` / `{{output_file_rel}}` 相对工作区的路径
 * - `{{role_id}}` / `{{run_id}}` / `{{provider}}`
 *
 * 约定：命令能（可选）从 stdin 读 Prompt；**结构化结果必须写 `{{output_file}}`**（或把 JSON 打到
 * stdout —— 由 `promptContract.extractAndValidateCliResult` 兜底解析）。
 * 密钥只走环境变量（`PF_LLM_API_KEY` 等），不进命令行（避免 `ps` 泄漏）。
 *
 * `execution_target: 'in_container'` 时命令在容器内用 `sh -lc` 执行，占位符路径自动变成 `/workspace/...`。
 */
import fs from 'node:fs'
import type { AgentStepInput, AgentStepResult } from '../types'
import { probeBinaryVersion } from './childProcess'
import { buildCliStepResult, emptyUsage } from './cliOutcome'
import { finalizeCliStep } from './cliFinalize'
import { prepareCliRun } from './cliRun'
import { createRunnerLocalModelEnv, leaseRunnerGateway, scrubSecrets } from './localModelEnv'
import { extractAndValidateCliResult, stepKeyFor, writeCliPrompt } from './promptContract'
import type { AgentRunner, AgentRunnerConfig, RunnerProbeResult } from './types'
import { RUNNER_DISPLAY_NAMES, resolveSandboxModeForRole } from './types'

export const COMMAND_PLACEHOLDERS = [
  'prompt_file',
  'output_file',
  'prompt_file_rel',
  'output_file_rel',
  'cwd',
  'model',
  'base_url',
  'provider',
  'role_id',
  'run_id',
] as const

export type CommandPlaceholder = (typeof COMMAND_PLACEHOLDERS)[number]

/** shell 引号（Windows cmd / POSIX sh 都接受双引号） */
export function quoteShellArg(value: string): string {
  const text = String(value ?? '')
  if (text.length === 0) return '""'
  if (!/[\s"'&|<>^$`\\]/.test(text)) return text
  return `"${text.replace(/"/g, '\\"')}"`
}

/** 占位符替换（导出供测试断言；未知占位符原样保留） */
export function renderCommandTemplate(
  template: string,
  values: Partial<Record<CommandPlaceholder, string>>,
): string {
  let out = String(template ?? '')
  for (const key of COMMAND_PLACEHOLDERS) {
    const raw = values[key]
    if (raw === undefined) continue
    out = out.split(`{{${key}}}`).join(quoteShellArg(raw))
  }
  return out
}

export const customCliRunner: AgentRunner = {
  kind: 'custom_cli',

  async probe(config: Partial<AgentRunnerConfig> = {}): Promise<RunnerProbeResult> {
    const template = config.command_template?.trim() ?? ''
    const firstToken = template.split(/\s+/)[0] ?? ''
    const binary = config.binary?.trim() || firstToken || null
    if (!template) {
      return {
        kind: 'custom_cli',
        display_name: RUNNER_DISPLAY_NAMES.custom_cli,
        available: false,
        binary,
        version: null,
        message: '未配置 command_template：请在配置中心填写（支持 {{prompt_file}} / {{output_file}} 等占位符）',
        features: {
          host_workspace: true,
          in_container: true,
          structured_output: true,
          streaming_events: true,
          local_model_env: true,
          sandbox_control: false,
        },
        checked_at: new Date().toISOString(),
      }
    }
    const probed = binary ? probeBinaryVersion(binary, { args: ['--version'] }) : null
    return {
      kind: 'custom_cli',
      display_name: RUNNER_DISPLAY_NAMES.custom_cli,
      available: Boolean(probed?.available ?? true),
      binary,
      version: probed?.version ?? null,
      message: probed?.available
        ? 'command_template 已配置，且首命令可执行'
        : (probed?.message ?? 'command_template 已配置（首命令未探测成功，运行期仍会尝试执行）'),
      features: {
        host_workspace: true,
        in_container: true,
        structured_output: true,
        streaming_events: true,
        local_model_env: true,
        sandbox_control: false,
      },
      checked_at: new Date().toISOString(),
    }
  },

  async run(input: AgentStepInput, runnerConfig: AgentRunnerConfig): Promise<AgentStepResult> {
    const template = runnerConfig.command_template?.trim() ?? ''
    if (!template) {
      return {
        finished: false,
        finalPayload: null,
        toolCalls: [],
        usage: emptyUsage(),
        turns: 1,
        transcript: [],
        usageDelta: { input_tokens: 0, output_tokens: 0, tool_calls: 0, wall_ms: 0 },
        nextState: 'failed',
        error: {
          kind: 'llm',
          message: 'custom_cli Runner 缺少 command_template（配置中心 → Runner 绑定 → 自定义参数）',
        },
      }
    }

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
        runnerKind: 'custom_cli',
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

    // Phase 2：网关已启动时，custom_cli 也只拿到 pf_gw_ 令牌（真实 key 不出宿主）
    const lease = leaseRunnerGateway({
      cfg: input.cfg,
      inContainer: ctx.inContainer,
      sessionId: input.sessionId,
      runId: input.run.run_id,
      stepId: stepKey,
      maxTokensBudget: input.goal?.token_budget
        ? Math.max(0, input.goal.token_budget - (input.goal.tokens_used ?? 0))
        : null,
    })
    // 模板里的 {{base_url}} 也要指向网关（否则容器内程序会绕过网关、又没有真实 key 可用）
    const effectiveBaseUrl = lease?.base_url ?? ctx.effectiveBaseUrl
    const values = (viewPaths: typeof paths) => ({
      prompt_file: viewPaths.promptPath,
      output_file: viewPaths.resultPath,
      prompt_file_rel: viewPaths.relativePromptPath,
      output_file_rel: viewPaths.relativeResultPath,
      cwd: ctx.inContainer ? '/workspace' : ctx.workspaceRoot,
      model: String(input.cfg.model ?? ''),
      base_url: String(effectiveBaseUrl ?? ''),
      provider: String(input.cfg.provider ?? ''),
      role_id: input.role.role_id,
      run_id: input.run.run_id,
    })
    const hostCommand = renderCommandTemplate(template, values(ctx.paths))
    const containerCommand = renderCommandTemplate(template, values(ctx.viewPaths))

    const localEnv = await createRunnerLocalModelEnv({
      kind: 'custom_cli',
      cfg: input.cfg,
      baseUrlOverride: effectiveBaseUrl,
      ...(lease ? { apiKeyOverride: lease.api_key } : {}),
    })
    try {
      const injectedEnv = {
        ...localEnv.env,
        ...(runnerConfig.env_overrides ?? {}),
        PF_PROMPT_FILE: ctx.viewPaths.promptPath,
        PF_OUTPUT_FILE: ctx.viewPaths.resultPath,
        PF_PROMPT_FILE_REL: ctx.viewPaths.relativePromptPath,
        PF_OUTPUT_FILE_REL: ctx.viewPaths.relativeResultPath,
        PF_CWD: ctx.inContainer ? '/workspace' : ctx.workspaceRoot,
        PF_RUN_ID: input.run.run_id,
        PF_ROLE_ID: input.role.role_id,
        PF_STEP_KEY: stepKey,
      }
      let stdout = ''
      let stderr = ''
      const child = await ctx.run({
        hostCommand,
        containerCommand,
        injectedEnv,
        stdin: prompt,
        onStdoutChunk: (chunk) => {
          stdout += chunk
          input.onToken?.(chunk)
        },
        onStderrChunk: (chunk) => {
          stderr += chunk
          input.onToken?.(scrubSecrets(chunk, [input.cfg.api_key]))
        },
      })
      const extraction = extractAndValidateCliResult({
        resultFilePath: paths.resultPath,
        rawFinalText: stdout,
        role: input.role,
      })
      const finalized = await finalizeCliStep({
        input,
        child,
        extraction,
        finalText: stdout.trim() || stderr.trim(),
        resultFilePath: paths.resultPath,
        // Phase 5：MCP `pf_submit_result` 的内存提交优先（只读角色唯一交付通道）
        mcpSubmittedPayload: lease?.submittedResult() ?? null,
        readOnly,
        violations: ctx.readOnlyViolations,
        notes: [
          `target=${ctx.target}`,
          `command=${(ctx.inContainer ? containerCommand : hostCommand).slice(0, 300)}`,
          ...(readOnly ? ['delivery=stdout-json(只读角色不写文件)'] : []),
        ],
        usage: emptyUsage(),
        ...(input.onToken ? { onToken: input.onToken } : {}),
      })
      return buildCliStepResult({
        input,
        runnerKind: 'custom_cli',
        paths,
        prompt,
        child,
        ...finalized,
        toolCalls: [],
        turns: 1,
        secrets: [input.cfg.api_key],
      })
    } finally {
      // Phase 2：吊销本次 step 的网关令牌（幂等）
      lease?.revoke()
      await localEnv.cleanup()
      ctx.cleanup()
    }
  },
}

export default customCliRunner
