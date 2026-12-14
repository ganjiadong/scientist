/**
 * 「等效复现命令」生成：把一次外部 CLI 执行还原成**可以直接粘贴重跑**的一行命令。
 *
 * 用途：真机上排查 Prompt / Schema / 沙箱问题时，用户能拿着这条命令在工作区里手动复跑，
 * 而不需要去读 Runner 源码。
 *
 * 三条硬约束：
 * 1. **绝不含密钥**：命令里不写 `api_key` / 桥接 token；末尾再统一过一次 `scrubSecrets`
 *    与「形似密钥」的正则（`sk-...` / `Bearer ...`），防止自定义模板把它拼进去；
 * 2. **形状与真实 argv 一致**：codex / claude / vendor 直接复用各 Runner 自己的 argv 构建器，
 *    避免「文档里写的命令」和「实际跑的命令」漂移；
 * 3. **两种执行位置都支持**：`host_workspace` 给宿主命令，`in_container` 包一层
 *    `docker exec -i -w /workspace <ref> ...`。
 */
import { buildAntigravityArgs, DEFAULT_ANTIGRAVITY_BINARY } from './antigravityRunner'
import { splitBinaryArgs } from './childProcess'
import { buildClaudeArgs, DEFAULT_CLAUDE_BINARY } from './claudeCodeRunner'
import { buildCodexExecArgs, DEFAULT_CODEX_BINARY } from './codexRunner'
import { renderCommandTemplate } from './customCliRunner'
import { buildDeepseekArgs, DEFAULT_DEEPSEEK_BINARY } from './deepseekHarnessRunner'
import { scrubSecrets } from './localModelEnv'
import type { AgentRunnerExecutionTarget, AgentRunnerKind, RunnerSandboxMode } from './types'

/** 容器内的工作区挂载点（与 `dockerRuntime` / `containerExec` 一致） */
export const REPRO_CONTAINER_WORKSPACE = '/workspace'

export interface CliReproCommandArgs {
  kind: AgentRunnerKind
  executionTarget: AgentRunnerExecutionTarget
  /** `in_container` 用的容器名/ID；缺失时仍给命令，但用 `<container>` 占位 */
  containerRef?: string | null
  /** Prompt **相对工作区** 的路径（`.pf/runs/.../prompt.md`） */
  promptPath: string
  /** `result.json` 相对工作区的路径（`custom_cli` / vendor 的 `--output-file`） */
  resultPath?: string | null
  model?: string | null
  binary?: string | null
  extraArgs?: readonly string[] | null
  commandTemplate?: string | null
  sandbox?: RunnerSandboxMode | null
  roleId?: string | null
  runId?: string | null
  /** 已知密钥（`api_key` / 桥接 token）：出现即抹掉 */
  secrets?: ReadonlyArray<string | null | undefined>
}

const DEFAULT_BINARIES: Partial<Record<AgentRunnerKind, string>> = {
  codex: DEFAULT_CODEX_BINARY,
  claude_code: DEFAULT_CLAUDE_BINARY,
  deepseek_harness: DEFAULT_DEEPSEEK_BINARY,
  antigravity: DEFAULT_ANTIGRAVITY_BINARY,
}

/** POSIX 单引号转义（只给「需要保护」的参数加引号，命令才好读） */
function shellQuote(value: string): string {
  const text = String(value ?? '')
  if (text.length === 0) return "''"
  if (!/[\s"'`$&|<>()*?!#;\\]/.test(text)) return text
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/** 抹掉「形似密钥」的片段（即使调用方漏传 secrets 也不会泄漏） */
export function redactSecretPatterns(text: string): string {
  return String(text ?? '')
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, 'Bearer [redacted]')
    .replace(
      /\b(api[_-]?key|token|secret)\s*[=:]\s*['"]?[A-Za-z0-9._~+/-]{8,}['"]?/gi,
      '$1=[redacted]',
    )
}

/** 相对工作区路径 → 容器内路径（`/workspace/...`） */
function toContainerViewPath(relativePath: string): string {
  return `${REPRO_CONTAINER_WORKSPACE}/${String(relativePath ?? '').replace(/^\.?\//, '')}`
}

function containerShellCommand(containerToken: string, command: string): string {
  return `docker exec -i -w ${REPRO_CONTAINER_WORKSPACE} ${containerToken} sh -lc ${shellQuote(command)}`
}

function needsStdinRedirect(kind: AgentRunnerKind): boolean {
  return kind === 'codex' || kind === 'claude_code'
}

interface ReproView {
  promptViewPath: string
  resultViewPath: string
  model: string
  extraArgs: string[]
  inContainer: boolean
}

function buildReproArgv(args: CliReproCommandArgs, view: ReproView): string[] {
  const sandbox: RunnerSandboxMode = args.sandbox ?? 'workspace_write'
  if (args.kind === 'codex') {
    return buildCodexExecArgs({
      cwd: view.inContainer ? REPRO_CONTAINER_WORKSPACE : '.',
      sandbox,
      ...(view.model ? { model: view.model } : {}),
      ...(view.extraArgs.length > 0 ? { extraArgs: view.extraArgs } : {}),
    })
  }
  if (args.kind === 'claude_code') {
    return buildClaudeArgs({
      readOnly: sandbox === 'read_only',
      ...(view.model ? { model: view.model } : {}),
      ...(view.extraArgs.length > 0 ? { extraArgs: view.extraArgs } : {}),
    })
  }
  if (args.kind === 'deepseek_harness') {
    return buildDeepseekArgs({
      promptPath: view.promptViewPath,
      resultPath: view.resultViewPath,
      ...(view.model ? { model: view.model } : {}),
      ...(view.extraArgs.length > 0 ? { extraArgs: view.extraArgs } : {}),
    })
  }
  if (args.kind === 'antigravity') {
    return buildAntigravityArgs({
      promptPath: view.promptViewPath,
      resultPath: view.resultViewPath,
      ...(view.model ? { model: view.model } : {}),
      ...(view.extraArgs.length > 0 ? { extraArgs: view.extraArgs } : {}),
    })
  }
  // builtin 没有等价 CLI 命令：返回空 argv（调用方不会给 builtin 生成复现命令）
  return []
}

/**
 * 生成脱敏后的等效复现命令（单行）。
 *
 * - 宿主：`codex exec --json --sandbox workspace-write --model <model> - < .pf/runs/.../prompt.md`
 * - 容器：`docker exec -i -w /workspace <ref> codex exec ... - < /workspace/.pf/.../prompt.md`
 * - `custom_cli`：把 `command_template` 的占位符按同一套路径视角渲染成 shell 命令
 */
export function buildCliReproCommand(args: CliReproCommandArgs): string {
  const inContainer = args.executionTarget === 'in_container'
  // 容器引用：没拿到就留 `<container>` 占位（不加引号，方便用户肉眼替换）
  const containerRefRaw = String(args.containerRef ?? '').trim()
  const containerToken = containerRefRaw ? shellQuote(containerRefRaw) : '<container>'
  const promptHostPath = String(args.promptPath ?? '').trim()
  const resultHostPath = String(args.resultPath ?? '').trim()
  const promptViewPath = inContainer ? toContainerViewPath(promptHostPath) : promptHostPath
  const resultViewPath = inContainer ? toContainerViewPath(resultHostPath) : resultHostPath
  const model = String(args.model ?? '').trim()
  const extraArgs = [...(args.extraArgs ?? [])]
  const fallbackBinary = DEFAULT_BINARIES[args.kind] ?? args.kind

  let rendered: string
  if (args.kind === 'custom_cli') {
    const template = String(args.commandTemplate ?? '').trim()
    if (template) {
      const command = renderCommandTemplate(template, {
        prompt_file: promptViewPath,
        output_file: resultViewPath,
        prompt_file_rel: promptHostPath,
        output_file_rel: resultHostPath,
        cwd: inContainer ? REPRO_CONTAINER_WORKSPACE : '.',
        model,
        base_url: '',
        provider: '',
        role_id: String(args.roleId ?? ''),
        run_id: String(args.runId ?? ''),
      })
      rendered = inContainer ? containerShellCommand(containerToken, command) : command
    } else {
      // 没配命令模板：给出可执行的骨架，明确告诉用户缺什么
      rendered = `# 未配置 command_template：请在配置中心 → CLI 运行时为 custom_cli 填写命令模板`
    }
  } else {
    const argv = buildReproArgv(args, { promptViewPath, resultViewPath, model, extraArgs, inContainer })
    const [base, ...rest] = splitBinaryArgs(args.binary ?? '', fallbackBinary)
    const tokens = [shellQuote(base), ...rest.map(shellQuote), ...argv.map(shellQuote)]
    // `< ...` 由**宿主机** shell 解析（docker exec 只是把宿主机 stdin 透传进容器），
    // 所以重定向必须用宿主工作区相对路径，而不是容器内的 `/workspace/...`。
    const stdinRedirect = needsStdinRedirect(args.kind) ? ` < ${shellQuote(promptHostPath)}` : ''
    rendered = inContainer
      ? `docker exec -i -w ${REPRO_CONTAINER_WORKSPACE} ${containerToken} ${tokens.join(' ')}${stdinRedirect}`
      : `${tokens.join(' ')}${stdinRedirect}`
  }

  return redactSecretPatterns(scrubSecrets(rendered, [...(args.secrets ?? [])])).trim()
}
