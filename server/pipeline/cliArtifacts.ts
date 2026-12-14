/**
 * 步骤级 CLI 任务包的**安全读取**与**诊断元数据**装配。
 *
 * 为什么单独一个模块：
 * - 路径防护（穿越 / 绝对路径 / 符号链接逃逸）必须只有一份实现，且可离线单测；
 * - 「脱敏复现命令」由 `agent/runners/reproCommand` 生成，这里只负责把 Runner 配置、
 *   执行位置、容器引用与任务包路径拼成 `runner_meta`。
 */
import fs from 'node:fs'
import path from 'node:path'

import { resolveExecTarget } from '../agent/runners/containerExec'
import { buildCliReproCommand } from '../agent/runners/reproCommand'
import type { AgentRunnerConfig, RunnerSandboxMode } from '../agent/runners/types'
import type {
  PipelineRunnerMetaView,
  PipelineStepCliArtifactFileView,
} from '../../frontend/src/api/types'

/** 单文件返回上限（200KB）：再大就截断，前端提示「仅显示前 200KB」 */
export const CLI_ARTIFACT_MAX_BYTES = 200 * 1024

/**
 * 相对工作区的路径 → 绝对路径；**任何越界都返回 null**：
 * - 绝对路径（`/etc/passwd`、`C:\Windows\...`）直接拒绝；
 * - `..` 解析后不在 root 内 → 拒绝；
 * - 空串 / 含 NUL → 拒绝。
 */
export function resolveArtifactPath(root: string, relPath: string): string | null {
  const rootAbs = path.resolve(String(root ?? ''))
  const raw = String(relPath ?? '').trim()
  if (!rootAbs || !raw || raw.includes('\0')) return null
  if (path.isAbsolute(raw)) return null
  const target = path.resolve(rootAbs, raw)
  const rel = path.relative(rootAbs, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return target
}

/**
 * 读取一个任务包文件（`prompt.md` / `result.json`）。
 * 不存在 / 不是文件 / 越界 / 读失败 → `null`（**不抛**，路由据此返回 null 而不是 500）。
 */
export function readCliArtifactFile(
  root: string,
  relPath: string,
  maxBytes: number = CLI_ARTIFACT_MAX_BYTES,
): PipelineStepCliArtifactFileView | null {
  const abs = resolveArtifactPath(root, relPath)
  if (!abs) return null
  const rootAbs = path.resolve(String(root ?? ''))
  try {
    const stat = fs.statSync(abs)
    if (!stat.isFile()) return null
    // 符号链接逃逸防护：用**真实**根目录比较（工作区本身可能通过 symlink 访问，
    // 直接用词法 root 比较会把合法文件误判为越界）
    const realRoot = fs.realpathSync(rootAbs)
    const real = fs.realpathSync(abs)
    const relReal = path.relative(realRoot, real)
    if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) return null
    const size = stat.size
    const length = Math.min(size, Math.max(1, maxBytes))
    const buffer = Buffer.alloc(length)
    const fd = fs.openSync(real, 'r')
    try {
      fs.readSync(fd, buffer, 0, length, 0)
    } finally {
      fs.closeSync(fd)
    }
    return {
      path: String(relPath),
      content: buffer.toString('utf8'),
      size,
      truncated: size > length,
    }
  } catch {
    return null
  }
}

export interface BuildRunnerStepMetaArgs {
  config: AgentRunnerConfig
  /** 路由来源（`role` / `group` / `default` / `env` …） */
  source: string
  warning?: string | null
  model?: string | null
  /** `in_container` 的真实容器名/ID */
  containerRef?: string | null
  /** 本步任务包（相对工作区） */
  artifacts: { step_key: string; prompt_path: string; result_path: string }
  /** 端点 api_key：只用来「确保不出现」，绝不写进命令 */
  apiKey?: string | null
  roleId?: string | null
  runId?: string | null
  sandbox?: RunnerSandboxMode | null
}

/**
 * 装配 `runner_meta`：任务包路径 + 脱敏复现命令（**绝不含 api_key / 桥接 token**）。
 * 生成命令失败也不抛：`repro_command` 留空，其余字段照常记录。
 */
export function buildRunnerStepMeta(args: BuildRunnerStepMetaArgs): PipelineRunnerMetaView {
  const executionTarget = resolveExecTarget(args.config)
  let reproCommand: string | null = null
  try {
    reproCommand = buildCliReproCommand({
      kind: args.config.kind,
      executionTarget,
      containerRef: args.containerRef ?? null,
      promptPath: args.artifacts.prompt_path,
      resultPath: args.artifacts.result_path,
      model: args.model ?? null,
      binary: args.config.binary ?? null,
      extraArgs: args.config.extra_args ?? null,
      commandTemplate: args.config.command_template ?? null,
      sandbox: args.sandbox ?? args.config.sandbox ?? 'workspace_write',
      roleId: args.roleId ?? null,
      runId: args.runId ?? null,
      secrets: [args.apiKey ?? null],
    })
  } catch {
    reproCommand = null
  }
  return {
    kind: args.config.kind,
    source: args.source,
    execution_target: executionTarget,
    model: args.model ?? null,
    container_ref: args.containerRef ?? null,
    step_key: args.artifacts.step_key,
    prompt_path: args.artifacts.prompt_path,
    result_path: args.artifacts.result_path,
    repro_command: reproCommand,
    warning: args.warning ?? null,
    recorded_at: new Date().toISOString(),
  }
}
