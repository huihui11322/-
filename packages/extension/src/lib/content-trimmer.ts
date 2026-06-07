/**
 * 正文裁剪工具 — 按段落数裁剪 HTML 头尾
 *
 * 重要：此模块必须在有 DOM 的环境中使用（popup / content script / editor），
 *       不能在 Service Worker 中调用。
 *
 * 裁剪规则：
 *   - 只裁块级段落元素（p, div, section, h1-h6, blockquote, pre, ul, ol, figure, table, hr 等）
 *   - 裁剪只对「同步到头条」生效，原微信文章不受影响
 *   - 如果段落总数 ≤ trimStart + trimEnd，回退原文不裁剪
 *   - 不裁标题和封面（标题是单独字段，封面也是）
 */

export interface TrimResult {
  /** 裁剪后的 HTML */
  trimmedHtml: string
  /** 实际从开头裁剪的段落数 */
  trimmedFromStart: number
  /** 实际从结尾裁剪的段落数 */
  trimmedFromEnd: number
}

/**
 * 块级元素标签名集合
 * 这些元素被视为独立的「段落」用于裁剪计数
 */
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'BLOCKQUOTE', 'PRE',
  'UL', 'OL', 'LI',
  'FIGURE', 'FIGCAPTION',
  'TABLE', 'THEAD', 'TBODY', 'TR',
  'HR', 'BR',
  'HEADER', 'FOOTER', 'ASIDE', 'MAIN',
  'DL', 'DT', 'DD',
  'DETAILS', 'SUMMARY',
  'FIELDSET',
])

/**
 * 对 HTML 正文进行头尾段落裁剪
 *
 * @param html - 原始正文 HTML（可以是完整文档或片段）
 * @param trimStart - 从开头删除的段落数（0 表示不删）
 * @param trimEnd - 从结尾删除的段落数（0 表示不删）
 * @returns 裁剪结果
 */
export function trimContent(html: string, trimStart: number, trimEnd: number): TrimResult {
  if (!html || (trimStart <= 0 && trimEnd <= 0)) {
    return { trimmedHtml: html, trimmedFromStart: 0, trimmedFromEnd: 0 }
  }

  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')

  // 获取内容根节点
  // 如果有 body，取 body 的子节点；否则尝试直接解析片段
  const body = doc.body
  const container = body.children.length > 0 ? body : doc.documentElement

  // 收集所有块级子元素
  const children = Array.from(container.childNodes)

  // 过滤出块级元素（Element 类型且在 BLOCK_TAGS 中）
  const blockElements: { node: ChildNode; index: number }[] = []
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as Element
      if (BLOCK_TAGS.has(el.tagName)) {
        blockElements.push({ node: child, index: i })
      }
    }
  }

  // 如果段落数不够，不裁剪
  const totalBlocks = blockElements.length
  if (totalBlocks <= trimStart + trimEnd) {
    return { trimmedHtml: html, trimmedFromStart: 0, trimmedFromEnd: 0 }
  }

  // 计算实际裁剪数
  const actualTrimStart = Math.min(trimStart, totalBlocks)
  const remainingAfterStart = totalBlocks - actualTrimStart
  const actualTrimEnd = Math.min(trimEnd, remainingAfterStart)

  if (actualTrimStart <= 0 && actualTrimEnd <= 0) {
    return { trimmedHtml: html, trimmedFromStart: 0, trimmedFromEnd: 0 }
  }

  // 标记要移除的节点
  const nodesToRemove = new Set<ChildNode>()

  // 从头裁剪
  for (let i = 0; i < actualTrimStart && i < blockElements.length; i++) {
    nodesToRemove.add(blockElements[i].node)
  }

  // 从尾裁剪
  for (let i = 0; i < actualTrimEnd && i < blockElements.length; i++) {
    const idx = blockElements.length - 1 - i
    nodesToRemove.add(blockElements[idx].node)
  }

  // 执行删除
  for (const node of nodesToRemove) {
    node.parentNode?.removeChild(node)
  }

  // 序列化回 HTML
  const trimmedHtml = container.innerHTML

  return {
    trimmedHtml,
    trimmedFromStart: actualTrimStart,
    trimmedFromEnd: actualTrimEnd,
  }
}

/**
 * 获取 HTML 中的段落数量（用于预览）
 */
export function getParagraphCount(html: string): number {
  if (!html) return 0

  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  const container = doc.body.children.length > 0 ? doc.body : doc.documentElement

  let count = 0
  for (const child of container.childNodes) {
    if (child.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has((child as Element).tagName)) {
      count++
    }
  }
  return count
}
