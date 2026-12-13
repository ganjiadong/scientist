/**
 * 外部 CLI 结构化结果的**单次自动纠错**（opt-in，默认 1 次；`PAPER_FACTORY_CLI_REPAIR_RETRIES=0` 关闭）。
 *
 * 为什么需要：外部 CLI（codex / claude_code / deepseek / antigravity / 自研脚本）经常把 JSON 写坏
 * （漏引号、尾逗号）或漏一个必填字段。这类失败**不需要重跑任何 shell 命令**——让模型把
 * 「schema + 校验报错 + 原始文本」折成一个合法 JSON，成本是秒级的一次小请求。
 *
 * 硬约束（绝不伪造数据）：
 * - 只在子进程**正常退出**（未超时、未中止、无 error）且提取失败时触发；
 * - 纠错结果必须再次通过 `validateRolePayload` 严格校验，否则按 `invalid_payload` 失败；
 * - 只写回 `result.json`（非只读角色），不改动任何源码文件。
 */
import fs from 'node:fs'
import path from 'node:path'

import { callLlm } from '../../llm'
import type { ChatMessageInput, LlmUsage } from '../../llm/types'
import { validateRolePayload } from '../tools/submitResult'
import type { AgentStepInput } from '../types'
import type { ChildRunResult } from './childProcess'
import { extractLastJsonObject, type CliResultExtraction } from './promptContract'

export const CLI_REPAIR_ENV = 'PAPER_FACTORY_CLI_REPAIR_RETRIES'
const DEFAULT_RETRIES = 1
const MAX_RETRIES = 3
const MAX_ORIGINAL_CHARS = 8000

function zeroUsage(): LlmUsage {
  return { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0 }
}

/** 读取纠错次数配置（`0` = 关闭；非法值按默认 1） */
export function cliRepairRetries(env: Record<string, string | undefined> = process.env): number {
  const raw = String(env[CLI_REPAIR_ENV] ?? '').trim()
  if (!raw) return DEFAULT_RETRIES
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) return DEFAULT_RETRIES
  return Math.min(MAX_RETRIES, Math.floor(num))
}

function clip(text: string, limit = MAX_ORIGINAL_CHARS): string {
  const value = String(text ?? '')
  return value.length > limit ? `${value.slice(0, limit)}\n…(truncated)` : value
}

function readResultFile(filePath: string | null | undefined): string | null {
  if (!filePath) return null
  try {
    if (!fs.existsSync(filePath)) return null
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

function buildRepairMessages(args: {
  input: AgentStepInput
  extraction: CliResultExtraction
  rawOutput: string
}): ChatMessageInput[] {
  const schemaText = JSON.stringify(args.input.role.output_schema ?? {}, null, 2)
  const issues =
    args.extraction.issues?.trim() ||
    args.extraction.error?.trim() ||
    '结构化结果缺失或不是合法 JSON 对象'
  return [
    {
      role: 'system',
      content:
        '你是 JSON 结构化修复器。只输出一个满足给定 JSON Schema 的 JSON 对象，' +
        '不要输出解释、不要输出 Markdown 代码块、不要编造原始材料里没有的事实。' +
        '缺失但 Schema 允许省略的字段请省略；必填字段缺失时用原始材料里的信息补齐。',
    },
    {
      role: 'user',
      content: [
        `## 目标 JSON Schema（role=${args.input.role.role_id}）`,
        '```json',
        schemaText,
        '```',
        '',
        '## 上一次校验失败的原因',
        issues,
        '',
        '## 原始交付内容（可能不是合法 JSON，已截断）',
        '```text',
        clip(args.rawOutput),
        '```',
        '',
        '请输出修复后的 JSON 对象。',
      ].join('\n'),
    },
  ]
}

export interface CliRepairArgs {
  input: AgentStepInput
  /** 子进程结果（用于判断「是否值得纠错」） */
  child: ChildRunResult
  /** 原始提取结果（`ok=false` 才纠错） */
  extraction: CliResultExtraction
  /** CLI 最终文本（没有 result.json 时的原始材料） */
  finalText: string
  /** 写回路径（`.pf/runs/.../result.json`；只读角色传 null） */
  resultFilePath?: string | null
  /** 只读角色：不写文件，结果只进 payload */
  writeBack: boolean
  onToken?: (chunk: string) => void
  env?: Record<string, string | undefined>
}

export interface CliRepairResult {
  /** 是否真的发起了修复请求并成功（成功 = `extraction.ok === true`） */
  repaired: boolean
  /** 修复成功后的提取结果；未尝试 / 失败时 = 原始结果（失败原因已并入 error） */
  extraction: CliResultExtraction
  /** 本次修复消耗的 usage（未尝试 = 全 0） */
  usage: LlmUsage
  /** 进 `AgentStepResult.error.message` 的诊断（`repaired=1` / `repair_failed=...`） */
  notes: string[]
}

/**
 * 尝试一次结构化修复。**永不抛错**：任何失败都折成 `notes` + 原始提取结果。
 */
export async function repairCliPayload(args: CliRepairArgs): Promise<CliRepairResult> {
  const retries = cliRepairRetries(args.env)
  const unchanged: CliRepairResult = {
    repaired: false,
    extraction: args.extraction,
    usage: zeroUsage(),
    notes: [],
  }
  if (retries <= 0) return unchanged
  if (args.extraction.ok) return unchanged
  const child = args.child
  // 只在「子进程正常退出」时纠错：超时 / 中止 / spawn 失败都不属于 JSON 问题
  if (child.timed_out || child.aborted || child.error || !child.ok) return unchanged

  const rawOutput = readResultFile(args.resultFilePath) ?? args.finalText ?? ''
  const messages = buildRepairMessages({
    input: args.input,
    extraction: args.extraction,
    rawOutput,
  })

  let usage = zeroUsage()
  let lastIssues = ''
  const llm = args.input.llmCall ?? callLlm
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    let text = ''
    try {
      const result = await llm(args.input.cfg, messages, {
        ...(args.input.signal ? { signal: args.input.signal } : {}),
      })
      text = String(result?.text ?? '')
      const delta = result?.usage
      if (delta) {
        usage = {
          input_tokens: usage.input_tokens + (delta.input_tokens ?? 0),
          output_tokens: usage.output_tokens + (delta.output_tokens ?? 0),
          cached_input_tokens: usage.cached_input_tokens + (delta.cached_input_tokens ?? 0),
        }
      }
      args.onToken?.(`[repair] 第 ${attempt} 次结构化修复：模型返回 ${text.length} 字符\n`)
    } catch (err) {
      lastIssues = `修复请求失败：${(err as Error)?.message ?? String(err)}`
      continue
    }

    const payload = extractLastJsonObject(text)
    if (!payload) {
      lastIssues = '修复输出里没有可解析的 JSON 对象'
      continue
    }
    const validation = validateRolePayload(payload, args.input.role.output_schema ?? {})
    if (!validation.ok) {
      lastIssues = validation.issues ?? '修复结果仍未通过 schema 校验'
      continue
    }
    const validated = validation.payload ?? payload
    if (args.writeBack && args.resultFilePath) {
      try {
        fs.mkdirSync(path.dirname(args.resultFilePath), { recursive: true })
        fs.writeFileSync(args.resultFilePath, JSON.stringify(validated, null, 2), 'utf8')
      } catch (err) {
        // 写回失败不影响「已拿到合法 payload」这个事实（宿主仍然收下结果）
        lastIssues = `写回 result.json 失败：${(err as Error)?.message ?? String(err)}`
      }
    }
    return {
      repaired: true,
      extraction: {
        ok: true,
        payload: validated,
        source: args.extraction.source === 'none' ? 'stdout_json' : args.extraction.source,
        file_present: args.extraction.file_present || args.writeBack,
      },
      usage,
      notes: [
        `repaired=${attempt}`,
        ...(lastIssues ? [`repair_write_warning=${lastIssues}`] : []),
      ],
    }
  }

  return {
    repaired: false,
    extraction: {
      ...args.extraction,
      error: [args.extraction.error, `自动纠错失败（${retries} 次）：${lastIssues}`]
        .filter(Boolean)
        .join(' · '),
    },
    usage,
    notes: [`repair_failed=${clip(lastIssues, 400) || 'unknown'}`],
  }
}
