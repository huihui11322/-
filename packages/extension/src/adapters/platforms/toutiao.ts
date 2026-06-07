/**
 * 今日头条（头条号）适配器
 *
 * 提取自 wechatsync-2.0.9 原版插件。
 * 核心机制：通过 chrome.tabs.executeScript 在头条页面 MAIN world 中执行 fetch，
 * 这样 msToken / a_bogus 签名会被页面 JS 自动注入。
 */
import { CodeAdapter, type ImageUploadResult } from '@wechatsync/core'
import type { Article, AuthResult, SyncResult, PlatformMeta } from '@wechatsync/core'
import type { PublishOptions } from '@wechatsync/core'
import { createLogger } from '../../lib/logger'

const logger = createLogger('Toutiao')

export class ToutiaoAdapter extends CodeAdapter {
  readonly meta: PlatformMeta = {
    id: 'toutiao',
    name: '头条',
    icon: 'https://sf1-ttcdn-tos.pstatp.com/obj/ttfe/pgcfe/sz/mp_logo.png',
    homepage: 'https://mp.toutiao.com/profile_v4/graphic/publish',
    capabilities: ['article', 'draft', 'image_upload', 'cover'],
  }

  readonly preprocessConfig = {
    outputFormat: 'html' as const,
    removeLinks: true,
    removeEmptyImages: true,
    removeDataAttributes: true,
    flattenNestedBold: true,
    unwrapSingleChildSpans: true,
  }

  private readonly HEADER_RULES = [
    {
      urlFilter: '*://mp.toutiao.com/*',
      headers: {
        Origin: 'https://mp.toutiao.com',
        Referer: 'https://mp.toutiao.com/profile_v4/graphic/publish',
      },
      resourceTypes: ['xmlhttprequest'],
    },
  ]

  // ============ 认证 ============

  async checkAuth(): Promise<AuthResult> {
    try {
      const r = await this.get<{
        err_no?: number
        data?: {
          user?: {
            id?: number
            screen_name?: string
            https_avatar_url?: string
          }
        }
      }>('https://mp.toutiao.com/mp/agw/media/get_media_info')

      logger.debug('checkAuth response:', r)

      if (r.data?.user?.id) {
        return {
          isAuthenticated: true,
          userId: String(r.data.user.id),
          username: r.data.user.screen_name,
          avatar: r.data.user.https_avatar_url,
        }
      }

      return { isAuthenticated: false }
    } catch (r) {
      logger.debug('checkAuth: not logged in -', r)
      return { isAuthenticated: false, error: (r as Error).message }
    }
  }

  // ============ CSRF Token ============

  private async getCsrfToken(): Promise<string> {
    const response = await this.runtime.fetch(
      'https://mp.toutiao.com/ttwid/check/',
      {
        method: 'HEAD',
        credentials: 'include',
        headers: {
          'x-secsdk-csrf-request': '1',
          'x-secsdk-csrf-version': '1.2.22',
        },
      }
    )
    return response.headers.get('x-ware-csrf-token') || ''
  }

  // ============ 发布 ============

  async publish(article: Article, options?: PublishOptions): Promise<SyncResult> {
    return this.withHeaderRules(this.HEADER_RULES, async () => {
      logger.info('Starting Toutiao publish...')

      let html = article.html || ''

      // 处理图片：上传到头条素材库
      html = await this.processImages(
        html,
        (src) => this.uploadImageByUrl(src),
        {
          skipPatterns: ['pstatp.com', 'toutiao.com', 'byteimg.com'],
          onProgress: options?.onImageProgress,
        }
      )

      // 头条要求 img 包裹在 pgc-img 结构中
      html = html.replace(
        /<img\s+([^>]+)>/gi,
        '<div class="pgc-img"><img $1><p class="pgc-img-caption"></p></div>'
      )

      // 构造发布表单（与原版一致）
      const subTitles = '[]'
      const gdExt = JSON.stringify({
        entrance_source: '',
        title_edit_type_list: [{ edit_type: 1 }],
      })

      const formData = new URLSearchParams()
      formData.append('title', article.title)
      formData.append('content', html)
      formData.append('content_source', '100000000402')
      formData.append('content_word_cnt', String(html.length))
      formData.append('is_multi_title', '0')
      formData.append('sub_titles', subTitles)
      formData.append('gd_ext', gdExt)
      formData.append('is_fans_article', '0')
      formData.append('govern_forward', '0')
      formData.append('praise', '0')
      formData.append('disable_praise', '0')
      formData.append('tree_plan_article', '0')
      formData.append('activity_tag', '0')
      formData.append('trends_writing_tag', '0')
      formData.append('claim_exclusive', '0')

      // 通过 executeScript 在 MAIN world 执行 fetch（自动注入 msToken/a_bogus）
      const u = await this.publishViaContentScript(
        'https://mp.toutiao.com/mp/agw/article/publish?source=mp&type=article&aid=1231',
        formData.toString()
      )

      logger.debug('publish response:', u)

      if (u.err_no !== 0 || !u.data?.pgc_id) {
        throw new Error(u.message || '发布失败')
      }

      const pgcId = u.data.pgc_id
      const draftUrl = `https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=${pgcId}`

      return this.createResult(true, {
        postId: pgcId,
        postUrl: draftUrl,
        draftOnly: options?.draftOnly ?? true,
      })
    }).catch((r) =>
      this.createResult(false, { error: (r as Error).message })
    )
  }

  // ============ MAIN world 发布 ============

  private async ensureToutiaoTab(): Promise<number> {
    if (!this.runtime.tabs) {
      throw new Error('头条发布需要浏览器 tabs API 支持')
    }

    const existing = await this.runtime.tabs.query('https://mp.toutiao.com/*')
    if (existing.length > 0 && existing[0].id) {
      return existing[0].id
    }

    logger.info('No existing toutiao tab, creating new one...')
    const tab = await this.runtime.tabs.create(
      'https://mp.toutiao.com/profile_v4/graphic/publish',
      false
    )
    await this.runtime.tabs.waitForLoad(tab.id, 30000)
    logger.info('New tab created and loaded:', tab.id)
    return tab.id
  }

  private async publishViaContentScript(
    url: string,
    body: string
  ): Promise<{
    err_no: number
    message?: string
    data?: { pgc_id: string }
  }> {
    if (!this.runtime.tabs) {
      throw new Error('头条发布需要浏览器 tabs API 支持')
    }

    const tabId = await this.ensureToutiaoTab()
    logger.debug('Using tab:', tabId, 'to execute fetch in MAIN world')

    const result = await this.runtime.tabs.executeScript(
      tabId,
      async (url: string, body: string) => {
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body,
            credentials: 'include',
          })
          return {
            success: true,
            data: await response.json(),
          }
        } catch (e) {
          return {
            success: false,
            error: (e as Error).message,
          }
        }
      },
      [url, body]
    ) as { success: boolean; data: unknown; error?: string }

    if (!result?.success) {
      throw new Error(result?.error || '发布请求失败')
    }

    return result.data as { err_no: number; message?: string; data?: { pgc_id: string } }
  }

  // ============ 图片上传 ============

  protected async uploadImageByUrl(src: string): Promise<ImageUploadResult> {
    // 下载图片
    const response = await fetch(src)
    if (!response.ok) {
      throw new Error('图片下载失败: ' + src)
    }
    const blob = await response.blob()

    // 获取 CSRF token
    const csrfToken = await this.getCsrfToken()

    // 上传到头条
    const formData = new FormData()
    formData.append('image', blob, 'image.jpg')

    const uploadResponse = await this.runtime.fetch(
      'https://mp.toutiao.com/spice/image?upload_source=20020002&aid=1231&device_platform=web',
      {
        method: 'POST',
        credentials: 'include',
        headers: {
          'x-secsdk-csrf-token': csrfToken,
        },
        body: formData,
      }
    )

    const text = await uploadResponse.text()
    let result: {
      code: number
      message?: string
      data?: {
        image_url?: string
        image_uri?: string
        image_width?: number
        image_height?: number
      }
    }

    try {
      result = JSON.parse(text)
    } catch {
      throw new Error('图片上传响应解析失败')
    }

    logger.debug('Image upload response:', result)

    if (result.code !== 0 || !result.data) {
      throw new Error(result.message || '图片上传失败')
    }

    if (!result.data.image_url) {
      throw new Error('图片上传返回数据不完整')
    }

    return {
      url: result.data.image_url,
      attrs: {
        class: '',
        'ic-uri': '',
        image_type: 'image/png',
        mime_type: '',
        web_uri: result.data.image_uri || '',
        img_width: String(result.data.image_width || 0),
        img_height: String(result.data.image_height || 0),
      },
    }
  }
}
