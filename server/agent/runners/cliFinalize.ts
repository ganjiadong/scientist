/**
 * 外部 CLI Runner 的**统一收尾**：结构化结果自动纠错 + 只读变更审计并入 notes/usage。
 *
 * 4 个 Runner（codex / claude_code / vendor(deepseek|antigravity) / custom_cli）在拿到
 * `extractAndValidateCliResult` 的结果后都调这里，然后把手上的 `toolCalls / turns / secrets`
 * 交给 `buildCliStepResult`。这样纠错与审计只需要维护一份，不会漏到某个 Runner。
 */
import type { LlmUsage } from '../../llm/types'
import type { AgentStepInput } from '../types'
import type { ChildRunResult } from './childProcess'
import { addUsage } from './cliOutcome'
import type { CliResultExtraction } from './promptContract'
import { repairCliPayload } from './payloadRepair'
import { readOnlyViolationNote } from './workspaceAudit'
import { isStandaloneRun } from './promptContract'

export interface FinalizeCliStepArgs {
  input: AgentStepInput
  child: ChildRunResult
  /** 首次提取/校验结果（`ok=false` 时才会尝试纠错） */
  extraction: CliResultExtraction
  /** CLI 最终文本（纠错的原始材料） */
  finalText: string
  /** `result.json` 路径（纠错的原始材料 + 成功后的写回目标） */
  resultFilePath: string
  /** 只读角色：结果只进 payload，不写回文件 */
  readOnly: boolean
  /** `ctx.readOnlyViolations`（只读角色违反约定改动的工作区文件） */
  violations?: readonly string[]
  /** Runner 自己的诊断行（`target=...` / `sandbox=...`） */
  notes: string[]
  /** Runner 自己统计的 usage（纠错用量叠加在上面） */
  usage: LlmUsage
  /** 纠错进度（会加上 `[repair]` 前缀） */
  onToken?: (chunk: string) => void
  env?: Record<string, string | undefined>
}

/** 直接可摊进 `buildCliStepResult` 的 4 个字段 */
export interface FinalizedCliStep {
  extraction: CliResultExtraction
  finalText: string
  usage: LlmUsage
  notes: string[]
}

export async function finalizeCliStep(args: FinalizeCliStepArgs): Promise<FinalizedCliStep> {
  const notes = [...args.notes]
  const violationNote = readOnlyViolationNote(args.violations ?? [])
  if (violationNote) notes.push(violationNote)

  // 独立调试会话（Agent 控制台）：根本没有 JSON 交付契约，纠错请求纯属浪费一次模型调用
  if (isStandaloneRun(args.input)) {
    return {
      extraction: args.extraction,
      finalText: args.finalText,
      usage: args.usage,
      notes: [...notes, 'standalone=1(自由对话，跳过结构化纠错)'],
    }
  }

  const repair = await repairCliPayload({
    input: args.input,
    child: args.child,
    extraction: args.extraction,
    finalText: args.finalText,
    resultFilePath: args.resultFilePath,
    writeBack: !args.readOnly,
    ...(args.onToken ? { onToken: args.onToken } : {}),
    ...(args.env ? { env: args.env } : {}),
  })

  return {
    extraction: repair.extraction,
    finalText: args.finalText,
    usage: addUsage(args.usage, repair.usage),
    notes: [...notes, ...repair.notes],
  }
}
