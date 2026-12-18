import {
  blockChapterRepair, chapterRepairArchives, chapterRepairBlockReason, clearChapterRepairMarks, hasChapterRepair,
  importLegacyChapterRepairs, markChapterForRepair, pendingChapterRepairs,
  resolveChapterRepairDirectory, selectedChapterRepairs,
} from '#utils/chapter-repair'
import { writeChapterImageCount } from '#utils/chapter-meta'
import { publishChapterWithArchives } from '#services/chapter-archive-repair'
import { getGentlemanArchiveFiles, organizeGentlemanImages, projectGentlemanRepairPages, readGentlemanMetadata } from '#services/gentleman-organize'
import { chapterRepairStore } from '#services/chapter-repair-store'
import { hasPendingToomicsChapters, hasToomicsChapterUpdate, toomicsChapterExists } from './toomics/local-chapters.js'
import { countHandledOmegaChapters, getLocalChapterNames, localChapterExists } from '#services/omegascans_local'
import {
  findOmegaCatalogSlug, getCatalogManga, importLegacyCatalog, listOmegaCatalog, listSourceCatalog, saveCatalogScan,
} from '#services/source-manga-catalog'
import { subscriptionDatabase } from '#services/subscription-schema'
import {
  importLegacySubscriptions, subscribe_add, subscribe_archive, subscribe_clear,
  subscribe_read, subscribe_remove, subscribe_reorder,
} from '#api/subsribe'

export type ChapterImageCountUpdate = {
  metaFile: string
  chapter: Parameters<typeof writeChapterImageCount>[1] & Record<string, unknown>
  key: Parameters<typeof writeChapterImageCount>[2]
  initialMetadata?: Parameters<typeof writeChapterImageCount>[4]
}

export type ChapterArchiveOptions = {
  archiveRoot?: string
  organizedRoot?: string
  numbered?: boolean
  validateSmallLastPage?: boolean
  gentleman?: boolean
}

type IndexedManga = {
  website: string
  manga_id: string | null
  source_path: string | null
  cover_path: string | null
  remote_cover: string | null
}

export const storageOperations = {
  blockChapterRepair,
  chapterRepairArchives,
  chapterRepairBlockReason,
  clearChapterRepairMarks,
  hasChapterRepair,
  importLegacyChapterRepairs,
  markChapterForRepair,
  pendingChapterRepairs,
  resolveChapterRepairDirectory,
  selectedChapterRepairs,
  getGentlemanArchiveFiles,
  organizeGentlemanImages,
  readGentlemanMetadata,
  hasPendingToomicsChapters,
  hasToomicsChapterUpdate,
  toomicsChapterExists,
  countHandledOmegaChapters,
  getLocalChapterNames,
  localChapterExists,
  listRepairManga: (root: string) => chapterRepairStore().listManga(root),
  listIndexedRepairs: () => chapterRepairStore().listIndexed(),
  listPendingRepairMarks(manga: string) {
    const pending = pendingChapterRepairs(manga)
    return chapterRepairStore().list(manga).filter(({ name }) => pending.has(name))
  },
  recordChapterFailure(chapterPath: string, chapterUrl: string, reason: string, sourceFailure: boolean, website: string) {
    if (!sourceFailure && !hasChapterRepair(chapterPath)) return
    return blockChapterRepair(chapterPath, reason, chapterUrl, sourceFailure ? 'source' : 'repair', website)
  },
  findOmegaCatalogSlug,
  getCatalogManga,
  importLegacyCatalog,
  listOmegaCatalog,
  listSourceCatalog,
  listIndexedManga(site: string) {
    return subscriptionDatabase().prepare(`SELECT website, manga_id, source_path, cover_path, remote_cover
      FROM manga_results WHERE website = ? OR website LIKE ? ORDER BY crawled_at DESC`)
      .all(site, site === 'toomics' ? 'toomics-%' : site) as IndexedManga[]
  },
  saveCatalogScan,
  importLegacySubscriptions,
  subscribe_add,
  subscribe_archive,
  subscribe_clear,
  subscribe_read,
  subscribe_remove,
  subscribe_reorder,
  publishChapter(
    staged: string,
    chapterPath: string,
    count: number,
    metadata: ChapterImageCountUpdate | undefined,
    options: ChapterArchiveOptions
  ) {
    return publishChapterWithArchives(
      staged,
      chapterPath,
      count,
      metadata && (() => writeChapterImageCount(
        metadata.metaFile, metadata.chapter, metadata.key, count, metadata.initialMetadata
      )),
      {
        ...options,
        project: options.gentleman
          ? (archive) => projectGentlemanRepairPages(staged, chapterPath, archive)
          : undefined,
      }
    )
  },
}

export type StorageOperation = keyof typeof storageOperations
