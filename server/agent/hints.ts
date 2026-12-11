/**
 * R2 · 确定性错误提示表（§3.4，D04）
 *
 * 规则：宿主只给**一句**定位提示，不给答案；绝不为此再调一次 LLM。
 * 匹配顺序 = 表顺序（先具体后泛化）。
 */
import type { ToolErrorKind } from './types'

export interface HintRule {
  id: string
  /** 关键字：在 stderr+stdout 上做小写子串匹配 */
  keywords?: string[]
  /** 正则（同样在小写文本上匹配） */
  regex?: RegExp
  hint: string
}

/** 退出码规则（§3.4：提示由退出码 + 关键字生成） */
export const EXIT_CODE_HINTS: Record<number, string> = {
  126: '命令不可执行：检查文件权限（chmod +x）或改用解释器显式调用（python xxx.py / bash xxx.sh）。',
  127: '命令不存在：当前 cwd 下没有该可执行文件。用 list_files 确认脚本位置，或用 python/模块方式调用。',
  130: '进程被 SIGINT（Ctrl-C）中断：确认是否有交互式输入被阻塞。',
  137: '进程被 SIGKILL（通常是 OOM killer 或超时强杀）：先看 dmesg/系统内存，减小 batch size、数据规模或加 swap 后重试。',
  139: '进程 SIGSEGV 崩溃：多为原生扩展 / CUDA 版本不匹配；先用最小复现脚本与 CPU 设备验证。',
  143: '进程被 SIGTERM 终止：可能是外部超时或资源回收，检查 timeout_ms 与并行任务数。',
}

export const HINT_RULES: HintRule[] = [
  {
    id: 'file_not_found',
    keywords: ['filenotfounderror', 'no such file or directory', 'enoent'],
    hint: '检查路径：当前 cwd 下可能存在同名文件但目录不同。用 list_files 列出实际位置，再用 read_file 确认内容后再改调用方路径。',
  },
  {
    id: 'module_not_found',
    keywords: ['modulenotfounderror', 'importerror', 'no module named'],
    hint: '依赖缺失或导入路径不对：确认 requirements/环境是否安装该包（pip install <pkg>），以及 PYTHONPATH 是否包含包所在目录。',
  },
  {
    id: 'cuda_oom',
    keywords: ['cuda out of memory', 'torch.outofmemoryerror', 'out of memory'],
    hint: '显存不足：减小 batch size / 序列长度，或设置 PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True；并确认没有残留的后台任务占用显存。',
  },
  {
    id: 'permission_denied',
    keywords: ['permissionerror', 'permission denied', 'eacces'],
    hint: '权限不足：写入目标可能在只读目录或属于其他用户。改用工作区内路径（/workspace 下），或 chmod 后再试。',
  },
  {
    id: 'syntax_error',
    regex: /syntaxerror|indentationerror/,
    hint: '语法错误：stderr 里的 File/line 已经给出位置，用 read_file offset=该行-10 limit=40 查看上下文，只改出错的那几行。',
  },
  {
    id: 'name_or_attribute_error',
    regex: /nameerror|attributeerror/,
    hint: '标识符不存在：确认该名字是否在当前作用域定义（拼写、导入、初始化顺序），用 grep 查定义位置。',
  },
  {
    id: 'yaml_or_config',
    regex: /yaml|config|keyerror/,
    hint: '配置读取失败：确认配置文件存在且键名与代码一致；用 read_file 打开配置文件核对层级。',
  },
  {
    id: 'assertion_failed',
    keywords: ['assertionerror', 'assert '],
    hint: '断言失败：先定位断言所在代码与输入数据形状，再决定是修数据还是修断言；不要直接删断言。',
  },
  {
    id: 'timeout',
    keywords: ['timeout', 'timed out', 'deadline exceeded'],
    hint: '超时：确认任务规模与 timeout 设置；长任务应改为后台任务后轮询，而不是一次性等待。',
  },
]

export interface HintInput {
  exit_code?: number | null
  stdout?: string
  stderr?: string
  /** 工具名，用于生成非 exec 类提示 */
  tool?: string
  error_kind?: ToolErrorKind
  /** 工具侧已经给出的定制提示（优先级最高） */
  explicit?: string
}

function haystack(input: HintInput): string {
  return `${input.stderr ?? ''}\n${input.stdout ?? ''}`.toLowerCase()
}

/**
 * 生成一句定位提示；无法判定时返回 null（不硬凑）。
 */
export function buildHint(input: HintInput): string | null {
  if (input.explicit && input.explicit.trim()) return input.explicit.trim()
  const text = haystack(input)

  for (const rule of HINT_RULES) {
    if (rule.keywords && rule.keywords.some((k) => text.includes(k))) return rule.hint
    if (rule.regex && rule.regex.test(text)) return rule.hint
  }

  if (typeof input.exit_code === 'number' && input.exit_code !== 0) {
    const byCode = EXIT_CODE_HINTS[input.exit_code]
    if (byCode) return byCode
  }

  return null
}

/** 仅供测试/审计：某条规则是否命中 */
export function matchHintRuleId(input: HintInput): string | null {
  const text = haystack(input)
  for (const rule of HINT_RULES) {
    if (rule.keywords && rule.keywords.some((k) => text.includes(k))) return rule.id
    if (rule.regex && rule.regex.test(text)) return rule.id
  }
  if (typeof input.exit_code === 'number' && EXIT_CODE_HINTS[input.exit_code]) {
    return `exit_${input.exit_code}`
  }
  return null
}

/** 错误语义 → 建议动作（工具层用，避免模型乱试） */
export const TOOL_ERROR_HINTS: Record<ToolErrorKind, string> = {
  invalid_arguments: '参数不符合工具 schema：按工具描述补齐必填字段后重试。',
  invalid_payload: '结构化结果未通过 schema 校验：按提示里的字段路径修正后重新提交。',
  not_found: '目标不存在：先用 list_files / grep 确认实际路径，再重试。',
  conflict: '目标已变化或不是唯一匹配：先用 read_file 重新读取当前内容，再基于新内容重新构造请求。',
  too_large: '单次写入过大：拆成多次较小的改动（优先 apply_patch）。',
  scope_denied: '该角色不允许写这个路径：只能修改被授权的目录。',
  policy_forbidden: '该操作被策略禁止：换用被允许的手段，或直接报告阻塞原因。',
  handler_error: '工具内部错误：换一种方式达成同一目标，或报告阻塞。',
}

export function hintForErrorKind(kind: ToolErrorKind | undefined): string | null {
  if (!kind) return null
  return TOOL_ERROR_HINTS[kind] ?? null
}
