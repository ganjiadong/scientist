/**
 * 剪贴板小工具：优先 Clipboard API，失败退回 `execCommand`（内网 http / 旧浏览器）。
 * 抽到 `lib/` 是因为「复现命令」「安装命令」等多处都要复制。
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  const value = String(text ?? '')
  if (!value) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    /* 继续走兜底 */
  }
  try {
    const area = document.createElement('textarea')
    area.value = value
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}
