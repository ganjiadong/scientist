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
import { validateRolePayload } from '../schemaValidate'

export interface FinalizeCliStepArgs {
  input: AgentStepInput
  child: ChildRunResult
  /** 首次提取/校验结果（`ok=false` 时才会尝试纠错） */
  extraction: CliResultExtraction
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
  /**
   * Phase 5：CLI 通过 MCP `pf_submit_result` 提交、且已在网关侧过 schema 校验的 payload。
   *
   * 优先级最高（比 `result.json` / stdout JSON 都可信）：它是模型主动调工具交上来的对象，
   * 已经在同一回合内被宿主校验过一遍。**只读角色**只能走这条路（不许写工作区），
   * 命中后不再触发 `payloadRepair` 的额外 LLM 调用，也绝不落盘。
   */
  mcpSubmittedPayload?: Record<string, unknown> | null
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

  // ---------------------------------------------------------------------------
  // Phase 5：MCP 内存提交优先（`pf_submit_result` 已在网关侧过 schema 校验）
  //
  // 只读角色不能写 `result.json`，所以这是它们唯一可信的交付通道；
  // 命中后**直接收口**：不再触发 `payloadRepair` 的额外 LLM 调用，也绝不落盘。
  // ---------------------------------------------------------------------------
  const submitted = args.mcpSubmittedPayload ?? null
  if (submitted) {
    const schema = (args.input.role?.output_schema ?? {}) as Record<string, unknown>
    const validation = validateRolePayload(submitted, schema)
    if (validation.ok) {
      return {
        extraction: {
          ok: true,
          payload: validation.payload ?? submitted,
          source: 'mcp_memory',
          file_present: args.extraction.file_present === true,
        },
        finalText: args.finalText,
        usage: args.usage,
        notes: [...notes, 'result_source=mcp_memory'],
      }
    }
    // 理论上不该发生（网关已校验过一遍）；记一行再走常规兜底，绝不静默丢弃
    notes.push(`result_source=mcp_memory(invalid: ${validation.issues ?? 'schema 不过'})`)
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
