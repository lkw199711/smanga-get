/**
 * Toomics 全站漫画扫描器
 *
 * 功能：禁图读取 Toomics 排行榜中漫画的名称、封面链接、简介和章节数，
 *       将漫画保存到 SQLite 目录，并缓存封面图片到本地磁盘。
 *
 * 数据流向：
 *   Toomics 排行榜页 → 页面 DOM 解析 → SQLite 漫画目录（增量合并）
 *                                     → coverCache 目录（封面图片）
 *                                     → mangaTask 队列（触发后续下载任务）
 */

import { toomicsBrowser, toomicsBrowserNoUser, UseBrowser } from '#api/browser'
import fs from 'fs'
import path from 'node:path'
import { get_config, dataRoot, write_log } from '#utils/index'
import { ignoreMissingFile, pathExists } from '#utils/async-file'
import { fastScroll } from '#utils/human'
import { toomicsCoverFile } from '#services/source-manga-catalog'
import { publishToomicsScan } from '#services/toomics-catalog-scan'
import { positiveMangaId } from '#utils/source-manga-identity'
import type { Page } from 'rebrowser-puppeteer'
import { saveToomicsMetadataImages, toomicsImageUrl } from './toomics/metadata-images.js'

/** 从排行榜页面解析出的单部漫画信息 */
interface MangaInfo {
  website: string
  name: string
  url: string
  id: number
  cover: string
  covers: string[]
  describe: string
  chapterCount: number
  /** 是否成人内容（页面标注 18+） */
  audlt: boolean
  /** 是否已完结（页面标注 End）—— 注意：字段名拼写为历史遗留，跨多文件保持一致 */
  finsihed: boolean
}

export default class ToomicsAll {
  private langTag: string = 'tc'            // 语言标签，默认繁体中文
  private coverPath: string = path.join(dataRoot, 'data', 'toomics-covers')  // 封面图片缓存目录
  private scrollStep: number = 400          // 人类化滚动步长（像素）
  private scrollDelay: number = 500         // 人类化滚动延迟（毫秒）
  private browser: UseBrowser               // 浏览器实例（根据 nouser 选择有/无用户版本）
  private onProgress?: any

  constructor(langTag = 'tc', nouser = false, onProgress?: any) {
    this.langTag = langTag || 'tc'
    const config = get_config('toomics') ?? {}
    if (config.scrollStep) this.scrollStep = config.scrollStep
    if (config.scrollDelay) this.scrollDelay = config.scrollDelay
    this.coverPath = config.coverCache || this.coverPath
    this.browser = nouser ? toomicsBrowserNoUser : toomicsBrowser
    this.onProgress = onProgress
  }

  /**
   * 主入口：执行完整的排行榜扫描流程
   *
   * 步骤：
   *   1. 初始化浏览器并加载 cookie
   *   2. 打开排行榜页面，切换成人模式
   *   3. 从 DOM 提取漫画列表和封面链接，必要时禁图滚动补齐列表
   *   5. 保存原始快照
   *   6. 下载缺失或更换地址的封面
   *   7. 更新 SQLite 漫画目录，并按原有条件加入下载队列
   */
  async start() {
    write_log('[toomics all] 开始扫描所有漫画')

    // 检查当日快照
    const snapshotDir = path.join(dataRoot, 'data', 'snapshots', 'toomics')
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const snapshotFile = path.join(snapshotDir, `${today}-${this.langTag}-all.json`)

    if (await pathExists(snapshotFile)) {
      try {
        const snapshot = JSON.parse(await fs.promises.readFile(snapshotFile, 'utf-8'))
        const mangas = snapshot.mangas || []
        // 空快照（manga_count=0）必定是上次扫描失败产生的无效数据，丢弃并重新扫描
        if (mangas.length === 0) {
          await fs.promises.unlink(snapshotFile)
          write_log('[toomics all] 当日快照为空（上次扫描失败），删除并重新扫描')
        } else {
          mangas.sort(() => Math.random() - 0.5)
          await this.saveCovers(mangas)
          await publishToomicsScan(mangas, this.langTag, (await fs.promises.stat(snapshotFile)).mtime.toISOString(), this.coverPath)
          write_log(`[toomics all] 使用当日快照，${mangas.length} 部漫画（跳过浏览器扫描）`)
          return
        }
      } catch (error) {
        write_log(`[toomics all] 快照读取失败，重新扫描: ${error instanceof Error ? error.message : error}`)
      }
    }

    // Step 1: 浏览器初始化
    if (!this.browser.browser?.connected) {
      await this.browser.init()
    }
    if (!this.browser.browser) return

    await this.browser.get_cookie()

    // Step 2: 打开排行榜页面（使用 try/finally 确保 page 始终被关闭）
    const page = await this.browser.new_page()
    if (!page) return

    try {
      await this.loadRankingPage(page)

      let mangas = await this.extractMangaList(page)
      const previousCount = await this.previousRankingCount(snapshotDir, snapshotFile)
      if (!previousCount || mangas.length < previousCount || mangas.some(({ cover }) => !cover)) {
        await fastScroll(page, 20_000, this.scrollStep, this.scrollDelay)
        const afterScroll = await this.extractMangaList(page)
        const merged = new Map(mangas.map((manga) => [manga.id, manga]))
        for (const manga of afterScroll) {
          if (manga.cover || !merged.get(manga.id)?.cover) merged.set(manga.id, manga)
        }
        mangas = [...merged.values()]
      }

      // 扫描结果为空必定是页面加载失败（如 cookie 过期、网络异常等），
      // 不应写入快照，应直接抛错让任务调度层处理重试
      if (mangas.length === 0) {
        throw new Error('[toomics all] 扫描结果为空，可能 cookie 过期或页面加载异常')
      }

      // Step 5: 写入快照（直接写目标文件，避免 Docker 9p 跨文件系统 temp→rename 不可见问题）
      await fs.promises.mkdir(snapshotDir, { recursive: true })
      const snapshotData = {
        scan_date: today,
        lang_tag: this.langTag,
        manga_count: mangas.length,
        mangas,
      }
      await fs.promises.writeFile(snapshotFile, JSON.stringify(snapshotData, null, 2), 'utf-8')

      await this.saveCovers(mangas)
      await publishToomicsScan(mangas, this.langTag, (await fs.promises.stat(snapshotFile)).mtime.toISOString(), this.coverPath)

      write_log('[toomics all] 扫描完成，快照已保存')
      this.browser.clear_buffs()
    } finally {
      // 确保 page 在任何异常情况下都能被关闭，防止 Chromium 内存泄漏
      await page.close().catch(() => {})
    }
  }

  /**
   * 加载排行榜页面并完成前置准备（成人模式切换、cookie 保存）
   *
   * 流程：
   *   - 先访问 https://toomics.com/ 首页（模拟自然浏览入口，降低防爬拦截风险）
   *   - 再导航至 /{langTag}/webtoon/ranking 排行榜页
   *   - 等待列表容器 .list_wrap 渲染完成
   *   - 调用 Base.setDisplay('A', ...) 切换到成人模式（18+ 内容可见）
   *   - 保存 cookie 到磁盘，供后续任务复用
   */
  private async loadRankingPage(page: Page) {
    const rankingUrl = `https://toomics.com/${this.langTag}/webtoon/ranking`
    const referer = `https://toomics.com/${this.langTag}/`

    // 先访问首页，建立可信的浏览会话，再跳转到排行榜
    this.browser.block_images_on_page(page)
    await page
      .goto('https://toomics.com/', { waitUntil: 'networkidle2' })
      .catch(() => {})

    await page
      .goto(rankingUrl, { waitUntil: 'networkidle2', referer })
      .catch(() => {})

    // 切换成人模式：调用站点全局对象 Base.setDisplay('A', path)
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {}),
      page.evaluate(() => {
        const Base = (globalThis as any).Base
        const location = (globalThis as any).location
        Base.setDisplay('A', location.pathname)
      }).catch(() => {}),
    ])
    await page.waitForSelector('.list_wrap li h4').catch(() => {})

    // 保存 cookie，供后续下载任务复用（避免重复登录）
    await this.browser.save_cookie()
  }

  /**
   * 从排行榜页面 DOM 中提取所有漫画的基本信息
   *
   * 页面结构（简化）：
   *   <div class="list_wrap">
   *     <ul>
   *       <li>
   *         <a href="/sc/webtoon/detail/toon-12345">...</a>
   *         <h4>漫画名称</h4>
   *         <img src="https://...cover.jpg" />
   *         <span class="text">简介...</span>
   *         <span class="section_remai">共 120 话</span>
   *         ...18+ / End 标记...
   *       </li>
   *       ...
   *     </ul>
   *   </div>
   */
  private async extractMangaList(page: Page): Promise<MangaInfo[]> {
    const rows = await page.evaluate(() => {
      const doc = (globalThis as any).document

      const lis = doc.querySelectorAll('.list_wrap li')
      return Array.from(lis).map((li: any) => {
        const website = 'toomics'
        const name = li.querySelector('h4')?.innerText.trim()
        const url = li.querySelector('a[href]')?.href || ''
        const id = Number(url.match(/(?:\/|toon-)(\d+)\/?(?:[?#].*)?$/)?.[1])
        const image = li.querySelector('img')
        const sources = ['data-src', 'data-original', 'src', 'data-srcset', 'srcset'].map((attribute) =>
          image?.getAttribute(attribute)?.trim().split(/\s+|,\s+/)[0] as string | undefined
        )
        const describe = li.querySelector('.text')?.innerHTML
        // 检测页面中的成人标记（18+ 图标或文字）
        const audlt = /18\+/.test(li.innerHTML)
        // 检测完结标记（End 图标或文字）
        const finsihed = /End/.test(li.innerHTML)
        // 章节数：格式通常为 "共 120 话" 或 "120/120"，取最后一个数字
        let chapterCount = li.querySelector('.section_remai')?.innerText.trim() || ''
        chapterCount = chapterCount.split('/')[1] || chapterCount.split('/')[0]

        return {
          website,
          name,
          url,
          id,
          sources,
          describe,
          chapterCount: parseFloat(chapterCount) || 0,
          audlt,
          finsihed,
        }
      })
    })
    const referer = `https://toomics.com/${this.langTag}/webtoon/ranking`
    return rows.filter(({ id, name }) => positiveMangaId(id) && name).map(({ sources, ...manga }) => {
      const cover = sources.map((source) => toomicsImageUrl(source, referer)).find(Boolean) || ''
      return { ...manga, cover, covers: cover ? [cover] : [] }
    })
  }

  private async previousRankingCount(directory: string, today: string) {
    const files = await fs.promises.readdir(directory).catch(ignoreMissingFile) ?? []
    const previous = files.sort().reverse().find((file) =>
      file.endsWith(`-${this.langTag}-all.json`) && file !== path.basename(today)
    )
    if (!previous) return 0
    try {
      const snapshot = JSON.parse(await fs.promises.readFile(path.join(directory, previous), 'utf8'))
      return Array.isArray(snapshot.mangas) ? snapshot.mangas.length : 0
    } catch {
      return 0
    }
  }

  private async saveCovers(mangas: MangaInfo[]) {
    const referer = `https://toomics.com/${this.langTag}/webtoon/ranking`
    const images = mangas.flatMap((manga) => {
      const id = positiveMangaId(manga.id)
      const url = toomicsImageUrl(manga.cover, referer)
      const file = id && url && toomicsCoverFile(this.coverPath, this.langTag, id, url)
      return file ? [{ file, url, current: true }] : []
    })
    const result = await saveToomicsMetadataImages(this.browser, images, referer)
    write_log(`[toomics all] 封面缓存 ${result.local}，HTTP ${result.http}，页签 ${result.browser}，待补 ${result.failed}`)
  }
}
