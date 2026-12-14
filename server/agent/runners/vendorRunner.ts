/**
 * 「厂商 CLI」Runner 的公共实现（DeepSeek Harness / Antigravity 共用）。
 *
 * 两个 Runner 只有三处不同：默认二进制名、argv 形状、注入的环境变量前缀；
 * 其余（Prompt 交付、只读契约、容器/宿主机切换、JSONL/纯文本解析、结果校验）完全一致。
 *
 * Phase 2：
 * - **有状态会话**：从输出帧捕获 `session_id`，下一 turn 透传 `--resume <id>`
 *   （旧版 CLI 不支持 `--resume` / 续接失败 → 自动降级为新会话）；
 * - **统一网关**：网关已启动时 env 指向网关 + `pf_gw_` 令牌（真实上游 key 不出宿主）；
 * - **UCIP**：文本 / thinking / 工具 / 会话 / 计量事件统一发给 `onUcipEvent`。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { LlmUsage } from '../../llm/types'
import type { AgentStepInput, AgentStepResult } from '../types'
import { probeBinaryVersion, splitBinaryArgs } from './childProcess'
import { buildCliStepResult, looksLikeResumeFailure, requestedCliSessionId } from './cliOutcome'
import { finalizeCliStep } from './cliFinalize'
import { prepareCliRun } from './cliRun'
import { createRunnerLocalModelEnv, leaseRunnerGateway, scrubSecrets, type RunnerGatewayLease } from './localModelEnv'
import { describeMcpRegistration, isMcpAvailable, registerMcpForRunner } from './mcpRegister'
import { extractAndValidateCliResult, stepKeyFor, writeCliPrompt } from './promptContract'
import { UcipChannel } from './ucip'
import type { AgentRunner, AgentRunnerConfig, AgentRunnerKind, RunnerProbeResult } from './types'
import { resolveSandboxModeForRole } from './types'
import { consumeVendorLine, createVendorAccumulator, type VendorConsumeHooks } from './vendorStream'

export interface VendorArgsInput {
  promptPath: string
  resultPath: string
  model?: string
  extraArgs?: string[]
  /** Phase 2：续接既有会话（`--resume <session_id>`） */
  resumeSessionId?: string | null
}

export interface VendorRunnerSpec {
  kind: AgentRunnerKind
  defaultBinary: string
  displayName: string
  /** probe 成功时的能力说明 */
  availableMessage: string
  /** 拼 CLI 参数（不含 binary / 命令名） */
  buildArgs: (args: VendorArgsInput) => string[]
  /** 该 CLI 是否支持 `--resume`（缺省 true；false = 永不续接，避免老版本直接报错） */
  supportsResume?: boolean
}

/** 容器内用的命令名（`binary` 可能是宿主绝对路径或包装命令） */
export function containerCommandName(binary: string | undefined, fallback: string): string {
  const first = splitBinaryArgs(binary, fallback)[0] ?? fallback
  const base = path.basename(first.replace(/\\/g, '/'))
  return base || fallback
}

/** 网关精确计量优先于 CLI stdout 估算 */
function mergeUsage(cliUsage: LlmUsage, lease: RunnerGatewayLease | null): {
  usage: LlmUsage
  source: 'gateway' | 'cli'
  cached: number
} {
  const gatewayUsage = lease?.usage()
  if (gatewayUsage && gatewayUsage.requests_count > 0) {
    return {
      usage: {
        input_tokens: gatewayUsage.input_tokens,
        output_tokens: gatewayUsage.output_tokens,
        cached_input_tokens: gatewayUsage.cached_input_tokens,
      },
      source: 'gateway',
      cached: gatewayUsage.cached_input_tokens,
    }
  }
  return { usage: cliUsage, source: 'cli', cached: cliUsage.cached_input_tokens ?? 0 }
}

export function createVendorRunner(spec: VendorRunnerSpec): AgentRunner {
  const supportsResume = spec.supportsResume !== false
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
      const ucip = new UcipChannel(input.onUcipEvent)
      const wantedResume = supportsResume ? requestedCliSessionId(input, spec.kind) : null
      ucip.turnStarted({
        turn: 1,
        runnerKind: spec.kind,
        model: input.cfg.model,
        cliSessionId: wantedResume,
      })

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
          // Phase 4：MCP 可用时 Prompt 首选 `pf_submit_result`（写 result.json 仍作兜底）
          mcpEnabled: isMcpAvailable(),
        },
      })
      try {
        fs.rmSync(paths.resultPath, { force: true })
      } catch {
        /* ignore */
      }

      const notes: string[] = [
        `target=${ctx.target}`,
        readOnly ? 'permission=read-only' : 'permission=workspace-write',
      ]
      const sessionHome = ctx.sessionHome(spec.kind)
      if (sessionHome) notes.push('cli_home=persistent')
      const lease = leaseRunnerGateway({
        cfg: input.cfg,
        inContainer: ctx.inContainer,
        sessionId: input.sessionId,
        runId: input.run.run_id,
        stepId: stepKey,
        maxTokensBudget: input.goal?.token_budget
          ? Math.max(0, input.goal.token_budget - (input.goal.tokens_used ?? 0))
          : null,
        // Phase 4：MCP 身份上下文（`pf_submit_result` 的落盘位置 / schema / 只读标记）
        roleId: input.role.role_id,
        roleDisplayName: input.role.display_name ?? null,
        stage: input.run.stage ?? null,
        workspacePath: ctx.workspaceRoot,
        resultPath: readOnly ? null : ctx.paths.resultPath,
        outputSchema: input.role.output_schema ?? null,
        readOnly,
      })
      if (lease) notes.push(`gateway=${lease.base_url}`)

      const localEnv = await createRunnerLocalModelEnv({
        kind: spec.kind,
        cfg: input.cfg,
        baseUrlOverride: lease?.base_url ?? ctx.effectiveBaseUrl,
        ...(lease ? { apiKeyOverride: lease.api_key } : {}),
        ...(sessionHome ? { cliHomeForCli: sessionHome.cliDir } : {}),
      })
      // Phase 4：MCP —— dsh 走 `PF_MCP_URL` / `PF_MCP_TOKEN` 环境变量（+ 兼容 mcp-config.json），
      // 其它厂商引擎只给通用环境变量
      const mcp = registerMcpForRunner({
        kind: spec.kind,
        cliHomeHostDir: sessionHome?.hostDir ?? null,
        cliHomeCliPath: sessionHome?.cliDir ?? null,
        gatewayBaseUrl: lease?.base_url ?? null,
        token: lease?.api_key ?? null,
      })
      notes.push(describeMcpRegistration(mcp))
      const hooks: VendorConsumeHooks = {
        ...(input.onEvent ? { onEvent: input.onEvent } : {}),
        ...(input.onToken ? { onToken: input.onToken } : {}),
        ...(ucip.enabled ? { ucip } : {}),
      }

      try {
        const runOnce = async (resumeSessionId: string | null) => {
          const acc = createVendorAccumulator()
          const args = spec.buildArgs({
            promptPath: ctx.viewPaths.promptPath,
            resultPath: ctx.viewPaths.resultPath,
            ...(input.cfg.model ? { model: input.cfg.model } : {}),
            ...(runnerConfig.extra_args ? { extraArgs: runnerConfig.extra_args } : {}),
            ...(resumeSessionId ? { resumeSessionId } : {}),
          })
          const hostArgv = [...splitBinaryArgs(runnerConfig.binary, spec.defaultBinary), ...args]
          const containerArgv = [containerCommandName(runnerConfig.binary, spec.defaultBinary), ...args]
          const child = await ctx.run({
            hostArgv,
            containerArgv,
            injectedEnv: { ...localEnv.env, ...mcp.env, ...(runnerConfig.env_overrides ?? {}) },
            stdin: prompt,
            onStdoutLine: (line) => consumeVendorLine(line, acc, hooks),
            onStderrLine: (line) => {
              const clean = scrubSecrets(line, [input.cfg.api_key])
              input.onToken?.(`[${spec.kind}:stderr] ${clean}\n`)
              ucip.execOutput({ callId: 'cli:stderr', stream: 'stderr', chunk: clean + '\n' })
            },
          })
          return { acc, child }
        }

        let attempt = await runOnce(wantedResume)
        let resumedWith = wantedResume
        if (wantedResume && !attempt.child.ok) {
          const evidence = `${attempt.child.stderr}\n${attempt.child.stdout}\n${attempt.acc.finalText}`
          if (looksLikeResumeFailure(evidence)) {
            input.onToken?.(`[${spec.kind}] resume ${wantedResume} 失败，已降级为新会话\n`)
            notes.push('resume=failed(reset)')
            attempt = await runOnce(null)
            resumedWith = null
          }
        } else if (wantedResume) {
          notes.push(`resume=${wantedResume}`)
        }
        const { acc, child } = attempt
        const cliSessionId = acc.cliSessionId ?? resumedWith
        const extraction = extractAndValidateCliResult({
          resultFilePath: paths.resultPath,
          rawFinalText: acc.finalText || child.stdout,
          role: input.role,
        })
        const merged = mergeUsage(acc.usage, lease)
        ucip.usage({
          inputTokens: merged.usage.input_tokens,
          outputTokens: merged.usage.output_tokens,
          cachedInputTokens: merged.cached,
          source: merged.source,
        })
        if (acc.finalText) ucip.assistantCompleted(acc.finalText)
        ucip.completed({
          ok: child.ok && !child.interrupted,
          cliSessionId,
          durationMs: child.duration_ms,
          ...(child.interrupted ? { error: 'interrupted' } : child.error ? { error: child.error } : {}),
        })
        const finalized = await finalizeCliStep({
          input,
          child,
          extraction,
          finalText: acc.finalText || child.stdout,
          resultFilePath: paths.resultPath,
          readOnly,
          // Phase 5：MCP `pf_submit_result` 的内存提交优先（只读角色唯一交付通道）
          mcpSubmittedPayload: lease?.submittedResult() ?? null,
          violations: ctx.readOnlyViolations,
          notes: [...notes, ...(readOnly ? ['delivery=stdout-json(只读角色不写文件)'] : [])],
          usage: merged.usage,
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
          cliSessionId,
          cliRunnerKind: spec.kind,
        })
      } finally {
        lease?.revoke()
        await localEnv.cleanup()
        ctx.cleanup()
      }
    },
  }
}
