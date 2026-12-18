import { delay, isTaskPauseError, write_log, TaskAbortError } from '#utils/index'
import { randomMouseMove, fastScroll, randomDelay } from '#utils/human'
import { toomicsBrowser } from '#api/browser'
import {
  ChapterSourceError,
  ChapterUnavailableError,
  isUnavailableChapterStatus,
} from '#utils/chapter-repair'
import type { Page } from 'rebrowser-puppeteer'
import type { ChapterImageCountUpdate } from '#services/storage-operations'
import { isCompleteSmallChapterImage, minimumPageSize } from '../chapter-page-audit.js'
import { ToomicsChapterCache } from './chapter-cache.js'
import { hasCompleteToomicsImageList, readToomicsViewerImages } from './viewer.js'
import { ToomicsBrowserSession } from './browser-session.js'

export interface ChapterInfo {
  chapterName: string
  url: string
  downloadPath: string
  doNotDownload?: boolean
}

class ImageResponseError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

function readMilliseconds(value: unknown, fallback: number, minimum = 0): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= 2_147_483_647
    ? value
    : fallback
}

const defaultImageDelay = [1000, 2000] as const

export class ToomicsChapterDownloader {
  private readonly imageDelay: readonly [number, number]
  private readonly imageTimeout: number

  constructor(
    private options: {
      mangaUrl: string
      scrollStep: number
      scrollDelay: number
      maxRetry: number
      fastScrollDurationMs: number
      archiveRoot?: string
      imageRequestConfig?: {
        imageRequestDelayMinMs?: number
        imageRequestDelayMaxMs?: number
        imageRequestTimeoutMs?: number
      }
      onProgress?: { report: (message: string) => void; message: (message: string) => void }
    }
  ) {
    const { imageRequestConfig } = options
    const delayMin = readMilliseconds(imageRequestConfig?.imageRequestDelayMinMs, defaultImageDelay[0])
    const delayMax = readMilliseconds(imageRequestConfig?.imageRequestDelayMaxMs, defaultImageDelay[1])
    this.imageDelay = delayMin <= delayMax ? [delayMin, delayMax] : defaultImageDelay
    this.imageTimeout = readMilliseconds(imageRequestConfig?.imageRequestTimeoutMs, 30_000, 1)
  }

  async downloadChapter(
    chapter: ChapterInfo,
    metadata?: ChapterImageCountUpdate | ((imageCount: number) => void)
  ): Promise<number | undefined> {
    const { chapterName, url, downloadPath, doNotDownload } = chapter
    const cache = doNotDownload ? null : new ToomicsChapterCache(downloadPath, url)
    let failures: string[] = []

    for (let attempt = 0; attempt <= this.options.maxRetry; attempt++) {
      let result: Awaited<ReturnType<ToomicsChapterDownloader['downloadChapterOnce']>>
      try {
        result = await this.downloadChapterOnce(chapter, cache)
      } catch (error) {
        if (!(error instanceof ChapterSourceError) || error instanceof ChapterUnavailableError ||
            attempt === this.options.maxRetry) throw error
        write_log(`[chapter download] ${error.message}`)
        continue
      }
      const { missingPages } = result
      failures = result.failures
      if (missingPages.length === 0) {
        if (!cache) return

        await cache.publish(
          result.imageCount,
          typeof metadata === 'function' ? () => metadata(result.imageCount) : metadata,
          this.options.archiveRoot
        )
        write_log(`[chapter download] ${chapterName} 下载完成`)
        this.options.onProgress?.report(`${chapterName} 下载完成`)
        await delay(1000)
        return result.imageCount
      }

      write_log(`[chapter download] ${chapterName} 缺少第 ${missingPages.join('、')} 页`)
    }

    throw new ChapterSourceError(`${chapterName} 原图加载失败，已保留临时目录: ${failures.join('、')}`)
  }

  private async downloadChapterOnce(
    chapter: ChapterInfo,
    cache: ToomicsChapterCache | null
  ): Promise<{ imageCount: number; missingPages: number[]; failures: string[] }> {
    const { chapterName, url } = chapter
    const { onProgress, mangaUrl, scrollStep, scrollDelay, fastScrollDurationMs } = this.options
    const chapterPage = await toomicsBrowser.new_page()
    if (!chapterPage) throw new Error(`${chapterName} 无法创建章节页面`)
    toomicsBrowser.block_images_on_page(chapterPage)
    let imagePage: Page | undefined
    let keepPageForDebugging = false

    try {
      onProgress?.message(`正在下载章节: ${chapterName}`)
      const viewerUrl = `${url}/viewer/S`
      const response = await chapterPage
        .goto(viewerUrl, {
          waitUntil: cache ? 'domcontentloaded' : 'networkidle2',
          timeout: 60_000,
          referer: mangaUrl,
        })
        .catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error)
          throw new ChapterSourceError(`${chapterName} 章节页打开失败，${reason}`, { cause: error })
        })
      if (response && !response.ok()) {
        const status = response.status()
        if (isUnavailableChapterStatus(status)) {
          if (!cache) return { imageCount: 0, missingPages: [], failures: [] }
          throw new ChapterUnavailableError(viewerUrl, status)
        }
        if (status === 401 || status === 403) {
          throw Object.assign(new TaskAbortError(`${chapterName} 章节页访问受限 (HTTP ${status})`), {
            debugPage: chapterPage,
          })
        }
        throw new ChapterSourceError(`${chapterName} 章节页请求失败 (HTTP ${status})`)
      }
      await toomicsBrowser.save_cookie()

      if (!cache) {
        write_log(`[chapter download] ${chapterName} 足迹模式浏览`)
        onProgress?.message(`足迹浏览: ${chapterName}`)
        await chapterPage.mouse.move(1000, 1000)
        await fastScroll(chapterPage, fastScrollDurationMs, scrollStep, scrollDelay)
        await randomMouseMove(chapterPage)
        onProgress?.report(`${chapterName} 足迹浏览完成`)
        return { imageCount: 0, missingPages: [], failures: [] }
      }

      let images: Awaited<ReturnType<typeof readToomicsViewerImages>> = []
      const readImages = async () => {
        images = await readToomicsViewerImages(chapterPage)
        return hasCompleteToomicsImageList(images) && images.every((image) => image.url)
      }
      let hasAllLinks = await readImages()
      if (!hasAllLinks) {
        if (!images.length) await this.checkChapterAccess(chapterPage, viewerUrl, chapterName)
        // 先给阅读器脚本时间填入链接，仍不完整时再逐步滚动。
        const deadline = Date.now() + 1000
        while (!hasAllLinks && Date.now() < deadline) {
          await delay(100)
          hasAllLinks = await readImages()
        }
        if (!hasAllLinks) {
          await fastScroll(chapterPage, fastScrollDurationMs, scrollStep, scrollDelay, readImages)
        }
      }
      if (images.length === 0) {
        await this.checkChapterAccess(chapterPage, viewerUrl, chapterName)
        throw new ChapterSourceError(`${chapterName} 章节页未返回任何图片链接`)
      }
      if (!hasCompleteToomicsImageList(images)) {
        throw new ChapterSourceError(`${chapterName} 章节图片页码不连续或缺少末页标记`)
      }

      await cache.prepare(images.map((image) => image.url))
      onProgress?.message(`正在保存 ${chapterName} 图片 (共 ${images.length} 张)`)
      const missingPages: number[] = []
      const failures: string[] = []
      let requestedImages = 0
      let forbiddenImages = 0
      let savedImage = false
      for (const { index, url: imageUrl, isLast } of images) {
        if (await cache.hasImage(index, isLast)) continue

        let buffer: Buffer | undefined
        let reason = '未找到原图链接'
        if (imageUrl) {
          try {
            imagePage ??= await this.openImageTab()
            requestedImages++
            buffer = await this.downloadImageDirectly(imagePage, imageUrl, url)
          } catch (error) {
            if (error instanceof ImageResponseError && error.status === 403) forbiddenImages++
            reason = error instanceof Error ? error.message : String(error)
          }
        }
        if (buffer) {
          if (buffer.length >= minimumPageSize || (isLast && await isCompleteSmallChapterImage(buffer))) {
            await cache.saveImage(index, buffer)
            savedImage = true
            continue
          }
          reason = isLast
            ? `末页响应仅 ${buffer.length} 字节，图片不完整或无法解码`
            : `响应仅 ${buffer.length} 字节，低于 ${minimumPageSize} 字节`
        }
        missingPages.push(index + 1)
        failures.push(`第 ${index + 1} 页 ${reason}`)
      }
      if (requestedImages > 10 && forbiddenImages > requestedImages * 0.5) {
        const message = `[cookie] ${chapterName} 图片 403 占比过高 (${forbiddenImages}/${requestedImages})，判定 cookie 已过期`
        await toomicsBrowser.remove_saved_cookie().catch((error) => {
          write_log(`[cookie] 清除过期 cookie 文件失败: ${error}`)
        })
        throw Object.assign(new TaskAbortError(message), { debugPage: chapterPage })
      }
      if (savedImage) {
        await toomicsBrowser.save_cookie(false).catch((error) => {
          write_log(`[cookie] 保存原图页签 cookie 失败: ${error}`)
        })
      }
      return { imageCount: images.length, missingPages, failures }
    } catch (error) {
      keepPageForDebugging = error instanceof TaskAbortError || isTaskPauseError(error)
      throw error
    } finally {
      await imagePage?.close().catch(() => {})
      if (!keepPageForDebugging) await chapterPage.close().catch(() => {})
      toomicsBrowser.clear_buffs()
    }
  }

  private async checkChapterAccess(page: Page, viewerUrl: string, chapterName: string) {
    await ToomicsBrowserSession.pauseIfMobileVerificationVisible(page, viewerUrl, chapterName)
    if (/\/(?:login|signin)(?:\/|$|[?#])/i.test(page.url?.() ?? viewerUrl)) {
      throw Object.assign(new TaskAbortError(`${chapterName} 章节页跳转到登录页`), { debugPage: page })
    }
  }

  private async openImageTab(): Promise<Page> {
    const page = await toomicsBrowser.new_page()
    if (!page) throw new Error('无法打开原图页签')

    try {
      await page.setExtraHTTPHeaders({
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        'Sec-Fetch-Dest': 'image',
        'Sec-Fetch-Mode': 'no-cors',
        'Sec-Fetch-Site': 'same-site',
      })
      return page
    } catch (error) {
      await page.close().catch(() => {})
      throw error
    }
  }

  /** 使用同一浏览器会话的独立页签，依次下载未缓存的原图。 */
  private async downloadImageDirectly(page: Page, imageUrl: string, referer: string): Promise<Buffer> {
    const [delayMin, delayMax] = this.imageDelay
    if (delayMax > 0) await randomDelay(delayMin, delayMax)
    const response = await page.goto(imageUrl, {
      waitUntil: 'load',
      timeout: this.imageTimeout,
      referer,
    })
    if (!response) throw new Error('未收到图片响应')
    if (!response.ok()) throw new ImageResponseError(response.status())

    const type = response.headers()['content-type']?.split(';')[0].trim().toLowerCase()
    if (type && !type.startsWith('image/') && type !== 'application/octet-stream') {
      throw new Error(`响应不是图片 (Content-Type: ${type})`)
    }
    return response.buffer()
  }
}
