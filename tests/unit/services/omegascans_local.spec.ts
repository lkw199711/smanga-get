import fs from 'node:fs'
import path from 'node:path'
import { test } from '@japa/runner'
import OmegaScans from '#services/omegascans'
import { omegascansBrowser } from '#api/browser'
import {
  countLocalChapters,
  getLocalChapterNames,
  localChapterExists,
} from '#services/omegascans_local'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'
import { writeChapterImageCount } from '#utils/chapter-meta'
import { hasChapterRepair, markChapterForRepair } from '#utils/chapter-repair'
import { get_config, set_config } from '#utils/index'

test.group('OmegaScans local chapters', (group) => {
  const root = path.join(getTestDataRoot(), 'unit', 'omegascans-local')
  const downloadPath = path.join(root, 'download')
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
    fs.rmSync(root, { recursive: true, force: true })
  })

  test('counts non-empty folders and zip files without duplicates or metadata', ({ assert }) => {
    const downloadedChapter = path.join(mangaFolder, 'Chapter 1')
    const emptyChapter = path.join(mangaFolder, 'Chapter 2')
    fs.mkdirSync(downloadedChapter)
    fs.writeFileSync(path.join(downloadedChapter, '00000.jpg'), 'image')
    fs.mkdirSync(emptyChapter)
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 1.zip'), 'zip')
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 2.zip'), 'zip')
    fs.writeFileSync(path.join(mangaCompressFolder, 'Chapter 2.jpg'), 'cover')

    const chapters = getLocalChapterNames(mangaFolder, mangaCompressFolder)

    assert.deepEqual([...chapters].sort(), ['Chapter 1', 'Chapter 2'])
    assert.equal(countLocalChapters(mangaFolder, mangaCompressFolder), 2)
    assert.isTrue(localChapterExists(mangaFolder, mangaCompressFolder, 'Chapter 2'))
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
              buffer: async () => (failed ? Buffer.alloc(0) : Buffer.from(url)),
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
      assert.isTrue(await service.check_update())
      await service.compress_manga()
      assert.deepEqual(fs.readdirSync(mangaCompressFolder), ['.smanga'])

      secondImageAvailable = true
      const retry = createService()
      assert.isTrue(await retry.download_chapter(chapter, saveImageCount))
      assert.deepEqual(readChapters(), [{ ...chapter, imageCount: 2 }, legacyChapter])
      assert.deepEqual(imageRequests, [firstUrl, secondUrl, secondUrl, secondUrl, secondUrl])
      assert.deepEqual(fs.readdirSync(chapterPath).sort(), ['00000.jpg', '00001.jpg'])
      assert.equal(fs.readFileSync(path.join(chapterPath, '00000.jpg'), 'utf-8'), firstUrl)
      assert.equal(fs.readFileSync(path.join(chapterPath, '00001.jpg'), 'utf-8'), secondUrl)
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
})
