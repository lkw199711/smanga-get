import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { test } from '@japa/runner'
import { gentlemanBrowser, omegascansBrowser } from '#api/browser'
import Gentleman from '#services/gentleman'
import OmegaScans from '#services/omegascans'
import Toomics from '#services/toomics'
import { ToomicsBrowserSession } from '#services/toomics/browser-session'
import { ToomicsChapterDownloader, type ChapterInfo } from '#services/toomics/chapter-downloader'
import { ToomicsMetaFetcher } from '#services/toomics/meta-fetcher'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'
import {
  ChapterSourceError,
  ChapterUnavailableError,
  markChapterForRepair,
  pendingChapterRepairs,
} from '#utils/chapter-repair'
import { get_config, replace_config } from '#utils/index'

test('all three tasks download new chapters and repair marked ones while skipping completed chapters', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'repair-tasks-'))
  const config = get_config() ?? {}
  const downloadPath = path.join(root, 'download')
  const compressPath = path.join(root, 'compress')
  const downloaded: string[] = []
  const unavailableRequests: string[] = []
  const omegaTitle = 'Omega Repair'
  const toomicsTitle = 'Toomics Repair'
  const gentlemanTitle = 'Gentleman Repair'
  const completed = 'Chapter 0'
  const marked = 'Chapter 1'
  const ordinary = 'Chapter 2'
  const unavailable = 'Chapter 3'
  const missing = 'Chapter 4'
  const small = 'Chapter 5'
  const newBroken = 'Chapter 6'
  const gentlemanOldName = 'GentlemanRepair1話'
  const gentlemanOnlineName = 'Gentleman Repair 1話'
  let sourceFailure = ''
  const onlineNames = (repair: string) => [completed, repair, ordinary, ...(sourceFailure ? [sourceFailure] : [])]

  const restoreBrowser = gentlemanBrowser.browser
  const omegaInit = mock.method(omegascansBrowser, 'ensureBrowser', async () => null)
  const omegaPage = mock.method(omegascansBrowser, 'new_page', async () => ({}))
  const toomicsInit = mock.method(ToomicsBrowserSession.prototype, 'init', async () => true)
  const toomicsFetch = mock.method(ToomicsMetaFetcher.prototype, 'fetchMeta', async () => ({
    mangaName: toomicsTitle,
    meta: { title: toomicsTitle, finished: false },
    chapters: onlineNames(marked).map((name, index) => ({
      name,
      url: `https://example.test/${index}`,
    })),
  }))
  const toomicsDownload = mock.method(
    ToomicsChapterDownloader.prototype,
    'downloadChapter',
    async (chapter: ChapterInfo) => {
      if (chapter.chapterName === unavailable) {
        unavailableRequests.push(toomicsTitle)
        throw new ChapterUnavailableError(chapter.url, 404)
      }
      if (chapter.chapterName === small) {
        unavailableRequests.push(`${toomicsTitle}:small`)
        throw new Error('page is too small')
      }
      if (chapter.chapterName === newBroken) {
        unavailableRequests.push(`${toomicsTitle}:new`)
        throw new ChapterSourceError('原图加载失败')
      }
      downloaded.push(`Toomics:${chapter.chapterName}`)
      return 2
    }
  )

  try {
    replace_config({
      ...config,
      'endAfterSetCookie': false,
      'omegascans': { downloadPath, compressPath, e2eFastMode: true },
      'toomics': { noiseEnabled: false },
      'toomics-tc': { downloadPath, compressPath, jumpExist: true, e2eFastMode: true },
      'gentleman': { downloadPath, organizePath: path.join(root, 'organized'), organize: false },
    })
    for (const [title, chapter] of [
      [omegaTitle, marked],
      [toomicsTitle, marked],
      [gentlemanTitle, gentlemanOldName],
    ]) {
      const target = path.join(downloadPath, title, chapter)
      fs.mkdirSync(target, { recursive: true })
      fs.writeFileSync(path.join(target, 'old.jpg'), 'incomplete')
      markChapterForRepair(target, 2)
      markChapterForRepair(path.join(downloadPath, title, missing))
      const finished = path.join(downloadPath, title, completed)
      fs.mkdirSync(finished)
      fs.writeFileSync(path.join(finished, '00000.jpg'), 'already downloaded')
    }

    const omega = new OmegaScans({ website: 'omegascans', id: 1, name: omegaTitle })
    omega.get_meta = async () => {
      omega.meta = { chapters: onlineNames(marked).map((name) => ({ name, price: 0 })) }
    }
    omega.download_chapter = async (chapter) => {
      if (chapter.name === unavailable) {
        unavailableRequests.push(omegaTitle)
        throw new ChapterUnavailableError('https://example.test/omega', 410)
      }
      if (chapter.name === small) {
        unavailableRequests.push(`${omegaTitle}:small`)
        throw new Error('page is too small')
      }
      if (chapter.name === newBroken) {
        unavailableRequests.push(`${omegaTitle}:new`)
        throw new ChapterSourceError('原图加载失败')
      }
      downloaded.push(`OmegaScans:${chapter.name}`)
      return true
    }
    await omega.start()

    const runToomics = () => new Toomics({ website: 'toomics', id: 2, name: toomicsTitle }).start()
    await runToomics()

    const gentleman = new Gentleman({
      website: 'gentleman',
      id: 3,
      name: gentlemanTitle,
      url: 'https://example.test',
    })
    gentlemanBrowser.browser = { connected: true } as any
    ;(gentleman as any).ensureKoreanMangaAccess = async () => {}
    gentleman.get_chapters = async () => {
      const chapters = onlineNames(gentlemanOnlineName).map((name) => ({
        name,
        url: 'https://example.test',
        images: [],
      }))
      Object.assign(gentleman, { chapters })
      return chapters
    }
    ;(gentleman as any).download_chapter_images = async (
      chapter: { name: string },
      folder?: string
    ) => {
      if (chapter.name === unavailable) {
        unavailableRequests.push(gentlemanTitle)
        throw new ChapterUnavailableError('https://example.test/gentleman', 404)
      }
      if (chapter.name === small) {
        unavailableRequests.push(`${gentlemanTitle}:small`)
        throw new Error('page is too small')
      }
      if (chapter.name === newBroken) {
        unavailableRequests.push(`${gentlemanTitle}:new`)
        throw new ChapterSourceError('原图加载失败')
      }
      downloaded.push(`Gentleman:${chapter.name}${folder ? `:${folder}` : ''}`)
    }
    await gentleman.start()

    assert.deepEqual(downloaded, [
      `OmegaScans:${ordinary}`,
      `OmegaScans:${marked}`,
      `Toomics:${ordinary}`,
      `Toomics:${marked}`,
      `Gentleman:${ordinary}`,
      `Gentleman:${gentlemanOnlineName}:${gentlemanOldName}`,
    ])
    const tasks = [
      { title: omegaTitle, original: marked, run: () => omega.start() },
      { title: toomicsTitle, original: marked, run: runToomics },
      { title: gentlemanTitle, original: gentlemanOldName, run: () => gentleman.start() },
    ]
    for (const failure of [unavailable, small]) {
      sourceFailure = failure
      for (const { title, run } of tasks) {
        markChapterForRepair(path.join(downloadPath, title, failure), 2, undefined, { checkImageSize: true })
        await assert.rejects(run, /跳过打包/)
      }
    }
    sourceFailure = newBroken
    for (const { run } of tasks) await assert.rejects(run, /跳过打包/)
    for (const { title, original, run } of tasks) {
      const manga = path.join(downloadPath, title)
      assert.sameMembers([...pendingChapterRepairs(manga)], [original, unavailable, missing, small, newBroken])
      assert.deepEqual([...pendingChapterRepairs(manga, 'ready')], [original])
      await run()
    }

    assert.sameMembers(unavailableRequests, [
      omegaTitle, `${omegaTitle}:small`, toomicsTitle, `${toomicsTitle}:small`,
      gentlemanTitle, `${gentlemanTitle}:small`,
      `${omegaTitle}:new`, `${toomicsTitle}:new`, `${gentlemanTitle}:new`,
    ])
  } finally {
    gentlemanBrowser.browser = restoreBrowser
    omegaInit.mock.restore()
    omegaPage.mock.restore()
    toomicsInit.mock.restore()
    toomicsFetch.mock.restore()
    toomicsDownload.mock.restore()
    replace_config(config)
    fs.rmSync(root, { force: true, recursive: true })
  }
})
