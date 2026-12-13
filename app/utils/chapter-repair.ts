import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { chapterDownloadSuffix, write_log } from '#utils/index'

// 与普通下载缓存一样，更新计数、压缩和整理都会跳过该目录。
export const chapterRepairFolder = `.chapter-repairs${chapterDownloadSuffix}`

type RepairMark = { name: string; backupId: string; minimumPages?: number }

function markerPath(chapterPath: string): string {
  const base = path.basename(chapterPath)
  const name = process.platform === 'win32' ? base.toLowerCase() : base
  const key = createHash('sha256').update(name).digest('hex')
  return path.join(path.dirname(chapterPath), chapterRepairFolder, `${key}.json`)
}

function readMark(file: string): RepairMark {
  const mark = JSON.parse(fs.readFileSync(file, 'utf-8')) as RepairMark
  if (
    typeof mark?.name !== 'string' ||
    !mark.name ||
    /[\\/]/.test(mark.name) ||
    mark.name === '.' ||
    mark.name === '..' ||
    !/^[0-9a-f-]{36}$/.test(mark.backupId) ||
    (mark.minimumPages !== undefined &&
      (!Number.isSafeInteger(mark.minimumPages) || mark.minimumPages <= 0))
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
  fs.unlinkSync(file)
  removeBackup(backup)
  return null
}

export function markChapterForRepair(chapterPath: string, minimumPages?: number): boolean {
  if (getRepairMark(chapterPath)) return false
  const file = markerPath(chapterPath)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!fs.lstatSync(path.dirname(file)).isDirectory()) throw new Error(`无效的修复标记目录 ${file}`)
  const mark: RepairMark = {
    name: path.basename(chapterPath),
    backupId: randomUUID(),
    minimumPages,
  }
  const temporary = `${file}.${mark.backupId}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(mark), 'utf-8')
  fs.renameSync(temporary, file)
  return true
}

export function pendingChapterRepairs(mangaPath: string): Set<string> {
  const directory = path.join(mangaPath, chapterRepairFolder)
  const pending = new Set<string>()
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return pending
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name)) continue
    const mark = readMark(path.join(directory, entry.name))
    const chapterPath = path.join(mangaPath, mark.name)
    if (path.basename(markerPath(chapterPath)) === entry.name && getRepairMark(chapterPath)) {
      pending.add(mark.name)
    }
  }
  return pending
}

export function hasChapterRepair(chapterPath: string): boolean {
  return fs.lstatSync(markerPath(chapterPath), { throwIfNoEntry: false })?.isFile() === true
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
  beforePublish?: () => void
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
    fs.unlinkSync(file)
  } catch (error) {
    fs.renameSync(chapterPath, staged)
    if (original) fs.renameSync(backup, chapterPath)
    throw error
  }
  if (original) removeBackup(backup)
}
