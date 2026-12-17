import fs from 'node:fs'
import path from 'node:path'
import { read_json } from '#utils/index'
import { writeFileAtomically } from '#utils/async-file'

type ChapterMetadata = {
  name: string
  id?: number | string
  url?: string
  imageCount?: number
}

type ChapterKey = 'name' | 'id' | 'url'

/** 用站点章节标识保留已完成下载的页数，也保留从线上列表撤下的已核验章节。 */
export function preserveChapterImageCounts<T extends ChapterMetadata>(
  chapters: T[],
  previous: T[] | undefined,
  key: ChapterKey
): T[] {
  const counted = new Map<string | number, T>()
  for (const chapter of Array.isArray(previous) ? previous : []) {
    const identity = chapter?.[key]
    const count = chapter?.imageCount
    if (identity == null || identity === '') continue
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) continue
    counted.set(identity, chapter)
  }

  const refreshed = chapters.map((chapter) => {
    const identity = chapter[key]
    if (identity == null) return chapter
    const existing = counted.get(identity)
    counted.delete(identity)
    return existing ? { ...chapter, imageCount: existing.imageCount } : chapter
  })
  return [...refreshed, ...counted.values()]
}

export function writeMangaMetadata(metaFile: string, metadata: object): void {
  fs.mkdirSync(path.dirname(metaFile), { recursive: true })
  const temporaryPath = `${metaFile}.${process.pid}.tmp`
  fs.writeFileSync(temporaryPath, JSON.stringify(metadata, null, 2), 'utf-8')
  fs.renameSync(temporaryPath, metaFile)
}

export async function saveMangaMetadata(metaFile: string, metadata: object) {
  await fs.promises.mkdir(path.dirname(metaFile), { recursive: true })
  await writeFileAtomically(metaFile, JSON.stringify(metadata, null, 2))
}

/** 逐章保存页数，保留已有章节和该章的其他字段。 */
export function writeChapterImageCount<T extends ChapterMetadata>(
  metaFile: string,
  chapter: T,
  key: ChapterKey,
  imageCount: number,
  initialMetadata?: { title: string; website: string; id?: number | string; url?: string }
): void {
  const identity = chapter[key]
  if (identity == null || identity === '') throw new Error(`章节缺少 ${key}: ${chapter.name}`)
  const metadata =
    initialMetadata && !fs.existsSync(metaFile) ? initialMetadata : read_json(metaFile)
  const chapters: ChapterMetadata[] = Array.isArray(metadata.chapters) ? metadata.chapters : []
  const index = chapters.findIndex((entry) => entry?.[key] === identity)
  if (index === -1) chapters.push({ ...chapter, imageCount })
  else chapters[index] = { ...chapters[index], ...chapter, imageCount }
  writeMangaMetadata(metaFile, { ...metadata, chapters })
}
