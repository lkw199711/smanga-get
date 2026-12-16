import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { ChapterRepairSelection } from '#type/index.js'
import {
  chapterRepairStore,
  repairPathKey,
  type ArchivePageSource,
  type RepairArchive,
  type RepairAudit,
  type RepairMark,
} from '#services/chapter-repair-store'
import {
  TaskSkipError,
  chapterDownloadSuffix,
  isTaskAbortError,
  isTaskPauseError,
  isTaskSkipError,
  write_log,
} from '#utils/index'

// 与普通下载缓存一样，更新计数、压缩和整理都会跳过该目录。
export const chapterRepairFolder = `.chapter-repairs${chapterDownloadSuffix}`

export type { ArchivePageSource, RepairArchive } from '#services/chapter-repair-store'

export class ChapterSourceError extends Error {}

export class ChapterUnavailableError extends ChapterSourceError {
  constructor(url: string, status?: number) {
    super(status ? `章节页不可用 (HTTP ${status}) ${url}` : `章节页重试后仍无图片 ${url}`)
  }
}

export function isUnavailableChapterStatus(status?: number): status is 404 | 410 {
  return status === 404 || status === 410
}

export function isRepairFileName(name: unknown): name is string {
  return (
    typeof name === 'string' && name.length > 0 && !/[\\/:\u0000]/.test(name) &&
    name !== '.' && name !== '..'
  )
}

export function isArchivePageSource(value: unknown): value is ArchivePageSource {
  if (!value || typeof value !== 'object') return false
  const { page, chapter, file } = value as ArchivePageSource
  return isRepairFileName(page) && isRepairFileName(chapter) && isRepairFileName(file)
}

function isRepairArchive(archive: RepairArchive, chapter: string) {
  if (
    !archive ||
    !['download', 'archive', 'organized'].includes(archive.location) ||
    !isRepairFileName(archive.name) ||
    !/\.zip$/i.test(archive.name)
  ) return false
  const projection = archive.projection
  if (projection === undefined) {
    return repairPathKey(archive.name.slice(0, -4)) === repairPathKey(chapter)
  }
  return (
    projection &&
    isRepairFileName(projection.book) &&
    (projection.pages === undefined ||
      (Array.isArray(projection.pages) && projection.pages.every(isRepairFileName))) &&
    (projection.sources === undefined ||
      (Array.isArray(projection.sources) && projection.sources.every(isArchivePageSource)))
  )
}

function legacyMarkName(chapter: string): string {
  const key = createHash('sha256').update(repairPathKey(chapter)).digest('hex')
  return `${key}.json`
}

function readLegacyMark(file: string): RepairMark {
  const mark = JSON.parse(fs.readFileSync(file, 'utf-8')) as RepairMark
  if (
    !isRepairFileName(mark?.name) ||
    !/^[0-9a-f-]{36}$/.test(mark.backupId) ||
    (mark.minimumPages !== undefined &&
      (!Number.isSafeInteger(mark.minimumPages) || mark.minimumPages <= 0)) ||
    (mark.retryAfter !== undefined &&
      (!Number.isSafeInteger(mark.retryAfter) || mark.retryAfter <= 0)) ||
    (mark.checkImageSize !== undefined && mark.checkImageSize !== true) ||
    (mark.blocked !== undefined &&
      (!mark.blocked ||
        typeof mark.blocked.reason !== 'string' ||
        typeof mark.blocked.at !== 'string' ||
        (mark.blocked.kind !== 'source' && mark.blocked.kind !== 'repair') ||
        (mark.blocked.chapterUrl !== undefined && typeof mark.blocked.chapterUrl !== 'string'))) ||
    (mark.archives !== undefined &&
      (!Array.isArray(mark.archives) ||
        mark.archives.some((archive) => !isRepairArchive(archive, mark.name))))
  ) {
    throw new Error(`无效的章节修复标记 ${file}`)
  }
  return mark
}

function missingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

export function resolveChapterRepairDirectory(directory: string): string {
  const absolute = path.resolve(directory)
  try {
    return fs.realpathSync.native(absolute)
  } catch (error) {
    if (!missingFile(error)) throw error
  }
  const parent = path.dirname(absolute)
  return parent === absolute ? absolute : path.join(resolveChapterRepairDirectory(parent), path.basename(absolute))
}

function importLegacyFile(manga: string, file: string, website?: string) {
  const store = chapterRepairStore()
  const imported = store.write(() => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile()) return false
    const mark = readLegacyMark(file)
    if (legacyMarkName(mark.name) !== path.basename(file)) {
      throw new Error(`章节修复标记与目录不匹配 ${file}`)
    }
    store.save(manga, { ...mark, website }, stat.mtime.toISOString())
    return true
  })
  if (imported) {
    try {
      fs.unlinkSync(file)
    } catch (error) {
      if (!missingFile(error)) throw error
    }
  }
}

function importLegacyChapter(manga: string, name: string) {
  if (chapterRepairStore().isLibraryImported(path.dirname(manga))) return
  const directory = path.join(manga, chapterRepairFolder)
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return
  const file = path.join(directory, legacyMarkName(name))
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) importLegacyFile(manga, file)
}

async function importLegacyLibrary(library: string, website: string) {
  const store = chapterRepairStore()
  if (store.isLibraryImported(library)) return
  let books: fs.Dirent[]
  try {
    books = await fs.promises.readdir(library, { withFileTypes: true })
  } catch (error) {
    if (!missingFile(error)) throw error
    return
  }

  let complete = true
  for (const book of books) {
    if (!book.isDirectory() || book.name.startsWith('.') || !isRepairFileName(book.name)) continue
    const manga = path.join(library, book.name)
    try {
      if (!await importLegacyManga(manga, website)) complete = false
    } catch (error) {
      complete = false
      write_log(`[chapter repair] 无法迁移 ${manga} 的旧标记 (${error})`)
    }
  }
  if (complete) store.finishLibraryImport(library)
}

async function importLegacyManga(manga: string, website: string) {
  const directory = path.join(manga, chapterRepairFolder)
  const stat = await fs.promises.lstat(directory).catch((error) => {
    if (!missingFile(error)) throw error
  })
  if (!stat?.isDirectory()) return true
  return importLegacyEntries(manga, await fs.promises.readdir(directory, { withFileTypes: true }), website)
}

function importLegacyEntries(manga: string, entries: fs.Dirent[], website?: string): boolean {
  const directory = path.join(manga, chapterRepairFolder)
  let complete = true
  for (const entry of entries) {
    if (entry.isFile() && /^[0-9a-f]{64}\.json$/.test(entry.name)) {
      const file = path.join(directory, entry.name)
      try {
        importLegacyFile(manga, file, website)
      } catch (error) {
        complete = false
        write_log(`[chapter repair] 无法迁移旧标记 ${file} (${error})`)
      }
    }
  }
  return complete
}

const libraryImports = new Map<string, Promise<void>>()

export async function importLegacyChapterRepairs(library: string, website: string) {
  const directory = resolveChapterRepairDirectory(library)
  const key = repairPathKey(directory)
  let migration = libraryImports.get(key)
  if (!migration) {
    migration = importLegacyLibrary(directory, website).finally(() => libraryImports.delete(key))
    libraryImports.set(key, migration)
  }
  await migration
}

function removeBackup(backup: string) {
  try {
    fs.rmSync(backup, { recursive: true, force: true })
  } catch (error) {
    write_log(`[chapter repair] 无法清理备份 ${backup}: ${error}`)
  }
}

function recoverRepairMark(
  manga: string,
  name: string,
  mark: RepairMark,
  cleanupAfterCommit: (file: string) => void
): RepairMark | undefined {
  const chapterPath = path.join(manga, name)
  const backup = path.join(manga, chapterRepairFolder, `${mark.backupId}.previous`)
  const previous = fs.lstatSync(backup, { throwIfNoEntry: false })
  if (!previous) return mark
  if (!previous.isDirectory()) throw new Error(`无效的修复备份 ${backup}`)

  // 重启后，恢复中断的目录替换，或收尾已经发布的新目录。
  if (!fs.existsSync(chapterPath)) {
    fs.renameSync(backup, chapterPath)
    return mark
  }
  if (mark.archives?.length) {
    // ZIP 可能尚未发布，恢复原目录并保留标记以便重试。
    const replaced = `${backup}.${randomUUID()}.tmp`
    fs.renameSync(chapterPath, replaced)
    try {
      fs.renameSync(backup, chapterPath)
    } catch (error) {
      fs.renameSync(replaced, chapterPath)
      throw error
    }
    cleanupAfterCommit(replaced)
    return mark
  }
  chapterRepairStore().delete(manga, name)
  cleanupAfterCommit(backup)
}

function getRepairMark(chapterPath: string): RepairMark | undefined {
  const manga = resolveChapterRepairDirectory(path.dirname(chapterPath))
  const name = path.basename(chapterPath)
  importLegacyChapter(manga, name)
  return recoverStoredRepair(manga, name)
}

function recoverStoredRepair(manga: string, name: string): RepairMark | undefined {
  const store = chapterRepairStore()
  const mark = store.get(manga, name)
  if (!mark) return
  const directory = path.join(manga, chapterRepairFolder)
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() ||
    !fs.lstatSync(path.join(directory, `${mark.backupId}.previous`), { throwIfNoEntry: false })) {
    return mark
  }
  let cleanup: string | undefined
  const recovered = store.write(() => {
    const current = store.get(manga, name)
    return current && recoverRepairMark(manga, name, current, (file) => { cleanup = file })
  })
  if (cleanup) removeBackup(cleanup)
  return recovered
}

export function markChapterForRepair(
  chapterPath: string,
  minimumPages?: number,
  archive?: RepairArchive,
  options?: { checkImageSize?: boolean; blocked?: RepairMark['blocked']; website?: string; audit?: RepairAudit }
): boolean {
  const manga = resolveChapterRepairDirectory(path.dirname(chapterPath))
  const name = path.basename(chapterPath)
  const store = chapterRepairStore()
  importLegacyChapter(manga, name)
  recoverStoredRepair(manga, name)
  return store.write(() => {
    const previous = store.get(manga, name)
    const minimum = Math.max(minimumPages ?? 0, previous?.minimumPages ?? 0) || undefined
    const archives = previous?.archives ?? []
    const archiveIndex = archive
      ? archives.findIndex(
          (item) =>
            item.location === archive.location &&
            repairPathKey(item.name) === repairPathKey(archive.name) &&
            repairPathKey(item.projection?.book ?? '') === repairPathKey(archive.projection?.book ?? '')
        )
      : -1
    const updatedArchive = archive && JSON.stringify(archives[archiveIndex]) !== JSON.stringify(archive)
    const checkImageSize = previous?.checkImageSize || (options?.checkImageSize ? true : undefined)
    const website = previous?.website ?? options?.website
    const audit = options?.audit ?? previous?.audit
    if (
      previous &&
      minimum === previous.minimumPages &&
      checkImageSize === previous.checkImageSize &&
      website === previous.website &&
      JSON.stringify(audit) === JSON.stringify(previous.audit) &&
      !updatedArchive &&
      !options?.blocked
    ) return false
    if (archive && !isRepairArchive(archive, name)) {
      throw new Error(`无效的待修复 ZIP ${archive.name}`)
    }
    const mark: RepairMark = {
      ...previous,
      name,
      backupId: previous?.backupId ?? randomUUID(),
      website,
      audit,
      minimumPages: minimum,
      checkImageSize,
      blocked: options?.blocked ?? previous?.blocked,
      retryAfter: options?.blocked ? undefined : previous?.retryAfter,
      archives: !updatedArchive
        ? previous?.archives
        : archiveIndex === -1
          ? [...archives, archive]
          : archives.map((item, index) => index === archiveIndex ? archive : item),
    }
    store.save(manga, mark)
    return !previous
  })
}

export function blockChapterRepair(
  chapterPath: string,
  reason: string,
  chapterUrl?: string,
  kind: 'source' | 'repair' = 'source',
  website?: string
): string {
  // 原图链接可能带临时签名，标记只保存地址和故障原因。
  const safeReason = reason.replace(/(https?:\/\/[^\s,，)\]?#]+)[?#][^\s,，)\]]*/g, '$1')
  markChapterForRepair(chapterPath, undefined, undefined, {
    website,
    blocked: {
      reason: safeReason,
      at: new Date().toISOString(),
      chapterUrl: chapterUrl?.split(/[?#]/, 1)[0],
      kind,
    },
  })
  write_log(`[chapter repair] ${chapterPath} 已停止自动重试 | ${safeReason}`)
  return safeReason
}

export function stopAfterChapterFailure(chapterPath: string, chapterUrl: string, error: unknown, website?: string): never {
  if (isTaskAbortError(error) || isTaskPauseError(error) || isTaskSkipError(error)) throw error
  const sourceFailure = error instanceof ChapterSourceError
  if (!sourceFailure && !hasChapterRepair(chapterPath)) throw error
  const reason = error instanceof Error ? error.message : String(error)
  const safeReason = blockChapterRepair(chapterPath, reason, chapterUrl, sourceFailure ? 'source' : 'repair', website)
  throw new TaskSkipError(`${path.basename(chapterPath)} 已记录故障，本次下载结束，跳过打包。 ${safeReason}`)
}

export function pendingChapterRepairs(
  mangaPath: string,
  mode: 'all' | 'ready' | 'blocked' = 'all'
): Set<string> {
  const manga = resolveChapterRepairDirectory(mangaPath)
  const store = chapterRepairStore()
  if (!store.isLibraryImported(path.dirname(manga))) {
    const directory = path.join(manga, chapterRepairFolder)
    if (fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
      importLegacyEntries(manga, fs.readdirSync(directory, { withFileTypes: true }))
    }
  }
  const pending = new Set<string>()
  for (const { name } of store.list(manga)) {
    const pendingMark = recoverStoredRepair(manga, name)
    if (!pendingMark) continue
    // 兼容旧版延期文件，避免更新后重新刷已失败的章节。
    const blocked = pendingMark.blocked !== undefined || pendingMark.retryAfter !== undefined
    if (mode === 'all' || (mode === 'blocked') === blocked) pending.add(name)
  }
  return pending
}

export function clearChapterRepairMarks(manga: string, selection: ChapterRepairSelection[]) {
  const store = chapterRepairStore()
  return store.write(() => {
    const marks = new Map(store.list(manga).map((mark) => [mark.name, mark]))
    const targets = new Map(selection.map(({ name, backupId }) => [name, backupId]))
    const directory = path.join(manga, chapterRepairFolder)
    const hasCache = fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()
    const mayImportLegacy = hasCache && !store.isLibraryImported(path.dirname(manga))
    for (const [name, backupId] of targets) {
      const mark = marks.get(name)
      if (!mark || mark.backupId !== backupId) throw new Error('异常记录已更新，请刷新章节列表后重试')
      if (hasCache && fs.lstatSync(path.join(directory, `${mark.backupId}.previous`), { throwIfNoEntry: false })) {
        throw new Error(`「${name}」有待恢复的修复备份，请先完成恢复`)
      }
      if (mayImportLegacy && fs.lstatSync(path.join(directory, legacyMarkName(name)), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`「${name}」的旧标记仍在迁移中，请稍后重试`)
      }
    }
    for (const name of targets.keys()) store.delete(manga, name)
    return { cleared: targets.size, remaining: marks.size - targets.size }
  })
}

export function selectedChapterRepairs(mangaPath: string, selection?: ChapterRepairSelection[]): Set<string> {
  if (!selection) return pendingChapterRepairs(mangaPath, 'ready')
  const manga = resolveChapterRepairDirectory(mangaPath)
  const pending = pendingChapterRepairs(manga)
  const result = new Set<string>()
  for (const { name, backupId } of selection) {
    if (pending.has(name) && chapterRepairStore().get(manga, name)?.backupId === backupId) result.add(name)
  }
  return result
}

export function hasChapterRepair(chapterPath: string): boolean {
  const manga = resolveChapterRepairDirectory(path.dirname(chapterPath))
  const name = path.basename(chapterPath)
  importLegacyChapter(manga, name)
  return chapterRepairStore().get(manga, name) !== undefined
}

export function chapterRepairChecksImageSize(chapterPath: string): boolean {
  return getRepairMark(chapterPath)?.checkImageSize === true
}

export function chapterRepairBlockReason(chapterPath: string): string | undefined {
  const mark = getRepairMark(chapterPath)
  return mark?.blocked?.reason ?? (mark?.retryAfter !== undefined ? '旧版延期记录' : undefined)
}

export function chapterRepairArchives(chapterPath: string): RepairArchive[] {
  return getRepairMark(chapterPath)?.archives ?? []
}

export function findChapterRepairName(
  repairs: Set<string>,
  chapterName: string
): string | undefined {
  if (repairs.has(chapterName)) return chapterName
  if (process.platform === 'win32') {
    const key = chapterName.toLowerCase()
    return [...repairs].find((name) => name.toLowerCase() === key)
  }
}

/** 完整的缓存才会到这里；元数据或发布失败时原目录仍然可用。 */
export function publishChapterDirectory(
  staged: string,
  chapterPath: string,
  imageCount: number,
  beforePublish?: () => void,
  publishArchives?: () => void
): void {
  const manga = resolveChapterRepairDirectory(path.dirname(chapterPath))
  const name = path.basename(chapterPath)
  const store = chapterRepairStore()
  importLegacyChapter(manga, name)
  recoverStoredRepair(manga, name)
  let backup: string | undefined
  let replaced = false
  try {
    store.write(() => {
      const mark = store.get(manga, name)
      if (!mark) {
        if (fs.existsSync(chapterPath)) fs.rmdirSync(chapterPath)
        beforePublish?.()
        fs.renameSync(staged, chapterPath)
        return
      }

      if (mark.minimumPages !== undefined && imageCount < mark.minimumPages) {
        throw new Error(`修复后的图片数 ${imageCount} 少于原记录的 ${mark.minimumPages}: ${chapterPath}`)
      }
      if (mark.archives?.length && !publishArchives) {
        throw new Error(`修复任务尚未准备新的 ZIP: ${chapterPath}`)
      }
      const original = fs.lstatSync(chapterPath, { throwIfNoEntry: false })
      if (original && !original.isDirectory()) throw new Error(`原章节不是普通目录 ${chapterPath}`)
      beforePublish?.()
      if (original) {
        const directory = path.join(manga, chapterRepairFolder)
        fs.mkdirSync(directory, { recursive: true })
        if (!fs.lstatSync(directory).isDirectory()) throw new Error(`无效的修复缓存目录 ${directory}`)
        const target = path.join(directory, `${mark.backupId}.previous`)
        fs.renameSync(chapterPath, target)
        backup = target
      }
      fs.renameSync(staged, chapterPath)
      replaced = true
      publishArchives?.()
      store.delete(manga, name)
    })
  } catch (error) {
    if (replaced) fs.renameSync(chapterPath, staged)
    if (backup) fs.renameSync(backup, chapterPath)
    throw error
  }
  if (backup) removeBackup(backup)
}
