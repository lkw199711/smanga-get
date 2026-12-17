import fs from 'node:fs/promises'
import path from 'node:path'
import { ignoreMissingFile } from '#utils/async-file'
import { chapterDownloadSuffix } from '#utils/index'
import { toomicsLanguage } from '#utils/source-manga-identity'
import { chapterRepairFolder, findChapterRepairName, hasChapterRepair, pendingChapterRepairs } from '#utils/chapter-repair'

export function resolveToomicsSite(url?: string, language?: string, website?: string): string {
  return `toomics-${toomicsLanguage(url, language, website) ?? 'tc'}`
}

export async function toomicsChapterExists(
  mangaFolder: string,
  compressFolder: string,
  name: string
): Promise<boolean> {
  const folder = path.join(mangaFolder, name)
  const stat = await fs.stat(folder).catch(ignoreMissingFile)
  if (stat?.isDirectory() && (await fs.readdir(folder).catch(ignoreMissingFile))?.length) return true
  return (await fs.stat(path.join(compressFolder, `${name}.zip`)).catch(ignoreMissingFile))?.isFile() ?? false
}

export async function hasPendingToomicsChapters(mangaFolder: string, compressFolder: string): Promise<boolean> {
  const entries = await fs.readdir(mangaFolder, { withFileTypes: true }).catch(ignoreMissingFile)
  if (!entries?.length) return false
  for (const entry of entries) {
    if (
      !entry.isDirectory() ||
      entry.name === chapterRepairFolder ||
      !entry.name.endsWith(chapterDownloadSuffix)
    )
      continue
    const chapterName = entry.name.slice(0, -chapterDownloadSuffix.length)
    if (!hasChapterRepair(path.join(mangaFolder, chapterName)) &&
        !(await toomicsChapterExists(mangaFolder, compressFolder, chapterName))) return true
  }
  return false
}

export async function hasToomicsChapterUpdate(
  mangaFolder: string,
  compressFolder: string,
  chapterCount: number
): Promise<boolean> {
  if (await hasPendingToomicsChapters(mangaFolder, compressFolder)) return true

  const completed = new Set<string>()
  for (const entry of await fs.readdir(mangaFolder, { withFileTypes: true }).catch(ignoreMissingFile) ?? []) {
    if (!entry.isDirectory() || entry.name === '.smanga') continue
    if (entry.name.endsWith(chapterDownloadSuffix)) continue
    if ((await fs.readdir(path.join(mangaFolder, entry.name)).catch(ignoreMissingFile))?.length) completed.add(entry.name)
  }
  for (const entry of await fs.readdir(compressFolder, { withFileTypes: true }).catch(ignoreMissingFile) ?? []) {
    if (entry.isFile() && entry.name.endsWith('.zip') && /\d/.test(entry.name)) {
      completed.add(entry.name.slice(0, -4))
    }
  }
  for (const marked of pendingChapterRepairs(mangaFolder)) {
    if (findChapterRepairName(completed, marked) === undefined) completed.add(marked)
  }
  return completed.size + 0.9 < chapterCount
}
