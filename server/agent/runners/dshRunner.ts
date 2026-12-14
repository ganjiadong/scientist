/**
 * `dsh` Runner（DSH = DeepSeek Harness CLI）：非交互调用 DeepSeek Harness。
 *
 * - 默认二进制 `dsh`（可被 `config.binary` 覆盖，如 `deepseek` / `deepseek-cli` / 绝对路径）；
 * - Prompt 同时通过 **stdin** 与 `--prompt-file <path>` 提供（两种读法都能用），结构化结果写
 *   `--output-file <path>`；需要别的参数用 `extra_args` 追加；
 * - 本地模型：注入 `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` / `DEEPSEEK_MODEL`
 *   + `OPENAI_BASE_URL` / `OPENAI_API_KEY` + `PF_LLM_*`（只作用于当次子进程）；
 * - 输出：JSONL 事件或纯文本都能解析（`vendorStream.ts`），结束用 `extractAndValidateCliResult` 验收。
 *
 * 旧名 `deepseek_harness` 已在 `types.ts` 的 `LEGACY_RUNNER_KIND_ALIASES` 里自动迁移到 `dsh`。
 */
import type { AgentRunner } from './types'
import { RUNNER_DISPLAY_NAMES } from './types'
import { createVendorRunner } from './vendorRunner'

/** 默认二进制名（`dsh` 是 DSH CLI 的标准入口；`deepseek` 等旧名可用 `config.binary` 覆盖） */
export const DEFAULT_DSH_BINARY = 'dsh'

/** `dsh` 的参数表（导出供测试断言） */
export function buildDshArgs(args: {
  promptPath: string
  resultPath: string
  model?: string
  extraArgs?: string[]
}): string[] {
  const argv = ['--prompt-file', args.promptPath, '--output-file', args.resultPath]
  if (args.model) argv.push('--model', args.model)
  argv.push(...(args.extraArgs ?? []))
  return argv
}

export const dshRunner: AgentRunner = createVendorRunner({
  kind: 'dsh',
  defaultBinary: DEFAULT_DSH_BINARY,
  displayName: RUNNER_DISPLAY_NAMES.dsh,
  availableMessage:
    '已安装：非交互执行（stdin 或 --prompt-file），注入 DEEPSEEK_* / OPENAI_* / PF_LLM_* 环境变量',
  buildArgs: buildDshArgs,
})

export default dshRunner
