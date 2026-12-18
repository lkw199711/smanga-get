import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { chapterDownloadSuffix, get_config, make_can_be_floder } from '#utils/index'
import { appendImageAuditLog } from '#utils/image-audit-log'
import { storage } from '#services/storage-client'
import {
  hasChapterRepair,
  isRepairFileName,
  type ArchivePageSource,
  type RepairArchive,
} from '#utils/chapter-repair'
import { zip_directory, zipFiles } from '#utils/zip'
import {
  isGentlemanNamedCover,
  readGentlemanArchivePages,
  readGentlemanArchivePageSources,
} from '#utils/gentleman-archive-pages'
import { isSameOrInside } from '../utils/manga-image-names.mjs'
import {
  checkNumberedPageFiles,
  countMissingPages,
  findGentlemanPageGaps,
  formatPageRanges,
  getPageFileNumber,
  hasNonEmptyChapterPage,
  hasSmallChapterPage,
  inspectPageFiles,
  readChapterPageFiles,
  type PageFile,
} from './chapter-page-audit.js'

export const imageAuditTasks = {
  'toomics-image-audit': { site: 'toomics', name: 'Toomics 缺图检测' },
  'omegascans-image-audit': { site: 'omegascans', name: 'OmegaScans 缺图检测' },
  'gentleman-image-audit': { site: 'gentleman', name: 'Gentleman 缺图检测' },
} as const

export type ImageAuditSite = (typeof imageAuditTasks)[keyof typeof imageAuditTasks]['site']
export type ImageAuditTask = keyof typeof imageAuditTasks

export function isImageAuditTask(value: unknown): value is ImageAuditTask {
  return typeof value === 'string' && Object.hasOwn(imageAuditTasks, value)
}

type AuditRoot = {
  directory: string
  role: 'download' | 'archive' | 'organized'
  singleManga?: boolean
}
type Reporter = {
  setTotal: (total: number) => void
  report: (message: string) => void
  message: (message: string) => void
}
type ChapterCounts = Map<string, number | null>
type BookCounts = {
  counts: ChapterCounts
  chapters: Set<string>
  title?: string
  archivePages: Map<string, Set<string>>
  archiveSources: Map<string, Map<string, ArchivePageSource>>
}
type Book = BookCounts & { name: string; directory: string; root: AuditRoot }
type Artifact = { book: Book; name: string; file: string; archive: boolean }
type Expectation = number | Set<string>
type ArchiveSource = string | Map<string, string>

function normalizeName(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name
}

export function configuredAuditLibraries(site: ImageAuditSite): AuditRoot[][] {
  const keys = site === 'toomics' ? ['toomics-tc', 'toomics-sc', 'toomics-en', 'toomics'] : [site]
  const groups: AuditRoot[][] = []
  const seen = new Set<string>()
  for (const key of keys) {
    const config = get_config(key) ?? {}
    const roots: AuditRoot[] = []
    function add(directory: unknown, role: AuditRoot['role']) {
      if (typeof directory !== 'string' || !directory.trim()) return
      const resolved = path.resolve(directory)
      if (roots.some((root) => normalizeName(root.directory) === normalizeName(resolved))) return
      roots.push({ directory: resolved, role })
    }
    add(config.downloadPath, 'download')
    add(config.compressPath, 'archive')
    if (site === 'gentleman') add(config.organizePath, 'organized')
    const identity = roots
      .map((root) => normalizeName(root.directory))
      .sort()
      .join('\0')
    if (roots.length && !seen.has(identity)) {
      groups.push(roots)
      seen.add(identity)
    }
  }
  return groups
}

function metaFiles(mangaDirectory: string): string[] {
  return [
    path.join(mangaDirectory, '.smanga', 'meta.json'),
    path.join(`${mangaDirectory}-smanga-info`, 'meta.json'),
  ]
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

async function readChapterCounts(
  site: ImageAuditSite,
  directory: string,
  log: (message: string) => void
): Promise<BookCounts | null> {
  const counts: ChapterCounts = new Map()
  const chapters = new Set<string>()
  let title: string | undefined
  const archivePages = new Map<string, Set<string>>()
  const archiveSources = new Map<string, Map<string, ArchivePageSource>>()
  for (const file of metaFiles(directory)) {
    try {
      const meta = JSON.parse(await fs.readFile(file, 'utf-8'))
      if (
        typeof meta?.website === 'string' &&
        meta.website !== site &&
        !(site === 'toomics' && meta.website.startsWith('toomics-'))
      )
        return null
      if (site === 'gentleman') {
        if (!title && typeof meta.title === 'string') title = make_can_be_floder(meta.title)
        for (const [name, pages] of readGentlemanArchivePages(meta)) {
          if (!archivePages.has(name)) archivePages.set(name, pages)
        }
        for (const [name, sources] of readGentlemanArchivePageSources(meta)) {
          if (!archiveSources.has(name)) archiveSources.set(name, sources)
        }
      }
      if (!Array.isArray(meta?.chapters)) continue
      for (const chapter of meta.chapters) {
        if (typeof chapter?.name !== 'string') continue
        const chapterName = make_can_be_floder(chapter.name)
        if (!isRepairFileName(chapterName)) continue
        chapters.add(chapterName)
        const imageCount = chapter.imageCount
        if (!Number.isSafeInteger(imageCount) || imageCount <= 0) continue
        const name = normalizeName(chapterName)
        const existing = counts.get(name)
        counts.set(name, existing === undefined || existing === imageCount ? imageCount : null)
      }
    } catch (error) {
      if (!isMissing(error)) log(`无法读取元数据 ${file} (${error})`)
    }
  }
  return { counts, chapters, title, archivePages, archiveSources }
}

async function listBooks(
  site: ImageAuditSite,
  roots: AuditRoot[],
  log: (message: string) => void
): Promise<Book[]> {
  const books: Book[] = []
  const seen = new Set<string>()
  for (const configured of roots) {
    try {
      const directory = await fs.realpath(configured.directory)
      if (seen.has(normalizeName(directory))) continue
      seen.add(normalizeName(directory))
      const root = { ...configured, directory }
      const folders = root.singleManga
        ? [directory]
        : (await fs.readdir(directory, { withFileTypes: true }))
            .filter(
              (entry) =>
                entry.isDirectory() &&
                !entry.name.startsWith('.') &&
                !entry.name.endsWith('-smanga-info')
            )
            .map((entry) => path.join(directory, entry.name))
      for (const folder of folders) {
        const metadata = await readChapterCounts(site, folder, log)
        if (metadata)
          books.push({
            name: normalizeName(path.basename(folder)),
            directory: folder,
            root,
            ...metadata,
          })
      }
    } catch (error) {
      if (configured.role !== 'download' || configured.singleManga || !isMissing(error)) {
        log(`无法扫描目录 ${configured.directory} (${error})`)
      }
    }
  }
  return books
}

async function listArtifacts(book: Book): Promise<Artifact[]> {
  const artifacts: Artifact[] = []
  for (const entry of await fs.readdir(book.directory, { withFileTypes: true })) {
    const archive = entry.isFile() && /\.zip$/i.test(entry.name)
    if (!archive && !entry.isDirectory()) continue
    const name = archive ? entry.name.slice(0, -4) : entry.name
    if (
      name.startsWith('.') ||
      name.endsWith(chapterDownloadSuffix) ||
      name.endsWith('-smanga-info') ||
      name === '_extras'
    )
      continue
    artifacts.push({
      book,
      name: normalizeName(name),
      file: path.join(book.directory, entry.name),
      archive,
    })
  }
  return artifacts
}

function getDirectCount(artifact: Artifact, related: Book[]): number | undefined {
  const own = artifact.book.counts.get(artifact.name)
  if (own !== undefined) return own ?? undefined
  const counts = new Set(
    related.map((book) => book.counts.get(artifact.name)).filter((count) => count !== undefined)
  )
  const count = counts.values().next().value
  return counts.size === 1 && typeof count === 'number' ? count : undefined
}

function getGentlemanArchiveRepair(artifact: Artifact, related: Book[]) {
  const book = artifact.book
  const download = related.find((item) => item.root.role === 'download')
  const pages = book.archivePages.get(artifact.name)
  const routes = book.archiveSources.get(artifact.name)
  const sources = pages && routes && [...pages].every((page) => routes.has(page))
    ? [...pages].map((page) => routes.get(page)!)
    : undefined
  const known = [...(download?.chapters ?? []), ...book.chapters]
  const archiveName = path.basename(artifact.file).slice(0, -4)
  const bookName = path.basename(book.directory)
  const manga = download ? path.basename(download.directory) : book.title || bookName
  let chapters = sources ? [...new Set(sources.map((source) => source.chapter))] : []
  if (!sources && !pages && known.some((name) => normalizeName(name) === artifact.name)) {
    return { manga, chapters: [archiveName], projection: undefined }
  }
  if (!sources && normalizeName(manga) === book.name && /^\d+$/.test(archiveName)) {
    const number = Number(archiveName)
    const matches = new Set(known.filter((name) => {
      const range = name.match(/(\d+)(?:\s*[-~～—至到]\s*(\d+))?\s*[話话章]/)
      return range && Number(range[1]) <= number && number <= Number(range[2] ?? range[1])
    }))
    if (matches.size === 1) chapters = [...matches]
  }
  return {
    manga,
    chapters,
    projection: { book: bookName, pages: pages ? [...pages] : undefined, sources },
  }
}

function comparePages(
  site: ImageAuditSite,
  files: PageFile[],
  expected?: Expectation,
  archive = false
) {
  const { nonEmpty, empty, small, duplicates } = inspectPageFiles(files)
  const actual = nonEmpty.size
  const warnings: string[] = []
  if (!files.length && expected === undefined) warnings.push('未发现图片文件')
  if (empty.length) warnings.push(`0 字节图片 ${empty.join('、')}`)
  const smallPages = small.filter((name) => !isGentlemanNamedCover(name))
  if (smallPages.length) warnings.push(`不足 250 字节的图片 ${smallPages.join('、')}`)
  if (duplicates.length) warnings.push(`重复图片文件名 ${duplicates.join('、')}`)

  if (archive && !hasNonEmptyChapterPage(files)) {
    return {
      expected: expected instanceof Set ? expected.size : expected,
      actual: 0,
      missingPageCount: expected instanceof Set ? expected.size : expected,
      missing: ['ZIP 内没有章节图片'],
      exact: false,
      warnings,
    }
  }

  if (expected instanceof Set) {
    const absent = [...expected].filter((name) => !nonEmpty.has(name.toLowerCase()))
    const gaps = findGentlemanPageGaps(files)
    warnings.push(...gaps.details)
    return {
      expected: expected.size,
      actual: expected.size - absent.length,
      missingPageCount: absent.length,
      missing: absent,
      exact: absent.length === 0,
      warnings,
    }
  }

  if (site === 'gentleman') {
    const gaps = findGentlemanPageGaps(files)
    const emptyPages = empty.filter(
      (name) => !isGentlemanNamedCover(name) && !nonEmpty.has(name.toLowerCase())
    )
    const missing =
      expected === undefined
        ? [...gaps.details, ...emptyPages]
        : actual < expected
          ? [`少 ${expected - actual} 张`]
          : []
    if (expected !== undefined) {
      warnings.push(...gaps.details)
      if (actual > expected) warnings.push(`预期 ${expected} 张，本地 ${actual} 张`)
    }
    const missingPageCount = expected !== undefined ? Math.max(0, expected - actual) : gaps.count + emptyPages.length
    return {
      expected,
      actual,
      missingPageCount,
      missing,
      exact: actual === expected && files.length === expected,
      warnings,
    }
  }

  const pageFiles = files.filter((file) => !isGentlemanNamedCover(file.name))
  const numbered = pageFiles.filter((file) => getPageFileNumber(file.name) !== undefined)
  const allNumbered = pageFiles.length === numbered.length
  // 两个下载器的标准文件名从 00000 起；非标准编号只查已有首尾之间的断号。
  const zeroBased = numbered.every((file) => /^\d{5,}\./.test(file.name))
  const report = checkNumberedPageFiles(
    numbered,
    expected ?? null,
    expected !== undefined || zeroBased
  )
  if (report.duplicatePages.length) warnings.push(`重复页码 ${report.duplicatePages.join('、')}`)

  if (report.extraPages.length || !allNumbered) {
    const observedGaps = formatPageRanges(
      checkNumberedPageFiles(numbered, null, false).missingPages
    )
    if (observedGaps.length) warnings.push(`可识别页码中有断号 ${observedGaps.join('、')}`)
    if (expected !== undefined) warnings.push(`编号与预期 ${expected} 张不一致`)
    return {
      expected,
      actual,
      missingPageCount: expected === undefined ? undefined : Math.max(0, expected - actual),
      missing: expected !== undefined && actual < expected ? [`少 ${expected - actual} 张`] : [],
      exact: false,
      warnings,
    }
  }
  const ranges = formatPageRanges(report.missingPages)
  const missing = ranges.length
    ? [`${expected === undefined ? '断号' : '缺页'} ${ranges.join('、')}`]
    : []
  missing.push(...report.emptyPages.map((page) => `${page}（空文件）`))
  return {
    expected,
    actual: report.localPages - report.emptyPages.length,
    missingPageCount: countMissingPages(report.missingPages) + report.emptyPages.length,
    missing,
    exact: !missing.length,
    warnings,
  }
}

export async function auditChapterImages(
  site: ImageAuditSite,
  libraries: AuditRoot[][],
  options: { deleteMissingArchives: boolean; reporter?: Reporter; log?: (message: string) => void }
) {
  const writeLog = options.log ?? appendImageAuditLog
  const log = (category: 'start' | 'end' | 'mark' | 'warn', message: string) => {
    const line = message.replace(/\r\n|\r|\n/g, ' ')
    writeLog(`[${site}][${category}] ${line}${category === 'end' ? '\n' : ''}`)
  }
  const summary = {
    checked: 0,
    incomplete: 0,
    marked: 0,
    rebuilt: 0,
    deleted: 0,
    warnings: 0,
    withoutCount: 0,
    errors: 0,
  }
  log(
    'start',
    `开始离线缺图检测，${options.deleteMissingArchives ? '标记缺图章节并处理缺图 ZIP' : '只报告结果'}`
  )

  const groups: { books: Book[]; downloadRoot?: AuditRoot }[] = []
  function logReadError(message: string) {
    summary.errors++
    log('warn', message)
  }

  if (!libraries.length) logReadError('没有配置可检查的下载目录或归档目录')
  for (const roots of libraries) {
    groups.push({
      books: await listBooks(site, roots, logReadError),
      downloadRoot: roots.find((root) => root.role === 'download'),
    })
  }
  options.reporter?.setTotal(groups.reduce((total, group) => total + group.books.length, 0))
  const inspected = new Set<string>()

  async function check(
    artifact: Artifact,
    expected?: Expectation,
    source?: ArchiveSource,
    repair?: { downloadRoot?: AuditRoot; mapped: boolean; related: Book[] }
  ): Promise<'counted' | 'local' | undefined> {
    if (inspected.has(normalizeName(artifact.file))) return
    inspected.add(normalizeName(artifact.file))
    const details: string[] = []
    let category: 'mark' | 'warn' = 'warn'
    try {
      const realFile = await fs.realpath(artifact.file)
      const before = await fs.lstat(artifact.file)
      if (
        !isSameOrInside(realFile, artifact.book.root.directory) ||
        (artifact.archive ? !before.isFile() : !before.isDirectory())
      ) {
        throw new Error('扫描对象已变化或位于配置目录之外')
      }
      const smallLastPageNumber = site === 'toomics' && typeof expected === 'number' ? expected : undefined
      const files = artifact.archive && before.size === 0
        ? []
        : await readChapterPageFiles(artifact.file, artifact.archive, smallLastPageNumber)
      const result = comparePages(site, files, expected, artifact.archive)
      const hasMissingPages = result.missing.length > 0
      const checkImageSize = hasSmallChapterPage(files)
      const audit = {
        archive: artifact.archive ? path.basename(artifact.file) : undefined,
        expectedPages: result.expected,
        localPages: result.actual,
        missingPages: result.missingPageCount,
        details: [...result.missing, ...result.warnings],
      }
      summary.checked++
      if (expected === undefined) summary.withoutCount++
      if (result.warnings.length > 0) {
        summary.warnings++
        // 空 ZIP 的缺图详情已说明没有图片，避免再重复一遍。
        if (!artifact.archive || files.length || !hasMissingPages) {
          details.push(result.warnings.join('，'))
        }
      }
      if (!hasMissingPages && !checkImageSize) {
        if (!artifact.archive && hasChapterRepair(artifact.file)) return
        if (expected !== undefined) return result.exact ? 'counted' : undefined
        if (files.length && result.warnings.length === 0) return 'local'
        return
      }

      if (hasMissingPages) {
        summary.incomplete++
        details.push(
          `缺图，${result.expected === undefined ? '总页数未知' : `预期 ${result.expected} 张`}，本地 ${result.actual} 张，${result.missing.join('、')}`
        )
      }
      if (!options.deleteMissingArchives) return
      if (!artifact.archive) {
        if (artifact.book.root.role === 'download' && !(expected instanceof Set)) {
          const minimum = result.expected ?? (checkImageSize ? result.actual : undefined)
          const created = await storage('markChapterForRepair', artifact.file, minimum, undefined, { checkImageSize, website: site, audit })
          if (created) summary.marked++
          category = 'mark'
          details.push(created ? '已标记待修复' : '已有待修复标记')
          const blockedReason = !created && await storage('chapterRepairBlockReason', artifact.file)
          if (blockedReason) details.push(`已停止自动重试，${blockedReason}`)
        }
        return
      }

      async function ensureUnchanged() {
        const now = await fs.lstat(artifact.file)
        if (
          !now.isFile() ||
          before.ino !== now.ino ||
          before.dev !== now.dev ||
          before.size !== now.size ||
          before.mtimeMs !== now.mtimeMs ||
          (await fs.realpath(artifact.file)) !== realFile
        ) {
          throw new Error('ZIP 在检查期间发生变化，无法确认当前文件缺图')
        }
      }

      if (repair?.mapped && expected instanceof Set) {
        const rawBook = repair.related.find((book) => book.root.role === 'download')
        const routes = artifact.book.archiveSources.get(artifact.name)
        if (rawBook && routes) {
          const originalPages = new Map<string, string>()
          for (const page of expected) {
            const route = routes.get(page)
            if (!route) break
            const file = path.join(rawBook.directory, route.chapter, route.file)
            try {
              const realPath = await fs.realpath(file)
              const stat = await fs.lstat(file)
              if (!stat.isFile() || !stat.size || !isSameOrInside(realPath, rawBook.directory)) break
              originalPages.set(page, file)
            } catch (error) {
              if (isMissing(error)) break
              throw error
            }
          }
          if (originalPages.size === expected.size) source = originalPages
        }
      }

      if (source) {
        const temporary = `${artifact.file}.${randomUUID()}.tmp`
        try {
          if (typeof source === 'string') await zip_directory(source, temporary)
          else await zipFiles(source, temporary)
          const rebuiltFiles = await readChapterPageFiles(temporary, true, smallLastPageNumber)
          const rebuilt = comparePages(site, rebuiltFiles, expected, true)
          if (
            rebuilt.missing.length ||
            (checkImageSize && hasSmallChapterPage(rebuiltFiles)) ||
            (expected !== undefined
              ? !rebuilt.exact
              : !rebuiltFiles.length || rebuilt.warnings.length > 0)
          ) {
            throw new Error('重新压缩的图片未通过完整性检查')
          }
          if ((source instanceof Map || expected === undefined) && hasNonEmptyChapterPage(files)) {
            const rebuiltNames = inspectPageFiles(rebuiltFiles).nonEmpty
            if ([...inspectPageFiles(files).nonEmpty].some((name) => !rebuiltNames.has(name))) {
              throw new Error('整理映射未覆盖 ZIP 中原有的图片')
            }
          }
          await ensureUnchanged()
          await fs.rename(temporary, artifact.file)
          summary.rebuilt++
          details.push('已用完整原图重新压缩 ZIP')
          return
        } catch (error) {
          details.push(`重新压缩失败，保留旧 ZIP (${error})`)
        } finally {
          await fs.rm(temporary, { force: true }).catch((error) => {
            details.push(`无法清理临时 ZIP (${error})`)
          })
        }
      }
      await ensureUnchanged()
      const downloadRoot = repair?.downloadRoot
      if (!downloadRoot) throw new Error('缺少下载目录配置，已保留缺图 ZIP')
      const name = path.basename(artifact.file)
      const target = repair?.mapped
        ? getGentlemanArchiveRepair(artifact, repair.related)
        : {
            manga: path.basename(artifact.book.directory),
            chapters: [name.slice(0, -4)],
            projection: undefined,
          }
      if (!target.chapters.length || !isRepairFileName(target.manga)) {
        throw new Error('无法确定整理 ZIP 对应的原始下载章节，已保留缺图 ZIP')
      }
      await fs.mkdir(downloadRoot.directory, { recursive: true })
      const root = await fs.realpath(downloadRoot.directory)
      const mangaDirectory = downloadRoot.singleManga ? root : path.join(root, target.manga)
      await fs.mkdir(mangaDirectory, { recursive: true })
      if (!(await fs.lstat(mangaDirectory)).isDirectory() || !isSameOrInside(mangaDirectory, root)) {
        throw new Error(`无效的待修复漫画目录 ${mangaDirectory}`)
      }
      const archive: RepairArchive = { location: artifact.book.root.role, name, projection: target.projection }
      const related = repair?.related ?? []
      const chapters = target.chapters.sort()
      const observedMinimum = result.expected ?? result.actual + Number(hasMissingPages)
      let created = false
      const blocked: string[] = []
      // 同一 ZIP 由多个下载章节组成时，最后一个章节负责发布，前面的章节先恢复原图。
      for (const [index, chapter] of chapters.entries()) {
        const chapterPath = path.join(mangaDirectory, chapter)
        const minimum = target.projection
          ? related.find((book) => book.root.role === 'download')?.counts.get(normalizeName(chapter))
            ?? artifact.book.counts.get(normalizeName(chapter))
            ?? (chapters.length === 1 ? observedMinimum : undefined)
          : observedMinimum
        if (await storage('markChapterForRepair',
          chapterPath,
          minimum,
          index === chapters.length - 1 ? archive : undefined,
          { checkImageSize, website: site, audit }
        )) {
          summary.marked++
          created = true
        } else {
          const reason = await storage('chapterRepairBlockReason', chapterPath)
          if (reason) blocked.push(chapters.length === 1 ? reason : `${chapter} ${reason}`)
        }
        category = 'mark'
      }
      details.push(created ? '已保留 ZIP 并标记待修复' : '已保留 ZIP，已有待修复标记')
      if (blocked.length) details.push(`已停止自动重试，${blocked.join('；')}`)
    } catch (error) {
      summary.errors++
      details.push(`无法检查或处理 (${error})`)
    } finally {
      if (details.length) log(category, `${artifact.file} | ${details.join(' | ')}`)
    }
  }

  for (const { books, downloadRoot } of groups) {
    const projected = new Map<string, Map<string, Map<string, string>>>()
    const completeDirectories = new Map<string, string>()
    const pendingDirectories: Artifact[] = []
    const archives: Artifact[] = []
    const byName = new Map<string, Book[]>()
    const sourceKey = (artifact: Artifact) => `${artifact.book.name}\0${artifact.name}`
    const useProjection = (artifact: Artifact) =>
      site === 'gentleman' &&
      artifact.book.root.role !== 'download' &&
      /^\d+(?:-\d+)?$/.test(artifact.name)
    for (const book of books) {
      const related = byName.get(book.name) ?? []
      related.push(book)
      byName.set(book.name, related)
    }
    for (const book of books) {
      options.reporter?.message(`正在检查 ${path.basename(book.directory)}`)
      const verifiedSources = new Set<string>()
      try {
        for (const artifact of await listArtifacts(book)) {
          if (artifact.archive) {
            archives.push(artifact)
            continue
          }
          if (book.root.role === 'download' && site === 'gentleman') {
            book.chapters.add(path.basename(artifact.file))
          }
          // 整理后的数字话号可能是合并下载章节的一部分，不能套用原章节总页数。
          if (useProjection(artifact)) {
            pendingDirectories.push(artifact)
            continue
          }
          const count = getDirectCount(artifact, byName.get(book.name) ?? [])
          const verified = await check(artifact, book.archivePages.get(artifact.name) ?? count)
          if (verified) {
            completeDirectories.set(sourceKey(artifact), artifact.file)
            if (verified === 'counted' && site === 'gentleman' && book.root.role === 'download') {
              verifiedSources.add(artifact.file)
            }
          }
        }
        if (verifiedSources.size && books.some((item) => item.root.role !== 'download')) {
          for (const [name, pages] of await storage('getGentlemanArchiveFiles', book.directory, verifiedSources)) {
            projected.set(normalizeName(name), pages)
          }
        }
      } catch (error) {
        summary.errors++
        log('warn', `无法检查 ${book.directory} (${error})`)
      }
      options.reporter?.report(`${path.basename(book.directory)} 检查完成`)
    }
    const projectedFiles = (artifact: Artifact) =>
      projected.get(artifact.book.name)?.get(artifact.name)
    const expectedProjected = (artifact: Artifact) => {
      const files = projectedFiles(artifact)
      return (
        artifact.book.archivePages.get(artifact.name) ?? (files ? new Set(files.keys()) : undefined)
      )
    }
    for (const artifact of pendingDirectories) {
      if (await check(artifact, expectedProjected(artifact))) {
        completeDirectories.set(sourceKey(artifact), artifact.file)
      }
    }
    for (const artifact of archives) {
      const mapped = useProjection(artifact) || artifact.book.archivePages.has(artifact.name)
      const expected = mapped
        ? expectedProjected(artifact)
        : getDirectCount(artifact, byName.get(artifact.book.name) ?? [])
      const source =
        completeDirectories.get(sourceKey(artifact)) ??
        (mapped ? projectedFiles(artifact) : undefined)
      const related = byName.get(artifact.book.name) ?? []
      const original = mapped && artifact.book.title
        ? byName.get(normalizeName(artifact.book.title)) ?? []
        : []
      await check(artifact, expected, source, {
        downloadRoot,
        mapped,
        related: [...related, ...original],
      })
    }
  }
  const result = `已检查 ${summary.checked}，缺图 ${summary.incomplete}，新增待修复标记 ${summary.marked}，重建 ZIP ${summary.rebuilt}，删除 ZIP ${summary.deleted}，有图片异常 ${summary.warnings}，总页数未核对 ${summary.withoutCount}，错误 ${summary.errors}`
  log('end', result)
  options.reporter?.message(result)
  return summary
}

export class ImageAuditTaskService {
  constructor(
    private site: ImageAuditSite,
    private reporter: Reporter
  ) {}

  async start(): Promise<void> {
    await auditChapterImages(this.site, configuredAuditLibraries(this.site), {
      deleteMissingArchives: true,
      reporter: this.reporter,
    })
  }
}
