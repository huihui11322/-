/**
 * 批量同步服务 — 从微信链接列表逐篇同步到头条草稿
 *
 * 核心流程：
 *   对每条链接 → 打开微信文章 → 提取内容 → 裁剪(可选) → 同步到头条 → 下一篇
 *
 * 重要规则：
 *   - 逐篇顺序执行，不并发（防风控）
 *   - 篇间有可配间隔（默认 5 秒）
 *   - 某篇失败跳过继续下一篇
 *   - 每步结果通过 BATCH_PROGRESS 消息实时推送到 popup
 */

import { syncToPlatform } from '../adapters'
import { createLogger } from '../lib/logger'

const logger = createLogger('BatchSync')

// ============ 类型定义 ============

export interface BatchLink {
  url: string
  title?: string
  status: 'pending' | 'extracting' | 'trimming' | 'syncing' | 'success' | 'failed'
  error?: string
  errorStage?: 'extract' | 'sync' | 'other'
  draftUrl?: string
  postId?: string
}

export interface BatchSyncState {
  batchId: string
  status: 'syncing' | 'completed' | 'cancelled'
  links: BatchLink[]
  trimStart: number
  trimEnd: number
  intervalSeconds: number
  currentIndex: number
  successCount: number
  failedCount: number
  startTime: number
}

// ============ 状态管理 ============

const BATCH_STATE_KEY = 'batchSyncState'

/** 取消标志（模块级变量，调用 cancelBatchSync 设置） */
let batchCancelled = false

async function saveBatchState(state: BatchSyncState): Promise<void> {
  await chrome.storage.local.set({ [BATCH_STATE_KEY]: state })
}

async function clearBatchState(): Promise<void> {
  await chrome.storage.local.remove(BATCH_STATE_KEY)
}

export async function getBatchState(): Promise<BatchSyncState | null> {
  const storage = await chrome.storage.local.get(BATCH_STATE_KEY)
  return storage[BATCH_STATE_KEY] || null
}

// ============ 进度推送 ============

function sendBatchProgress(state: BatchSyncState): void {
  chrome.runtime.sendMessage({
    type: 'BATCH_PROGRESS',
    payload: {
      batchId: state.batchId,
      status: state.status,
      links: state.links,
      currentIndex: state.currentIndex,
      successCount: state.successCount,
      failedCount: state.failedCount,
      totalCount: state.links.length,
    },
  }).catch(() => {
    // popup 可能已关闭，忽略发送失败
  })
}

// ============ 工具函数 ============

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 等待 tab 加载完成 */
function waitForTabLoad(tabId: number, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener)
      reject(new Error('页面加载超时'))
    }, timeoutMs)

    const listener = (id: number, info: chrome.tabs.TabChangeInfo) => {
      if (id === tabId && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(listener)
        clearTimeout(timeout)
        resolve()
      }
    }

    chrome.tabs.onUpdated.addListener(listener)
  })
}

/** 查找可以处理 DOM 操作的 tab（content script 已注入） */
async function findDomCapableTab(preferTabId?: number): Promise<number | null> {
  // 优先使用传入的 tab
  if (preferTabId) {
    try {
      await chrome.tabs.get(preferTabId)
      return preferTabId
    } catch {
      // tab 不存在，继续查找
    }
  }

  // 查找任意 http/https tab
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] })
  for (const tab of tabs) {
    if (tab.id && tab.id !== preferTabId) {
      return tab.id
    }
  }

  return null
}

// ============ 核心：启动批量同步 ============

export async function startBatchSync(
  links: string[],
  trimStart: number,
  trimEnd: number,
  intervalSeconds: number
): Promise<void> {
  batchCancelled = false

  const batchId = `batch_${Date.now()}`

  const state: BatchSyncState = {
    batchId,
    status: 'syncing',
    links: links.map(url => ({ url, status: 'pending' })),
    trimStart,
    trimEnd,
    intervalSeconds,
    currentIndex: 0,
    successCount: 0,
    failedCount: 0,
    startTime: Date.now(),
  }

  await saveBatchState(state)
  sendBatchProgress(state)

  for (let i = 0; i < state.links.length; i++) {
    // 检查是否取消
    if (batchCancelled) {
      state.status = 'cancelled'
      // 将剩余待处理的标记为 pending（不标记失败，用户可重试）
      state.currentIndex = i
      await saveBatchState(state)
      sendBatchProgress(state)
      logger.info('Batch sync cancelled at index', i)
      return
    }

    state.currentIndex = i
    const link = state.links[i]
    link.status = 'extracting'
    await saveBatchState(state)
    sendBatchProgress(state)

    let tabId: number | undefined

    try {
      // ---- 第1步：打开微信文章并提取内容 ----
      const tab = await chrome.tabs.create({ url: link.url, active: false })
      tabId = tab.id
      if (!tabId) throw new Error('无法创建标签页')

      await waitForTabLoad(tabId)

      // 给页面一点额外时间渲染（微信文章是动态加载的）
      await delay(2000)

      const extractResponse = await chrome.tabs.sendMessage(tabId, {
        type: 'EXTRACT_ARTICLE',
      })

      if (!extractResponse?.article) {
        throw new Error('无法提取文章内容（文章可能已被删除或无法访问）')
      }

      let article = extractResponse.article
      link.title = article.title

      // ---- 第2步：裁剪正文（可选） ----
      if ((trimStart > 0 || trimEnd > 0) && article.html) {
        link.status = 'trimming'
        await saveBatchState(state)
        sendBatchProgress(state)

        // 找到有 DOM 的 tab 做裁剪（优先用当前微信 tab，content script 已注入）
        const trimTabId = tabId // weixin tab 上同时有 extractor.ts content script
        const trimResponse = await chrome.tabs.sendMessage(trimTabId, {
          type: 'TRIM_HTML',
          payload: {
            html: article.html,
            trimStart,
            trimEnd,
          },
        })

        if (trimResponse?.trimmedHtml) {
          article.html = trimResponse.trimmedHtml
          article.markdown = trimResponse.trimmedMarkdown || article.markdown
          // 同步更新 content 字段（syncToPlatform 可能用到）
          if ((article as any).content) {
            ;(article as any).content = trimResponse.trimmedHtml
          }
          logger.debug(`Trimmed article: ${trimResponse.trimmedFromStart} from start, ${trimResponse.trimmedFromEnd} from end`)
        }
      }

      // ---- 第3步：同步到头条 ----
      link.status = 'syncing'
      await saveBatchState(state)
      sendBatchProgress(state)

      const syncResult = await syncToPlatform(
        'toutiao',
        {
          title: article.title,
          markdown: article.markdown || '',
          html: article.html,
          cover: article.cover,
          source: article.source || { url: link.url, platform: 'weixin' },
        },
        { draftOnly: true },
      )

      if (syncResult.success) {
        link.status = 'success'
        link.draftUrl = syncResult.postUrl
        link.postId = syncResult.postId
        state.successCount++
        logger.info(`Batch sync success [${i + 1}/${state.links.length}]:`, article.title)
      } else {
        link.status = 'failed'
        link.error = syncResult.error || '同步失败'
        link.errorStage = 'sync'
        state.failedCount++
        logger.warn(`Batch sync failed [${i + 1}/${state.links.length}]:`, syncResult.error)
      }
    } catch (error) {
      link.status = 'failed'
      link.error = (error as Error).message
      link.errorStage = 'extract'
      state.failedCount++
      logger.error(`Batch sync error [${i + 1}/${state.links.length}]:`, error)
    } finally {
      // 关闭微信文章 tab
      if (tabId) {
        chrome.tabs.remove(tabId).catch(() => {})
      }
    }

    // 保存到历史记录
    saveHistoryItem({ ...link }).catch(() => {})

    // 保存进度
    await saveBatchState(state)
    sendBatchProgress(state)

    // 篇间间隔（最后一篇不需要等）
    if (i < state.links.length - 1 && !batchCancelled) {
      await delay(intervalSeconds * 1000)
    }
  }

  // 全部完成
  state.status = 'completed'
  await saveBatchState(state)
  sendBatchProgress(state)
  logger.info(
    `Batch sync completed: ${state.successCount} success, ${state.failedCount} failed out of ${state.links.length}`
  )
}

// ============ 历史记录 ============

const BATCH_HISTORY_KEY = 'batchSyncHistory'
const HISTORY_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000 // 2 天

export interface BatchHistoryItem {
  id: string
  url: string
  title?: string
  status: 'success' | 'failed'
  error?: string
  errorStage?: 'extract' | 'sync' | 'other'
  draftUrl?: string
  postId?: string
  timestamp: number
}

/** 保存一篇完成的文章到历史记录 */
async function saveHistoryItem(link: BatchLink): Promise<void> {
  const item: BatchHistoryItem = {
    id: `${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
    url: link.url,
    title: link.title,
    status: link.status === 'success' ? 'success' : 'failed',
    error: link.error,
    errorStage: link.errorStage,
    draftUrl: link.draftUrl,
    postId: link.postId,
    timestamp: Date.now(),
  }

  const storage = await chrome.storage.local.get(BATCH_HISTORY_KEY)
  const existing: BatchHistoryItem[] = storage[BATCH_HISTORY_KEY] || []

  // 去重：同一 URL 的旧记录替换为新记录
  const filtered = existing.filter((h) => h.url !== item.url)
  const updated = [item, ...filtered]

  await chrome.storage.local.set({ [BATCH_HISTORY_KEY]: updated })
}

/** 获取历史记录，自动清理超过 2 天的 */
export async function getBatchHistory(): Promise<BatchHistoryItem[]> {
  const storage = await chrome.storage.local.get(BATCH_HISTORY_KEY)
  const items: BatchHistoryItem[] = storage[BATCH_HISTORY_KEY] || []
  const cutoff = Date.now() - HISTORY_MAX_AGE_MS

  // 过滤掉过期记录
  const valid = items.filter((h) => h.timestamp > cutoff)

  // 如果有过期记录被清理，更新存储
  if (valid.length !== items.length) {
    await chrome.storage.local.set({ [BATCH_HISTORY_KEY]: valid })
  }

  return valid
}

/** 删除单条历史记录 */
export async function deleteBatchHistoryItem(id: string): Promise<void> {
  const storage = await chrome.storage.local.get(BATCH_HISTORY_KEY)
  const items: BatchHistoryItem[] = storage[BATCH_HISTORY_KEY] || []
  const updated = items.filter((h) => h.id !== id)
  await chrome.storage.local.set({ [BATCH_HISTORY_KEY]: updated })
}

/** 按状态批量删除 */
export async function deleteBatchHistoryByStatus(status: 'success' | 'failed'): Promise<void> {
  const storage = await chrome.storage.local.get(BATCH_HISTORY_KEY)
  const items: BatchHistoryItem[] = storage[BATCH_HISTORY_KEY] || []
  const updated = items.filter((h) => h.status !== status)
  await chrome.storage.local.set({ [BATCH_HISTORY_KEY]: updated })
}

/** 清空全部历史 */
export async function clearBatchHistory(): Promise<void> {
  await chrome.storage.local.remove(BATCH_HISTORY_KEY)
}

// ============ 取消批量同步 ============

export function cancelBatchSync(): boolean {
  if (batchCancelled) return false
  batchCancelled = true
  logger.info('Batch sync cancel requested')
  return true
}

export function isBatchSyncing(): boolean {
  return !batchCancelled
}
