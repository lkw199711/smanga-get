import * as fs from 'fs'
import { downloadImage } from '#api/bilibili'
import { subsribeType } from '#type/index.js'
import { delay, saveBase64Image, write_log, get_config, make_can_be_floder } from '#utils/index'
import { closeChromium, recordTaskCookieSave } from '#api/browser'
import { betweenChapterDelay } from '#utils/human'
import puppeteer from 'rebrowser-puppeteer'
import path from 'path'
import { subscribe_remove } from '#api/subsribe'
import { tryIndexMangaMetaFile, recordChapterDownload } from '#api/manga'

type chapterType = {
    targetId: number
    title: string
    ord: number
    payMode: boolean
    payGold: number
    isLocked: boolean
    isFree: boolean
    cover: string
    publishDate: string
    size: number
    count: number
}

function readCookieFile(cookieFile: string) {
    const cookieText = fs.readFileSync(cookieFile, 'utf-8').trim()
    if (!cookieText) return []

    const cookies = JSON.parse(cookieText)
    return Array.isArray(cookies) ? cookies : []
}

export default class Bilibili {
    private domain = 'https://manga.bilibili.com'
    private website: string = 'bilibili'
    private mangaId: number
    private mangaName: string
    private mangaUrl: string = ''
    private downloadPath: string
    private downloadLockedMeta: boolean
    public browser: puppeteer.Browser | null = null
    private page: puppeteer.Page | null = null
    private chapterPage: puppeteer.Page | null = null
    private meta: any = null
    private metaUpdate: boolean = false
    private chapters: any = null
    private ComicDetailResponse: any = null
    private retry: number = 0
    private chapterPagesImages: (string | null)[][] = []
    private cookieFile: string
    private scrollStep: number
    private scrollDelay: number
    private onProgress?: { setTotal: (n: number) => void; report: (msg: string) => void; message: (msg: string) => void }
    constructor(params: subsribeType, onProgress?: any) {
        const config = get_config().bilibili
        this.mangaId = Number(params.id)
        this.mangaName = params.name
        this.downloadLockedMeta = config.downloadLockedMeta
        this.cookieFile = config?.cookieFile || 'data/cookies/bilibili-cookies.json'
        this.scrollStep = config?.scrollStep || 1000
        this.scrollDelay = config?.scrollDelay || 500
        this.downloadPath = path.join(config?.downloadPath || '', this.website);
        if (onProgress) this.onProgress = onProgress
    }

    /**
     * @description: 开始下载
     */
    async start() {
        try {
            await this.init()
            await this.download()
        } finally {
            const browser = this.browser
            this.browser = null
            this.page = null
            this.chapterPage = null
            if (browser) {
                await closeChromium(browser).catch((error) => {
                    write_log(`[bilibili] 关闭浏览器失败: ${error.message}`)
                })
            }
        }
    }

    private async download() {
        console.log(this.mangaName + ' 正在分析')

        if (!this.browser) return
        if (!this.page) return
        // 解析章节

        //https://manga.bilibili.com/detail/mc31006?from=manga_search
        this.mangaUrl = `${this.domain}/detail/mc${this.mangaId}`
        await this.page.goto(this.mangaUrl, { waitUntil: 'networkidle2', referer: this.domain, timeout: 60 * 1000 }).catch(() => { })
        await delay(1000)

        this.get_meta(this.ComicDetailResponse)
        // 等待获取元数据或timeout

        // 漫画名删除特殊字符
        const mangaName = make_can_be_floder(this.meta.title)
        // 创建元数据文件夹
        const metaFolder = `${this.downloadPath}/${mangaName}-smanga-info`
        if (!fs.existsSync(metaFolder)) await fs.promises.mkdir(metaFolder, { recursive: true })
        const metaFile = `${metaFolder}/meta.json`
        if (fs.existsSync(metaFile)) {
            const rawData = fs.readFileSync(metaFile, 'utf-8')
            const oldMetaData = JSON.parse(rawData)

            const oldChapterLength = oldMetaData.chapters.filter((item: any) => !item.isLocked).length
            const newChapterLength = this.chapters.filter((item: any) => !item.isLocked).length

            // 漫画已完结 并全部购买
            if (this.meta.finished === true && newChapterLength === this.chapters.length) {
                // 移除订阅链接
                subscribe_remove({ website: this.website, id: this.mangaId })
                console.log(this.mangaName + ' 已完结，已移除订阅链接')
            }

            // 检查封面是否更新
            if (this.meta.verticalCover !== oldMetaData.verticalCover) {

                let newNum = 0;
                while (oldMetaData['verticalCover' + newNum]) {
                    newNum++;
                }

                // 将就封面存为新建序号
                this.meta['verticalCover' + newNum] = oldMetaData.verticalCover
                fs.renameSync(`${metaFolder}/cover.jpg`, `${metaFolder}/cover${newNum}.jpg`)
                // 封面图
                await downloadImage(this.meta.horizontalCover, `${metaFolder}/horizontalCover.jpg`)
                await downloadImage(this.meta.squareCover, `${metaFolder}/squareCover.jpg`)
                await downloadImage(this.meta.verticalCover, `${metaFolder}/verticalCover.jpg`)
                await downloadImage(this.meta.verticalCover, `${metaFolder}/cover.jpg`)
                this.metaUpdate = true
            }

            // 章节更新
            if (oldChapterLength !== newChapterLength) {
                this.metaUpdate = true
            }

            if (this.metaUpdate) {
                await fs.writeFileSync(metaFile, JSON.stringify(this.meta, null, 2))
            } else {
                console.log(this.mangaName + ' 没有更新')
            }
        } else {
            // 写入元数据
            await fs.writeFileSync(metaFile, JSON.stringify(this.meta, null, 2))

            // 下载banner图
            const banners = this.meta.banners
            for (let i = 0; i < banners.length; i++) {
                const banner = banners[i]
                const localPath = `${metaFolder}/banner${i.toString().padStart(2, '0')}.jpg`
                await downloadImage(banner, localPath)
            }

            // 封面图
            await downloadImage(this.meta.horizontalCover, `${metaFolder}/horizontalCover.jpg`)
            await downloadImage(this.meta.squareCover, `${metaFolder}/squareCover.jpg`)
            await downloadImage(this.meta.verticalCover, `${metaFolder}/verticalCover.jpg`)
            await downloadImage(this.meta.verticalCover, `${metaFolder}/cover.jpg`)
        }

        // 下载章节（下载循环移到索引之前，只记录已下载章节）
        const chaptersToDownload = this.chapters.filter((c: chapterType) => !c.isLocked)
        this.onProgress?.setTotal(chaptersToDownload.length)

        // 先建立 manga_result，获取 mangaResultId 供逐章入库使用
        const indexResult = await tryIndexMangaMetaFile(metaFile, {
          website: this.website,
          source: 'download',
          sourcePath: `${this.downloadPath}/${mangaName}`,
        })
        const mangaResultId = indexResult?.indexId ?? 0

        for (let i = 0; i < this.chapters.length; i++) {
            const chapter = this.chapters[i]
            const chapterName = make_can_be_floder(chapter.title)
            const chapterFolder = `${this.downloadPath}/${mangaName}/${this.get_order(chapter.ord)} ${chapterName}`

            if (chapter.isLocked) {
                // 虽然未解锁 但是仍然下载封面 创建目录
                if (this.downloadLockedMeta && !fs.existsSync(chapterFolder)) {
                    await fs.promises.mkdir(chapterFolder, { recursive: true })
                    await downloadImage(chapter.cover, `${chapterFolder}.jpg`)
                }
                continue
            }


            // 已下载 跳过
            if (fs.existsSync(chapterFolder)) {
                const files = fs.readdirSync(chapterFolder)
                if (files.length > 0) continue
            } else {
                // 创建章节文件夹
                await fs.promises.mkdir(chapterFolder, { recursive: true })
            }

            // 下载封面
            if (!fs.existsSync(`${chapterFolder}.jpg`)) {
                await downloadImage(chapter.cover, `${chapterFolder}.jpg`)
            }

            // 下载章节
            if (this.meta.isPaginated) {
                this.onProgress?.message(`正在下载章节: ${chapter.title}`)
                await this.download_chapter_paged(chapter, chapterFolder)
                this.onProgress?.report(`${chapter.title} 下载完成`)
            } else {
                this.onProgress?.message(`正在下载章节: ${chapter.title}`)
                await this.download_chapter(chapter, chapterFolder)
                this.onProgress?.report(`${chapter.title} 下载完成`)
            }
            // 逐章入库：记录本次实际下载的章节
            if (mangaResultId > 0) {
              await recordChapterDownload(mangaResultId, { name: chapter.title, date: chapter.publishDate, cover: chapter.cover, isFree: chapter.isFree }, chapter.ord).catch(() => {})
            }
            await betweenChapterDelay()
        }

        // 逐章入库已在下载循环中完成，无需再调 tryIndexMangaMetaFile

        console.log(mangaName + ' 订阅完毕')
    }

    async init() {
        this.browser = await puppeteer.launch({
            headless: false,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--lang=zh-CN,zh',
            ],
            defaultViewport: {
                width: 1080,
                height: 1920,
            },
        });

        if (fs.existsSync(this.cookieFile)) {
            const cookies = readCookieFile(this.cookieFile);
            if (cookies.length) {
                await this.browser.setCookie(...cookies);
            }
        } else {
            // 示例：将字符串 "session=abc; user=123" 转为 Puppeteer 所需格式
            const cookieStr = process.env.BILIBILI_COOKIE || '';
            const cookies = cookieStr.trim() ? cookieStr.split(';').map(pair => {
                const [name, value] = pair.trim().split('=');
                return {
                    name: name,
                    value: value,
                    domain: '.bilibili.com', // 替换为目标网站主域名
                    path: '/',
                    secure: false,
                    sameParty: false,
                    httpOnly: false
                };
            }).filter((cookie) => cookie.name) : [];
            if (cookies.length) {
                await this.browser.setCookie(...cookies);
            }
        }

        await this.set_cookie()

        // 初始化漫画页
        this.page = await this.browser.newPage()
        this.page.on('response', async response => {
            if (/ComicDetail/.test(response.url())) {
                this.ComicDetailResponse = await response.json()
            }
        });

        // 初始化章节页
        let navigator: any;
        this.chapterPage = await this.browser.newPage()
        await this.chapterPage.setExtraHTTPHeaders({
            'Accept-Language': 'zh-CN,zh;q=0.9',
            'Accept-Encoding': 'gzip, deflate, br',
            'Sec-CH-UA-Platform': '"Windows"', // 新版指纹头‌:ml-citation{ref="3" data="citationList"}
            'Upgrade-Insecure-Requests': '1'
        });

        // 消除navigator.webdriver属性‌:ml-citation{ref="3" data="citationList"}
        await this.chapterPage.evaluateOnNewDocument(() => {
            Object.defineProperty(navigator, 'webdriver', {
                get: () => undefined
            });
        });

        // 覆盖plugins属性
        await this.chapterPage.evaluate(() => {
            Object.defineProperty(navigator, 'plugins', {
                get: () => [1, 2, 3] // 返回非空数组
            });
        });
    }

    /**
     * 下载章节
     * @param chapterId
     * @param downloadPath
     */
    async download_chapter(chapter: chapterType, downloadPath: string) {
        console.log(`${this.meta.title} 正在下载章节 ${this.get_order(chapter.ord)} ${chapter.title}`)
        //'https://manga.bilibili.com/mc31006/693731?from=manga_detail'
        if (!this.browser) return
        if (!this.chapterPage) return

        let document: any;

        const url = `${this.domain}/mc${this.mangaId}/${chapter.targetId}?from=manga_detail`

        await this.chapterPage.goto(url, { waitUntil: 'networkidle2', referer: this.mangaUrl }).catch(() => { })

        await this.set_cookie();

        await this.chapterPage.setViewport({ width: 1080, height: 1440 })

        await this.chapterPage.locator('.image-loaded').wait()

        await this.chapterPage.mouse.move(1100, 2200)

        await delay(1000)

        let scrollTop = -1;

        //.ps--active-y
        // 不断滚动 直到页面底部
        console.log('开始滚动页面,等待加载图片');
        const ps = await this.chapterPage.$('.ps--active-y');
        if (!ps) {
            write_log(`[chapter download] ${this.meta.title} ${chapter.title} 滚动失败`)
            return
        }

        while (1) {
            const scrollFloat = Math.floor(Math.random() * 201) - 100 // 随机滚动范围
            await this.chapterPage.locator('.ps--active-y').scroll({
                scrollTop: scrollTop + this.scrollStep + scrollFloat,
            }).catch(() => { scrollTop -= 100 })

            // 获取当前滚动位置
            const newScrollTop = await this.chapterPage.evaluate((el: any) => el.scrollTop, ps)

            if (newScrollTop === scrollTop) break

            scrollTop = newScrollTop
            const delayFloat = Math.floor(Math.random() * 101) - 50 // 随机延迟范围
            await delay(this.scrollDelay + delayFloat)
        }

        await delay(1000)

        // 获取所有 canvas 元素
        const allCanvasElements = await this.chapterPage.$$('.image-item canvas');
        let canvasElements = await this.chapterPage.$$('.image-loaded canvas');

        // 20秒等待canvas全部加载
        for (let i = 0; i < 10; i++) {
            if (canvasElements.length === allCanvasElements.length) break
            await delay(2000)
        }

        if (canvasElements.length !== allCanvasElements.length || canvasElements.length === 0) {
            write_log(`[chapter download] ${this.meta.title} ${chapter.title} 下载失败,请手动下载`)
            return
        }

        /*
                // 截取屏幕截图并保存到指定路径
                const screenshotPath = path.join(downloadPath, 'baidu_homepage.png'); // 保存到当前目录
                await chapterPage.screenshot({ path: screenshotPath });
        */
        for (let i = 0; i < canvasElements.length; i++) {
            const canvasElement = canvasElements[i];

            // 获取 PNG 格式的数据 URL
            const canvasDataURL = await this.chapterPage.evaluate(canvas => {
                var iframe2 = document.createElement('iframe');
                document.body.appendChild(iframe2);
                return iframe2.contentWindow.HTMLCanvasElement.prototype.toDataURL.call(canvas);
            }, canvasElement);

            const picName = i.toString().padStart(5, '0') + '.jpg'

            // 定义图片保存路径
            const imagePath = path.join(downloadPath, picName);

            // 保存图片
            saveBase64Image(canvasDataURL, imagePath);
        }

        write_log(`[chapter download] ${this.meta.title} ${chapter.title} 下载完成`)
    }

    async download_chapter_paged(chapter: chapterType, downloadPath: string, reloadPages: number[] = []) {
        console.log(`${this.meta.title} 正在下载章节 ${this.get_order(chapter.ord)} ${chapter.title}`)
        //'https://manga.bilibili.com/mc31006/693731?from=manga_detail'
        if (!this.browser) return
        if (!this.chapterPage) return

        if (reloadPages.length > 0) {
            this.retry++
            if (this.retry > 3) {
                write_log(`[chapter download]${chapter.title} 重试次数过多,跳过`)
                this.retry = 0
                return
            }
        } else {
            this.retry = 0
        }

        let document: any;
        let errPages: number[] = []

        const url = `${this.domain}/mc${this.mangaId}/${chapter.targetId}?from=manga_detail`

        await this.chapterPage.setViewport({ width: 1920, height: 1080 })

        await this.chapterPage.goto(url, { waitUntil: 'networkidle2', referer: this.mangaUrl }).catch(() => { })

        await this.set_cookie();

        await this.chapterPage.locator('.view-container').wait().catch(() => {
            write_log(`[chapter download] ${this.meta.title} ${chapter.title} 加载失败`)
            this.download_chapter_paged(chapter, downloadPath)
            return
        })

        await this.chapterPage.mouse.move(1000, 500)

        await delay(1000)

        console.log('开始翻动页面,等待加载图片');

        let beforePage = 0;

        while (1) {
            let waittingTimes = 0;
            if (beforePage > 0) {
                // 键盘翻页
                await this.chapterPage.locator('.view-container').click();
                await this.chapterPage.waitForNavigation({ waitUntil: 'networkidle2', timeout: 10000 }).catch(() => { })
            }

            const [currentPage, totalPage] = await this.chapterPage.evaluate(() => {
                const progress = document.querySelector('.progress-indicator').innerHTML;
                const [currentPage, totalPage] = progress.split('/').map((i: string) => parseInt(i));
                return [currentPage, totalPage];
            }).catch(() => {
                write_log(`[chapter download] ${this.meta.title} ${chapter.title} 滚动条加载失败`)  
                return [null, null]
            })

            if (!currentPage || !totalPage) { 
                this.download_chapter_paged(chapter, downloadPath)
                return;
            }

            if (currentPage === beforePage) {
                throw new Error(`章节 ${chapter.title} 第 ${currentPage} 页加载失败`)
            } else {
                waittingTimes = 0
                beforePage = currentPage
            }
            // 判断加载状态
            while (true) {
                const isLoading = await this.chapterPage.$('.view-container .loading-hinter');
                if (!isLoading) {
                    waittingTimes = 0
                    break;
                }
                if (waittingTimes > 10) {
                    errPages.push(currentPage)
                    break
                }
                waittingTimes++
                await delay(1000)
            }

            const canvas = await this.chapterPage.$$('.view-container canvas');
            let pageImages: any = [];
            for (let i = canvas.length - 1; i > -1; i--) {
                const canvasElement = canvas[i];

                // 获取 PNG 格式的数据 URL
                const canvasDataURL = await this.chapterPage.evaluate(canvas => {
                    var iframe2 = document.createElement('iframe');
                    document.body.appendChild(iframe2);
                    return iframe2.contentWindow.HTMLCanvasElement.prototype.toDataURL.call(canvas);
                }, canvasElement);

                if (reloadPages.length > 0 && !reloadPages.includes(currentPage)) {
                    continue
                } else if (errPages.includes(currentPage)) {
                    pageImages.push(null);
                } else {
                    pageImages.push(canvasDataURL);
                }
            }

            this.chapterPagesImages[currentPage - 1] = pageImages;
            // 判断是否是最后一页
            if (currentPage === totalPage) {
                break;
            }
        }

        await delay(1000)
        let picNum = 0;

        for (let i = 0; i < this.chapterPagesImages.length; i++) {
            const canvasDataURLs = this.chapterPagesImages[i];
            if (!canvasDataURLs) continue

            for (let j = 0; j < canvasDataURLs.length; j++) {
                const canvasDataURL = canvasDataURLs[j];
                if (!canvasDataURL) continue

                const picName = picNum.toString().padStart(5, '0') + '.jpg'

                // 定义图片保存路径
                const imagePath = path.join(downloadPath, picName);

                // 保存图片
                saveBase64Image(canvasDataURL, imagePath);
                picNum++;
            }
        }

        if (errPages.length > 0) {
            this.download_chapter_paged(chapter, downloadPath, errPages);
            return;
        } else {
            this.chapterPagesImages = []
        }

        write_log(`[chapter download] ${this.meta.title} ${chapter.title} 下载完成`)
    }

    async set_cookie() {
        if (!this.browser) return;
        const cookies = await this.browser.cookies()
        fs.mkdirSync(path.dirname(this.cookieFile), { recursive: true })
        fs.writeFileSync(this.cookieFile, JSON.stringify(cookies, null, 2));
        console.log('bilibili-cookie更新成功', new Date().toLocaleString());
        recordTaskCookieSave()
    }

    get_order(ord: number) {
        const arr = ord.toString().split('.')

        if (arr.length > 1) return arr[0].padStart(5, '0') + '.' + arr[1]

        return ord.toString().padStart(5, '0')
    }

    get_meta(ComicDetailResponse: any) {
        if (ComicDetailResponse.code !== 0) return null
        const data = ComicDetailResponse.data

        this.chapters = data.ep_list.map((item: any) => {
            return {
                targetId: item.id,
                title: item.title,
                ord: item.ord,
                payMode: item.pay_mode === 1,
                payGold: item.gold,
                isLocked: item.is_locked,
                isFree: item.is_in_free,
                cover: item.cover,
                publishDate: item.pub_time,
                size: item.size,
                count: item.image_count,
            }
        })

        this.meta = {
            targetId: data.id,
            title: data.title,
            isPaginated: data.comic_type === 1,
            horizontalCover: data.horizontal_cover,
            squareCover: data.square_cover,
            verticalCover: data.vertical_cover,
            author: data.author_name.join(','),
            classify: data.styles.join(','),
            laster: data.last_ord,
            finished: data.is_finish === 1,
            describe: data.evaluate,
            count: data.total,
            tags: data.tags,
            publishDate: data.release_time,
            updateDate: data.renewal_time,
            payMode: data.pay_mode === 1,
            banners: data.horizontal_covers,
            chapters: this.chapters,
        }

        this.mangaName = make_can_be_floder(this.meta.title)
    }
}
