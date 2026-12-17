import { mangaTask } from '#api/task'
import { storage } from '#services/storage-client'
import type { taskType } from '#type/index.js'
import { make_can_be_floder } from '#utils/index'
import { positiveMangaId } from '#utils/source-manga-identity'
import { hasChapterUpdate } from '../../start/init.js'

export async function publishToomicsScan(mangas: taskType[], language: string, observedAt: string, coverDirectory?: string) {
  const saved = await storage('saveCatalogScan', 'toomics', mangas, { language, observedAt, coverDirectory })
  const ids = new Set(saved.map(({ id }) => id))
  for (const manga of mangas) {
    const id = positiveMangaId(manga.id)
    if (!id || !ids.has(id)) continue
    if (manga.chapterCount && !(await hasChapterUpdate(make_can_be_floder(manga.name), manga.chapterCount, 'toomics', manga.url, language))) continue
    mangaTask.enqueueSubscriptionDownload({ ...manga, id, website: 'toomics', langTag: language, fromCatalogScan: true })
  }
  return saved.length
}
