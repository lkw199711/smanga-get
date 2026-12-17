import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { test } from '@japa/runner'
import { MangaTask, mangaTask } from '#api/task'
import { chapterRepairStore } from '#services/chapter-repair-store'
import OmegaScans from '#services/omegascans'
import OmegaScansUpdate from '#services/omegascans-update'
import { auditChapterImages } from '#services/image-audit'
import { readChapterPageFiles } from '#services/chapter-page-audit'
import { getCatalogManga, saveCatalogScan } from '#services/source-manga-catalog'
import { subscribe_read, subscribe_write } from '#api/subsribe'
import { PassThroughScheduler } from '#services/scheduler'
import { chapterStorage } from '#services/storage-client'
import { storageOperations } from '#services/storage-operations'
import { omegascansBrowser } from '#api/browser'
import {
  countLocalChapters,
  getLocalChapterNames,
  localChapterExists,
} from '#services/omegascans_local'
import { getTestDataDir, getTestDataRoot } from '#tests/helpers/test_data_dir'
import { writeChapterImageCount } from '#utils/chapter-meta'
import { hasChapterRepair, markChapterForRepair, pendingChapterRepairs } from '#utils/chapter-repair'
import { get_config, set_config } from '#utils/index'
import { zip_directory } from '#utils/zip'

function unblockOnlyChapter(manga: string) {
  const store = chapterRepairStore()
  const [mark] = store.list(manga)
  store.save(manga, { ...mark, blocked: undefined })
}

test.group('OmegaScans local chapters', (group) => {
  const root = path.join(getTestDataRoot(), 'unit', 'omegascans-local')
  const downloadPath = path.join(root, 'download')
  const missingDownloadPath = path.join(root, 'missing-download')
  const compressPath = path.join(root, 'compress')
  const mangaName = 'Test Manga'
  const mangaFolder = path.join(downloadPath, mangaName)
  const mangaCompressFolder = path.join(compressPath, mangaName)
  let originalConfig: any

  group.each.setup(() => {
    originalConfig = get_config()?.omegascans
    fs.rmSync(root, { recursive: true, force: true })
    fs.mkdirSync(path.join(mangaFolder, '.smanga'), { recursive: true })
    fs.mkdirSync(mangaCompressFolder, { recursive: true })
  })

  group.each.teardown(() => {
    if (originalConfig) set_config({ omegascans: originalConfig })
    const store = chapterRepairStore()
    for (const library of [downloadPath, missingDownloadPath]) {
      for (const manga of store.listManga(library)) {
        for (const { name } of store.list(manga)) store.delete(manga, name)
      }
    }
    fs.rmSync(root, { recursive: true, force: true })
  })

  test('counts non-empty folders and zip files without duplicates or metadata', async ({ assert }) => {
    const downloadedChapter = path.join(mangaFolder, 'Chapter 1')
    const emptyChapter = path.join(mangaFolder, 'Chapter 2')
    fs.mkdirSync(downloadedChapter)
    fs.writeFileSync(path.join(downloadedChapter, '00000.jpg'), 'image')
    fs.mkdirSync(emptyChapter)
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 1.zip'), 'zip')
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 2.zip'), 'zip')
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 2.jpg'), 'cover')

    const chapters = await getLocalChapterNames(mangaFolder, mangaCompressFolder)

    assert.deepEqual([...chapters].sort(), ['Chapter 1', 'Chapter 2'])
    assert.equal(await countLocalChapters(mangaFolder, mangaCompressFolder), 2)
    assert.isTrue(await localChapterExists(mangaFolder, mangaCompressFolder, 'Chapter 2'))
  })

  test('check_update skips a manga whose chapters only exist as zip files', async ({ assert }) => {
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 1.zip'), 'zip')
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 2.zip'), 'zip')
    set_config({
      omegascans: {
        ...(originalConfig || {}),
        downloadPath,
        compressPath,
      },
    })

    const service = new OmegaScans({
      website: 'omegascans',
      id: 1,
      name: mangaName,
      chapterCount: 2,
    })

    assert.isFalse(await service.check_update())
  })

  test('start does not initialize the browser when every chapter already exists', async ({
    assert,
  }) => {
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 1.zip'), 'zip')
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 2.zip'), 'zip')
    set_config({
      omegascans: {
        ...(originalConfig || {}),
        downloadPath,
        compressPath,
      },
    })

    const service = new OmegaScans({
      website: 'omegascans',
      id: 1,
      name: mangaName,
      chapterCount: 2,
    })
    const originalBrowser = omegascansBrowser.browser
    const originalInit = omegascansBrowser.init
    let browserInitialized = false

    omegascansBrowser.browser = null
    omegascansBrowser.init = async () => {
      browserInitialized = true
    }

    try {
      await service.start()
    } finally {
      omegascansBrowser.init = originalInit
      omegascansBrowser.browser = originalBrowser
    }

    assert.isFalse(browserInitialized)
  })

  test('creates manga and chapter folders only when there are free chapters to save', async ({
    assert,
  }) => {
    const name = 'Paid Manga'
    const book = path.join(downloadPath, name)
    const archiveBook = path.join(compressPath, name)
    const savedSubscriptions = subscribe_read()
    set_config({
      omegascans: {
        ...originalConfig,
        downloadPath,
        compressPath,
        autoCompress: true,
        e2eFastMode: true,
        downloadChapterLimit: 0,
      },
    })
    const requests: string[] = []
    let firstPrice = 2
    const ensureBrowser = mock.method(omegascansBrowser, 'ensureBrowser', async () => null)
    const saveCookie = mock.method(omegascansBrowser, 'save_cookie', async () => {})
    const newPage = mock.method(omegascansBrowser, 'new_page', async () => {
      let closed = false
      let currentUrl = ''
      return {
        isClosed: () => closed,
        async goto(url: string) {
          requests.push(url)
          currentUrl = url
        },
        async content() {
          if (currentUrl.includes('/chapter/query')) {
            return JSON.stringify({
              data: [
                { id: 1, chapter_name: 'Chapter 1', chapter_slug: 'chapter-1', price: firstPrice },
                { id: 2, chapter_name: 'Chapter 2', chapter_slug: 'chapter-2', price: 2 },
              ],
            })
          }
          if (currentUrl.endsWith('/chapter-1')) {
            return '<img src="https://images.example.test/uploads/first.jpg">'
          }
          return ''
        },
        async close() {
          closed = true
        },
      }
    })
    const subscription = { website: 'omegascans', id: 1, name, chapterCount: 2 }
    const task = () => new OmegaScans(subscription)
    try {
      saveCatalogScan('omegascans', [{ id: 1, title: name, series_slug: 'paid-manga' }])
      subscribe_write([subscription])
      await task().start()
      assert.lengthOf(requests, 2)
      assert.isFalse(fs.existsSync(book))
      assert.isFalse(fs.existsSync(archiveBook))
      assert.deepEqual(subscribe_read(), [subscription])

      firstPrice = 0
      const download = task()
      download.download_image = async (_url, file) => {
        fs.writeFileSync(file, Buffer.alloc(300))
      }
      await download.start()
      assert.isTrue(fs.existsSync(path.join(book, 'Chapter 1', '00000.jpg')))
      assert.isTrue(fs.existsSync(path.join(archiveBook, 'Chapter 1.zip')))
      assert.isFalse(fs.existsSync(path.join(book, 'Chapter 2')))
      assert.isFalse(fs.existsSync(path.join(book, 'Chapter 2.downloading')))
      assert.isFalse(requests.some((url) => url.endsWith('/chapter-2')))
    } finally {
      newPage.mock.restore()
      saveCookie.mock.restore()
      ensureBrowser.mock.restore()
      subscribe_write(savedSubscriptions)
    }
  })

  test('resumes a failed chapter from cached images and only publishes complete chapters', async ({
    assert,
  }) => {
    set_config({
      omegascans: { ...originalConfig, downloadPath, compressPath, e2eFastMode: true },
    })
    const chapter = { id: 1, name: 'Chapter 1', slug: 'chapter-1' }
    const metaFile = path.join(mangaFolder, '.smanga', 'meta.json')
    const legacyChapter = { id: 2, name: 'Chapter 2' }
    fs.writeFileSync(metaFile, JSON.stringify({ chapters: [chapter, legacyChapter] }))
    const saveImageCount = (count: number) => writeChapterImageCount(metaFile, chapter, 'id', count)
    const readChapters = () => JSON.parse(fs.readFileSync(metaFile, 'utf-8')).chapters
    const chapterPath = path.join(mangaFolder, chapter.name)
    const temporaryPath = `${chapterPath}.downloading`
    const chapterZip = path.join(mangaCompressFolder, `${chapter.name}.zip`)
    const firstUrl = 'https://images.example.test/uploads/first.jpg'
    const secondUrl = 'https://images.example.test/uploads/second.jpg'
    const imageRequests: string[] = []
    let secondImageAvailable = false

    const createService = () => {
      const service = new OmegaScans({ website: 'omegascans', name: mangaName, chapterCount: 1 })
      service.meta = { slug: 'test-manga' }
      service.page_open = async () => {
        service.page = {
          async goto(url: string) {
            if (!url.includes('/uploads/')) return null
            imageRequests.push(url)
            const failed = url === secondUrl && !secondImageAvailable
            return {
              ok: () => true,
              headers: () => ({ 'content-type': 'image/jpeg' }),
              buffer: async () => (failed ? Buffer.alloc(0) : Buffer.from(url.padEnd(300))),
            }
          },
          async content() {
            return `<img src="${firstUrl}"><img src="${secondUrl}">`
          },
          async close() {},
        }
      }
      return service
    }

    const originalSaveCookie = omegascansBrowser.save_cookie
    omegascansBrowser.save_cookie = async () => {}
    try {
      fs.mkdirSync(chapterPath)
      fs.writeFileSync(path.join(chapterPath, 'old.jpg'), 'previous original')
      markChapterForRepair(chapterPath, 2)
      const service = createService()
      await assert.rejects(async () => {
        await service.download_chapter(chapter, saveImageCount)
      }, /第 2\/2 张图片下载失败/)
      assert.deepEqual(readChapters(), [chapter, legacyChapter])
      assert.deepEqual(imageRequests, [firstUrl, secondUrl, secondUrl, secondUrl])
      assert.isTrue(fs.existsSync(temporaryPath))
      assert.equal(fs.readFileSync(path.join(chapterPath, 'old.jpg'), 'utf-8'), 'previous original')
      assert.isTrue(hasChapterRepair(chapterPath))
      assert.isFalse(await service.check_update())
      await service.compress_manga()
      assert.deepEqual(fs.readdirSync(mangaCompressFolder), ['.smanga'])

      secondImageAvailable = true
      const retry = createService()
      assert.isTrue(await retry.download_chapter(chapter, saveImageCount))
      assert.deepEqual(readChapters(), [{ ...chapter, imageCount: 2 }, legacyChapter])
      assert.deepEqual(imageRequests, [firstUrl, secondUrl, secondUrl, secondUrl, secondUrl])
      assert.deepEqual(fs.readdirSync(chapterPath).sort(), ['00000.jpg', '00001.jpg'])
      assert.equal(fs.readFileSync(path.join(chapterPath, '00000.jpg'), 'utf-8').trimEnd(), firstUrl)
      assert.equal(fs.readFileSync(path.join(chapterPath, '00001.jpg'), 'utf-8').trimEnd(), secondUrl)
      assert.isFalse(fs.existsSync(temporaryPath))
      assert.isFalse(hasChapterRepair(chapterPath))
      assert.isFalse(await retry.check_update())
      await retry.compress_manga()
      assert.isTrue(fs.existsSync(chapterZip))
      const archiveMeta = JSON.parse(
        fs.readFileSync(path.join(mangaCompressFolder, '.smanga', 'meta.json'), 'utf-8')
      )
      assert.deepEqual(archiveMeta.chapters, [{ ...chapter, imageCount: 2 }, legacyChapter])
    } finally {
      omegascansBrowser.save_cookie = originalSaveCookie
    }
  })

  test('an unavailable repair chapter stops page requests and keeps its empty ZIP', async ({
    assert,
  }) => {
    set_config({ omegascans: { ...originalConfig, downloadPath, compressPath, e2eFastMode: true } })
    const chapter = { name: 'Chapter 99', slug: 'chapter-99' }
    const localChapter = path.join(mangaFolder, chapter.name)
    const zip = path.join(mangaCompressFolder, `${chapter.name}.zip`)
    fs.writeFileSync(zip, '')
    markChapterForRepair(localChapter, 1, { location: 'archive', name: path.basename(zip) })
    const service = new OmegaScans({ website: 'omegascans', name: mangaName })
    service.meta = { slug: 'test-manga' }
    let requests = 0
    let status = 404
    service.page_open = async () => {
      service.page = {
        async goto() {
          requests++
          return { status: () => status }
        },
        content: async () => '',
        close: async () => {},
      }
    }
    const saveCookie = mock.method(omegascansBrowser, 'save_cookie', async () => {})
    try {
      await assert.rejects(async () => {
        await service.download_chapter(chapter, undefined, chapter.name)
      }, /HTTP 404/)
      assert.equal(requests, 1)

      status = 200
      await assert.rejects(async () => {
        await service.download_chapter(chapter, undefined, chapter.name)
      }, /重试后仍无图片/)
      assert.equal(requests, 5)
      assert.isTrue(hasChapterRepair(localChapter))
      assert.equal(fs.statSync(zip).size, 0)
      assert.isFalse(fs.existsSync(`${localChapter}.downloading`))
    } finally {
      saveCookie.mock.restore()
    }
  })

  test('a first download with broken source images marks the chapter and ends without requeueing or compressing', async ({
    assert,
  }) => {
    set_config({
      omegascans: { ...originalConfig, downloadPath, compressPath, e2eFastMode: true, autoCompress: true },
    })
    const chapter = { id: 7, name: 'Chapter 7', slug: 'chapter-7', price: 0 }
    const chapterPath = path.join(mangaFolder, chapter.name)
    const service = new OmegaScans({ website: 'omegascans', name: mangaName, chapterCount: 1 })
    service.get_meta = async () => {
      service.meta = { slug: 'test-manga', title: mangaName, chapters: [chapter] }
    }
    service.page_open = async () => {
      service.page = {
        goto: async () => null,
        content: async () => '<img src="https://example.test/uploads/broken.jpg">',
        close: async () => {},
      }
    }
    let attempts = 0
    service.download_image = async (_url, file) => {
      attempts++
      fs.writeFileSync(file, Buffer.alloc(90))
    }
    const compress = mock.method(service, 'compress_manga', async () => {})
    const saveCookie = mock.method(omegascansBrowser, 'save_cookie', async () => {})
    const ensureBrowser = mock.method(omegascansBrowser, 'ensureBrowser', async () => null)
    const newPage = mock.method(omegascansBrowser, 'new_page', async () => ({}))
    const tasks: number[] = []
    const queue = new MangaTask([
      { website: 'omegascans', id: 7, name: mangaName },
      { website: 'omegascans', id: 8, name: 'Next manga' },
    ], (task) => {
      tasks.push(Number(task.id))
      return task.id === 7 ? service : { async start() {} }
    })
    queue.scheduler = new PassThroughScheduler()
    try {
      await queue.run()
      assert.deepEqual(tasks, [7, 8])
      assert.equal(attempts, 3)
      assert.equal(compress.mock.callCount(), 0)
      assert.isFalse(fs.existsSync(chapterPath))
      assert.deepEqual([...pendingChapterRepairs(mangaFolder, 'blocked')], [chapter.name])
      assert.isFalse(await service.check_update())
      service.chapterCount = 2
      assert.isTrue(await service.check_update())
    } finally {
      newPage.mock.restore()
      ensureBrowser.mock.restore()
      saveCookie.mock.restore()
      compress.mock.restore()
    }
  })

  test('undersized pages schedule a repair without demanding extra pages or replacing the ZIP with small images', async ({
    assert,
  }) => {
    set_config({
      omegascans: { ...originalConfig, downloadPath, compressPath, e2eFastMode: true, autoCompress: false },
    })
    const chapter = { id: 21, name: 'Chapter 20', slug: 'chapter-20', price: 0 }
    const rawChapter = path.join(mangaFolder, chapter.name)
    const archive = path.join(mangaCompressFolder, `${chapter.name}.zip`)
    const source = path.join(root, 'small-archive-source')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, '00000.jpg'), Buffer.alloc(300, 1))
    fs.writeFileSync(path.join(source, '00001.jpg'), Buffer.alloc(100, 2))
    await zip_directory(source, archive)
    const oldArchive = fs.readFileSync(archive)
    const messages: string[] = []
    const audit = () => auditChapterImages('omegascans', [[
      { directory: downloadPath, role: 'download' },
      { directory: compressPath, role: 'archive' },
    ]], { deleteMissingArchives: true, log: (message) => messages.push(message) })
    const firstAudit = await audit()
    assert.equal(firstAudit.incomplete, 0)
    assert.equal(firstAudit.marked, 1)

    const service = new OmegaScans({ website: 'omegascans', id: 1, name: mangaName, chapterCount: 1, repairOnly: true })
    service.get_meta = async () => {
      service.meta = { slug: 'test-manga', title: mangaName, chapters: [chapter] }
    }
    service.page_open = async () => {
      service.page = {
        goto: async () => null,
        content: async () =>
          '<img src="https://example.test/uploads/first.jpg"><img src="https://example.test/uploads/second.jpg">',
        close: async () => {},
      }
    }
    const requests: string[] = []
    let healthy = false
    service.download_image = async (url, file) => {
      const name = path.basename(url)
      requests.push(name)
      fs.writeFileSync(file, Buffer.alloc(healthy || name === 'first.jpg' ? 300 : 100))
    }
    let now = Date.now()
    const clock = mock.method(Date, 'now', () => now)
    const saveCookie = mock.method(omegascansBrowser, 'save_cookie', async () => {})
    const ensureBrowser = mock.method(omegascansBrowser, 'ensureBrowser', async () => null)
    const newPage = mock.method(omegascansBrowser, 'new_page', async () => ({}))
    try {
      await assert.rejects(() => service.start(), /低于 250 字节/)
      assert.deepEqual(fs.readFileSync(archive), oldArchive)
      assert.isFalse(fs.existsSync(rawChapter))
      assert.isTrue(hasChapterRepair(rawChapter))
      assert.deepEqual([...pendingChapterRepairs(mangaFolder, 'ready')], [])
      assert.equal((await audit()).marked, 0)
      assert.isTrue(messages.some((message) => message.includes('已有待修复标记')))
      assert.isTrue(messages.some((message) => message.includes('已停止自动重试') && message.includes('低于 250 字节')))
      await service.start()
      assert.deepEqual(requests, ['first.jpg', 'second.jpg', 'second.jpg', 'second.jpg'])

      healthy = true
      now += 24 * 60 * 60 * 1000
      await service.start()
      assert.deepEqual(requests, ['first.jpg', 'second.jpg', 'second.jpg', 'second.jpg'])
      unblockOnlyChapter(mangaFolder)
      await service.start()
      assert.deepEqual(requests, ['first.jpg', 'second.jpg', 'second.jpg', 'second.jpg', 'second.jpg'])
      assert.deepEqual(
        (await readChapterPageFiles(archive, true)).map(({ name, size }) => [name, size]).sort(),
        [['00000.jpg', 300], ['00001.jpg', 300]]
      )
      assert.isFalse(hasChapterRepair(rawChapter))
    } finally {
      newPage.mock.restore()
      ensureBrowser.mock.restore()
      saveCookie.mock.restore()
      clock.mock.restore()
    }
  })

  test('an empty ZIP can be repaired for Completed and Dropped manga').with(['Completed', 'Dropped']).run(async ({ assert }, status) => {
    const book = path.join(missingDownloadPath, mangaName)
    const chapter = { id: 1, name: 'Chapter 195', sourceName: 'Chapter 19.5', slug: 'chapter-19-5', price: 0 }
    const chapterPath = path.join(book, chapter.sourceName)
    const archive = path.join(mangaCompressFolder, `${chapter.sourceName}.ZIP`)
    const zipSource = path.join(root, 'zip-source')
    const metadata = { status, chapters: [chapter] }
    const unrelatedChapter = { id: 3, name: 'Chapter 20', sourceName: 'Chapter 20', slug: 'chapter-20', price: 0 }
    fs.mkdirSync(zipSource)
    fs.mkdirSync(path.join(mangaCompressFolder, '.smanga'))
    fs.writeFileSync(
      path.join(mangaCompressFolder, '.smanga', 'meta.json'),
      JSON.stringify(metadata)
    )
    await zip_directory(zipSource, archive)
    const originalZip = fs.readFileSync(archive)
    set_config({
      omegascans: {
        ...originalConfig,
        downloadPath: missingDownloadPath,
        compressPath,
        autoCompress: status === 'Dropped',
        e2eFastMode: true,
      },
    })

    const audit = await auditChapterImages(
      'omegascans',
      [[
        { directory: missingDownloadPath, role: 'download' },
        { directory: compressPath, role: 'archive' },
      ]],
      { deleteMissingArchives: true, log: () => {} }
    )
    assert.equal(audit.marked, 1)
    assert.equal(audit.deleted, 0)
    assert.equal(audit.errors, 0)
    assert.deepEqual(fs.readFileSync(archive), originalZip)
    assert.isFalse(fs.existsSync(chapterPath))
    assert.isTrue(hasChapterRepair(chapterPath))

    if (status === 'Completed') {
      const metaFolder = path.join(book, '.smanga')
      fs.mkdirSync(metaFolder)
      fs.writeFileSync(path.join(metaFolder, 'meta.json'), JSON.stringify(metadata))
    }
    const now = new Date()
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((value) => String(value).padStart(2, '0'))
      .join('-')
    const snapshot = path.join(getTestDataDir(), 'snapshots', 'omegascans', `${date}.json`)
    const saved = new Map(
      [snapshot].map((file) => [
        file,
        fs.existsSync(file) ? fs.readFileSync(file) : undefined,
      ])
    )
    const queued: Parameters<typeof mangaTask.add>[0][] = []
    const add = mock.method(mangaTask, 'add', (task: Parameters<typeof mangaTask.add>[0]) => {
      queued.push(task)
    })
    try {
      fs.mkdirSync(path.dirname(snapshot), { recursive: true })
      fs.writeFileSync(snapshot, JSON.stringify({
        data: [
          { id: 1, title: mangaName, status, series_slug: 'test-manga', meta: { chapters_count: 1 } },
          { id: 2, title: 'Dropped without a repair', status: 'Dropped', meta: { chapters_count: 1 } },
        ],
      }))
      await new OmegaScansUpdate({}).start()
      assert.equal(getCatalogManga('omegascans', 2)?.status, 'Dropped')
    } finally {
      add.mock.restore()
      for (const [file, previous] of saved) {
        if (previous) fs.writeFileSync(file, previous)
        else fs.rmSync(file, { force: true })
      }
    }
    assert.lengthOf(queued, 0)

    const service = new OmegaScans({
      website: 'omegascans',
      id: 1,
      name: mangaName,
      status,
      chapterCount: 1,
      repairOnly: true,
    })
    const compress = mock.method(service, 'compress_manga', async () => {})
    service.get_meta = async () => {
      service.meta = {
        slug: 'test-manga',
        title: mangaName,
        status,
        chapters: [
          chapter,
          { id: 2, name: 'Chapter 195', sourceName: 'Chapter 195', price: 2 },
          ...(status === 'Dropped' ? [unrelatedChapter] : []),
        ],
      }
    }
    service.page_open = async () => {
      service.page = {
        goto: async () => {},
        content: async () =>
          '<img src="https://example.test/uploads/first.jpg"><img src="https://example.test/uploads/second.jpg">',
        close: async () => {},
      }
    }
    const requests: string[] = []
    let available = false
    service.download_image = async (url, file) => {
      const name = path.basename(url)
      requests.push(name)
      if (!available && name === 'second.jpg') throw new Error('image unavailable')
      fs.writeFileSync(file, Buffer.alloc(300))
    }
    const saveCookie = mock.method(omegascansBrowser, 'save_cookie', async () => {})
    const ensureBrowser = mock.method(omegascansBrowser, 'ensureBrowser', async () => null)
    const newPage = mock.method(omegascansBrowser, 'new_page', async () => ({}))
    try {
      await assert.rejects(async () => {
        await service.start()
      }, /第 2\/2 张图片下载失败/)
      assert.deepEqual(fs.readFileSync(archive), originalZip)
      assert.isTrue(hasChapterRepair(chapterPath))
      assert.isFalse(fs.existsSync(chapterPath))

      available = true
      unblockOnlyChapter(book)
      const renameSync = fs.renameSync
      const replaceZip = mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (to === archive) throw new Error('ZIP is locked')
        renameSync(from, to)
      })
      const publish = mock.method(chapterStorage, 'publish', storageOperations.publishChapter)
      try {
        await assert.rejects(async () => {
          await service.start()
        }, /ZIP is locked/)
      } finally {
        publish.mock.restore()
        replaceZip.mock.restore()
      }
      assert.deepEqual(fs.readFileSync(archive), originalZip)
      assert.isTrue(hasChapterRepair(chapterPath))
      assert.isFalse(fs.existsSync(chapterPath))

      unblockOnlyChapter(book)
      await service.start()
      assert.deepEqual(
        (await readChapterPageFiles(archive, true)).map((file) => file.name).sort(),
        ['00000.jpg', '00001.jpg']
      )
      assert.deepEqual(requests, ['first.jpg', 'second.jpg', 'second.jpg', 'second.jpg', 'second.jpg'])
      assert.isFalse(hasChapterRepair(chapterPath))
      assert.isFalse(fs.existsSync(path.join(book, chapter.name)))
      assert.isFalse(fs.existsSync(path.join(book, unrelatedChapter.name)))
      assert.equal(compress.mock.callCount(), 0)
      assert.isFalse(await service.check_update())
    } finally {
      newPage.mock.restore()
      ensureBrowser.mock.restore()
      saveCookie.mock.restore()
      compress.mock.restore()
    }
  })
})
