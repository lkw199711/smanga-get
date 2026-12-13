import { delay, end_app, write_log, TaskAbortError } from '#utils/index'
import { humanScroll, randomMouseMove, fastScroll } from '#utils/human'
import { toomicsBrowser } from '#api/browser'
import type { Page } from 'rebrowser-puppeteer'
import { minimumPageSize, ToomicsChapterCache } from './chapter-cache.js'

export interface ChapterInfo {
  chapterName: string
  url: string
  downloadPath: string
  doNotDownload?: boolean
}

type ViewerImage = { index: number; url: string; isLast: boolean }

export class ToomicsChapterDownloader {
  constructor(
    private options: {
      mangaUrl: string
      scrollStep: number
      scrollDelay: number
      maxRetry: number
      fastScrollDurationMs: number
      onProgress?: { report: (message: string) => void; message: (message: string) => void }
    }
  ) {}

  async downloadChapter(chapter: ChapterInfo): Promise<void> {
    const { chapterName, url, downloadPath, doNotDownload } = chapter
    const cache = doNotDownload ? null : new ToomicsChapterCache(downloadPath, url)
    let missingPages: number[] = []

    for (let attempt = 0; attempt <= this.options.maxRetry; attempt++) {
      missingPages = await this.downloadChapterOnce(chapter, cache)
      if (missingPages.length === 0) {
        if (cache) {
          cache.publish()
          write_log(`[chapter download] ${chapterName} 下载完成`)
          this.options.onProgress?.report(`${chapterName} 下载完成`)
          await delay(1000)
          end_app()
        }
        return
      }

      write_log(`[chapter download] ${chapterName} 缺少第 ${missingPages.join('、')} 页`)
    }

    throw new Error(`${chapterName} 缺少第 ${missingPages.join('、')} 页，已保留临时目录，等待续传`)
  }

  private async downloadChapterOnce(
    chapter: ChapterInfo,
    cache: ToomicsChapterCache | null
  ): Promise<number[]> {
    const { chapterName, url } = chapter
    const { onProgress, mangaUrl, scrollStep, scrollDelay, fastScrollDurationMs } = this.options
    const chapterPage = await toomicsBrowser.new_page()
    if (!chapterPage) throw new Error(`${chapterName} 无法创建章节页面`)
    let keepPageForDebugging = false

    try {
      onProgress?.message(`正在下载章节: ${chapterName}`)
      const viewerUrl = `${url}/viewer/S`
      const response = await chapterPage.goto(viewerUrl, {
        waitUntil: 'networkidle2',
        timeout: 60_000,
        referer: mangaUrl,
      })
      if (response && !response.ok()) {
        throw new Error(`${chapterName} 章节页请求失败 (HTTP ${response.status()})`)
      }
      await toomicsBrowser.save_cookie()

      if (!cache) {
        write_log(`[chapter download] ${chapterName} 足迹模式浏览`)
        onProgress?.message(`足迹浏览: ${chapterName}`)
        await chapterPage.mouse.move(1000, 1000)
        await fastScroll(chapterPage, fastScrollDurationMs, scrollStep, scrollDelay)
        await randomMouseMove(chapterPage)
        onProgress?.report(`${chapterName} 足迹浏览完成`)
        return []
      }

      // 首次下载通过阅读器触发懒加载，续传直接检查已缓存页和缺失页。
      if (!cache.hasSavedImages()) await this.loadViewerImages(chapterPage)
      const images = await this.readViewerImages(chapterPage)
      const forbiddenImages = toomicsBrowser.image403Count
      if (images.length > 10 && forbiddenImages > images.length * 0.5) {
        const message = `[cookie] ${chapterName} 图片 403 占比过高 (${forbiddenImages}/${images.length})，判定 cookie 已过期`
        try {
          toomicsBrowser.remove_saved_cookie()
        } catch (error) {
          write_log(`[cookie] 清除过期 cookie 文件失败: ${error}`)
        }
        throw Object.assign(new TaskAbortError(message), { debugPage: chapterPage })
      }
      if (images.length === 0) {
        const message = `${chapterName} 章节图片列表为空，请检查登录和页面状态后重试`
        throw Object.assign(new TaskAbortError(message), { debugPage: chapterPage })
      }
      if (
        images.some(
          (image, index) => image.index !== index || image.isLast !== (index === images.length - 1)
        )
      ) {
        throw new Error(`${chapterName} 章节图片页码不连续或缺少末页标记，等待重试`)
      }

      cache.prepare(images.map((image) => image.url))
      onProgress?.message(`正在保存 ${chapterName} 图片 (共 ${images.length} 张)`)
      const missingPages: number[] = []
      for (const { index, url: imageUrl } of images) {
        if (cache.hasImage(index)) continue

        let buffer: Buffer | null = toomicsBrowser.buffs[imageUrl]
        if (imageUrl && (!buffer || buffer.length < minimumPageSize)) {
          buffer = await this.downloadImageDirectly(imageUrl, url)
        }
        if (buffer && buffer.length >= minimumPageSize) {
          cache.saveImage(index, buffer)
        } else {
          missingPages.push(index + 1)
        }
      }
      return missingPages
    } catch (error) {
      keepPageForDebugging = error instanceof TaskAbortError
      throw error
    } finally {
      if (!keepPageForDebugging) await chapterPage.close().catch(() => {})
      toomicsBrowser.clear_buffs()
    }
  }

  private async loadViewerImages(page: Page): Promise<void> {
    await page.mouse.move(1000, 1000)
    await humanScroll({
      page,
      scrollStep: this.options.scrollStep,
      scrollDelay: this.options.scrollDelay,
    })
    await randomMouseMove(page)
    await page
      .waitForFunction(
        () => {
          const doc = (globalThis as any).document
          const win = (globalThis as any).window
          const images = doc.querySelectorAll('#viewer-img img.lazy')
          for (const image of images) {
            const rect = image.getBoundingClientRect()
            if (rect.bottom > 0 && rect.top < win.innerHeight) {
              const status = image.getAttribute('data-ll-status')
              if (status === 'loaded' || status === 'error') continue
              if (image.getAttribute('src')?.startsWith('data:image')) return false
            }
          }
          return true
        },
        { timeout: 30_000 }
      )
      .catch(() => {})
  }

  private async readViewerImages(page: Page): Promise<ViewerImage[]> {
    return await page.evaluate(() => {
      const doc = (globalThis as any).document
      const elements = doc.querySelectorAll('#viewer-img img[id^="set_image_"]')
      return Array.from(elements, (image: any) => {
        const src = image.getAttribute('src') || ''
        const source = !src || src.startsWith('data:image') ? image.getAttribute('data-src') : src
        let url = ''
        if (source) {
          const resolved = new URL(source, doc.baseURI)
          if (resolved.protocol === 'https:' || resolved.protocol === 'http:') url = resolved.href
        }
        return {
          index: Number(image.id.slice('set_image_'.length)),
          url,
          isLast: image.classList.contains('last_image'),
        }
      })
    })
  }

  /** 使用阅读页会话直接补抓浏览器缓冲区中缺失的图片。 */
  private async downloadImageDirectly(imageUrl: string, referer: string): Promise<Buffer | null> {
    const page = await toomicsBrowser.new_page()
    if (!page) return null

    try {
      await page.setExtraHTTPHeaders({
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        'Sec-Fetch-Dest': 'image',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Site': 'same-site',
      })
      const response = await page.goto(imageUrl, {
        waitUntil: 'networkidle2',
        timeout: 30_000,
        referer,
      })
      if (!response?.ok()) return null

      const type = response.headers()['content-type']?.split(';')[0].trim().toLowerCase()
      if (type && !type.startsWith('image/') && type !== 'application/octet-stream') return null

      const buffer = await response.buffer()
      await toomicsBrowser.save_cookie(false)
      return buffer
    } catch {
      return null
    } finally {
      await page.close().catch(() => {})
    }
  }
}
