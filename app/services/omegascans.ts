import {
  readJson,
  write_log,
  delay,
  copyFolder,
  readFailedChapters,
  chapterDownloadSuffix,
  TaskSkipError,
} from '#utils/index'
import { betweenChapterDelay } from '#utils/human'
import {
  ChapterSourceError,
  ChapterUnavailableError,
  findChapterRepairName,
  isUnavailableChapterStatus,
} from '#utils/chapter-repair'
import {
  preserveChapterImageCounts,
  saveMangaMetadata,
} from '#utils/chapter-meta'
import { zip_directory } from '#utils/zip'
import { publishChapterWithArchives } from './chapter-archive-repair.js'
import { minimumPageSize } from './chapter-page-audit.js'
import { get_config, make_can_be_floder } from '#utils/index'
import fs from 'node:fs'
import { chapterStorage, storage, stopAfterChapterFailureAsync } from '#services/storage-client'
import type { ChapterImageCountUpdate } from '#services/storage-operations'
import { tryIndexMangaMetaFile, recordChapterDownload } from '#api/manga'
import { omegascansBrowser } from '#api/browser'
import { ignoreMissingFile, pathExists, writeFileAtomically } from '#utils/async-file'
import path from 'node:path'

export default class OmegaScans {
  id: number = 0
  name: string = 'OmegaScans'
  mangaName: string = ''
  params: any
  mangaFolder: string = ''
  metaFolder: string = ''
  downloadPath: string = 'downloads/omegascans'
  compressPath: string = 'downloads/omegascans-compress'
  cookieFile: string = 'data/cookies/omegascans.json'
  meta: any = {}
  chapterCount: number = 0 // 可下载的章节数
  retry: number = 0 // 重试次数
  imageReTry: number = 0 // 图片下载重试次数
  mangaPage: any
  page: any // Puppeteer 页面对象
  mangaCompressPath: string
  mangaPath: string
  config: any
  private downloadChapterLimit: number = 0
  private e2eFastMode = false
  private onProgress?: {
    setTotal: (n: number) => void
    report: (msg: string) => void
    message: (msg: string) => void
    subProgress: (current: number, total: number) => void
  }
  constructor(params: any, onProgress?: any) {
    const config = get_config()?.omegascans || {}
    this.id = params.id || 0
    this.name = params.name || 'OmegaScans'
    if (!params.repairOnly) this.name = make_can_be_floder(this.name)
    this.mangaName = this.name
    this.params = params
    this.downloadPath = config.downloadPath
    this.compressPath = config.compressPath
    this.chapterCount = params.chapterCount || 0
    this.config = config
    this.downloadChapterLimit = Number(config?.downloadChapterLimit || 0)
    this.e2eFastMode = Boolean(config?.e2eFastMode)

    this.mangaFolder = path.join(this.downloadPath, this.name)
    this.metaFolder = path.join(this.downloadPath, this.name, '.smanga')
    this.mangaPath = path.join(this.downloadPath, this.name)
    this.mangaCompressPath = path.join(this.compressPath, this.name)
    if (onProgress) this.onProgress = onProgress
  }

  async start() {
    const repairs = await storage('pendingChapterRepairs', this.mangaFolder)
    const hasRepairs = repairs.size > 0
    const repairOnly = this.params.repairOnly === true
    const readyRepairs = repairOnly ? await storage('selectedChapterRepairs', this.mangaFolder, this.params.repairSelection) : new Set<string>()
    if (repairOnly ? readyRepairs.size === 0 : !(await this.check_update())) return

    await omegascansBrowser.ensureBrowser()
    this.page = await omegascansBrowser.new_page()
    if (!this.page) throw new Error('OmegaScans 浏览器页面创建失败')

    try {
      await this.get_meta()
    } catch (error) {
      if (!(error instanceof ChapterUnavailableError)) throw error
      for (const repairName of readyRepairs) {
        await storage('blockChapterRepair', path.join(this.mangaFolder, repairName), error.message)
      }
      throw new TaskSkipError(error.message)
    }

    const matchedRepairs = new Set<any>()
    const repairChapters: { chapter: any; repairName: string }[] = []
    for (const repairName of repairs) {
      // 旧归档可能保留小数点。先匹配原始话名，避免把 19.5 话误配给 195 话。
      const storedName = new Set([repairName])
      const exact = this.meta.chapters.filter((chapter: any) =>
        findChapterRepairName(storedName, chapter.sourceName ?? chapter.name)
      )
      const cleanedName = new Set([make_can_be_floder(repairName)])
      const candidates = exact.length
        ? exact
        : this.meta.chapters.filter((chapter: any) =>
            findChapterRepairName(cleanedName, chapter.name)
          )
      for (const chapter of candidates) matchedRepairs.add(chapter)
      if (!readyRepairs.has(repairName)) continue
      const repairPath = path.join(this.mangaFolder, repairName)
      if (candidates.length !== 1) {
        const reason = candidates.length ? '线上话名有歧义' : '线上章节列表未找到'
        await storage('blockChapterRepair', repairPath, reason)
        continue
      }
      const [chapter] = candidates
      if (chapter.price <= 0) repairChapters.push({ chapter, repairName })
      else await storage('blockChapterRepair', repairPath, '当前不可免费下载', this.getChapterUrl(chapter))
    }
    const chaptersToDownload = this.limitChaptersToDownload(this.meta.chapters)
    const validChapters = chaptersToDownload.filter((c: any) => c.price <= 0)
    // 进入下载循环前过滤本地已存在的章节，避免对已下载章节执行任何后置步骤
    const localChapterNames = repairOnly
      ? new Set<string>()
      : await storage('getLocalChapterNames', this.mangaFolder, this.mangaCompressPath)
    const newChapters = repairOnly
      ? []
      : validChapters.filter(
          (chapter: any) => !matchedRepairs.has(chapter) && !localChapterNames.has(chapter.name)
        )
    const pendingChapters = [
      ...newChapters.map((chapter: any) => ({ chapter, repairName: undefined })),
      ...repairChapters,
    ]
    if (readyRepairs.size > 0 && repairChapters.length === 0) {
      write_log(`[omegascans] ${this.name} 未找到可下载的待修复章节，保留修复标记`)
    }
    const paidCount = chaptersToDownload.length - validChapters.length
    const canArchiveSubscription = !repairOnly && !hasRepairs && this.meta.finished &&
      validChapters.length > 0 && chaptersToDownload.length === this.meta.chapters.length
    write_log(
      `[subscribe]${this.name} 章节共 ${chaptersToDownload.length}，付费跳过 ${paidCount}，待下载 ${newChapters.length}，待修复 ${repairChapters.length}`
    )
    this.onProgress?.setTotal(pendingChapters.length)
    if (pendingChapters.length === 0) {
      if (canArchiveSubscription) await storage('subscribe_archive', { website: this.params.website, id: this.params.id })
      return
    }

    await this.save_meta()
    // 只为本次真正需要下载的章节补封面，避免遍历历史章节并逐个发起网络请求。
    await this.download_chapter_covers(pendingChapters.map(({ chapter }) => chapter))

    // 先建立 manga_result，获取 mangaResultId 供逐章入库使用
    const metaFile = path.join(this.metaFolder, 'meta.json')
    const indexResult = await tryIndexMangaMetaFile(metaFile, {
      website: 'omegascans',
      source: 'download',
      sourcePath: this.mangaFolder,
    })
    const mangaResultId = indexResult?.indexId ?? 0

    let downloadedCount = 0
    for (const { chapter, repairName } of pendingChapters) {
      this.onProgress?.message(`正在下载章节: ${chapter.name}`)
      let downloaded = false
      try {
        downloaded = await this.download_chapter(
          chapter,
          { metaFile, chapter, key: 'id' },
          repairName
        )
      } catch (error) {
        const chapterName = repairName ?? make_can_be_floder(chapter.name)
        await stopAfterChapterFailureAsync(path.join(this.mangaFolder, chapterName), this.getChapterUrl(chapter), error, 'omegascans')
      }
      // 已下载章节被跳过时，不入库、不清缓存、不执行章节间延时，直接进入下一话
      if (!downloaded) {
        this.onProgress?.report(`${chapter.name} 已存在，跳过`)
        continue
      }
      downloadedCount++
      // 逐章入库：记录本次实际下载的章节
      if (mangaResultId > 0) {
        await recordChapterDownload(
          mangaResultId,
          {
            name: chapter.name,
            title: chapter.title,
            date: chapter.date,
            url: chapter.url,
            cover: chapter.cover,
            isFree: chapter.isFree,
            price: chapter.price,
            imageCount: chapter.imageCount,
          },
          downloadedCount
        ).catch(() => {})
      }
      this.onProgress?.report(`${chapter.name} 下载完成`)
      omegascansBrowser.clear_buffs() // 清除浏览器缓存
      await this.afterChapterDownload()
    }

    // 逐章入库已完成，manga_result 已在下载前建立，无需再调 tryIndexMangaMetaFile

    if (this.config?.autoCompress && !repairOnly) {
      await this.compress_manga()
    }

    if (canArchiveSubscription && downloadedCount === newChapters.length) {
      await storage('subscribe_archive', { website: this.params.website, id: this.params.id })
    }

  }

  private limitChaptersToDownload(chapters: any[]) {
    if (this.downloadChapterLimit <= 0) return chapters

    return chapters.slice(0, this.downloadChapterLimit)
  }

  private async afterChapterDownload() {
    if (this.e2eFastMode) return

    await betweenChapterDelay()
  }

  /**
   * @description 检查章节是否已存在于本地（章节目录非空或存在压缩包）
   */
  private async chapter_exists(chapterPath: string): Promise<boolean> {
    if (await storage('hasChapterRepair', chapterPath)) return false
    return storage('localChapterExists', this.mangaFolder, this.mangaCompressPath, path.basename(chapterPath))
  }

  /**
   * @description 检查是否有更新
   * @returns 是否有更新
   */
  async check_update() {
    const localChapterCount = await storage('countHandledOmegaChapters', this.mangaFolder, this.mangaCompressPath)

    // 检查是否有更新（本地已下载 >= 可下载章节数 → 无更新）
    if (localChapterCount < this.chapterCount) {
      return true
    }
    console.log(this.name, '已下载或已跳过章节数', localChapterCount, '可下载章节数', this.chapterCount)
    return false
  }

  private getChapterUrl(chapter: { slug: string }): string {
    return `https://omegascans.org/series/${this.meta.slug}/${chapter.slug}`
  }

  /**
   * @description 下载章节
   * @returns 是否实际执行了下载（本地已存在被跳过时返回 false）
   */
  async download_chapter(
    chapter: any,
    saveImageCount?: ChapterImageCountUpdate | ((imageCount: number) => void),
    repairName?: string
  ): Promise<boolean> {
    const chapterName = repairName ?? make_can_be_floder(chapter.name)
    const chapterFolder = path.join(this.mangaFolder, chapterName)

    // 已下载 跳过（双保险，外层循环已提前过滤）
    if (await this.chapter_exists(chapterFolder)) {
      return false
    }
    const chapterUrl = this.getChapterUrl(chapter)
    /*
        const [chapterHtml, error] = await axios.get(chapterUrl).then((res) => {
            return [res, null]
        }).catch((error: any) => {
            return [null, error];
        });
*/
    await this.page_open()
    // 章节页只读取 HTML，原图由 download_image 在独立页面下载。
    omegascansBrowser.block_images_on_page(this.page)
    const [response, pageError] = await this.page
      .goto(chapterUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 60 * 1000,
      })
      .then((response: { status(): number } | null) => [response, null])
      .catch((openError: any) => [null, openError])
    const chapterHtml = await this.page.content().catch(() => '')
    await omegascansBrowser.save_cookie()
    await this.page.close() // 关闭页面

    const status = response?.status?.()
    if (isUnavailableChapterStatus(status)) {
      this.retry = 0
      throw new ChapterUnavailableError(chapterUrl, status)
    }

    if (pageError || (status !== undefined && status >= 400)) {
      write_log(`[chapter download]章节页打开失败 ${chapter.name} from ${chapterUrl}`)
      this.retry++
      if (this.retry > 3) {
        this.retry = 0 // 重置重试次数
        const reason = pageError instanceof Error ? pageError.message : `HTTP ${status}`
        throw new ChapterSourceError(`章节页重试后仍打不开 ${chapterUrl}，${reason}`)
      }
      write_log(`[chapter download]重试第 ${this.retry} 次`)
      return await this.download_chapter(chapter, saveImageCount, repairName) // 重试下载
    }

    // page.goto 成功，不重置 retry（下面还有 HTML 匹配可能失败）

    // 提取章节图片：<img> 标签，src 指向 uploads 目录的 omegascans CDN 图片
    const imageUrls = [...chapterHtml.matchAll(/<img[^>]+src="([^"]+\/uploads\/[^"]+)"/g)].map(
      (m) => m[1]
    )

    // 兼容旧格式：<link rel="preload" as="image">
    if (imageUrls.length === 0) {
      const preloadUrls = [
        ...chapterHtml.matchAll(/<link[^>]*rel="preload"[^>]*as="image"[^>]*href="([^"]+)"[^>]*>/g),
      ].map((m) => m[1])
      imageUrls.push(...preloadUrls)
    }

    if (imageUrls.length === 0) {
      write_log(
        `[chapter download]HTML结构不匹配 ${chapter.name}，前2000字符: ${String(chapterHtml).substring(0, 2000)}`
      )
      write_log(`[chapter download]章节页打开失败 ${chapter.name} from ${chapterUrl}`)
      this.retry++
      if (this.retry > 3) {
        this.retry = 0 // 重置重试次数
        throw new ChapterUnavailableError(chapterUrl)
      }
      write_log(`[chapter download]重试第 ${this.retry} 次`)
      return await this.download_chapter(chapter, saveImageCount, repairName) // 重试下载
    }
    this.retry = 0
    const downloadingFolder = `${chapterFolder}${chapterDownloadSuffix}`
    const imageFolder = path.join(downloadingFolder, 'images')
    const manifestPath = path.join(downloadingFolder, 'image-urls.json')
    const manifest = JSON.stringify(imageUrls)
    // 图片按序号命名，只有章节图片列表一致时才续用缓存。
    const previousManifest = await fs.promises.readFile(manifestPath, 'utf-8').catch(ignoreMissingFile)
    if (previousManifest !== manifest) {
      await fs.promises.rm(imageFolder, { recursive: true, force: true })
      await fs.promises.mkdir(downloadingFolder, { recursive: true })
      await writeFileAtomically(manifestPath, manifest)
    }
    for (let i = 0; i < imageUrls.length; i++) {
      const imageUrl = imageUrls[i]
      const imageName = `${i.toString().padStart(5, '0')}.jpg`
      const imagePath = path.join(imageFolder, imageName)

      this.onProgress?.message(`正在下载章节: ${chapter.name} (${i + 1}/${imageUrls.length})`)

      const cachedImage = await fs.promises.stat(imagePath).catch(ignoreMissingFile)
      if (!cachedImage?.isFile() || cachedImage.size < minimumPageSize) {
        // 只有下载成功并重命名的文件才能在下次任务中作为缓存使用。
        const temporaryImagePath = path.join(downloadingFolder, `${imageName}.part`)
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await this.download_image(imageUrl, temporaryImagePath)
            const { size } = await fs.promises.stat(temporaryImagePath)
            if (size < minimumPageSize) {
              throw new ChapterSourceError(`${imageName} 原图仅 ${size} 字节，低于 ${minimumPageSize} 字节`)
            }
            await fs.promises.mkdir(imageFolder, { recursive: true })
            await fs.promises.rename(temporaryImagePath, imagePath)
            break
          } catch (error) {
            const message = `${this.name} ${chapter.name} 第 ${i + 1}/${imageUrls.length} 张图片下载失败`
            const reason = error instanceof Error ? error.message : String(error)
            write_log(`[chapter download]${message} (${attempt}/3): ${reason}`)
            if (error instanceof ChapterSourceError) {
              if (attempt < 3) continue
              omegascansBrowser.clear_buffs()
              throw new ChapterSourceError(`${message}，已保留临时目录: ${reason}`, { cause: error })
            }
            this.imageReTry++
            if (this.imageReTry >= 10) {
              this.imageReTry = 0
              write_log('[chapter download]图片累计失败次数过多，重置浏览器')
              await omegascansBrowser.close().catch(() => {})
            }
            if (attempt === 3) {
              omegascansBrowser.clear_buffs()
              throw new Error(`${message}，已保留临时目录，等待续传: ${reason}`, { cause: error })
            }
          }
        }
      }
      this.onProgress?.subProgress(i + 1, imageUrls.length)
    }

    if (await this.chapter_exists(chapterFolder)) return false
    const archiveOptions = { archiveRoot: this.compressPath, numbered: true }
    if (typeof saveImageCount === 'function') {
      await publishChapterWithArchives(imageFolder, chapterFolder, imageUrls.length,
        () => saveImageCount(imageUrls.length), archiveOptions)
    } else {
      await chapterStorage.publish(imageFolder, chapterFolder, imageUrls.length, saveImageCount, archiveOptions)
    }
    chapter.imageCount = imageUrls.length
    try {
      await fs.promises.rm(downloadingFolder, { recursive: true, force: true })
    } catch (error) {
      write_log(`[chapter download]${this.name} ${chapter.name} 临时目录清理失败: ${error}`)
    }
    write_log(`[chapter download]漫画 ${this.name} ${chapter.name} 章节下载完成 `)
    return true
  }

  async get_meta() {
    let meta: any = {}
    const manga = await storage('getCatalogManga', 'omegascans', this.id)
    const series = manga?.payload
    const slug = manga?.slug ?? this.params.series_slug
    if (typeof slug !== 'string' || !/^[\w-]+$/.test(slug)) {
      throw new Error(
        `未在 OmegaScans 目录中找到 id=${this.id} 的漫画链接，请先运行 omegascans-update 更新数据`
      )
    }

    meta.id = manga?.id ?? this.id
    meta.title = manga?.name ?? this.name
    meta.subTitle = series?.alternative_names
    meta.describe = series?.description
    meta.cover = series?.thumbnail
    meta.imageCount = series?.total_views
    meta.status = manga?.status ?? this.params.status
    meta.finished = meta.status === 'Completed'
    meta.rating = series?.rating
    meta.slug = slug
    /*
                const mangaPageHtml = await axios.get(`https://omegascans.org/series/${manga.series_slug}`).catch((error: any) => {
                    write_log(`[manga meta]漫画页打开失败 ${manga.title}`);
                    throw error; // 重新抛出错误以便上层处理
                })
        */
    await this.page_open()
    await this.page
      .goto(`https://omegascans.org/series/${slug}`, {
        waitUntil: 'domcontentloaded',
        timeout: 40 * 1000,
      })
      .catch((error: any) => {
        write_log(`[manga meta]漫画页打开失败 ${meta.title}`)
        throw error // 重新抛出错误以便上层处理
      })
    const mangaPageHtml = await this.page.content()
    await omegascansBrowser.save_cookie()
    await this.page.close() // 关闭页面

    const tagsHtml = mangaPageHtml.match(
      /<div class=\"flex flex-row flex-wrap gap-2\">([\s\S]*?)<\/div>/s
    )?.[0]
    const tags = tagsHtml?.match(/(?<=<span[^>]+>)[^<]+/gs)
    meta.tags = tags ? tags.map((tag: string) => tag.trim()) : []
    /*
                const chaptersResponse = await axios.get('https://api.omegascans.org/chapter/query', {
                    params: {
                        page: 1,
                        perPage: 999, // 获取所有章节
                        series_id: manga.id,
                    },
                }).catch((error: any) => {
                    write_log(`[manga meta]章节列表获取失败 ${manga.title}`);
                    throw error; // 重新抛出错误以便上层处理
                })
        */
    await this.page_open() // 确保页面已打开
    const chapterListUrl = `https://api.omegascans.org/chapter/query?page=1&perPage=999&series_id=${meta.id}`
    const response = await this.page
      .goto(chapterListUrl, {
        waitUntil: 'domcontentloaded',
      })
      .catch((error: any) => {
        write_log(`[manga meta]章节列表获取失败 ${meta.title}`)
        throw error // 重新抛出错误以便上层处理
      })
    await omegascansBrowser.save_cookie()
    const chaptersResponse = await this.page.content()
    await this.page.close() // 关闭页面
    const status = response?.status?.()
    if (isUnavailableChapterStatus(status)) throw new ChapterUnavailableError(chapterListUrl, status)
    const chapterTxt = chaptersResponse.match(/\{.*\}/s)?.[0]
    const chaptersData = JSON.parse(chapterTxt)
    // console.log(chaptersData);
    // process.exit(0);

    let chapters = chaptersData.data.map((chapter: any) => {
      return {
        id: chapter.id,
        title: chapter.chapter_title,
        name: make_can_be_floder(chapter.chapter_name),
        sourceName: chapter.chapter_name,
        cover: chapter.chapter_thumbnail,
        slug: chapter.chapter_slug,
        price: chapter.price,
        createdAt: chapter.created_at,
      }
    })

    // 章节升序排序
    chapters.sort((a: any, b: any) => {
      const indexA = a.name?.match(/\d+(?:\.\d+)?/)?.[0]
      const indexB = b.name?.match(/\d+(?:\.\d+)?/)?.[0]
      return Number.parseFloat(indexA) - Number.parseFloat(indexB)
    })
    if ((await storage('pendingChapterRepairs', this.mangaFolder)).size === 0) {
      chapters = this.limitChaptersToDownload(chapters)
    }

    meta.chapters = chapters
    this.meta = meta
  }

  private async save_meta() {
    const { meta } = this
    const metaJsonPath = path.join(this.metaFolder, 'meta.json')
    const existingMeta = await pathExists(metaJsonPath) ? await readJson(metaJsonPath) : null
    const storedChapters = preserveChapterImageCounts(meta.chapters, existingMeta?.chapters, 'id')
    if (
      !existingMeta ||
      !existingMeta.chapters ||
      existingMeta.chapters.length < storedChapters.length
    ) {
      await saveMangaMetadata(metaJsonPath, { ...meta, chapters: storedChapters })
    }

    // 下载漫画封面
    const coverPath = path.join(this.metaFolder, 'cover.jpg')
    if (!(await pathExists(coverPath))) {
      if (!meta.cover) {
        write_log(`[manga cover]漫画 ${meta.title}，没有封面链接`)
        return
      } else {
        await this.download_image(meta.cover, coverPath).catch(() => {
          write_log(`[manga cover]封面下载失败 ${meta.title}`)
        })
      }
    }
  }

  private async download_chapter_covers(chapters: any[]) {
    for (const chapter of chapters) {
      const chapterCover = path.join(this.mangaFolder, chapter.name + '.jpg')
      const compressChapterCover = path.join(
        this.compressPath,
        this.mangaName,
        chapter.name + '.jpg'
      )
      const metaCacheChapterCover = path.join(
        'C:',
        '12manga-meta-cache',
        this.mangaName,
        chapter.name + '.jpg'
      )
      const metaChapterCover = path.join(
        'C:',
        '12manga-meta',
        this.mangaName,
        chapter.name + '.jpg'
      )

      if (await pathExists(metaCacheChapterCover)) continue
      if (await pathExists(metaChapterCover)) continue

      if (await pathExists(compressChapterCover)) continue
      if (!(await pathExists(chapterCover))) {
        if (!chapter.cover) {
          write_log(`[manga cover]漫画 ${this.meta.title}, 章节 ${chapter.name}，没有封面链接`)
          continue
        } else {
          await this.download_image(chapter.cover, chapterCover).catch(() => {
            write_log(`[chapter cover]章节封面下载失败 ${chapter.name}`)
          })
        }
      }
    }
  }

  async page_open() {
    await omegascansBrowser.ensureBrowser()
    if (!this.page || this.page.isClosed()) {
      this.page = await omegascansBrowser.new_page()
      if (!this.page) throw new Error('OmegaScans 浏览器页面创建失败')
    }
  }

  async download_image(url: string, filePath: string) {
    url = url.replace(/ /g, '%20') // 替换空格为%20
    await this.page_open()
    const page = this.page

    try {
      let buffer: Buffer
      try {
        // 直接导航时图片是主帧响应，需从 goto 的返回值读取图片数据。
        const response = await page.goto(url, {
          waitUntil: 'networkidle2',
          timeout: 60 * 1000,
        })
        if (!response) throw new Error('未收到图片响应')
        if (!response.ok()) throw new Error(`HTTP ${response.status()}`)

        const contentType = response.headers()['content-type']?.split(';')[0].trim().toLowerCase()
        if (
          contentType &&
          !contentType.startsWith('image/') &&
          contentType !== 'application/octet-stream'
        ) {
          throw new Error(`响应不是图片 (Content-Type: ${contentType})`)
        }

        if (!this.e2eFastMode) await delay(1000)
        buffer = await response.buffer()
        if (!buffer.length) throw new Error('图片响应为空')
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new ChapterSourceError(`原图加载失败 ${url}，${reason}`, { cause: error })
      }
      await fs.promises.writeFile(filePath, buffer)
    } finally {
      await page.close().catch(() => {})
    }
  }

  async compress_manga() {
    // 复制元数据
    await copyFolder(this.metaFolder, path.join(this.mangaCompressPath, '.smanga'))
    const archived = new Set(
      (await fs.promises.readdir(this.mangaCompressPath, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && /\.zip$/i.test(entry.name))
        .map((entry) => entry.name.slice(0, -4))
    )
    const chapters = await fs.promises.readdir(this.mangaPath)
    const repairs = await storage('pendingChapterRepairs', this.mangaPath)
    const failedChapters = await readFailedChapters()
    for (const chapter of chapters) {
      const fullPath = path.join(this.mangaPath, chapter)
      if (chapter.startsWith('.') || chapter.endsWith(chapterDownloadSuffix)) continue
      if (repairs.has(chapter)) continue
      if (failedChapters.includes(chapter)) continue
      if (!(await fs.promises.stat(fullPath)).isDirectory()) {
        // 不是文件夹 直接复制
        const targetFile = path.join(this.mangaCompressPath, chapter)
        await fs.promises.copyFile(fullPath, targetFile)
      } else {
        // 是文件夹 压缩
        const files = await fs.promises.readdir(fullPath)
        if (files.length === 0) {
          // 空文件夹，删除并跳过
          await fs.promises.rmdir(fullPath)
          write_log(`[compress] 章节 ${chapter} 为空，跳过压缩并删除空目录`)
          continue
        }
        const compressChapterName = path.join(this.mangaCompressPath, chapter + '.zip')
        if (archived.has(chapter) || await pathExists(compressChapterName)) continue
        await zip_directory(fullPath, compressChapterName)
      }
    }
  }
}
