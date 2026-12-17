import fs from 'node:fs/promises'
import path from 'node:path'
import { ignoreMissingFile } from '#utils/async-file'
import { chapterDownloadSuffix } from '#utils/index'
import { findChapterRepairName, pendingChapterRepairs } from '#utils/chapter-repair'

/**
 * 读取漫画在下载目录和压缩目录中已经存在的章节名。
 *
 * 下载目录只把非空章节文件夹算作完成；压缩目录只识别 .zip 文件。
 * 两边使用同一个 Set 去重，避免章节同时保留源目录和压缩包时重复计数。
 */
export async function getLocalChapterNames(
  mangaFolder: string,
  mangaCompressFolder: string
): Promise<Set<string>> {
  const chapters = new Set<string>()

  for (const entry of await fs.readdir(mangaFolder).catch(ignoreMissingFile) ?? []) {
    if (entry === '.smanga' || entry.endsWith(chapterDownloadSuffix)) continue

    const fullPath = path.join(mangaFolder, entry)
    if (!(await fs.stat(fullPath).catch(ignoreMissingFile))?.isDirectory()) continue
    if (!(await fs.readdir(fullPath).catch(ignoreMissingFile))?.length) continue

    chapters.add(entry)
  }

  for (const entry of await fs.readdir(mangaCompressFolder).catch(ignoreMissingFile) ?? []) {
    if (!entry.toLowerCase().endsWith('.zip')) continue

    const fullPath = path.join(mangaCompressFolder, entry)
    if (!(await fs.stat(fullPath).catch(ignoreMissingFile))?.isFile()) continue

    chapters.add(entry.slice(0, -4))
  }

  return chapters
}

export async function countLocalChapters(mangaFolder: string, mangaCompressFolder: string): Promise<number> {
  return (await getLocalChapterNames(mangaFolder, mangaCompressFolder)).size
}

export async function countHandledOmegaChapters(mangaFolder: string, mangaCompressFolder: string): Promise<number> {
  const chapters = await getLocalChapterNames(mangaFolder, mangaCompressFolder)
  for (const marked of pendingChapterRepairs(mangaFolder)) {
    if (findChapterRepairName(chapters, marked) === undefined) chapters.add(marked)
  }
  return chapters.size
}

export async function localChapterExists(
  mangaFolder: string,
  mangaCompressFolder: string,
  chapterName: string
): Promise<boolean> {
  const chapterFolder = path.join(mangaFolder, chapterName)
  if (
    (await fs.stat(chapterFolder).catch(ignoreMissingFile))?.isDirectory() &&
    (await fs.readdir(chapterFolder).catch(ignoreMissingFile))?.length
  ) {
    return true
  }

  const chapterZip = path.join(mangaCompressFolder, `${chapterName}.zip`)
  return (await fs.stat(chapterZip).catch(ignoreMissingFile))?.isFile() ?? false
}
