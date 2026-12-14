import path from 'node:path'
import { createNamePattern, createZeroSpecialPattern, isImageFile } from './manga-image-names.mjs'
import { isArchivePageSource, type ArchivePageSource } from './chapter-repair.js'

const encodedPattern = createNamePattern(3, 3)
const zeroSpecialPattern = createZeroSpecialPattern(3)

export function isGentlemanNamedCover(name: string): boolean {
  const stem = path.parse(name).name
  return (
    isImageFile(name) &&
    /cover|logo/i.test(stem) &&
    !encodedPattern.test(stem) &&
    !zeroSpecialPattern.test(stem)
  )
}

export function readGentlemanArchivePages(metadata: unknown): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>()
  if (!metadata || typeof metadata !== 'object' || !('archiveChapters' in metadata)) return result
  if (!Array.isArray(metadata.archiveChapters)) return result

  for (const chapter of metadata.archiveChapters) {
    if (!chapter || typeof chapter.name !== 'string' || !/^\d+(?:-\d+)?$/.test(chapter.name))
      continue
    if (
      !Number.isSafeInteger(chapter.imageCount) ||
      chapter.imageCount <= 0 ||
      !Array.isArray(chapter.pages)
    )
      continue
    const pages = new Set<string>(
      chapter.pages.filter(
        (page: unknown) => typeof page === 'string' && !/[\\/]/.test(page) && isImageFile(page)
      )
    )
    if (pages.size === chapter.imageCount) result.set(chapter.name, pages)
  }
  return result
}

export function readGentlemanArchivePageSources(metadata: unknown) {
  const result = new Map<string, Map<string, ArchivePageSource>>()
  const expected = readGentlemanArchivePages(metadata)
  if (!expected.size) return result
  for (const chapter of (metadata as { archiveChapters: { name: string; pageSources?: unknown }[] }).archiveChapters) {
    const pages = expected.get(chapter?.name)
    if (!pages || !Array.isArray(chapter.pageSources)) continue
    result.set(
      chapter.name,
      new Map(
        chapter.pageSources
          .filter(isArchivePageSource)
          .filter((source) => pages.has(source.page))
          .map((source) => [source.page, source])
      )
    )
  }
  return result
}
