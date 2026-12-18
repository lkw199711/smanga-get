import fs from 'node:fs/promises'
import path from 'node:path'
import { toomicsBrowser } from '#api/browser'
import { toomicsCoverCandidates } from '#services/source-manga-catalog'
import { storage } from '#services/storage-client'
import { ignoreMissingFile, writeFileAtomically } from '#utils/async-file'
import { preserveChapterImageCounts, saveMangaMetadata } from '#utils/chapter-meta'
import { fastScroll } from '#utils/human'
import { dataRoot, delay, get_config, make_can_be_floder, TaskSkipError, write_log } from '#utils/index'
import { ToomicsBrowserSession } from './browser-session.js'
import { saveToomicsMetadataImages, toomicsImageUrl, type ToomicsMetadataImage } from './metadata-images.js'

export interface ToomicsMeta {
  title: string
  author: string
  finished: boolean
  audlt: boolean
  describe: string
  banner: string
  cover: string
  bannerBackground: string
  publishDate?: string
  chapters?: ToomicsChapter[]
  covers?: string[]
  banners?: string[]
  bannerBackgrounds?: string[]
}

export interface ToomicsChapter {
  name: string
  cover: string
  date: string
  url: string
  isFree: boolean
  imageCount?: number
}

function readImageTag(tag: string | undefined, referer: string) {
  if (!tag) return ''
  for (const attribute of ['data-src', 'data-original', 'srcset', 'src']) {
    const value = tag.match(new RegExp(`\\s${attribute}="([^"]+)"`, 'i'))?.[1]
    const url = toomicsImageUrl(value?.trim().split(/\s+|,\s+/)[0], referer)
    if (url) return url
  }
  return ''
}

function readHeaderImage(html: string, marker: string, referer: string) {
  const tag = html.split(`<!-- ${marker} -->`)[1]?.match(/^\s*(<(?:img|source)\b[^>]*>)/i)?.[1]
  return readImageTag(tag, referer)
}

function parseChapters(html: string, referer: string): ToomicsChapter[] {
  const boxes = html.match(/(?<=normal_ep).+?(?=<\/li>)/gs) || []
  return boxes.flatMap((box) => {
    const index = box.match(/(?<=small>)[^<]+/s)?.[0].trim() || ''
    const subName = box.match(/(?<=strong.+?>)[^<]+/s)?.[0].trim()
      || box.match(/(?<=Up<\/span>)[^<]+/s)?.[0].trim() || ''
    const chapterPath = box.match(/\/(sc|tc|en)\/webtoon\/detail[^']+/)?.[0]
    if (!chapterPath) return []
    const cover = readImageTag(box.match(/<img\b[^>]*>/i)?.[0], referer)
    const date = box.match(/(?<=text-muted">)[^<]+/s)?.[0] || ''
    const isFree = box.match(/(?<=class="label.+">)[^<]+/s)?.[0] === '免费'
    return [{ name: index + ' ' + subName, cover, date, url: new URL(chapterPath, 'https://toomics.com').href, isFree }]
  })
}

async function readMetadataFile<T>(file: string, invalid?: T): Promise<T | undefined> {
  const data = await fs.readFile(file, 'utf8').catch(ignoreMissingFile)
  if (data === undefined) return
  try {
    return (JSON.parse(data) as T | null) ?? invalid
  } catch {
    return invalid
  }
}

function appendImageHistory(previous: string[] | undefined, observed: string[]) {
  const history = Array.isArray(previous) ? [...previous] : []
  for (const url of observed) if (url && !history.includes(url)) history.push(url)
  return history
}

export class ToomicsMetaFetcher {
  constructor(private opts: {
    langTag: string
    mangaId: number
    mangaName: string
    keepMangaFolder?: boolean
    downloadPath: string
    config: { coverCache?: string }
    adult: boolean
    scrollStep: number
    scrollDelay: number
    onProgress?: { message: (message: string) => void }
  }) {}

  async fetchMeta(): Promise<{ meta: ToomicsMeta; chapters: ToomicsChapter[]; mangaName: string }> {
    if (!toomicsBrowser.browser) throw new Error('浏览器未初始化')

    const { html, referer } = await this.getMetaHtml()
    const title = html.match(/(?<=<h2.+>)[^<]+/s)?.[0].trim() || ''
    const author = html.match(/(?<=mb-0 text-xs font-normal text-gray-300">)[^<]+/s)?.[0].trim() || ''
    const describe = html.match(/(?<=name="description" content=")[^"]+/s)?.[0] || ''
    const finishedTxt = html.match(/(?<=text-3xs font-bold text-gray-900">)[^<]+/s)?.[0].trim() || ''
    const chapters = parseChapters(html, referer)
    const observed: ToomicsMeta = {
      title, author, describe, audlt: this.opts.adult,
      finished: ['完结', '完結', 'End'].includes(finishedTxt),
      banner: readHeaderImage(html, 'pc', referer),
      cover: readHeaderImage(html, 'mobile', referer),
      bannerBackground: readHeaderImage(html, 'pc bg', referer),
    }
    if (!chapters.length) return { meta: observed, chapters, mangaName: this.opts.mangaName }

    const mangaName = this.opts.keepMangaFolder ? this.opts.mangaName : make_can_be_floder(title) || this.opts.mangaName
    const mangaFolder = path.join(this.opts.downloadPath, mangaName)
    const meta = await this.saveMetadata(observed, chapters, mangaFolder, referer)
    return { meta, chapters, mangaName }
  }

  private async saveMetadata(observed: ToomicsMeta, chapters: ToomicsChapter[], mangaFolder: string, referer: string) {
    const { mangaId, langTag } = this.opts
    const metaFolder = path.join(mangaFolder, '.smanga')
    const metaFile = path.join(metaFolder, 'meta.json')
    const sourceFile = path.join(metaFolder, 'image-sources.json')
    const [oldMeta, previousSources, catalog] = await Promise.all([
      readMetadataFile<ToomicsMeta>(metaFile),
      readMetadataFile<Record<string, string>>(sourceFile, {}),
      storage('getCatalogManga', 'toomics', mangaId, langTag),
    ])
    const knownCovers = catalog?.payload.covers
    const covers = appendImageHistory(oldMeta?.covers, Array.isArray(knownCovers)
      ? knownCovers.map((url) => typeof url === 'string' ? toomicsImageUrl(url, referer) : '')
      : [])
    const mainCover = toomicsImageUrl(catalog?.cover, referer) || observed.cover || oldMeta?.cover || ''
    const meta: ToomicsMeta = {
      ...oldMeta,
      ...observed,
      cover: observed.cover || oldMeta?.cover || '',
      banner: observed.banner || oldMeta?.banner || '',
      bannerBackground: observed.bannerBackground || oldMeta?.bannerBackground || '',
      publishDate: chapters[0].date,
      chapters: preserveChapterImageCounts(chapters, oldMeta?.chapters, 'url'),
      covers,
      banners: appendImageHistory(oldMeta?.banners, [observed.banner]),
      bannerBackgrounds: appendImageHistory(oldMeta?.bannerBackgrounds, [observed.bannerBackground]),
    }

    const sourceKey = (file: string) => path.relative(mangaFolder, file).split(path.sep).join('/')
    const savedUrls = new Map(Object.entries(previousSources ?? {}))
    const images: ToomicsMetadataImage[] = []
    const coverDirectories = new Set([
      get_config('toomics')?.coverCache || path.join(dataRoot, 'data', 'toomics-covers'),
      this.opts.config.coverCache,
    ])
    const coverCache = (url: string) => {
      const source = toomicsImageUrl(url, referer)
      if (!source) return []
      const basename = path.posix.basename(new URL(source).pathname)
      const legacyNameIsShared = [...covers, mainCover].some((candidate) => {
        const other = toomicsImageUrl(candidate, referer)
        return other && other !== source && path.posix.basename(new URL(other).pathname) === basename
      })
      return [...coverDirectories].flatMap((directory) => {
        const candidates = toomicsCoverCandidates(directory, langTag, mangaId, source)
        return legacyNameIsShared ? candidates.slice(0, -1) : candidates
      })
    }
    const addImage = (file: string, source: string, legacySource?: string, cachedFiles?: string[]) => {
      const url = toomicsImageUrl(source, referer)
      if (!url) return
      const key = sourceKey(file)
      // 老版本没有图片来源记录，首次运行从旧元数据迁移。
      const previous = toomicsImageUrl(legacySource, referer)
      if (!previousSources && previous) savedUrls.set(key, previous)
      images.push({ file, url, current: savedUrls.get(key) === url, cachedFiles })
    }
    const addHistory = (prefix: string, urls: string[], previous?: string[], fromCoverCache = false) => {
      urls.forEach((url, index) => {
        addImage(path.join(metaFolder, `${prefix}${index}.jpg`), url, previous?.[index], fromCoverCache ? coverCache(url) : undefined)
      })
    }

    addImage(path.join(metaFolder, 'cover.jpg'), mainCover, oldMeta?.covers?.at(-1) || oldMeta?.cover, coverCache(mainCover))
    addImage(path.join(metaFolder, 'banner.jpg'), meta.banner, oldMeta?.banner)
    addImage(path.join(metaFolder, 'bannerBackground.jpg'), meta.bannerBackground, oldMeta?.bannerBackground)
    addHistory('cover', covers, oldMeta?.covers, true)
    addHistory('banner', meta.banners ?? [], oldMeta?.banners)
    addHistory('bannerBackground', meta.bannerBackgrounds ?? [], oldMeta?.bannerBackgrounds)

    const previousChapters = new Map(Array.isArray(oldMeta?.chapters) ? oldMeta.chapters.map((chapter) => [chapter.url, chapter]) : [])
    for (const chapter of chapters) {
      const file = path.join(mangaFolder, make_can_be_floder(chapter.name) + '.jpg')
      const previous = previousChapters.get(chapter.url)
      const sameName = previous && make_can_be_floder(previous.name) === make_can_be_floder(chapter.name)
      addImage(file, chapter.cover, sameName ? previous.cover : undefined)
    }

    const result = await saveToomicsMetadataImages(toomicsBrowser, images, referer)
    for (const [file, url] of result.saved) savedUrls.set(sourceKey(file), url)
    // 先保存成功写入的图片来源，再发布最新观察到的元数据。
    const sources = Object.fromEntries(savedUrls)
    if (JSON.stringify(sources) !== JSON.stringify(previousSources)) {
      await fs.mkdir(metaFolder, { recursive: true })
      await writeFileAtomically(sourceFile, JSON.stringify(sources, null, 2))
    }
    if (JSON.stringify(meta) !== JSON.stringify(oldMeta)) await saveMangaMetadata(metaFile, meta)
    write_log(`[meta] ${meta.title || this.opts.mangaName} 图片缓存 ${result.local}，HTTP ${result.http}，页签 ${result.browser}，待补 ${result.failed}`)
    return meta
  }

  private async getMetaHtml() {
    const mangaUrl = `https://toomics.com/${this.opts.langTag}/webtoon/episode/toon/${this.opts.mangaId}`
    const metaPage = await toomicsBrowser.new_page()
    if (!metaPage) throw new Error('无法创建漫画详情页')
    toomicsBrowser.block_images_on_page(metaPage)
    let keepPage = false
    let mangaTakenDown = false
    const dialogListener = async (dialog: import('rebrowser-puppeteer').Dialog) => {
      const message = dialog.message()
      await dialog.dismiss().catch(() => {})
      if (message.includes('下架') || message.includes('合約中止')) mangaTakenDown = true
    }
    metaPage.on('dialog', dialogListener)

    try {
      await metaPage.setUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
      )
      await metaPage.goto(mangaUrl, {
        waitUntil: 'networkidle2', referer: `https://toomics.com/${this.opts.langTag}/webtoon/search`, timeout: 180_000,
      }).catch(() => {})
      await delay(1000)

      if (mangaTakenDown) throw new TaskSkipError('漫画已下架：' + this.opts.mangaName)
      await ToomicsBrowserSession.pauseIfMobileVerificationVisible(metaPage, mangaUrl, this.opts.mangaName, this.opts.onProgress)
      await toomicsBrowser.save_cookie()

      if (/ep\//.test(metaPage.url())) {
        await Promise.all([
          metaPage.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15_000 }).catch(() => {}),
          metaPage.locator('h1 a').click().catch(() => {}),
        ])
        if (mangaTakenDown) throw new TaskSkipError('漫画已下架：' + this.opts.mangaName)
        await ToomicsBrowserSession.pauseIfMobileVerificationVisible(metaPage, mangaUrl, this.opts.mangaName, this.opts.onProgress)
        await toomicsBrowser.save_cookie()
      }

      let html = await metaPage.content()
      let referer = /^https?:/.test(metaPage.url()) ? metaPage.url() : mangaUrl
      const visibleChapters = parseChapters(html, referer)
      if (!visibleChapters.length || visibleChapters.some((chapter) => !chapter.cover)) {
        await fastScroll(metaPage, 12_000, this.opts.scrollStep, this.opts.scrollDelay)
        html = await metaPage.content()
        referer = /^https?:/.test(metaPage.url()) ? metaPage.url() : mangaUrl
      }
      return { html, referer }
    } catch (error) {
      keepPage = Boolean((error as { debugPage?: unknown } | null)?.debugPage)
      throw error
    } finally {
      metaPage.off('dialog', dialogListener)
      if (!keepPage) await metaPage.close().catch(() => {})
    }
  }
}
