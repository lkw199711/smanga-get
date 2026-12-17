import fs from 'node:fs/promises'
import path from 'node:path'
import { storage } from '#services/storage-client'
import type { CatalogManga } from '#services/source-manga-catalog'
import type { subsribeType, taskType } from '#type/index.js'
import {
  findChapterRepairName,
  isRepairFileName,
  resolveChapterRepairDirectory,
} from '#utils/chapter-repair'
import { get_config, make_can_be_floder, write_log } from '#utils/index'
import { resolveToomicsSite } from './toomics/local-chapters.js'

export const chapterRepairDownloadTasks = {
  'toomics-repair-download': { site: 'toomics', name: 'Toomics 修复下载' },
  'omegascans-repair-download': { site: 'omegascans', name: 'OmegaScans 修复下载' },
  'gentleman-repair-download': { site: 'gentleman', name: 'Gentleman 修复下载' },
} as const

type ChapterRepairDownloadTask = keyof typeof chapterRepairDownloadTasks
type RepairSite = (typeof chapterRepairDownloadTasks)[ChapterRepairDownloadTask]['site']
const toomicsSites = ['toomics-tc', 'toomics-sc', 'toomics-en'] as const
export type RepairSiteKey = (typeof toomicsSites)[number] | Exclude<RepairSite, 'toomics'>

export async function importConfiguredChapterRepairs() {
  const config = get_config() ?? {}
  for (const site of [...toomicsSites, 'toomics', 'omegascans', 'gentleman']) {
    const root = config[site]?.downloadPath
    if (typeof root !== 'string' || !root.trim()) continue
    try {
      await storage('importLegacyChapterRepairs', root, site)
    } catch (error) {
      write_log(`[chapter repair] 无法迁移 ${root} 的旧标记 (${error})`)
    }
  }
}

export function isChapterRepairDownloadTask(value: unknown): value is ChapterRepairDownloadTask {
  return typeof value === 'string' && Object.hasOwn(chapterRepairDownloadTasks, value)
}

type Chapter = { name?: string; url?: string; imageNum?: number }
type Metadata = {
  id?: number | string
  title?: string
  url?: string
  slug?: string
  series_slug?: string
  status?: string
  audlt?: boolean
  chapters?: Chapter[]
}
type Reporter = { setTotal: (total: number) => void; report: (message: string) => void; message: (message: string) => void }

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      write_log(`[chapter repair] 无法读取 ${file} (${error})`)
    }
  }
}

function readSiteUrl(text: unknown): URL | undefined {
  if (typeof text !== 'string') return
  try {
    const url = new URL(text)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url
  } catch {
    // 旧元数据可能只有站内相对地址。
  }
}

function getToomicsId(url: string | undefined, site: RepairSiteKey) {
  const parsed = readSiteUrl(url)
  if (!parsed || !/(^|\.)toomics\.com$/i.test(parsed.hostname)) return
  const match = parsed.pathname.match(/^\/(tc|sc|en)\/webtoon\/(?:detail\/toon-|episode\/toon\/)(\d+)(?:\/|$)/)
  if (match && `toomics-${match[1]}` === site) return Number(match[2])
}

async function readMangaMetadata(folders: Set<string>): Promise<Metadata[]> {
  const metadata: Metadata[] = []
  for (const folder of folders) {
    for (const file of [path.join(folder, '.smanga', 'meta.json'), path.join(`${folder}-smanga-info`, 'meta.json')]) {
      const data = await readJson(file)
      if (data && typeof data === 'object' && !Array.isArray(data)) metadata.push(data as Metadata)
    }
  }
  return metadata
}

export async function resolveChapterRepairTask(
  site: RepairSiteKey,
  manga: string,
  ready: Set<string>,
  preferred?: subsribeType,
  subscriptions?: subsribeType[],
  omegaBooks?: CatalogManga[]
): Promise<taskType | undefined> {
  subscriptions ??= await storage('subscribe_read')
  omegaBooks ??= site === 'omegascans' ? await storage('listOmegaCatalog') : []
  const config = get_config(site) ?? {}
  const name = path.basename(manga)
  const website = site.startsWith('toomics-') ? 'toomics' : site
  const folders = new Set([manga])
  if (config.compressPath) folders.add(path.join(config.compressPath, name))
  if (site === 'gentleman' && config.organizePath) folders.add(path.join(config.organizePath, name))
  for (const chapterName of ready) {
    for (const archive of await storage('chapterRepairArchives', path.join(manga, chapterName))) {
      const destination = archive.location === 'organized' ? config.organizePath : config.compressPath
      if (archive.projection && archive.location !== 'download' && destination) {
        folders.add(path.join(destination, archive.projection.book))
      }
    }
  }
  const metadata = await readMangaMetadata(folders)
  const savedChapters = metadata.flatMap((meta) => Array.isArray(meta.chapters) ? meta.chapters : [])
  const matchingSubscriptions = subscriptions.filter((item) =>
    findChapterRepairName(new Set([name]), make_can_be_floder(item.name)) !== undefined &&
    (website === 'toomics'
      ? /^toomics(?:-(?:tc|sc|en))?$/.test(item.website) &&
        resolveToomicsSite(item.url, item.langTag, item.website) === site
      : item.website === website)
  )
  const subscription = preferred ?? (matchingSubscriptions.length === 1 ? matchingSubscriptions[0] : undefined)
  const base = { website, name, repairOnly: true }

  if (site === 'omegascans') {
    const matchingBooks = omegaBooks.filter((book) =>
      findChapterRepairName(new Set([name]), make_can_be_floder(book.name)))
    const catalogMatch: Metadata[] = matchingBooks.length === 1 ? [matchingBooks[0]] : []
    const found = [...metadata, ...catalogMatch].find(
      (meta) => Number.isSafeInteger(Number(meta.id)) && Number(meta.id) > 0 &&
        typeof (meta.series_slug ?? meta.slug) === 'string'
    )
    if (preferred && found && Number(preferred.id) !== Number(found.id)) return
    const id = Number(found?.id ?? subscription?.id)
    const slug = found?.series_slug ?? found?.slug ?? subscription?.series_slug
      ?? readSiteUrl(subscription?.url)?.pathname.match(/^\/(?:series|comics)\/([^/]+)\/?$/)?.[1]
    if (Number.isSafeInteger(id) && id > 0 && slug && /^[\w-]+$/.test(slug)) {
      return { ...base, id, series_slug: slug, status: found?.status ?? subscription?.status }
    }
  } else if (site === 'gentleman') {
    const mangaUrl = readSiteUrl(subscription?.url ?? metadata.find((meta) => readSiteUrl(meta.url))?.url)
    const repairChapters = [...ready].flatMap((chapterName) => {
      const saved = savedChapters.find((chapter) =>
        typeof chapter?.name === 'string' && typeof chapter.url === 'string' &&
        (findChapterRepairName(new Set([chapterName]), chapter.name) ||
          findChapterRepairName(new Set([chapterName]), chapter.name.replace(/\s+/g, '')))
      )
      const url = readSiteUrl(saved?.url)
      if (!url || !/^\/photos-index-aid-\d+\.html$/.test(url.pathname)) return []
      return [{ name: chapterName, url: url.href, imageNum: saved?.imageNum }]
    })
    if (mangaUrl || repairChapters.length) {
      return { ...base, id: subscription?.id ?? metadata.find((meta) => meta.id)?.id ?? 0,
        url: mangaUrl?.href, repairChapters }
    }
  } else {
    const savedId = savedChapters.map((chapter) => getToomicsId(chapter?.url, site)).find(Boolean)
    if (preferred && savedId && Number(preferred.id) !== savedId) return
    const id = Number(subscription?.id ?? savedId)
    if (Number.isSafeInteger(id) && id > 0) {
      return { ...base, id, langTag: site.slice('toomics-'.length),
        adult: subscription?.adult ?? metadata.find((meta) => typeof meta.audlt === 'boolean')?.audlt }
    }
  }
}

/** 只从有可执行标记的本地漫画目录生成修复任务。 */
async function collectChapterRepairDownloads(website: RepairSite): Promise<taskType[]> {
  const tasks: taskType[] = []
  const subscriptions = await storage('subscribe_read')
  const omegaBooks = website === 'omegascans' ? await storage('listOmegaCatalog') : []
  const sites: readonly RepairSiteKey[] = website === 'toomics' ? toomicsSites : [website]
  for (const site of sites) {
    const config = get_config(site) ?? {}
    if (!config.downloadPath) continue
    let root: string
    try {
      root = resolveChapterRepairDirectory(config.downloadPath)
      if (!(await fs.stat(root)).isDirectory()) continue
      await storage('importLegacyChapterRepairs', root, site)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        write_log(`[chapter repair] 无法读取 ${config.downloadPath} 的修复信息 (${error})`)
      }
      continue
    }

    for (const manga of await storage('listRepairManga', root)) {
      const name = path.basename(manga)
      if (name.startsWith('.') || !isRepairFileName(name)) continue
      try {
        const directory = await fs.lstat(manga).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error
        })
        if (directory && !directory.isDirectory()) continue
        const ready = await storage('pendingChapterRepairs', manga, 'ready')
        if (!ready.size) continue

        const task = await resolveChapterRepairTask(site, manga, ready, undefined, subscriptions, omegaBooks)
        if (task) {
          tasks.push(task)
          continue
        }
        write_log(`[chapter repair] ${site} ${name} 缺少漫画编号或章节链接，保留修复标记`)
      } catch (error) {
        write_log(`[chapter repair] 无法读取 ${manga} 的修复信息 (${error})`)
      }
    }
  }
  return tasks
}

export class ChapterRepairDownloadTaskService {
  constructor(
    private site: RepairSite,
    private reporter: Reporter,
    private enqueue: (task: taskType) => boolean
  ) {}

  async start() {
    this.reporter.setTotal(0)
    this.reporter.message('正在扫描待修复标记')
    const tasks = await collectChapterRepairDownloads(this.site)
    this.reporter.setTotal(tasks.length)
    let added = 0
    for (const task of tasks) {
      if (this.enqueue(task)) added++
      this.reporter.report(task.name)
    }
    this.reporter.message(`待修复漫画 ${tasks.length} 部，本次入队 ${added} 部`)
  }
}
