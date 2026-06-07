/**
 * 日志解析器 — 从下载日志中提取微信公众号文章链接
 *
 * 规则：
 *   - 只提取 http://mp.weixin.qq.com/s?... 格式的链接
 *   - 包含「暂停下载」的行整行跳过
 *   - 同一链接只保留一次（去重）
 *   - 自动修正常见的 URL 编码问题
 */

export interface ParseResult {
  links: string[]
  stats: {
    totalLines: number
    skippedLines: number
    duplicateCount: number
  }
}

/**
 * 从日志文本中提取微信文章链接
 */
export function parseLogLinks(rawText: string): ParseResult {
  const lines = rawText.split(/\r?\n/)
  const seenUrls = new Set<string>()
  const links: string[] = []
  let skippedLines = 0

  // 微信文章链接的正则
  // 匹配 http://mp.weixin.qq.com/s?... 或 https://mp.weixin.qq.com/s?...
  const weixinLinkPattern = /https?:\/\/mp\.weixin\.qq\.com\/s\?[^\s一-鿿　-〿＀-￯"]*/

  for (const line of lines) {
    // 跳过空行
    if (!line.trim()) continue

    // 跳过包含「暂停下载」的行
    if (line.includes('暂停下载')) {
      skippedLines++
      continue
    }

    // 从行中查找微信链接
    const match = line.match(weixinLinkPattern)
    if (match) {
      const url = normalizeUrl(match[0])

      if (!seenUrls.has(url)) {
        seenUrls.add(url)
        links.push(url)
      }
    }
  }

  return {
    links,
    stats: {
      totalLines: lines.length,
      skippedLines,
      duplicateCount: 0, // 已在插入时去重，duplicateCount 保持字段兼容
    },
  }
}

/**
 * 修正常见的 URL 编码问题
 * - 去除链接末尾的标点符号
 * - 确保 URL 格式正确
 */
export function normalizeUrl(url: string): string {
  let cleaned = url.trim()

  // 去除链接末尾被误包含的标点符号
  // 常见情况：链接后面跟了中文标点或句号
  cleaned = cleaned.replace(/[，,。.；;！!】》\)\）\]」』]+$/, '')

  // 确保以 http:// 或 https:// 开头
  if (!cleaned.startsWith('http')) {
    cleaned = 'http://' + cleaned
  }

  // 统一使用 https
  cleaned = cleaned.replace(/^http:\/\//, 'https://')

  return cleaned
}

/**
 * 验证是否为有效的微信文章链接
 */
export function isValidWeixinLink(url: string): boolean {
  try {
    const parsed = new URL(url)
    return (
      parsed.hostname === 'mp.weixin.qq.com' &&
      parsed.pathname === '/s'
    )
  } catch {
    return false
  }
}
