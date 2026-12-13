/**
 * `antigravity` Runner：非交互调用 Antigravity CLI。
 *
 * - 默认二进制 `antigravity`（可被 `config.binary` 覆盖）；
 * - Prompt 同时通过 **stdin** 与 `--prompt-file <path>` 提供，结构化结果写 `--output-file <path>`；
 *   需要别的参数用 `extra_args` 追加；
 * - 本地模型：注入 `ANTIGRAVITY_API_KEY` / `ANTIGRAVITY_BASE_URL` / `ANTIGRAVITY_MODEL`
 *   + `OPENAI_BASE_URL` / `OPENAI_API_KEY` + `PF_LLM_*`（只作用于当次子进程）；
 * - 输出：JSONL 事件或纯文本都能解析（`vendorStream.ts`），结束用 `extractAndValidateCliResult` 验收。
 */
import type { AgentRunner } from './types'
import { RUNNER_DISPLAY_NAMES } from './types'
import { createVendorRunner } from './vendorRunner'

export const DEFAULT_ANTIGRAVITY_BINARY = 'antigravity'

/** `antigravity` 的参数表（导出供测试断言） */
export function buildAntigravityArgs(args: {
  promptPath: string
  resultPath: string
  model?: string
  extraArgs?: string[]
}): string[] {
  const argv = ['run', '--prompt-file', args.promptPath, '--output-file', args.resultPath]
  if (args.model) argv.push('--model', args.model)
  argv.push(...(args.extraArgs ?? []))
  return argv
}

export const antigravityRunner: AgentRunner = createVendorRunner({
  kind: 'antigravity',
  defaultBinary: DEFAULT_ANTIGRAVITY_BINARY,
  displayName: RUNNER_DISPLAY_NAMES.antigravity,
  availableMessage:
    '已安装：非交互执行（stdin 或 --prompt-file），注入 ANTIGRAVITY_* / OPENAI_* / PF_LLM_* 环境变量',
  buildArgs: buildAntigravityArgs,
})

export default antigravityRunner
