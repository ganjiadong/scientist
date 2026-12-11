/**
 * R2 · 工具输出截断（§3.5，对应 Codex `exec.rs:85 EXEC_OUTPUT_MAX_BYTES` + `append_capped`）
 *
 * 策略：
 * - 一律按**字节**截断（行长度不可控）。
 * - stdout / stderr 分开计额度：各 12KB，各取「头 6KB + 尾 6KB」。
 * - 中间用 `... [省略 N 字节 / M 行] ...` 标记。
 * - 全量输出可 spill 到工作区 `.pf/artifacts/tool_<call_id>.log`（A 波可选，B 波默认开启）。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { TruncationMeta } from './types'

/** 单流上限 12KB（头 6KB + 尾 6KB） */
export const DEFAULT_STREAM_BUDGET_BYTES = 12 * 1024
/** spill 目录（工作区相对） */
export const SPILL_DIR = '.pf/artifacts'

export interface TruncateOptions {
  /** 单流字节上限，默认 12KB */
  maxBytes?: number
  /** 头部保留字节，默认 maxBytes/2 */
  headBytes?: number
  /** 尾部保留字节，默认 maxBytes/2 */
  tailBytes?: number
  /** 已知的 spill 路径（写入 meta.spill_path 并生成提示语） */
  spillPath?: string | null
  /** spill 文件的总行数（用于提示语「共 N 行」） */
  spillLines?: number | null
}

export interface TruncateResult {
  /** 可直接回灌给模型的文本 */
  content: string
  meta: TruncationMeta
}

function alignHeadEnd(buf: Buffer, end: number): number {
  let i = Math.min(end, buf.length)
  if (i <= 0) return 0
  // 只有落在"多字节字符中间"时才回退：buf[i] 是续字节 → 退回该字符起始字节并整字丢弃
  if ((buf[i] & 0xc0) === 0x80) {
    while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1
    if (i > 0 && buf[i] >= 0xc0) i -= 1
  }
  return i
}

function alignTailStart(buf: Buffer, start: number): number {
  let i = Math.max(0, start)
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i += 1
  return i
}

function countLines(text: string): number {
  if (text === '') return 0
  let lines = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') lines += 1
  }
  return text.endsWith('\n') ? lines : lines + 1
}

/**
 * 头尾截断一个字符串（按字节）。
 * 不截断时 meta.truncated=false 且 content 原样返回。
 */
export function truncateText(text: string, options: TruncateOptions = {}): TruncateResult {
  const maxBytes = Math.max(2, options.maxBytes ?? DEFAULT_STREAM_BUDGET_BYTES)
  const headBytes = Math.max(0, options.headBytes ?? Math.floor(maxBytes / 2))
  const tailBytes = Math.max(0, options.tailBytes ?? maxBytes - headBytes)
  const buf = Buffer.from(text ?? '', 'utf8')
  const totalBytes = buf.length

  if (totalBytes <= maxBytes) {
    return {
      content: text ?? '',
      meta: {
        truncated: false,
        total_bytes: totalBytes,
        returned_bytes: totalBytes,
        head_bytes: totalBytes,
        tail_bytes: 0,
        ...(options.spillPath ? { spill_path: options.spillPath } : {}),
        note: options.spillPath
          ? `输出未超限（${totalBytes} 字节，共 ${countLines(text ?? '')} 行）`
          : '',
      },
    }
  }

  const headEnd = alignHeadEnd(buf, headBytes)
  const tailStart = Math.max(headEnd, alignTailStart(buf, totalBytes - tailBytes))
  const head = buf.subarray(0, headEnd).toString('utf8')
  const tail = buf.subarray(tailStart).toString('utf8')
  const omittedBytes = tailStart - headEnd
  const omittedText = buf.subarray(headEnd, tailStart).toString('utf8')
  const omittedLines = countLines(omittedText)

  const marker = `\n... [省略 ${omittedBytes} 字节 / ${omittedLines} 行] ...\n`
  const content = `${head}${marker}${tail}`
  const spillNote = options.spillPath
    ? `完整输出已写入 ${options.spillPath}（共 ${options.spillLines ?? countLines(text)} 行、${totalBytes} 字节），可用 read_file 或 grep 查看。`
    : `原始输出共 ${totalBytes} 字节 / ${countLines(text)} 行，中间 ${omittedBytes} 字节未回灌。`

  return {
    content,
    meta: {
      truncated: true,
      total_bytes: totalBytes,
      returned_bytes: headEnd + (totalBytes - tailStart),
      head_bytes: headEnd,
      tail_bytes: totalBytes - tailStart,
      ...(options.spillPath ? { spill_path: options.spillPath } : {}),
      note: spillNote,
      omitted_bytes: omittedBytes,
      omitted_lines: omittedLines,
    },
  }
}

/** stdout / stderr 分开截断的同义包装（B 波 exec_command 用） */
export function truncateStream(
  text: string,
  options: TruncateOptions = {},
): TruncateResult {
  return truncateText(text, options)
}

export interface SpillRequest {
  /** 工作区根目录（绝对路径） */
  rootDir: string
  /** 工具调用 id */
  callId: string
  text: string
  /** 多流时加后缀，例如 stdout / stderr */
  stream?: 'stdout' | 'stderr' | 'combined'
  /** 目录（工作区相对），默认 `.pf/artifacts` */
  dir?: string
}

export interface SpillResult {
  /** 工作区相对路径（模型可直接 read_file） */
  spill_path: string
  /** 绝对路径 */
  absolute_path: string
  bytes: number
  lines: number
}

function safeSegment(raw: string): string {
  const cleaned = (raw ?? '').replace(/[^a-zA-Z0-9_.-]/g, '_')
  return cleaned || 'call'
}

/**
 * 把全量工具输出落盘到 `<root>/.pf/artifacts/tool_<call_id>.log`。
 * 返回工作区相对路径，模型可自行 read_file / grep。
 */
export function spillToolOutput(request: SpillRequest): SpillResult {
  const text = request.text ?? ''
  const dirRel = (request.dir ?? SPILL_DIR).replace(/\\/g, '/').replace(/^\.?\//, '')
  const dirAbs = path.join(request.rootDir, dirRel)
  fs.mkdirSync(dirAbs, { recursive: true })
  const streamSuffix =
    request.stream && request.stream !== 'combined' ? `.${request.stream}` : ''
  const filename = `tool_${safeSegment(request.callId)}${streamSuffix}.log`
  const abs = path.join(dirAbs, filename)
  const buf = Buffer.from(text, 'utf8')
  fs.writeFileSync(abs, buf)
  return {
    spill_path: `${dirRel}/${filename}`,
    absolute_path: abs,
    bytes: buf.length,
    lines: countLines(text),
  }
}

/** 截断 + 可选 spill 的一站式入口（B 波 exec_command 直接调这个） */
export function truncateToolOutput(
  text: string,
  options: TruncateOptions & { spill?: SpillRequest | null } = {},
): TruncateResult & { spill?: SpillResult | null } {
  const { spill, ...rest } = options
  if (!spill) return truncateText(text, rest)
  const written = spillToolOutput(spill)
  return {
    ...truncateText(text, {
      ...rest,
      spillPath: written.spill_path,
      spillLines: written.lines,
    }),
    spill: written,
  }
}
