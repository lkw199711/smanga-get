import fs from 'node:fs'
import path from 'node:path'
import { chapterDownloadSuffix } from '#utils/index'
import { chapterRepairFolder, findChapterRepairName, hasChapterRepair, pendingChapterRepairs } from '#utils/chapter-repair'

export function resolveToomicsSite(url?: string, language?: string, website?: string): string {
  const tag =
    language || url?.match(/\/(sc|tc|en)\//)?.[1] || website?.match(/^toomics-(sc|tc|en)$/)?.[1]
  return `toomics-${tag === 'sc' || tag === 'en' ? tag : 'tc'}`
}

export function toomicsChapterExists(
  mangaFolder: string,
  compressFolder: string,
  name: string
): boolean {
  const folder = path.join(mangaFolder, name)
  const stat = fs.statSync(folder, { throwIfNoEntry: false })
  if (stat?.isDirectory() && fs.readdirSync(folder).length > 0) return true
  return (
    fs.statSync(path.join(compressFolder, `${name}.zip`), { throwIfNoEntry: false })?.isFile() ===
    true
  )
}

export function hasPendingToomicsChapters(mangaFolder: string, compressFolder: string): boolean {
  if (pendingChapterRepairs(mangaFolder, 'ready').size > 0) return true
  if (!fs.existsSync(mangaFolder)) return false
  return fs.readdirSync(mangaFolder, { withFileTypes: true }).some((entry) => {
    if (
      !entry.isDirectory() ||
      entry.name === chapterRepairFolder ||
      !entry.name.endsWith(chapterDownloadSuffix)
    )
      return false
    const chapterName = entry.name.slice(0, -chapterDownloadSuffix.length)
    if (hasChapterRepair(path.join(mangaFolder, chapterName))) return false
    return !toomicsChapterExists(mangaFolder, compressFolder, chapterName)
  })
}

export function hasToomicsChapterUpdate(
  mangaFolder: string,
  compressFolder: string,
  chapterCount: number
): boolean {
  if (hasPendingToomicsChapters(mangaFolder, compressFolder)) return true

  const completed = new Set<string>()
  if (fs.existsSync(mangaFolder)) {
    for (const entry of fs.readdirSync(mangaFolder, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '.smanga') continue
      if (entry.name.endsWith(chapterDownloadSuffix)) continue
      if (fs.readdirSync(path.join(mangaFolder, entry.name)).length > 0) completed.add(entry.name)
    }
  }
  if (fs.existsSync(compressFolder)) {
    for (const entry of fs.readdirSync(compressFolder, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.zip') && /\d/.test(entry.name)) {
        completed.add(entry.name.slice(0, -4))
      }
    }
  }
  for (const blocked of pendingChapterRepairs(mangaFolder, 'blocked')) {
    if (findChapterRepairName(completed, blocked) === undefined) completed.add(blocked)
  }
  return completed.size + 0.9 < chapterCount
}
