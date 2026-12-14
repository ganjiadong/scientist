/**
 * 外部 CLI Runner 的**执行上下文**（host_workspace / in_container 共用）。
 *
 * 每个 Runner 只需要拼「宿主 argv / 容器内 argv」或 shell 命令，路径视角、环境注入、
 * 临时目录、容器引用与清理都在这里统一处理，避免 5 个 Runner 各写一份容器分支。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { AgentStepInput } from '../types'
import type { ChildRunResult } from './childProcess'
import {
  CONTAINER_WORKSPACE,
  resolveExecTarget,
  rewriteBaseUrlForContainer,
  toContainerWorkspacePath,
  runCliProcess,
  stepTempDir,
} from './containerExec'
import { containerViewOf, stepArtifactPaths, type StepArtifactPaths } from './promptContract'
import {
  resolveSandboxModeForRole,
  type AgentRunnerConfig,
  type AgentRunnerExecutionTarget,
  type RunnerContainerRef,
} from './types'
import { newAuditViolations, snapshotGitStatus } from './workspaceAudit'

export interface CliRunOptions {
  /** 宿主机 argv（含 binary 前缀） */
  hostArgv?: string[]
  /** 容器内 argv（缺省 = hostArgv，用于同名命令） */
  containerArgv?: string[]
  /** 宿主机 shell 命令（`custom_cli`；给了它就不用 hostArgv） */
  hostCommand?: string
  /** 容器内 shell 命令（`custom_cli`；会用 `sh -lc` 包一层） */
  containerCommand?: string
  /** 注入的本地模型环境变量（host 与 process.env 合并；container 只作为 `-e`） */
  injectedEnv?: Record<string, string>
  stdin?: string
  signal?: AbortSignal
  timeoutMs?: number
  onStdoutLine?: (line: string) => void
  onStderrLine?: (line: string) => void
  onStdoutChunk?: (chunk: string) => void
  onStderrChunk?: (chunk: string) => void
  /** 会话级中断登记键（默认取 `input.sessionId`） */
  interruptKey?: string
  /** 关掉容器探活（离线测试用） */
  verifyContainer?: boolean
}

export interface CliRunContext {
  target: AgentRunnerExecutionTarget
  workspaceRoot: string
  stepKey: string
  /** 宿主侧路径（读结果 / 清理） */
  paths: StepArtifactPaths
  /** CLI 视角路径（写进 Prompt；容器内是 `/workspace/...`） */
  viewPaths: StepArtifactPaths
  /** CLI 的工作目录：宿主绝对路径 或 `/workspace` */
  cliCwd: string
  /** `in_container` 时已把 localhost 改写成 host.docker.internal */
  effectiveBaseUrl: string
  container: RunnerContainerRef | null
  inContainer: boolean
  /** 只读角色：`run()` 前后做工作区审计（`git status` 差分） */
  readOnly: boolean
  /** 只读角色违反约定新写入的工作区文件（已排除 `.pf/`；可读可写，`run()` 内累积） */
  readOnlyViolations: string[]
  /** 在工作区内开一个 CLI 可见的临时目录（`in_container` 时返回容器路径） */
  /** 会话级持久化 CLI Home（Phase 2：跨 turn 保留 CLI 原生会话文件；无 session_id 时返回 null） */
  tempDir: (name: string) => { hostDir: string; cliDir: string }
  sessionHome: (kind: string) => { hostDir: string; cliDir: string } | null
  run: (options: CliRunOptions) => Promise<ChildRunResult>
  /** 清理本步骤在工作区内的临时目录（`finally` 调用） */
  cleanup: () => void
}

/** 从 `input.run` 取容器引用（`pipelineEngine` 从 `linked_session` 透传） */
export function containerRefOf(input: AgentStepInput): RunnerContainerRef | null {
  const run = input.run ?? ({ run_id: '' } as AgentStepInput['run'])
  const ref = String(run.container_ref ?? '').trim() || String(run.container_name ?? '').trim()
  if (!ref) return null
  return {
    ref,
    container_name: run.container_name ?? null,
    container_id: run.container_id ?? null,
  }
}

export function prepareCliRun(
  input: AgentStepInput,
  config: AgentRunnerConfig,
  stepKey: string,
): CliRunContext {
  const target = resolveExecTarget(config)
  const inContainer = target === 'in_container'
  const workspaceRoot = input.workspace.rootDir
  const paths = stepArtifactPaths(workspaceRoot, input.run.run_id, stepKey)
  const viewPaths = inContainer ? containerViewOf(paths, workspaceRoot) : paths
  const container = containerRefOf(input)
  const effectiveBaseUrl = inContainer
    ? rewriteBaseUrlForContainer(input.cfg.base_url)
    : input.cfg.base_url
  const safeStep = String(stepKey ?? '').replace(/[^\w.-]+/g, '_') || 'step'
  const hostTempRoot = path.join(workspaceRoot, '.pf', 'tmp', safeStep)
  const created: string[] = []
  // 只读角色：CLI 在机制上挡不住写文件（custom_cli / vendor CLI），只能用 git 差分审计
  const auditReadOnly = resolveSandboxModeForRole(input.role.role_id, config) === 'read_only'
  const violations: string[] = []

  return {
    target,
    workspaceRoot,
    stepKey,
    paths,
    viewPaths,
    cliCwd: inContainer ? CONTAINER_WORKSPACE : workspaceRoot,
    effectiveBaseUrl,
    container,
    inContainer,
    readOnly: auditReadOnly,
    readOnlyViolations: violations,
    tempDir(name: string) {
      const dir = stepTempDir(workspaceRoot, stepKey, name)
      created.push(dir.hostDir)
      return { hostDir: dir.hostDir, cliDir: inContainer ? dir.containerDir : dir.hostDir }
    },
    sessionHome(kind: string) {
      const raw = String(input.sessionId ?? '').trim()
      if (!raw) return null
      const safeSession = raw.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'session'
      const safeKind = String(kind ?? '').replace(/[^\w.-]+/g, '_') || 'cli'
      const hostDir = path.join(workspaceRoot, '.pf', 'sessions', safeSession, 'cli_home', safeKind)
      try {
        fs.mkdirSync(hostDir, { recursive: true })
      } catch {
        return null
      }
      return { hostDir, cliDir: inContainer ? toContainerWorkspacePath(workspaceRoot, hostDir) : hostDir }
    },
    async run(options: CliRunOptions) {
      // 只读角色：先取基线，跑完比对——只报「本次新引入」的改动（排除 .pf/）
      const auditBefore = auditReadOnly ? snapshotGitStatus(workspaceRoot) : null
      // 会话级中断：默认用会话 id 作为登记键（`POST /interrupt` 据此找到子进程）
      const interruptKey = options.interruptKey ?? String(input.sessionId ?? '').trim()
      const result = await runCliProcess({
        target,
        container,
        hostArgv: options.hostArgv ?? [],
        containerArgv: options.containerArgv ?? options.hostArgv ?? [],
        hostCwd: workspaceRoot,
        containerCwd: CONTAINER_WORKSPACE,
        ...(options.hostCommand ? { hostCommand: options.hostCommand } : {}),
        ...(options.containerCommand ? { containerCommand: options.containerCommand } : {}),
        ...(options.injectedEnv ? { injectedEnv: options.injectedEnv } : {}),
        ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
        signal: options.signal ?? input.signal,
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : input.budget?.maxWallClockMs
            ? { timeoutMs: input.budget.maxWallClockMs }
            : {}),
        ...(options.onStdoutLine ? { onStdoutLine: options.onStdoutLine } : {}),
        ...(options.onStderrLine ? { onStderrLine: options.onStderrLine } : {}),
        ...(options.onStdoutChunk ? { onStdoutChunk: options.onStdoutChunk } : {}),
        ...(options.onStderrChunk ? { onStderrChunk: options.onStderrChunk } : {}),
        ...(options.verifyContainer !== undefined ? { verifyContainer: options.verifyContainer } : {}),
        ...(interruptKey ? { interruptKey } : {}),
      })
      if (auditReadOnly) {
        const fresh = newAuditViolations(auditBefore, snapshotGitStatus(workspaceRoot))
        for (const file of fresh) {
          if (violations.includes(file)) continue
          violations.push(file)
          input.onToken?.(`[audit] 只读角色改动了工作区文件：${file}\n`)
        }
      }
      return result
    },
    cleanup() {
      for (const dir of created) {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
        } catch {
          /* 清理失败不影响主流程 */
        }
      }
      try {
        fs.rmSync(hostTempRoot, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    },
  }
}
