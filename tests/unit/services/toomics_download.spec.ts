import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { test } from '@japa/runner'
import sharp from 'sharp'
import { toomicsBrowser } from '#api/browser'
import { auditChapterImages } from '#services/image-audit'
import { readChapterPageFiles } from '#services/chapter-page-audit'
import { ToomicsChapterCache } from '#services/toomics/chapter-cache'
import { ToomicsChapterDownloader } from '#services/toomics/chapter-downloader'
import { hasToomicsChapterUpdate, toomicsChapterExists } from '#services/toomics/local-chapters'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'
import { blockChapterRepair, hasChapterRepair } from '#utils/chapter-repair'
import { zip_directory } from '#utils/zip'

test('Toomics skips the scan when only a blocked chapter remains', async ({ assert }) => {
  const manga = fs.mkdtempSync(path.join(getTestDataRoot(), 'toomics-blocked-'))
  const chapter = path.join(manga, 'Chapter 1')
  const compress = path.join(manga, '.compress')
  try {
    fs.mkdirSync(`${chapter}.downloading`)
    blockChapterRepair(chapter, '原图请求失败，HTTP 404')
    assert.isFalse(await hasToomicsChapterUpdate(manga, compress, 1))
    assert.isTrue(await hasToomicsChapterUpdate(manga, compress, 2))
  } finally {
    fs.rmSync(manga, { recursive: true, force: true })
  }
})

test('Toomics retries a missing last page, resumes cached pages, and publishes only the full chapter', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'toomics-resume-'))
  const mangaFolder = path.join(root, 'download', 'Book')
  const archiveRoot = path.join(root, 'compress')
  const compressFolder = path.join(archiveRoot, 'Book')
  const archive = path.join(compressFolder, 'Chapter 1.zip')
  const chapter = {
    chapterName: 'Chapter 1',
    url: 'https://toomics.example.test/tc/chapter/1',
    downloadPath: path.join(mangaFolder, 'Chapter 1'),
  }
  const cacheFolder = `${chapter.downloadPath}.downloading`
  const metaFolder = path.join(mangaFolder, '.smanga')
  const metaFile = path.join(metaFolder, 'meta.json')
  const metadata = { name: chapter.chapterName, url: chapter.url }
  const legacyChapter = { name: 'Old chapter', url: 'https://toomics.example.test/tc/chapter/old' }
  const imageCountUpdate = { metaFile, chapter: metadata, key: 'url' as const }
  const readChapters = () => JSON.parse(fs.readFileSync(metaFile, 'utf-8')).chapters
  const directRequests: { url: string; tab: number }[] = []
  const completed: string[] = []
  const firstPage = Buffer.alloc(300, 1)
  const lastPage = await sharp({ create: { width: 800, height: 1, channels: 3, background: 'black' } })
    .toColourspace('b-w').jpeg().toBuffer()
  const truncatedLastPage = lastPage.subarray(0, -3)
  assert.isBelow(lastPage.length, 250)
  let lastPageResponse = lastPage
  let listTruncated = false
  let lastPageAvailable = false
  let signature = 1
  let viewerOpens = 0
  let delayedLinkReady = false
  let delayedLinkReads = 0
  let createdTabs = 0
  let scrolls = 0
  let revealOnScroll = false
  let lastNavigationAt = 0
  const blockedPages = new WeakSet<object>()
  const imageUrl = (page: number) =>
    `https://cdn.example.test/${page}.jpg?time=${signature}&code=${signature}&tri=${signature}`

  const saveCookie = mock.method(toomicsBrowser, 'save_cookie', async () => {})
  const blockImages = mock.method(toomicsBrowser, 'block_images_on_page', (page: object) => {
    blockedPages.add(page)
  })
  const newPage = mock.method(toomicsBrowser, 'new_page', async () => ({
    id: ++createdTabs,
    async evaluate(expression: () => unknown) {
      if (!expression.toString().includes('set_image_')) return 0
      if (viewerOpens === 2 && delayedLinkReads++ === 0) {
        setTimeout(() => {
          delayedLinkReady = true
        }, 10)
      }
      const pages = [{ index: 0, url: imageUrl(0), isLast: false }]
      const lastUrl = viewerOpens === 2 && !delayedLinkReady ? '' : imageUrl(1)
      if (!listTruncated) pages.push({ index: 1, url: lastUrl, isLast: true })
      return pages
    },
    async goto(this: { id: number }, url: string, options: { waitUntil: string }) {
      const startedAt = performance.now()
      const sinceLastNavigation = startedAt - lastNavigationAt
      lastNavigationAt = startedAt
      if (url.endsWith('/viewer/S')) {
        assert.isTrue(blockedPages.has(this))
        assert.equal(options.waitUntil, 'domcontentloaded')
        viewerOpens++
        if (viewerOpens === 1) toomicsBrowser.buffs[imageUrl(0)] = Buffer.alloc(300, 9)
        return { ok: (): boolean => true }
      }
      assert.isFalse(blockedPages.has(this))
      assert.isAtLeast(sinceLastNavigation, 990)
      directRequests.push({ url, tab: this.id })
      const first = url === imageUrl(0)
      return {
        ok: (): boolean => true,
        headers: () => ({ 'content-type': first || lastPageAvailable ? 'image/jpeg' : 'text/html' }),
        buffer: async () => first ? firstPage : lastPageResponse,
      }
    },
    async setExtraHTTPHeaders() {},
    async close() {},
    mouse: {
      async wheel() {
        scrolls++
        if (revealOnScroll) listTruncated = false
      },
    },
  }))
  const newDownloader = (fastScrollDurationMs = 0, maxRetry = 1) =>
    new ToomicsChapterDownloader({
      archiveRoot,
      maxRetry,
      mangaUrl: 'https://toomics.example.test/tc/series/1',
      scrollStep: 400,
      scrollDelay: 0,
      fastScrollDurationMs,
      onProgress: { report: (message) => completed.push(message), message() {} },
    })

  try {
    fs.mkdirSync(metaFolder, { recursive: true })
    fs.writeFileSync(metaFile, JSON.stringify({ chapters: [legacyChapter, metadata] }))
    fs.mkdirSync(chapter.downloadPath)
    fs.writeFileSync(path.join(chapter.downloadPath, '00000.jpg'), 'previous original')
    fs.writeFileSync(path.join(chapter.downloadPath, '00001.jpg'), truncatedLastPage)
    const archiveMeta = path.join(compressFolder, '.smanga')
    fs.mkdirSync(archiveMeta, { recursive: true })
    fs.writeFileSync(path.join(archiveMeta, 'meta.json'), JSON.stringify({
      chapters: [{ ...metadata, imageCount: 2 }],
    }))
    await zip_directory(chapter.downloadPath, archive)
    const oldZip = fs.readFileSync(archive)
    const audit = await auditChapterImages('toomics', [[
      { directory: mangaFolder, role: 'download', singleManga: true },
      { directory: archiveRoot, role: 'archive' },
    ]], { deleteMissingArchives: true, log() {} })
    assert.equal(audit.marked, 1)
    assert.equal(audit.incomplete, 0)
    assert.deepEqual(fs.readFileSync(archive), oldZip)
    assert.isFalse(await hasToomicsChapterUpdate(mangaFolder, compressFolder, 1))
    await assert.rejects(async () => {
      await newDownloader().downloadChapter(chapter, imageCountUpdate)
    }, /第 2 页 响应不是图片/)
    assert.deepEqual(readChapters(), [legacyChapter, metadata])
    assert.deepEqual(directRequests.map(({ url }) => url), [imageUrl(0), imageUrl(1), imageUrl(1)])
    assert.equal(directRequests[0].tab, directRequests[1].tab)
    assert.isAtLeast(delayedLinkReads, 2)
    assert.equal(scrolls, 0)
    assert.deepEqual(completed, [])
    assert.equal(fs.readFileSync(path.join(chapter.downloadPath, '00000.jpg'), 'utf-8'), 'previous original')
    assert.isTrue(hasChapterRepair(chapter.downloadPath))
    assert.deepEqual(fs.readFileSync(archive), oldZip)
    assert.deepEqual(fs.readdirSync(path.join(cacheFolder, 'images')), ['00000.jpg'])
    assert.isFalse(await hasToomicsChapterUpdate(mangaFolder, compressFolder, 1))
    assert.isTrue(await toomicsChapterExists(mangaFolder, compressFolder, chapter.chapterName))

    listTruncated = true
    await assert.rejects(async () => {
      await newDownloader().downloadChapter(chapter, imageCountUpdate)
    }, /缺少末页标记/)
    assert.deepEqual(fs.readdirSync(path.join(cacheFolder, 'images')), ['00000.jpg'])

    lastPageAvailable = true
    lastPageResponse = truncatedLastPage
    listTruncated = false
    await assert.rejects(
      async () => { await newDownloader(0, 0).downloadChapter(chapter, imageCountUpdate) },
      /第 2 页 末页响应仅 \d+ 字节，图片不完整或无法解码/
    )
    assert.deepEqual(fs.readdirSync(path.join(cacheFolder, 'images')), ['00000.jpg'])
    assert.deepEqual(fs.readFileSync(archive), oldZip)

    listTruncated = true
    revealOnScroll = true
    lastPageResponse = lastPage
    signature++
    await newDownloader(500).downloadChapter(chapter, imageCountUpdate)
    assert.equal(scrolls, 1)
    assert.lengthOf(directRequests, 5)
    assert.equal(directRequests[4].url, imageUrl(1))
    assert.deepEqual(completed, ['Chapter 1 下载完成'])
    assert.deepEqual(readChapters(), [legacyChapter, { ...metadata, imageCount: 2 }])
    assert.deepEqual(fs.readdirSync(chapter.downloadPath).sort(), ['00000.jpg', '00001.jpg'])
    assert.deepEqual(fs.readFileSync(path.join(chapter.downloadPath, '00000.jpg')), firstPage)
    assert.deepEqual(fs.readFileSync(path.join(chapter.downloadPath, '00001.jpg')), lastPage)
    assert.isFalse(fs.existsSync(cacheFolder))
    assert.isFalse(hasChapterRepair(chapter.downloadPath))
    assert.deepEqual((await readChapterPageFiles(archive, true)).map((file) => file.name).sort(), [
      '00000.jpg', '00001.jpg',
    ])
    const repairedAudit = await auditChapterImages('toomics', [[
      { directory: mangaFolder, role: 'download', singleManga: true },
      { directory: archiveRoot, role: 'archive' },
    ]], { deleteMissingArchives: true, log() {} })
    assert.include(repairedAudit, { checked: 2, incomplete: 0, marked: 0, warnings: 0, errors: 0 })
    assert.isFalse(await hasToomicsChapterUpdate(mangaFolder, compressFolder, 1))
  } finally {
    newPage.mock.restore()
    blockImages.mock.restore()
    saveCookie.mock.restore()
    toomicsBrowser.clear_buffs()
    fs.rmSync(root, { recursive: true, force: true })
  }
}).timeout(20000)

test('Toomics only reuses a small cached image for the last page after validating it', async ({ assert }) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'toomics-small-cache-'))
  const cache = new ToomicsChapterCache(path.join(root, 'Chapter'), 'https://toomics.example.test/chapter')
  try {
    const image = await sharp({ create: { width: 800, height: 1, channels: 3, background: 'blue' } })
      .png().toBuffer()
    assert.isBelow(image.length, 250)
    await cache.prepare(['https://cdn.example.test/0.jpg', 'https://cdn.example.test/1.jpg'])
    await cache.saveImage(0, image)
    await cache.saveImage(1, image.subarray(0, -12))
    assert.isFalse(await cache.hasImage(0, false))
    assert.isFalse(await cache.hasImage(1, true))
    await cache.saveImage(1, image)
    assert.isTrue(await cache.hasImage(1, true))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
