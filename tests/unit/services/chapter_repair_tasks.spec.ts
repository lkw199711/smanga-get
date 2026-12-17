import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { test } from '@japa/runner'
import { gentlemanBrowser, omegascansBrowser } from '#api/browser'
import { subscribe_read, subscribe_write } from '#api/subsribe'
import { chapterRepairStore } from '#services/chapter-repair-store'
import { MangaTask, mangaTask } from '#api/task'
import TasksController from '#controllers/tasks_controller'
import Gentleman from '#services/gentleman'
import OmegaScans from '#services/omegascans'
import Toomics from '#services/toomics'
import { ToomicsBrowserSession } from '#services/toomics/browser-session'
import { ToomicsChapterDownloader, type ChapterInfo } from '#services/toomics/chapter-downloader'
import { ToomicsMetaFetcher } from '#services/toomics/meta-fetcher'
import { PassThroughScheduler } from '#services/scheduler'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'
import type { taskType } from '#type/index.js'
import {
  blockChapterRepair,
  ChapterSourceError,
  ChapterUnavailableError,
  markChapterForRepair,
  pendingChapterRepairs,
} from '#utils/chapter-repair'
import { get_config, replace_config } from '#utils/index'

test('each repair button queues repair-only downloads for its own site', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'repair-scan-'))
  const config = get_config() ?? {}
  const savedSubscriptions = subscribe_read()
  const omegaDownload = path.join(root, 'omega-download')
  const omegaArchive = path.join(root, 'omega-archive')
  const toomicsDownload = path.join(root, 'toomics-download')
  const toomicsArchive = path.join(root, 'toomics-archive')
  const gentlemanDownload = path.join(root, 'gentleman-download')
  const gentlemanOrganized = path.join(root, 'gentleman-organized')
  const started: taskType[] = []
  const mockedStart = async function (this: { params: taskType }) { started.push(this.params) }
  const omega = mock.method(OmegaScans.prototype, 'start', mockedStart)
  const toomics = mock.method(Toomics.prototype, 'start', mockedStart)
  const gentleman = mock.method(Gentleman.prototype, 'start', mockedStart)
  const queued: taskType[] = []
  const add = mock.method(mangaTask, 'add', (task: taskType) => queued.push(task))

  function saveMetadata(folder: string, metadata: object) {
    const directory = path.join(folder, '.smanga')
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, 'meta.json'), JSON.stringify(metadata))
  }

  try {
    subscribe_write([])
    for (const library of [omegaDownload, toomicsDownload, gentlemanDownload]) fs.mkdirSync(library)
    replace_config({
      ...config,
      omegascans: { downloadPath: omegaDownload, compressPath: omegaArchive },
      'toomics-tc': { downloadPath: toomicsDownload, compressPath: toomicsArchive },
      'toomics-sc': {},
      'toomics-en': {},
      gentleman: { downloadPath: gentlemanDownload, organizePath: gentlemanOrganized },
    })
    markChapterForRepair(path.join(omegaDownload, 'God Bless You', 'Chapter 51'))
    saveMetadata(path.join(omegaArchive, 'God Bless You'), {
      id: 643, title: 'God Bless You', status: 'Dropped', slug: 'god-bless-you',
    })
    blockChapterRepair(path.join(omegaDownload, 'Blocked Manga', 'Chapter 1'), 'HTTP 404')

    markChapterForRepair(path.join(toomicsDownload, 'Toomics Book', 'Chapter 7'))
    saveMetadata(path.join(toomicsArchive, 'Toomics Book'), {
      chapters: [{ name: 'Chapter 7', url: 'https://toomics.com/tc/webtoon/detail/toon-731/ep/7' }],
    })

    const chapterName = 'Gentleman Book 1話'
    const chapterUrl = 'https://www.wnacg.ru/photos-index-aid-902.html'
    markChapterForRepair(path.join(gentlemanDownload, 'Gentleman Book', chapterName), 3, {
      location: 'organized', name: '001.zip', projection: { book: 'Gentleman Book v2' },
    })
    saveMetadata(path.join(gentlemanOrganized, 'Gentleman Book v2'), {
      chapters: [{ name: chapterName, url: chapterUrl, imageNum: 3 }],
    })

    const controller = new TasksController()
    for (const [type, name] of [
      ['omegascans-repair-download', 'God Bless You'],
      ['toomics-repair-download', 'Toomics Book'],
      ['gentleman-repair-download', 'Gentleman Book'],
    ]) {
      const result = await controller.trigger({ request: { all: () => ({ type }) } } as any)
      assert.propertyVal(result, 'count', 1)
      assert.deepEqual(queued.map(({ website }) => website), [type])
      const queue = new MangaTask(queued.splice(0))
      queue.scheduler = new PassThroughScheduler()
      const previousCount = started.length
      await queue.run()

      assert.deepEqual(started.slice(previousCount).map((task) => task.name), [name])
    }

    assert.isTrue(started.every(({ repairOnly }) => repairOnly))
    assert.include(started.find(({ website }) => website === 'omegascans') ?? {}, {
      id: 643, series_slug: 'god-bless-you', status: 'Dropped',
    })
    assert.include(started.find(({ website }) => website === 'toomics') ?? {}, { id: 731, langTag: 'tc' })
    assert.deepEqual(started.find(({ website }) => website === 'gentleman')?.repairChapters, [
      { name: chapterName, url: chapterUrl, imageNum: 3 },
    ])
  } finally {
    add.mock.restore()
    gentleman.mock.restore()
    toomics.mock.restore()
    omega.mock.restore()
    replace_config(config)
    subscribe_write(savedSubscriptions)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('all three sites keep subscription downloads separate from marked chapter repairs', async ({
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
  let repairOnly = false
  let repairSelection: taskType['repairSelection']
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
      'toomics-tc': { downloadPath, compressPath, e2eFastMode: true },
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

    const omegaParams: taskType = { website: 'omegascans', id: 1, name: omegaTitle, chapterCount: 10, repairOnly }
    const omega = new OmegaScans(omegaParams)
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
    const runOmega = () => {
      omegaParams.repairOnly = repairOnly
      omegaParams.repairSelection = repairSelection
      return omega.start()
    }
    const runToomics = () =>
      new Toomics({ website: 'toomics', id: 2, name: toomicsTitle, chapterCount: 10, repairOnly, repairSelection }).start()

    const gentlemanParams: taskType = {
      website: 'gentleman',
      id: 3,
      name: gentlemanTitle,
      url: 'https://example.test',
      repairOnly,
    }
    const gentleman = new Gentleman(gentlemanParams)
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
    const tasks = [
      { title: omegaTitle, original: marked, run: runOmega },
      { title: toomicsTitle, original: marked, run: runToomics },
      { title: gentlemanTitle, original: gentlemanOldName, run: () => {
        gentlemanParams.repairOnly = repairOnly
        gentlemanParams.repairSelection = repairSelection
        return gentleman.start()
      } },
    ]
    for (const { run } of tasks) await run()
    assert.deepEqual(downloaded, [`OmegaScans:${ordinary}`, `Toomics:${ordinary}`, `Gentleman:${ordinary}`])
    for (const { title } of tasks) {
      assert.isTrue(pendingChapterRepairs(path.join(downloadPath, title), 'ready').has(missing))
    }
    repairOnly = true
    for (const { run } of tasks) await run()
    assert.deepEqual(downloaded.slice(3), [
      `OmegaScans:${marked}`, `Toomics:${marked}`, `Gentleman:${gentlemanOnlineName}:${gentlemanOldName}`,
    ])
    for (const failure of [unavailable, small]) {
      sourceFailure = failure
      for (const { title, run } of tasks) {
        markChapterForRepair(path.join(downloadPath, title, failure), 2, undefined, { checkImageSize: true })
        await assert.rejects(run, /跳过打包/)
      }
    }
    sourceFailure = newBroken
    repairOnly = false
    for (const { run } of tasks) await assert.rejects(run, /跳过打包/)
    repairOnly = true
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

    const beforeSelection = downloaded.length
    sourceFailure = ''
    for (const { title, original, run } of tasks) {
      const manga = path.join(downloadPath, title)
      blockChapterRepair(path.join(manga, ordinary), 'Earlier source failure')
      const selected = chapterRepairStore().get(manga, ordinary)!
      repairSelection = [{ name: selected.name, backupId: selected.backupId }]
      await run()
      assert.isTrue(pendingChapterRepairs(manga, 'ready').has(original))
    }
    assert.deepEqual(downloaded.slice(beforeSelection), [
      `OmegaScans:${ordinary}`, `Toomics:${ordinary}`, `Gentleman:${ordinary}:${ordinary}`,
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
