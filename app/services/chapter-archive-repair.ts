import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  ChapterSourceError,
  chapterRepairArchives,
  chapterRepairChecksImageSize,
  publishChapterDirectory,
  type RepairArchive,
} from '#utils/chapter-repair'
import { write_log } from '#utils/index'
import { ignoreMissingFile } from '#utils/async-file'
import { zip_directory, zipFiles } from '#utils/zip'
import {
  checkNumberedPageFiles,
  findGentlemanPageGaps,
  hasNonEmptyChapterPage,
  hasSmallChapterPage,
  readChapterPageFiles,
} from './chapter-page-audit.js'

/** Build every replacement before publishing either the new chapter or its archives. */
export async function publishChapterWithArchives(
  staged: string,
  chapterPath: string,
  imageCount: number,
  saveImageCount?: () => void,
  options?: {
    archiveRoot?: string
    organizedRoot?: string
    numbered?: boolean
    validateSmallLastPage?: boolean
    project?: (archive: RepairArchive) => Map<string, string> | Promise<Map<string, string>>
  }
) {
  const checkImageSize = chapterRepairChecksImageSize(chapterPath)
  const smallLastPageNumber = options?.validateSmallLastPage ? imageCount : undefined
  if (checkImageSize && hasSmallChapterPage(await readChapterPageFiles(staged, false, smallLastPageNumber))) {
    throw new ChapterSourceError(`修复后的章节仍含体积异常的图片: ${chapterPath}`)
  }
  const archives = chapterRepairArchives(chapterPath)
  if (!archives.length) {
    publishChapterDirectory(staged, chapterPath, imageCount, saveImageCount)
    return
  }

  const mangaDirectory = path.dirname(chapterPath)
  const replacements = archives.map((archive) => {
    const { location, name, projection } = archive
    const root = location === 'organized' ? options?.organizedRoot : options?.archiveRoot
    if (location !== 'download' && !root) throw new Error(`缺少 ZIP 修复目录: ${name}`)
    const folder = location === 'download'
      ? projection ? path.join(path.dirname(mangaDirectory), projection.book) : mangaDirectory
      : path.join(root!, projection?.book ?? path.basename(mangaDirectory))
    const target = path.join(folder, name)
    const suffix = randomUUID()
    return { archive, target, temporary: `${target}.${suffix}.tmp`, backup: '', changed: false }
  })

  try {
    for (const item of replacements) {
      const { archive, target, temporary } = item
      const original = await fs.promises.lstat(target).catch(ignoreMissingFile)
      if (original && !original.isFile()) throw new Error(`原 ZIP 不是普通文件: ${target}`)
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      const pages = archive.projection && await options?.project?.(archive)
      if (archive.projection && !pages?.size) throw new Error(`无法恢复整理后的 ZIP: ${target}`)
      if (pages) await zipFiles(pages, temporary)
      else if (options?.numbered) await zip_directory(staged, temporary)
      else {
        const images = await readChapterPageFiles(staged, false)
        await zipFiles(new Map(images.map(({ name }) => [name, path.join(staged, name)])), temporary)
      }

      const files = await readChapterPageFiles(temporary, true, smallLastPageNumber)
      if (checkImageSize && hasSmallChapterPage(files)) {
        throw new ChapterSourceError(`新 ZIP 仍含体积异常的章节图片: ${target}`)
      }
      const names = new Set(files.filter((file) => file.size > 0).map((file) => file.name))
      const needed = pages?.size ?? imageCount
      const numbered = options?.numbered ? checkNumberedPageFiles(files, needed) : undefined
      if (
        files.length !== needed ||
        names.size !== needed ||
        (numbered && (numbered.missingPages.length || numbered.extraPages.length)) ||
        (pages && [...pages.keys()].some((name) => !names.has(name))) ||
        (archive.projection && !archive.projection.pages && findGentlemanPageGaps(files).count > 0) ||
        archive.projection?.pages?.some((name) => !names.has(name))
      ) {
        throw new Error(`修复后的 ZIP 未通过完整性检查: ${target}`)
      }
      if (original) {
        if (pages && original.size > 0) {
          const oldFiles = await readChapterPageFiles(target, true)
          if (
            hasNonEmptyChapterPage(oldFiles) &&
            oldFiles.some((file) => file.size > 0 && !names.has(file.name))
          ) {
            throw new Error(`整理映射未覆盖 ZIP 中原有的图片: ${target}`)
          }
        }
        item.backup = `${temporary}.previous`
        await fs.promises.copyFile(target, item.backup, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
      }
    }

    publishChapterDirectory(staged, chapterPath, imageCount, saveImageCount, () => {
      for (const item of replacements) {
        fs.renameSync(item.temporary, item.target)
        item.changed = true
      }
    })
  } catch (error) {
    for (const item of replacements.reverse()) {
      if (!item.changed) continue
      try {
        if (item.backup) fs.renameSync(item.backup, item.target)
        else fs.rmSync(item.target, { force: true })
      } catch (restoreError) {
        write_log(`[chapter repair] 无法还原 ZIP ${item.target}，备份保留在 ${item.backup}: ${restoreError}`)
        item.backup = ''
      }
    }
    throw error
  } finally {
    for (const { temporary, backup } of replacements) {
      for (const file of [temporary, backup].filter(Boolean)) {
        try {
          await fs.promises.rm(file, { force: true })
        } catch (error) {
          write_log(`[chapter repair] 无法清理临时 ZIP ${file}: ${error}`)
        }
      }
    }
  }
  for (const { target } of replacements) write_log(`[chapter repair] 已替换 ZIP ${target}`)
}
