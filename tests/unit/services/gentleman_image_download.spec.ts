import childProcess from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { mock } from 'node:test'
import sharp from 'sharp'
import { test } from '@japa/runner'
import Gentleman from '#services/gentleman'
import { auditChapterImages } from '#services/image-audit'
import { readChapterPageFiles } from '#services/chapter-page-audit'
import { gentlemanBrowser } from '#api/browser'
import { MangaTask } from '#api/task'
import MangaResult from '#models/manga_result'
import { PassThroughScheduler } from '#services/scheduler'
import { chapterStorage } from '#services/storage-client'
import { storageOperations } from '#services/storage-operations'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'
import { assertGentlemanDownloadResult } from '#tests/helpers/download_assertions'
import { get_config, set_config } from '#utils/index'
import { hasChapterRepair, markChapterForRepair } from '#utils/chapter-repair'
import { writeChapterImageCount } from '#utils/chapter-meta'
import { zip_directory } from '#utils/zip'

const pageBuffer = (text: string) => Buffer.from(text.padEnd(300))

test.group('Gentleman image download', (group) => {
  const root = path.join(getTestDataRoot(), 'unit', 'gentleman-image-download')
  const downloadPath = path.join(root, 'download')
  const organizePath = path.join(root, 'organize')
  let originalConfig: any

  group.each.setup(() => {
    originalConfig = get_config()?.gentleman
    fs.rmSync(root, { recursive: true, force: true })
    fs.mkdirSync(downloadPath, { recursive: true })
    fs.mkdirSync(organizePath, { recursive: true })
    set_config({
      gentleman: {
        ...(originalConfig || {}),
        downloadPath,
        organizePath,
        organize: false,
        detailPageDelayMinMs: 0,
        detailPageDelayMaxMs: 0,
        challengeRetryDelayMs: 0,
        detailPageRetry: 3,
      },
    })
    gentlemanBrowser.clear_buffs()
    gentlemanBrowser.set_image_capture_mode('all')
  })

  group.each.teardown(() => {
    gentlemanBrowser.clear_buffs()
    gentlemanBrowser.set_image_capture_mode('all')
    set_config({ gentleman: originalConfig || {} })
    fs.rmSync(root, { recursive: true, force: true })
  })

  test('blocks detail images but allows top-level navigation to the signed original', async ({ assert }) => {
    const thumbnailUrl = 'https://t5.qy0.ru/data/t/1/1/thumb.jpg'
    const unsignedImageUrl = 'https://img5.qy0.ru/data/1/1/001.jpg'
    const originalImageUrl = 'https://img5.qy0.ru/data/1/1/001.jpg?verify=signed'

    const makeRequest = (url: string, resourceType = 'image') => {
      let aborted = 0
      let continued = 0
      return {
        request: {
          resourceType: () => resourceType,
          url: () => url,
          abort: async () => {
            aborted++
          },
          continue: async () => {
            continued++
          },
        },
        counts: () => ({ aborted, continued }),
      }
    }

    gentlemanBrowser.set_image_capture_mode('none')
    const page = {}
    for (const url of [thumbnailUrl, unsignedImageUrl, originalImageUrl]) {
      const image = makeRequest(url)
      await (gentlemanBrowser as any).handleRequest(page, image.request)
      assert.deepEqual(image.counts(), { aborted: 1, continued: 0 })
    }
    const originalNavigation = makeRequest(originalImageUrl, 'document')
    await (gentlemanBrowser as any).handleRequest(page, originalNavigation.request)
    assert.deepEqual(originalNavigation.counts(), { aborted: 0, continued: 1 })
  })

  test('extracts the signed original image URL from the saved detail page', ({ assert }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Signed Image Test',
      url: 'https://www.wnacg.ru/photos-index-aid-384066.html',
    })
    const html = fs.readFileSync(
      path.join(process.cwd(), 'tests', 'html', 'photos-view-id-32938947.html'),
      'utf-8'
    )

    const imageUrl = (service as any).get_view_image_url(
      html,
      'https://www.wnacg.ru/photos-view-id-32938947.html'
    )

    assert.equal(
      imageUrl,
      'https://img5.qy0.ru/data/3840/66/76_02.jpg?verify=1789257600--s-Usr0hIDYJOmmcq46qZZz7bymzVIISAxaxg7usPl4'
    )
    assert.equal(
      (service as any).get_view_image_url(
        '<img id="picarea" data-src="/original.jpg" src="/original.jpg?verify=current">',
        'https://www.wnacg.ru/photos-view-id-32938947.html'
      ),
      'https://www.wnacg.ru/original.jpg?verify=current'
    )
    assert.equal(
      (service as any).get_view_image_url(
        '<html><body>image unavailable</body></html>',
        'https://www.wnacg.ru/photos-view-id-32938947.html'
      ),
      ''
    )
  })

  test('filters collection entries from the updated search result list', ({ assert }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: '撩慾按摩師',
      url: 'https://www.wnacg.ru/search/?q=撩慾按摩師',
    })
    const html = fs.readFileSync(
      path.join(process.cwd(), 'tests', 'html', '新版列表-特殊元素.html'),
      'utf-8'
    )

    const chapters = service.get_page_chapters(html)

    assert.lengthOf(chapters, 10)
    assert.notInclude(
      chapters.map((chapter) => chapter.url),
      'https://www.wnacg.ru/photos-index-aid-390047.html'
    )
    assert.include(
      chapters.map((chapter) => chapter.url),
      'https://www.wnacg.ru/photos-index-aid-393072.html'
    )
  })

  test('reuses pagination/detail pages and streams every image buffer to disk', async ({
    assert,
  }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Detail Page Test',
      url: 'https://www.wnacg.ru/photos-index-aid-1.html',
    })
    const chapterUrl = 'https://www.wnacg.ru/photos-index-aid-1.html'
    const nextChapterPageUrl = 'https://www.wnacg.ru/photos-index-page-2-aid-1.html'
    const firstViewUrl = 'https://www.wnacg.ru/photos-view-id-11.html'
    const secondViewUrl = 'https://www.wnacg.ru/photos-view-id-12.html'
    const firstImageUrl = 'https://img5.qy0.ru/data/1/1/001.jpg?verify=111--first'
    const secondImageUrl = 'https://img5.qy0.ru/data/1/1/002.jpg?verify=222--second'
    const detailImages = new Map([
      [firstViewUrl, firstImageUrl],
      [secondViewUrl, secondImageUrl],
    ])
    const images = new Map([
      [firstImageUrl, pageBuffer('first')],
      [secondImageUrl, pageBuffer('second')],
    ])
    const listPageUrls: string[] = []
    const detailPageUrls: string[] = []
    const blockedImageUrls: string[] = []
    const originalNewPage = gentlemanBrowser.new_page
    let createdPages = 0
    let closedPages = 0
    const pages = new Map<string, string>([
      [
        chapterUrl,
        `<div class="gallary_wrap">
          <div class="gallary_item"><a href="/photos-view-id-11.html"><img src="//t5.qy0.ru/data/t/1/1/thumb.jpg"></a></div>
        </div><div class="comment_wrap"></div>
        <div class="paginator"><span class="next"><a href="/photos-index-page-2-aid-1.html">後頁</a></span><div class="f_right"></div>`,
      ],
      [
        nextChapterPageUrl,
        `<div class="gallary_wrap">
          <div class="gallary_item"><a href="/photos-view-id-12.html"><img src="//t5.qy0.ru/data/t/1/2/thumb.jpg"></a></div>
        </div><div class="comment_wrap"></div>`,
      ],
      [firstViewUrl, '<img src="//img5.qy0.ru/data/1/1/001.jpg?verify=111--first" id="picarea">'],
      [secondViewUrl, '<img id="picarea" src="//img5.qy0.ru/data/1/1/002.jpg?verify=222--second">'],
    ])

    gentlemanBrowser.new_page = async () => {
      const pageKind = createdPages++ === 0 ? 'list' : 'detail'
      let currentUrl = ''

      return {
        goto: async (url: string) => {
          currentUrl = url
          if (pageKind === 'list') listPageUrls.push(url)
          else detailPageUrls.push(url)
          const image = images.get(url)
          if (image) {
            return {
              status: () => 200,
              headers: () => ({ 'content-type': 'image/jpeg' }),
              buffer: async () => image,
            }
          }
          return { status: () => 200 }
        },
        content: async () => {
          const imageUrl = detailImages.get(currentUrl)
          if (imageUrl) {
            await (gentlemanBrowser as any).handleRequest({}, {
              resourceType: () => 'image',
              url: () => imageUrl,
              abort: async () => {
                blockedImageUrls.push(imageUrl)
              },
              continue: async () => {},
            })
          }
          return pages.get(currentUrl) || ''
        },
        setCacheEnabled: async () => {},
        title: async () => 'image detail',
        close: async () => {
          closedPages++
        },
      } as any
    }

    const chapter = { name: 'Detail Page Test 1話', url: chapterUrl, imageNum: 2, images: [] }
    const chapterPath = path.join(downloadPath, 'Detail Page Test', chapter.name)
    fs.mkdirSync(chapterPath, { recursive: true })
    fs.writeFileSync(path.join(chapterPath, 'old.jpg'), 'previous original')
    markChapterForRepair(chapterPath, 2)
    try {
      await (service as any).download_chapter_images(chapter)
    } finally {
      gentlemanBrowser.new_page = originalNewPage
    }

    assert.deepEqual(listPageUrls, [chapterUrl, nextChapterPageUrl])
    assert.deepEqual(detailPageUrls, [firstViewUrl, firstImageUrl, secondViewUrl, secondImageUrl])
    assert.deepEqual(blockedImageUrls, [firstImageUrl, secondImageUrl])
    assert.equal(createdPages, 2)
    assert.equal(closedPages, 2)
    assert.deepEqual(chapter.images, [firstImageUrl, secondImageUrl])
    assert.deepEqual(fs.readFileSync(path.join(chapterPath, '001.jpg')), pageBuffer('first'))
    assert.deepEqual(fs.readFileSync(path.join(chapterPath, '002.jpg')), pageBuffer('second'))
    assert.isFalse(fs.existsSync(path.join(chapterPath, 'old.jpg')))
    assert.isFalse(hasChapterRepair(chapterPath))
    assert.isFalse(fs.existsSync(`${chapterPath}.downloading`))
    const metadata = JSON.parse(
      fs.readFileSync(path.join(downloadPath, 'Detail Page Test', '.smanga', 'meta.json'), 'utf-8')
    )
    assert.equal(metadata.chapters[0].imageCount, 2)
    await service.organize_files()
    const archivedMetadata = JSON.parse(
      fs.readFileSync(path.join(organizePath, 'Detail Page Test', '.smanga', 'meta.json'), 'utf-8')
    )
    assert.deepEqual(archivedMetadata.chapters, metadata.chapters)
  })

  test('directly reads the signed image with the detail page as referer', async ({
    assert,
  }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Direct Buffer Fallback',
      url: 'https://www.wnacg.ru/photos-index-aid-2.html',
    })
    const viewUrl = 'https://www.wnacg.ru/photos-view-id-21.html'
    const imageUrl = 'https://img5.qy0.ru/data/2/1/001.jpg?verify=direct'
    const originalNewPage = gentlemanBrowser.new_page
    let currentUrl = ''
    let cacheDisabled = false
    let directReferer = ''

    ;(service as any).get_chapter_view_urls = async () => [viewUrl]
    gentlemanBrowser.new_page = async () =>
      ({
        goto: async (url: string, options?: { referer?: string }) => {
          currentUrl = url
          if (url === imageUrl) {
            directReferer = options?.referer || ''
            return {
              status: () => 200,
              headers: () => ({ 'content-type': 'image/jpeg' }),
              buffer: async () => pageBuffer('direct-image'),
            }
          }
          return { status: () => 200, headers: () => ({ 'content-type': 'text/html' }) }
        },
        content: async () => `<img id="picarea" src="${imageUrl}">`,
        title: async () => 'image detail',
        setCacheEnabled: async (enabled: boolean) => {
          cacheDisabled = !enabled
        },
        close: async () => {},
      }) as any

    const chapter = {
      name: 'Direct Buffer Fallback 1話',
      url: 'https://www.wnacg.ru/photos-index-aid-2.html',
      images: [],
    }
    try {
      await (service as any).download_chapter_images(chapter)
    } finally {
      gentlemanBrowser.new_page = originalNewPage
    }

    const chapterPath = path.join(downloadPath, 'Direct Buffer Fallback', chapter.name)
    assert.deepEqual(fs.readFileSync(path.join(chapterPath, '001.jpg')), pageBuffer('direct-image'))
    assert.equal(currentUrl, imageUrl)
    assert.equal(directReferer, viewUrl)
    assert.isTrue(cacheDisabled)
    assert.deepEqual(chapter.images, [imageUrl])
    const metadata = JSON.parse(
      fs.readFileSync(
        path.join(downloadPath, 'Direct Buffer Fallback', '.smanga', 'meta.json'),
        'utf-8'
      )
    )
    assert.deepEqual(metadata.chapters, [{ name: chapter.name, url: chapter.url, imageCount: 1 }])
  })

  test('refreshes the detail link after an original image returns 403', async ({ assert }) => {
    set_config({
      gentleman: {
        ...get_config('gentleman'),
        detailImageDirectRetry: 2,
        detailImageDirectRetryDelayMs: 0,
      },
    })
    const chapterUrl = 'https://www.wnacg.ru/photos-index-aid-2.html'
    const viewUrl = 'https://www.wnacg.ru/photos-view-id-21.html'
    const bareUrl = 'https://img5.qy0.ru/data/2/1/001.jpg'
    const signedUrl = `${bareUrl}?verify=refreshed`
    const chapter = { name: 'Refresh 1話', url: chapterUrl, imageNum: 1, images: [] }
    const service = new Gentleman({ website: 'gentleman', id: 1, name: 'Refresh', url: chapterUrl })
    const originalNewPage = gentlemanBrowser.new_page
    const navigations: string[] = []
    let detailReads = 0

    ;(service as any).get_chapter_view_urls = async () => [viewUrl]
    gentlemanBrowser.new_page = async () =>
      ({
        goto: async (url: string, options?: { referer?: string }) => {
          navigations.push(url)
          if (url === viewUrl) return { status: () => 200 }
          assert.equal(options?.referer, viewUrl)
          if (url === bareUrl) return { status: () => 403, headers: () => ({}) }
          return {
            status: () => 200,
            headers: () => ({ 'content-type': 'image/jpeg' }),
            buffer: async () => pageBuffer('refreshed-original'),
          }
        },
        content: async () =>
          `<img id="picarea" src="${++detailReads === 1 ? bareUrl : signedUrl}">`,
        title: async () => 'image detail',
        setCacheEnabled: async () => {},
        close: async () => {},
      }) as any

    try {
      await (service as any).download_chapter_images(chapter)
    } finally {
      gentlemanBrowser.new_page = originalNewPage
    }

    assert.deepEqual(navigations, [viewUrl, bareUrl, viewUrl, signedUrl])
    assert.deepEqual(chapter.images, [signedUrl])
    assert.deepEqual(
      fs.readFileSync(path.join(downloadPath, 'Refresh', chapter.name, '001.jpg')),
      pageBuffer('refreshed-original')
    )
  })

  test('replaces the detail page after 58 loads', async ({ assert }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Detail Page Rotation',
      url: 'https://www.wnacg.ru/photos-index-aid-58.html',
    })
    const viewUrls = Array.from(
      { length: 59 },
      (_, index) => `https://www.wnacg.ru/photos-view-id-${index + 1}.html`
    )
    const imageUrls = Array.from({ length: 59 }, (_, index) => {
      const fileName = `${String(index + 1).padStart(3, '0')}.jpg`
      return `https://img5.qy0.ru/data/58/1/${fileName}?verify=rotation-${index + 1}`
    })
    const originalNewPage = gentlemanBrowser.new_page
    const detailPageIds: number[] = []
    const originalPageIds: number[] = []
    const closedPageIds: number[] = []
    let createdPages = 0

    ;(service as any).config.detailPageMaxLoadsPerTab = 58
    ;(service as any).get_chapter_view_urls = async () => viewUrls
    ;(service as any).get_detail_image_url = async (
      page: { id: number },
      _chapter: unknown,
      viewUrl: string
    ) => {
      const index = viewUrls.indexOf(viewUrl)
      detailPageIds.push(page.id)
      return imageUrls[index]
    }
    gentlemanBrowser.new_page = async () => {
      const id = ++createdPages
      return {
        id,
        setCacheEnabled: async () => {},
        goto: async (url: string) => {
          originalPageIds.push(id)
          return {
            status: () => 200,
            headers: () => ({ 'content-type': 'image/jpeg' }),
            buffer: async () => pageBuffer(url),
          }
        },
        close: async () => {
          closedPageIds.push(id)
        },
      } as any
    }

    const chapter = {
      name: 'Detail Page Rotation 1話',
      url: 'https://www.wnacg.ru/photos-index-aid-58.html',
      imageNum: 59,
      images: [],
    }
    try {
      await (service as any).download_chapter_images(chapter)
    } finally {
      gentlemanBrowser.new_page = originalNewPage
    }

    assert.deepEqual(detailPageIds, [...Array(58).fill(1), 2])
    assert.deepEqual(originalPageIds, detailPageIds)
    assert.equal(createdPages, 2)
    assert.deepEqual(closedPageIds, [1, 2])
    assert.lengthOf(chapter.images, 59)
  })

  test('restarts a frozen browser and resumes pagination from its checkpoint', async ({
    assert,
  }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Pagination Recovery',
      url: 'https://www.wnacg.ru/photos-index-aid-62.html',
    })
    const firstPageUrl = 'https://www.wnacg.ru/photos-index-aid-62.html'
    const secondPageUrl = 'https://www.wnacg.ru/photos-index-page-2-aid-62.html'
    const firstViewUrl = 'https://www.wnacg.ru/photos-view-id-621.html'
    const secondViewUrl = 'https://www.wnacg.ru/photos-view-id-622.html'
    const pageProgressPath = path.join(root, 'pagination-recovery', '.gentleman-pages.jsonl')
    fs.mkdirSync(path.dirname(pageProgressPath), { recursive: true })
    fs.writeFileSync(pageProgressPath, [
      JSON.stringify({
        pageNumber: 1,
        pageUrl: firstPageUrl,
        nextPageUrl: secondPageUrl,
        viewUrls: [firstViewUrl],
      }),
      '{"pageNumber":2,',
    ].join('\n'))

    const pages = new Map<string, string>([
      [
        secondPageUrl,
        `<div class="gallary_wrap"><a href="/photos-view-id-622.html">second</a></div>
         <div class="comment_wrap"></div>`,
      ],
    ])
    const originalNewPage = gentlemanBrowser.new_page
    let newPageCalls = 0
    let secondPageAttempts = 0
    let restartCalls = 0

    gentlemanBrowser.new_page = async () => {
      newPageCalls++
      return { close: async () => {} } as any
    }
    ;(service as any).get_page_html = async (
      _page: unknown,
      url: string,
      options: { retry?: number }
    ) => {
      assert.equal(options.retry, 1)
      assert.equal(url, secondPageUrl)
      if (url === secondPageUrl) {
        secondPageAttempts++
        if (secondPageAttempts === 1) {
          throw new Error(
            `Gentleman 页面重试耗尽: ${url}, 原因: Navigation timeout of 60000 ms exceeded`
          )
        }
      }
      return pages.get(url) || ''
    }
    ;(service as any).restart_gentleman_browser = async (
      _chapterName: string,
      pageUrl: string,
      attempt: number
    ) => {
      restartCalls++
      assert.equal(pageUrl, secondPageUrl)
      assert.equal(attempt, 1)
      return { close: async () => {} } as any
    }

    const chapter = {
      name: 'Pagination Recovery 1話',
      url: firstPageUrl,
      imageNum: 2,
      images: [],
    }
    let viewUrls: string[]
    try {
      viewUrls = await (service as any).get_chapter_view_urls(chapter, pageProgressPath)
    } finally {
      gentlemanBrowser.new_page = originalNewPage
    }

    assert.deepEqual(viewUrls, [firstViewUrl, secondViewUrl])
    assert.equal(newPageCalls, 1)
    assert.equal(secondPageAttempts, 2)
    assert.equal(restartCalls, 1)

    const checkpoints = fs
      .readFileSync(pageProgressPath, 'utf-8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
    assert.deepEqual(
      checkpoints.map((item) => item.pageNumber),
      [1, 2]
    )

    const resumedService = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Pagination Recovery',
      url: firstPageUrl,
    })
    let unexpectedPageCreations = 0
    gentlemanBrowser.new_page = async () => {
      unexpectedPageCreations++
      return { close: async () => {} } as any
    }
    let resumedViewUrls: string[]
    try {
      resumedViewUrls = await (resumedService as any).get_chapter_view_urls(
        chapter,
        pageProgressPath
      )
    } finally {
      gentlemanBrowser.new_page = originalNewPage
    }

    assert.deepEqual(resumedViewUrls, [firstViewUrl, secondViewUrl])
    assert.equal(unexpectedPageCreations, 0)
  })

  test('resumes a small-image repair and replaces the organized ZIP only after verification', async ({
    assert,
  }) => {
    set_config({ gentleman: { ...get_config('gentleman'), detailImageDirectRetry: 1 } })
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Resume Test',
      url: 'https://www.wnacg.ru/photos-index-aid-9.html',
    })
    const chapterUrl = 'https://www.wnacg.ru/photos-index-aid-9.html'
    const firstViewUrl = 'https://www.wnacg.ru/photos-view-id-91.html'
    const secondViewUrl = 'https://www.wnacg.ru/photos-view-id-92.html'
    const firstImageUrl = 'https://img5.qy0.ru/data/9/1/091.jpg?verify=old'
    const secondImageUrl = 'https://img5.qy0.ru/data/9/1/092.jpg?verify=new'
    const chapterName = 'Resume Test 1話'
    const chapterPath = path.join(downloadPath, 'Resume Test', chapterName)
    const downloadingPath = `${chapterPath}.downloading`
    const archiveBook = path.join(organizePath, 'Resume Test')
    const archive = path.join(archiveBook, '001.zip')
    const archiveMeta = path.join(archiveBook, '.smanga')
    const fixture = path.join(root, 'partial-archive')
    fs.mkdirSync(fixture)
    fs.writeFileSync(path.join(fixture, '001.jpg'), Buffer.alloc(300))
    fs.writeFileSync(path.join(fixture, '002.jpg'), Buffer.alloc(100))
    fs.mkdirSync(archiveMeta, { recursive: true })
    fs.writeFileSync(path.join(archiveMeta, 'meta.json'), JSON.stringify({
      title: 'Resume Test',
      chapters: [{ name: chapterName, imageCount: 2 }],
      archiveChapters: [{
        name: '001',
        imageCount: 2,
        pages: ['001.jpg', '002.jpg'],
        pageSources: [
          { page: '001.jpg', chapter: chapterName, file: '091.jpg' },
          { page: '002.jpg', chapter: chapterName, file: '092.jpg' },
        ],
      }],
    }))
    await zip_directory(fixture, archive)
    const oldZip = fs.readFileSync(archive)
    const audit = await auditChapterImages('gentleman', [[
      { directory: downloadPath, role: 'download' },
      { directory: organizePath, role: 'organized' },
    ]], { deleteMissingArchives: true, log() {} })
    assert.equal(audit.marked, 1)
    assert.equal(audit.incomplete, 0)
    assert.deepEqual(fs.readFileSync(archive), oldZip)
    assert.isFalse(fs.existsSync(chapterPath))
    fs.mkdirSync(downloadingPath, { recursive: true })
    const cachedPage = Buffer.alloc(300, 1)
    const smallPage = Buffer.alloc(100, 2)
    const repairedPage = Buffer.alloc(300, 2)
    fs.writeFileSync(path.join(downloadingPath, '091.jpg'), cachedPage)
    fs.writeFileSync(path.join(downloadingPath, '092.jpg'), smallPage)
    fs.writeFileSync(path.join(downloadingPath, '099.jpg'), smallPage)
    fs.writeFileSync(
      path.join(downloadingPath, '.gentleman-progress.jsonl'),
      [
        { viewUrl: firstViewUrl, imageUrl: firstImageUrl, fileName: '091.jpg' },
        { viewUrl: secondViewUrl, imageUrl: secondImageUrl, fileName: '092.jpg' },
      ].map((record) => `${JSON.stringify(record)}\n`).join('')
    )

    const pages = new Map<string, string>([
      [
        chapterUrl,
        `<div class="gallary_wrap">
          <a href="/photos-view-id-91.html">first</a>
          <a href="/photos-view-id-92.html">second</a>
        </div><div class="comment_wrap"></div>`,
      ],
      [secondViewUrl, `<img id="picarea" src="${secondImageUrl}">`],
    ])
    const detailPageUrls: string[] = []
    const directRequests: string[] = []
    const originalNewPage = gentlemanBrowser.new_page
    let createdPages = 0
    let healthy = false

    gentlemanBrowser.new_page = async () => {
      const pageKind = createdPages++ === 0 ? 'list' : 'detail'
      let currentUrl = ''
      return {
        goto: async (url: string) => {
          currentUrl = url
          if (url === secondImageUrl) {
            directRequests.push(url)
            return {
              status: () => 200,
              headers: () => ({ 'content-type': 'image/jpeg' }),
              buffer: async () => (healthy ? repairedPage : smallPage),
            }
          }
          if (pageKind === 'detail') detailPageUrls.push(url)
          return { status: () => 200 }
        },
        content: async () => pages.get(currentUrl) || '',
        title: async () => 'resume test',
        setCacheEnabled: async () => {},
        close: async () => {},
      } as any
    }

    const chapter = { name: chapterName, url: chapterUrl, imageNum: 2, images: [] }
    try {
      await assert.rejects(async () => {
        await (service as any).download_chapter_images(chapter, chapterName)
      }, /原图仍不足 250 字节/)
      assert.deepEqual(fs.readFileSync(archive), oldZip)
      assert.isTrue(hasChapterRepair(chapterPath))
      healthy = true

      const rename = fs.renameSync
      const locked = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
        if (target === archive) throw new Error('archive locked')
        rename(source, target)
      })
      const publish = mock.method(chapterStorage, 'publish', storageOperations.publishChapter)
      try {
        await assert.rejects(async () => {
          await (service as any).download_chapter_images(chapter, chapterName)
        }, /archive locked/)
      } finally {
        publish.mock.restore()
        locked.mock.restore()
      }
      assert.deepEqual(fs.readFileSync(archive), oldZip)
      assert.isTrue(hasChapterRepair(chapterPath))
      assert.isFalse(fs.existsSync(chapterPath))
      await (service as any).download_chapter_images(chapter, chapterName)
    } finally {
      gentlemanBrowser.new_page = originalNewPage
    }

    assert.deepEqual(detailPageUrls, [secondViewUrl, secondViewUrl])
    assert.deepEqual(directRequests, [secondImageUrl, secondImageUrl])
    assert.deepEqual(fs.readFileSync(path.join(chapterPath, '091.jpg')), cachedPage)
    assert.deepEqual(fs.readFileSync(path.join(chapterPath, '092.jpg')), repairedPage)
    assert.isFalse(fs.existsSync(path.join(chapterPath, '099.jpg')))
    assert.isFalse(fs.existsSync(downloadingPath))
    assert.isFalse(hasChapterRepair(chapterPath))
    assert.deepEqual((await readChapterPageFiles(archive, true)).map(({ name }) => name).sort(), [
      '001.jpg', '002.jpg',
    ])
    assert.deepEqual(chapter.images, [firstImageUrl, secondImageUrl])
  })

  test('restarts a frozen browser and retries the current image detail page', async ({
    assert,
  }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Frozen Detail',
      url: 'https://www.wnacg.ru/photos-index-aid-33733485.html',
    })
    const viewUrl = 'https://www.wnacg.ru/photos-view-id-33733485.html'
    const imageUrl = 'https://img5.qy0.ru/data/3373/34/85.jpg?verify=restarted'
    const chapter = {
      name: 'Frozen Detail 1話',
      url: 'https://www.wnacg.ru/photos-index-aid-33733485.html',
      imageNum: 1,
      images: [],
    }
    const originalNewPage = gentlemanBrowser.new_page
    let frozenPageAttempts = 0
    let restartedPageAttempts = 0
    let restartCalls = 0

    ;(service as any).get_chapter_view_urls = async () => [viewUrl]
    gentlemanBrowser.new_page = async () =>
      ({
        goto: async () => {
          frozenPageAttempts++
          throw new Error('Navigation timeout of 60000 ms exceeded')
        },
        close: async () => {},
      }) as any
    ;(service as any).restart_gentleman_browser = async (
      chapterName: string,
      pageUrl: string,
      attempt: number,
      pageType: string
    ) => {
      restartCalls++
      assert.equal(chapterName, chapter.name)
      assert.equal(pageUrl, viewUrl)
      assert.equal(attempt, 1)
      assert.equal(pageType, '图片详情页')

      return {
        goto: async (url: string) => {
          if (url === imageUrl) {
            return {
              status: () => 200,
              headers: () => ({ 'content-type': 'image/jpeg' }),
              buffer: async () => pageBuffer('recovered-image'),
            }
          }
          restartedPageAttempts++
          return { status: () => 200 }
        },
        content: async () => `<img id="picarea" src="${imageUrl}">`,
        setCacheEnabled: async () => {},
        title: async () => 'recovered',
        close: async () => {},
      } as any
    }

    try {
      await (service as any).download_chapter_images(chapter)
    } finally {
      gentlemanBrowser.new_page = originalNewPage
    }

    assert.equal(frozenPageAttempts, 1)
    assert.equal(restartCalls, 1)
    assert.equal(restartedPageAttempts, 1)
    assert.deepEqual(chapter.images, [imageUrl])
    assert.equal(
      fs.readFileSync(path.join(downloadPath, 'Frozen Detail', chapter.name, '85.jpg'), 'utf-8').trimEnd(),
      'recovered-image'
    )
  })

  test('backs off and retries when a detail request reaches the security challenge', async ({
    assert,
  }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Challenge Test',
      url: 'https://www.wnacg.ru/photos-index-aid-1.html',
    })
    const waitCalls: number[] = []
    let attempt = 0
    const page = {
      goto: async () => {
        attempt++
        return { status: () => 200 }
      },
      content: async () => {
        if (attempt === 1) return '<html><body>正在进行安全验证 Ray ID: test</body></html>'

        const imageUrl = 'https://img5.qy0.ru/data/1/1/001.jpg?verify=retry-ok'
        return `<img id="picarea" src="${imageUrl}">`
      },
      title: async () => (attempt === 1 ? '请稍候…' : '001'),
    }

    ;(service as any).wait = async (milliseconds: number) => waitCalls.push(milliseconds)
    const imageUrl = await (service as any).get_detail_image_url(
      page,
      { name: 'Challenge Test 1話' },
      'https://www.wnacg.ru/photos-view-id-1.html'
    )

    assert.equal(attempt, 2)
    assert.deepEqual(waitCalls, [0])
    assert.equal(imageUrl, 'https://img5.qy0.ru/data/1/1/001.jpg?verify=retry-ok')
  })

  test('removes verify parameters from filenames', ({ assert }) => {
    const service = new Gentleman({
      website: 'gentleman',
      id: 1,
      name: 'Verified Download',
      url: 'https://www.wnacg.ru/photos-index-aid-1.html',
    })
    const imageUrl = 'https://img5.qy0.ru/data/3840/66/76_02.jpg?verify=123--signature'

    assert.equal((service as any).get_image_file_name(imageUrl, 0), '76_02.jpg')
  })

  test('archives encoded, legacy and single-chapter pages and fills missing output files on retry', async ({
    assert,
  }) => {
    const service = new Gentleman({ website: 'gentleman', id: 1, name: 'Archive Formats', url: '' })
    const mangaDir = path.join(downloadPath, 'Archive Formats')
    const archive = path.join(organizePath, 'Archive Formats')
    const meta = path.join(archive, '.smanga')
    const fixtures = [
      '000000a.webp',
      '001001a.webp',
      '001002.PNG',
      '001003_logo.webp',
      'advert.gif',
      'notes.txt',
      'Archive Formats 76-77話/76_02.jpg',
      'Archive Formats 76-77話/77_001.tiff',
      'Archive Formats 78話/001.avif',
      'Archive Formats 79話.downloading/79_01.jpg',
      '.smanga/meta.json',
    ]
    for (const name of fixtures) {
      const file = path.join(mangaDir, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, name)
    }
    const cover = await sharp({
      create: { width: 1, height: 1, channels: 3, background: 'red' },
    }).webp().toBuffer()
    fs.writeFileSync(path.join(mangaDir, '000a.webp'), cover)
    fs.writeFileSync(path.join(mangaDir, '000b.jpg'), Buffer.from('second cover'))
    fs.mkdirSync(path.join(archive, '001'), { recursive: true })
    fs.writeFileSync(path.join(archive, '001', '001a.webp'), 'existing archive page')

    await service.organize_files()
    await service.organize_files()

    assert.equal(fs.readFileSync(path.join(archive, '000', '000a.webp'), 'utf8'), '000000a.webp')
    assert.equal(fs.readFileSync(path.join(archive, '001', '001a.webp'), 'utf8'), 'existing archive page')
    assert.equal(fs.readFileSync(path.join(archive, '001', '002.PNG'), 'utf8'), '001002.PNG')
    assert.isTrue(fs.existsSync(path.join(archive, '001', '003_logo.webp')))
    assert.isTrue(fs.existsSync(path.join(archive, '76', '02.jpg')))
    assert.isTrue(fs.existsSync(path.join(archive, '77', '001.tiff')))
    assert.isTrue(fs.existsSync(path.join(archive, '78', '001.avif')))
    assert.deepEqual(fs.readdirSync(path.join(archive, '_extras')), ['advert.gif'])
    assert.isFalse(fs.existsSync(path.join(archive, '79')))
    assert.equal((await sharp(path.join(meta, 'cover.jpg')).metadata()).format, 'jpeg')
    assert.deepEqual(fs.readdirSync(meta).sort(), ['cover.jpg', 'cover2.jpg', 'meta.json'])
    assert.deepEqual(fs.readFileSync(path.join(mangaDir, '000a.webp')), cover)
  })

  test('organizes prefixed volumes with continuous chapter numbers in a versioned archive', async ({
    assert,
  }) => {
    const service = new Gentleman({ website: 'gentleman', id: 1, name: 'Collected', url: '' })
    const mangaDir = path.join(downloadPath, 'Collected')
    const archive = path.join(organizePath, 'Collected v2')
    const source = path.join(mangaDir, 'Collected 0-4話 v2')
    fs.mkdirSync(source, { recursive: true })
    for (const name of ['1000001.jpg', '1001001.jpg', '1001002.jpg', '1002001.jpg', '2001001.jpg', '2002001.jpg']) {
      fs.writeFileSync(path.join(source, name), name)
    }

    await service.organize_files()

    for (const [chapter, name] of [
      ['000', '1000001.jpg'],
      ['001', '1001001.jpg'],
      ['002', '1002001.jpg'],
      ['003', '2001001.jpg'],
      ['004', '2002001.jpg'],
    ]) {
      assert.equal(fs.readFileSync(path.join(archive, chapter, '001.jpg'), 'utf8'), name)
    }
    assert.equal(fs.readFileSync(path.join(archive, '.smanga', 'cover.jpg'), 'utf8'), '1001001.jpg')
  })

  test('keeps the service running after Gentleman archives downloads without Cookie setup', async ({
    assert,
  }) => {
    const config = get_config()
    const originalBrowser = gentlemanBrowser.browser
    const exit = mock.method(process, 'exit', (): never => {
      throw new Error('Unexpected process exit')
    })
    const shutdown = mock.method(childProcess, 'exec', (): never => {
      throw new Error('Unexpected shutdown command')
    })
    syncBuiltinESMExports()

    try {
      set_config({
        endAfterSetCookie: true,
        shutdownAfterSetCookie: true,
        gentleman: { ...config.gentleman, organize: true },
      })
      const task = {
        website: 'gentleman',
        id: 1,
        name: 'Archive Lifecycle',
        url: 'https://example.test',
      }
      const service = new Gentleman(task)
      gentlemanBrowser.browser = { connected: true, async close() {} } as any
      service.get_chapters = async () => []
      ;(service as any).ensureKoreanMangaAccess = async () => {}
      fs.mkdirSync(path.join(downloadPath, task.name), { recursive: true })
      fs.writeFileSync(path.join(downloadPath, task.name, '001001.jpg'), 'original page')

      let nextTaskRan = false
      const nextService = {
        async start() {
          nextTaskRan = true
        },
      }
      const queue = new MangaTask([task, { ...task, id: 2, name: 'Next task' }], (item) =>
        item.id === task.id ? service : nextService
      )
      queue.scheduler = new PassThroughScheduler()
      await queue.run()

      assert.equal(exit.mock.callCount(), 0)
      assert.equal(shutdown.mock.callCount(), 0)
      assert.isTrue(nextTaskRan)
      assert.isFalse(queue.running)
      assert.isNull(gentlemanBrowser.browser)
      assert.deepEqual(queue.get(), [])
      assert.isTrue(get_config().endAfterSetCookie)
      assert.isTrue(get_config().shutdownAfterSetCookie)
      assert.equal(
        fs.readFileSync(path.join(organizePath, task.name, '001', '001.jpg'), 'utf8'),
        'original page'
      )
    } finally {
      exit.mock.restore()
      shutdown.mock.restore()
      syncBuiltinESMExports()
      gentlemanBrowser.browser = originalBrowser
      set_config({
        endAfterSetCookie: config.endAfterSetCookie,
        shutdownAfterSetCookie: config.shutdownAfterSetCookie,
      })
    }
  })

  test('finishes archiving newly downloaded images before a corrupt index can reject the update', async ({
    assert,
  }) => {
    const config = get_config('gentleman')
    set_config({ gentleman: { ...config, organize: true } })
    const name = 'Corrupt Index'
    const task = { website: 'gentleman', id: 2, name, url: 'https://example.test' }
    const service = new Gentleman(task)
    const chapter = { name: `${name} 1-2話`, url: task.url, imageNum: 2, images: [] }
    service.get_chapters = async () => {
      Object.assign(service, { chapters: [chapter] })
      return [chapter]
    }
    ;(service as any).ensureKoreanMangaAccess = async () => {}
    const source = path.join(downloadPath, name, chapter.name)
    let downloads = 0
    ;(service as any).download_chapter_images = async () => {
      downloads++
      fs.mkdirSync(source)
      fs.writeFileSync(path.join(source, '001001.jpg'), 'page one')
      fs.writeFileSync(path.join(source, '002001.jpg'), 'page two')
      writeChapterImageCount(path.join(downloadPath, name, '.smanga', 'meta.json'), chapter, 'name', 2, {
        title: name, website: task.website, id: task.id, url: task.url,
      })
    }

    const archive = path.join(organizePath, name)
    let archivedBeforeIndex = false
    const index = mock.method(MangaResult, 'updateOrCreate', async (): Promise<never> => {
      archivedBeforeIndex =
        fs.existsSync(path.join(archive, '001', '001.jpg')) &&
        fs.existsSync(path.join(archive, '002', '001.jpg')) &&
        fs.existsSync(path.join(archive, '.smanga', 'meta.json'))
      throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' })
    })
    const originalBrowser = gentlemanBrowser.browser
    gentlemanBrowser.browser = { connected: true } as any
    try {
      await service.start()

      assert.equal(index.mock.callCount(), 1)
      assert.isTrue(archivedBeforeIndex)
      const archiveMeta = JSON.parse(
        fs.readFileSync(path.join(archive, '.smanga', 'meta.json'), 'utf8')
      )
      assert.equal(archiveMeta.chapters[0].imageNum, 2)
      assert.equal(archiveMeta.chapters[0].imageCount, 2)
      assert.equal(fs.readFileSync(path.join(source, '002001.jpg'), 'utf8'), 'page two')

      await service.start()

      assert.equal(downloads, 1)
      assert.equal(index.mock.callCount(), 2)
    } finally {
      gentlemanBrowser.browser = originalBrowser
      index.mock.restore()
    }
  })

  test('accepts continuous image sequences in a merged chapter and ignores its cover', ({
    assert,
  }) => {
    const mangaPath = path.join(downloadPath, 'Merged Chapter')
    const chapterPath = path.join(mangaPath, 'Merged Chapter 76-77話')
    fs.mkdirSync(path.join(mangaPath, '.smanga'), { recursive: true })
    fs.mkdirSync(chapterPath, { recursive: true })

    for (const fileName of ['76_01.jpg', '76_02.jpg', '77_01.jpg', '77_02.jpg', 'cover.jpg']) {
      fs.writeFileSync(path.join(chapterPath, fileName), Buffer.alloc(300))
    }

    assertGentlemanDownloadResult(assert, {
      downloadPath,
      minChapterCount: 1,
      minImageSize: 250,
    })
  })
})
