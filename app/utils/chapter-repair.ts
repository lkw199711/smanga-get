import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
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

export type ArchivePageSource = { page: string; chapter: string; file: string }
export type RepairArchive = {
  location: 'download' | 'archive' | 'organized'
  name: string
  projection?: { book: string; pages?: string[]; sources?: ArchivePageSource[] }
}
type RepairMark = {
  name: string
  backupId: string
  minimumPages?: number
  archives?: RepairArchive[]
  retryAfter?: number
  checkImageSize?: true
  blocked?: { reason: string; at: string; chapterUrl?: string; kind: 'source' | 'repair' }
}

export class ChapterSourceError extends Error {}

export class ChapterUnavailableError extends ChapterSourceError {
  constructor(url: string, status?: number) {
    super(status ? `章节页不可用 (HTTP ${status}) ${url}` : `章节页重试后仍无图片 ${url}`)
  }
}

export function isUnavailableChapterStatus(status?: number): status is 404 | 410 {
  return status === 404 || status === 410
}

function normalizeName(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name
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
    return normalizeName(archive.name.slice(0, -4)) === normalizeName(chapter)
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

function markerPath(chapterPath: string): string {
  const name = normalizeName(path.basename(chapterPath))
  const key = createHash('sha256').update(name).digest('hex')
  return path.join(path.dirname(chapterPath), chapterRepairFolder, `${key}.json`)
}

function readMark(file: string): RepairMark {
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

function removeBackup(backup: string) {
  try {
    fs.rmSync(backup, { recursive: true, force: true })
  } catch (error) {
    write_log(`[chapter repair] 无法清理备份 ${backup}: ${error}`)
  }
}

function getRepairMark(chapterPath: string): RepairMark | null {
  const file = markerPath(chapterPath)
  if (!fs.lstatSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory()) return null
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null
  const mark = readMark(file)
  if (markerPath(path.join(path.dirname(chapterPath), mark.name)) !== file) {
    throw new Error(`章节修复标记与目录不匹配 ${file}`)
  }
  const backup = path.join(path.dirname(file), `${mark.backupId}.previous`)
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
    removeBackup(replaced)
    return mark
  }
  fs.unlinkSync(file)
  removeBackup(backup)
  return null
}

export function markChapterForRepair(
  chapterPath: string,
  minimumPages?: number,
  archive?: RepairArchive,
  options?: { checkImageSize?: boolean; blocked?: RepairMark['blocked'] }
): boolean {
  const previous = getRepairMark(chapterPath)
  const minimum = Math.max(minimumPages ?? 0, previous?.minimumPages ?? 0) || undefined
  const archives = previous?.archives ?? []
  const archiveIndex = archive
    ? archives.findIndex(
        (item) =>
          item.location === archive.location &&
          normalizeName(item.name) === normalizeName(archive.name) &&
          normalizeName(item.projection?.book ?? '') === normalizeName(archive.projection?.book ?? '')
      )
    : -1
  const updatedArchive = archive && JSON.stringify(archives[archiveIndex]) !== JSON.stringify(archive)
  const checkImageSize = previous?.checkImageSize || (options?.checkImageSize ? true : undefined)
  if (
    previous &&
    minimum === previous.minimumPages &&
    checkImageSize === previous.checkImageSize &&
    !updatedArchive &&
    !options?.blocked
  ) return false
  if (archive && !isRepairArchive(archive, path.basename(chapterPath))) {
    throw new Error(`无效的待修复 ZIP ${archive.name}`)
  }
  const file = markerPath(chapterPath)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!fs.lstatSync(path.dirname(file)).isDirectory()) throw new Error(`无效的修复标记目录 ${file}`)
  const mark: RepairMark = {
    ...previous,
    name: path.basename(chapterPath),
    backupId: previous?.backupId ?? randomUUID(),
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
  writeMark(file, mark)
  return !previous
}

function writeMark(file: string, mark: RepairMark) {
  const temporary = `${file}.${randomUUID()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(mark), 'utf-8')
  fs.renameSync(temporary, file)
}

export function blockChapterRepair(
  chapterPath: string,
  reason: string,
  chapterUrl?: string,
  kind: 'source' | 'repair' = 'source'
): string {
  // 原图链接可能带临时签名，标记只保存地址和故障原因。
  const safeReason = reason.replace(/(https?:\/\/[^\s,，)\]?#]+)[?#][^\s,，)\]]*/g, '$1')
  markChapterForRepair(chapterPath, undefined, undefined, {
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

export function stopAfterChapterFailure(chapterPath: string, chapterUrl: string, error: unknown): never {
  if (isTaskAbortError(error) || isTaskPauseError(error) || isTaskSkipError(error)) throw error
  const sourceFailure = error instanceof ChapterSourceError
  if (!sourceFailure && !hasChapterRepair(chapterPath)) throw error
  const reason = error instanceof Error ? error.message : String(error)
  const safeReason = blockChapterRepair(chapterPath, reason, chapterUrl, sourceFailure ? 'source' : 'repair')
  throw new TaskSkipError(`${path.basename(chapterPath)} 已记录故障，本次下载结束，跳过打包。 ${safeReason}`)
}

export function pendingChapterRepairs(
  mangaPath: string,
  mode: 'all' | 'ready' | 'blocked' = 'all'
): Set<string> {
  const directory = path.join(mangaPath, chapterRepairFolder)
  const pending = new Set<string>()
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return pending
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue
    const mark = readMark(path.join(directory, entry.name))
    const chapterPath = path.join(mangaPath, mark.name)
    if (path.basename(markerPath(chapterPath)) !== entry.name) continue
    const pendingMark = getRepairMark(chapterPath)
    if (!pendingMark) continue
    // 兼容旧版延期文件，避免更新后重新刷已失败的章节。
    const blocked = pendingMark.blocked !== undefined || pendingMark.retryAfter !== undefined
    if (mode === 'all' || (mode === 'blocked') === blocked) pending.add(mark.name)
  }
  return pending
}

export function hasChapterRepair(chapterPath: string): boolean {
  return fs.lstatSync(markerPath(chapterPath), { throwIfNoEntry: false })?.isFile() === true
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
  const mark = getRepairMark(chapterPath)
  if (!mark) {
    if (fs.existsSync(chapterPath)) fs.rmdirSync(chapterPath)
    beforePublish?.()
    fs.renameSync(staged, chapterPath)
    return
  }

  if (mark.minimumPages !== undefined && imageCount < mark.minimumPages) {
    throw new Error(
      `修复后的图片数 ${imageCount} 少于原记录的 ${mark.minimumPages}: ${chapterPath}`
    )
  }
  if (mark.archives?.length && !publishArchives) {
    throw new Error(`修复任务尚未准备新的 ZIP: ${chapterPath}`)
  }
  const file = markerPath(chapterPath)
  const backup = path.join(path.dirname(file), `${mark.backupId}.previous`)
  const original = fs.lstatSync(chapterPath, { throwIfNoEntry: false })
  if (original && !original.isDirectory()) throw new Error(`原章节不是普通目录 ${chapterPath}`)
  beforePublish?.()
  if (original) fs.renameSync(chapterPath, backup)
  try {
    fs.renameSync(staged, chapterPath)
  } catch (error) {
    if (original) fs.renameSync(backup, chapterPath)
    throw error
  }
  try {
    publishArchives?.()
    fs.unlinkSync(file)
  } catch (error) {
    fs.renameSync(chapterPath, staged)
    if (original) fs.renameSync(backup, chapterPath)
    throw error
  }
  if (original) removeBackup(backup)
}
