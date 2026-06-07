import { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, Search, Play, Square, CheckCircle, XCircle, Clock, Loader2, FileText, AlertTriangle, Trash2, ExternalLink, RefreshCw, History } from 'lucide-react'
import { cn } from '@/lib/utils'

// ============ 类型 ============

interface BatchLink {
  url: string
  title?: string
  status: 'pending' | 'extracting' | 'trimming' | 'syncing' | 'success' | 'failed'
  error?: string
  errorStage?: 'extract' | 'sync' | 'other'
  draftUrl?: string
  postId?: string
}

interface BatchProgress {
  batchId: string
  status: 'syncing' | 'completed' | 'cancelled'
  links: BatchLink[]
  currentIndex: number
  successCount: number
  failedCount: number
  totalCount: number
}

interface ParseStats {
  totalLines: number
  skippedLines: number
  duplicateCount: number
}

interface HistoryItem {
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

type Phase = 'input' | 'parsed' | 'syncing' | 'completed' | 'cancelled'
type Tab = 'sync' | 'history'

// ============ 日期格式化 ============

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ============ 组件 ============

export function BatchLog() {
  const navigate = useNavigate()

  // --- tab ---
  const [tab, setTab] = useState<Tab>('sync')

  // --- 同步状态 ---
  const [phase, setPhase] = useState<Phase>('input')
  const [logText, setLogText] = useState('')
  const [links, setLinks] = useState<BatchLink[]>([])
  const [parseStats, setParseStats] = useState<ParseStats | null>(null)
  const [trimStart, setTrimStart] = useState(0)
  const [trimEnd, setTrimEnd] = useState(0)
  const [intervalSeconds, setIntervalSeconds] = useState(5)
  const [currentIndex, setCurrentIndex] = useState(-1)
  const [successCount, setSuccessCount] = useState(0)
  const [failedCount, setFailedCount] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [batchId, setBatchId] = useState<string | null>(null)

  // --- 历史记录 ---
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  // --- 恢复批量同步状态 ---
  useEffect(() => {
    chrome.runtime.sendMessage({ type: 'GET_BATCH_STATE' }).then((response) => {
      const state = response?.batchState
      if (state && state.status === 'syncing') {
        setPhase('syncing')
        setLinks(state.links || [])
        setTrimStart(state.trimStart || 0)
        setTrimEnd(state.trimEnd || 0)
        setIntervalSeconds(state.intervalSeconds || 5)
        setCurrentIndex(state.currentIndex)
        setSuccessCount(state.successCount)
        setFailedCount(state.failedCount)
        setBatchId(state.batchId)
      }
    }).catch(() => {})
  }, [])

  // --- 加载历史 ---
  const loadHistory = useCallback(async () => {
    setHistoryLoading(true)
    try {
      const response = await chrome.runtime.sendMessage({ type: 'GET_BATCH_HISTORY' })
      setHistory(response?.history || [])
    } catch { /* ignore */ }
    finally { setHistoryLoading(false) }
  }, [])

  useEffect(() => {
    if (tab === 'history') loadHistory()
  }, [tab, loadHistory])

  // --- 同步完成后自动刷新历史 ---
  useEffect(() => {
    if (phase === 'completed' || phase === 'cancelled') {
      loadHistory()
    }
  }, [phase, loadHistory])

  // --- 监听批量同步进度 ---
  useEffect(() => {
    const handler = (message: any) => {
      if (message.type === 'BATCH_PROGRESS') {
        const progress: BatchProgress = message.payload
        if (batchId && progress.batchId !== batchId) return
        if (!batchId) setBatchId(progress.batchId)

        setLinks(progress.links || [])
        setCurrentIndex(progress.currentIndex)
        setSuccessCount(progress.successCount)
        setFailedCount(progress.failedCount)

        if (progress.status === 'completed') { setPhase('completed'); loadHistory() }
        else if (progress.status === 'cancelled') { setPhase('cancelled'); loadHistory() }
        else setPhase('syncing')
      }
    }
    chrome.runtime.onMessage.addListener(handler)
    return () => {}
  }, [batchId, loadHistory])

  // --- 解析链接 ---
  const handleParse = useCallback(async () => {
    if (!logText.trim()) { setError('请先粘贴日志文本'); return }
    setError(null)
    try {
      const response = await chrome.runtime.sendMessage({ type: 'PARSE_LOG_LINKS', payload: { rawText: logText } })
      if (response?.links?.length > 0) {
        setLinks(response.links.map((url: string) => ({ url, status: 'pending' as const })))
        setParseStats(response.stats || null)
        setPhase('parsed')
      } else {
        setError('未找到有效的微信文章链接。请检查日志格式。')
      }
    } catch (e) { setError('解析失败：' + (e as Error).message) }
  }, [logText])

  // --- 启动批量同步 ---
  const handleStartSync = useCallback(async () => {
    if (links.length === 0) { setError('没有可同步的链接'); return }
    setError(null)
    setPhase('syncing')
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'BATCH_SYNC_START',
        payload: { links: links.map(l => l.url), trimStart, trimEnd, intervalSeconds },
      })
      if (!response?.success) { setError(response?.error || '启动失败'); setPhase('parsed') }
    } catch (e) { setError('启动批量同步失败：' + (e as Error).message); setPhase('parsed') }
  }, [links, trimStart, trimEnd, intervalSeconds])

  // --- 重试失败项 ---
  const retryFailed = useCallback(async () => {
    const failedLinks = links.filter(l => l.status === 'failed')
    if (failedLinks.length === 0) return
    // 将失败项重置为 pending
    setLinks(prev => prev.map(l =>
      l.status === 'failed' ? { ...l, status: 'pending' as const, error: undefined, errorStage: undefined } : l
    ))
    setPhase('parsed')
    setSuccessCount(0)
    setFailedCount(0)
    setCurrentIndex(-1)
  }, [links])

  // --- 从历史记录重试 ---
  const retryFromHistory = useCallback(async (item: HistoryItem) => {
    setLogText(item.url)
    setLinks([{ url: item.url, status: 'pending' as const }])
    setParseStats(null)
    setTrimStart(0)
    setTrimEnd(0)
    setIntervalSeconds(5)
    setPhase('parsed')
    setTab('sync')
  }, [])

  // --- 删除单条历史 ---
  const deleteHistoryItem = useCallback(async (id: string) => {
    await chrome.runtime.sendMessage({ type: 'DELETE_BATCH_HISTORY_ITEM', payload: { id } })
    setHistory(prev => prev.filter(h => h.id !== id))
  }, [])

  // --- 批量删除历史 ---
  const deleteByStatus = useCallback(async (status: 'success' | 'failed') => {
    await chrome.runtime.sendMessage({ type: 'DELETE_BATCH_HISTORY_BY_STATUS', payload: { status } })
    setHistory(prev => prev.filter(h => h.status !== status))
  }, [])

  // --- 取消 ---
  const handleCancel = useCallback(async () => {
    await chrome.runtime.sendMessage({ type: 'BATCH_SYNC_CANCEL' })
  }, [])

  const handleBack = () => navigate('/')

  // --- 渲染辅助 ---

  const statusIcon = (status: string) => {
    switch (status) {
      case 'pending': return <Clock className="w-4 h-4 text-muted-foreground flex-shrink-0" />
      case 'extracting': case 'trimming': case 'syncing':
        return <Loader2 className="w-4 h-4 text-blue-500 animate-spin flex-shrink-0" />
      case 'success': return <CheckCircle className="w-4 h-4 text-green-500 flex-shrink-0" />
      case 'failed': return <XCircle className="w-4 h-4 text-red-500 flex-shrink-0" />
    }
  }

  const statusLabel = (status: string) => {
    switch (status) {
      case 'pending': return '等待中'
      case 'extracting': return '提取中'
      case 'trimming': return '裁剪中'
      case 'syncing': return '同步中'
      case 'success': return '成功'
      case 'failed': return '失败'
    }
  }

  const totalLinks = links.length
  const processedCount = successCount + failedCount
  const historySuccess = history.filter(h => h.status === 'success').length
  const historyFailed = history.filter(h => h.status === 'failed').length

  // ============ 渲染 ============

  return (
    <div className="flex flex-col h-[500px]">
      {/* 顶部导航 */}
      <header className="flex-shrink-0 flex items-center gap-3 px-4 py-2.5 border-b">
        <button onClick={handleBack} className="p-1 rounded-lg hover:bg-muted transition-colors" title="返回首页">
          <ArrowLeft className="w-4 h-4" />
        </button>
        <h1 className="font-semibold text-sm">批量日志转头条</h1>
      </header>

      {/* Tab 切换 */}
      <div className="flex-shrink-0 flex border-b">
        <button
          onClick={() => setTab('sync')}
          className={cn(
            'flex-1 py-2 text-xs font-medium transition-colors',
            tab === 'sync' ? 'text-primary border-b-2 border-primary' : 'text-muted-foreground hover:text-foreground'
          )}
        >
          同步
        </button>
        <button
          onClick={() => setTab('history')}
          className={cn(
            'flex-1 py-2 text-xs font-medium transition-colors flex items-center justify-center gap-1',
            tab === 'history' ? 'text-primary border-b-2 border-primary' : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <History className="w-3 h-3" />
          记录
          {history.length > 0 && (
            <span className="bg-muted rounded-full px-1.5 py-0 text-[10px]">{history.length}</span>
          )}
        </button>
      </div>

      {/* 内容区域 */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
        {/* 错误提示 */}
        {error && (
          <div className="bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-800 rounded-lg p-2.5 flex items-start gap-2">
            <AlertTriangle className="w-3.5 h-3.5 text-red-500 flex-shrink-0 mt-0.5" />
            <p className="text-xs text-red-700 dark:text-red-400">{error}</p>
            <button onClick={() => setError(null)} className="ml-auto text-red-400 hover:text-red-600 flex-shrink-0">
              <XCircle className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* ==================== 同步 Tab ==================== */}
        {tab === 'sync' && (
          <>
            {/* 阶段1：输入日志 */}
            {(phase === 'input' || phase === 'parsed') && (
              <>
                <div>
                  <label className="text-xs font-medium text-muted-foreground mb-1 block">粘贴下载日志</label>
                  <textarea
                    className={cn(
                      'w-full h-[160px] rounded-lg border p-2.5 text-xs resize-none',
                      'focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary', 'bg-background'
                    )}
                    placeholder={`[2026-06-06 14:15:53] [INFO] 开始下载：文章标题...，链接：https://mp.weixin.qq.com/s/xxx\n[2026-06-06 14:17:02] [INFO] 另一篇文章...暂停下载\n[2026-06-06 14:18:30] [INFO] 开始下载：又一篇文章...，链接：https://mp.weixin.qq.com/s/yyy`}
                    value={logText}
                    onChange={(e) => setLogText(e.target.value)}
                  />
                  <button
                    onClick={handleParse}
                    disabled={!logText.trim()}
                    className={cn(
                      'mt-2 w-full py-2 rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2',
                      'bg-primary text-primary-foreground hover:bg-primary/90', 'disabled:opacity-50 disabled:cursor-not-allowed'
                    )}
                  >
                    <Search className="w-3.5 h-3.5" />解析提取链接
                  </button>
                </div>
                {phase === 'parsed' && parseStats && (
                  <div className="text-xs text-muted-foreground space-y-1">
                    <p>
                      从 {parseStats.totalLines} 行日志中提取到{' '}
                      <span className="font-medium text-foreground">{links.length} 条</span> 有效链接
                      {parseStats.skippedLines > 0 && <span>，跳过 {parseStats.skippedLines} 行（含「暂停下载」）</span>}
                    </p>
                  </div>
                )}
              </>
            )}

            {/* 阶段2：已解析，显示设置 */}
            {phase === 'parsed' && (
              <>
                <div className="bg-muted/50 rounded-lg p-3 space-y-2">
                  <p className="text-xs font-medium">正文裁剪（可选）</p>
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      删前
                      <input type="number" min={0} max={50} value={trimStart}
                        onChange={(e) => setTrimStart(Math.max(0, parseInt(e.target.value) || 0))}
                        className="w-14 h-7 rounded border text-center text-xs" />
                      段
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      删后
                      <input type="number" min={0} max={50} value={trimEnd}
                        onChange={(e) => setTrimEnd(Math.max(0, parseInt(e.target.value) || 0))}
                        className="w-14 h-7 rounded border text-center text-xs" />
                      段
                    </label>
                  </div>
                </div>
                <div className="bg-muted/50 rounded-lg p-3">
                  <label className="flex items-center gap-2 text-xs">
                    <span className="text-muted-foreground">篇间间隔：</span>
                    <input type="number" min={1} max={60} value={intervalSeconds}
                      onChange={(e) => setIntervalSeconds(Math.max(1, parseInt(e.target.value) || 5))}
                      className="w-14 h-7 rounded border text-center text-xs" />
                    <span className="text-muted-foreground">秒</span>
                  </label>
                </div>
                <button
                  onClick={handleStartSync}
                  className="w-full py-2.5 rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2 bg-green-600 text-white hover:bg-green-700"
                >
                  <Play className="w-3.5 h-3.5" />批量同步至头条草稿（{links.length} 篇）
                </button>
              </>
            )}

            {/* 阶段3：同步中/已完成/已取消 */}
            {(phase === 'syncing' || phase === 'completed' || phase === 'cancelled') && (
              <>
                <div className="bg-muted/50 rounded-lg p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-medium">
                      {phase === 'syncing' ? `同步中 ${processedCount + 1}/${totalLinks}`
                        : phase === 'completed' ? '批量同步完成' : '批量同步已取消'}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      成功 <span className="text-green-600 font-medium">{successCount}</span>
                      {' · '}失败 <span className="text-red-500 font-medium">{failedCount}</span>
                    </span>
                  </div>
                  {totalLinks > 0 && (
                    <div className="w-full h-2 bg-muted rounded-full overflow-hidden">
                      <div className={cn(
                        'h-full transition-all duration-300 rounded-full',
                        phase === 'completed' ? 'bg-green-500' : phase === 'cancelled' ? 'bg-yellow-500' : 'bg-blue-500'
                      )} style={{ width: `${totalLinks > 0 ? (processedCount / totalLinks) * 100 : 0}%` }} />
                    </div>
                  )}
                </div>

                {phase === 'syncing' && (
                  <button onClick={handleCancel}
                    className="w-full py-2 rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2 bg-red-50 dark:bg-red-950/20 border border-red-200 dark:border-red-800 text-red-600 hover:bg-red-100 dark:hover:bg-red-950/40"
                  >
                    <Square className="w-3.5 h-3.5" />取消同步
                  </button>
                )}

                <div className="space-y-1.5">
                  <p className="text-xs text-muted-foreground flex items-center gap-1">
                    <FileText className="w-3 h-3" />同步清单
                  </p>
                  <div className="max-h-[200px] overflow-y-auto space-y-1">
                    {links.map((link, idx) => (
                      <div key={link.url}
                        className={cn(
                          'flex items-start gap-2 p-2 rounded-lg text-xs',
                          idx === currentIndex && phase === 'syncing' && 'bg-blue-50 dark:bg-blue-950/10',
                          link.status === 'failed' && 'bg-red-50 dark:bg-red-950/10',
                        )}
                      >
                        <span className="text-muted-foreground w-5 flex-shrink-0 text-right">{idx + 1}.</span>
                        {statusIcon(link.status)}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className={cn(
                              'text-[10px] px-1 py-0.5 rounded',
                              link.status === 'success' && 'bg-green-100 text-green-700',
                              link.status === 'failed' && 'bg-red-100 text-red-700',
                              link.status === 'extracting' && 'bg-blue-100 text-blue-700',
                              link.status === 'trimming' && 'bg-blue-100 text-blue-700',
                              link.status === 'syncing' && 'bg-blue-100 text-blue-700',
                              link.status === 'pending' && 'bg-gray-100 text-gray-600',
                            )}>{statusLabel(link.status)}</span>
                            {link.title && <span className="truncate font-medium">{link.title}</span>}
                          </div>
                          <p className="truncate text-muted-foreground mt-0.5">{link.url}</p>
                          {link.error && (
                            <p className="text-red-500 mt-0.5 text-[10px]">
                              [{link.errorStage === 'extract' ? '提取' : link.errorStage === 'sync' ? '同步' : '其他'}] {link.error}
                            </p>
                          )}
                          {link.status === 'success' && link.draftUrl && (
                            <a href={link.draftUrl} target="_blank" rel="noopener noreferrer"
                              className="text-primary hover:underline mt-0.5 inline-block text-[10px]"
                              onClick={(e) => e.stopPropagation()}>打开草稿 →</a>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}

            {/* 底部操作 */}
            {(phase === 'completed' || phase === 'cancelled') && (
              <div className="flex gap-2">
                <button onClick={handleBack} className="flex-1 py-2 rounded-lg text-sm border hover:bg-muted transition-colors">
                  返回首页
                </button>
                <button onClick={retryFailed}
                  className="flex-1 py-2 rounded-lg text-sm bg-primary text-primary-foreground hover:bg-primary/90 transition-colors">
                  重试失败项
                </button>
              </div>
            )}
          </>
        )}

        {/* ==================== 历史 Tab ==================== */}
        {tab === 'history' && (
          <>
            {/* 批量操作 */}
            {history.length > 0 && (
              <div className="flex gap-2 flex-wrap">
                <button
                  onClick={() => deleteByStatus('success')}
                  disabled={historySuccess === 0}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs border border-green-200 text-green-700 hover:bg-green-50 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                >
                  <CheckCircle className="w-3 h-3" />删除全部成功（{historySuccess}）
                </button>
                <button
                  onClick={() => deleteByStatus('failed')}
                  disabled={historyFailed === 0}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs border border-red-200 text-red-700 hover:bg-red-50 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                >
                  <XCircle className="w-3 h-3" />删除全部失败（{historyFailed}）
                </button>
              </div>
            )}

            {/* 记录列表 */}
            {historyLoading ? (
              <div className="flex items-center justify-center py-8">
                <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
              </div>
            ) : history.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
                <History className="w-8 h-8 mb-2 opacity-30" />
                <p className="text-xs">暂无同步记录</p>
                <p className="text-[10px] mt-1">记录保留 2 天</p>
              </div>
            ) : (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">
                  共 {history.length} 条记录（成功 {historySuccess}，失败 {historyFailed}）
                </p>
                <div className="max-h-[340px] overflow-y-auto space-y-1">
                  {history.map((item) => (
                    <div key={item.id}
                      className={cn(
                        'flex items-start gap-2 p-2 rounded-lg text-xs',
                        item.status === 'failed' ? 'bg-red-50 dark:bg-red-950/10' : 'bg-green-50/50 dark:bg-green-950/5'
                      )}
                    >
                      {statusIcon(item.status)}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className={cn(
                            'text-[10px] px-1 py-0.5 rounded',
                            item.status === 'success' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
                          )}>
                            {item.status === 'success' ? '成功' : '失败'}
                          </span>
                          {item.title && <span className="truncate font-medium">{item.title}</span>}
                          <span className="text-muted-foreground ml-auto flex-shrink-0">{formatTime(item.timestamp)}</span>
                        </div>
                        <p className="truncate text-muted-foreground mt-0.5">{item.url}</p>
                        {item.error && (
                          <p className="text-red-500 mt-0.5 text-[10px]">
                            [{item.errorStage === 'extract' ? '提取' : item.errorStage === 'sync' ? '同步' : '其他'}] {item.error}
                          </p>
                        )}
                        {/* 操作按钮 */}
                        <div className="flex items-center gap-2 mt-1">
                          {item.status === 'success' && item.draftUrl && (
                            <a href={item.draftUrl} target="_blank" rel="noopener noreferrer"
                              className="flex items-center gap-1 text-primary hover:underline text-[10px]"
                              onClick={(e) => e.stopPropagation()}>
                              <ExternalLink className="w-3 h-3" />打开草稿
                            </a>
                          )}
                          {item.status === 'failed' && (
                            <button onClick={() => retryFromHistory(item)}
                              className="flex items-center gap-1 text-blue-600 hover:underline text-[10px]">
                              <RefreshCw className="w-3 h-3" />重新同步
                            </button>
                          )}
                          <button onClick={() => deleteHistoryItem(item.id)}
                            className="flex items-center gap-1 text-muted-foreground hover:text-red-500 text-[10px] ml-auto">
                            <Trash2 className="w-3 h-3" />删除
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
