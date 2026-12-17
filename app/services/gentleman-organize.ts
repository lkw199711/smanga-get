import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import {
  buildSequentialPrefixChapterMap,
  createNamePattern,
  createZeroSpecialPattern,
  inferPrefixFormat,
  isImageFile,
  isSameOrInside,
  parseEncodedImageName,
  resolveOutputMangaIdentity,
} from '../utils/manga-image-names.mjs'
import { write_log } from '#utils/index'
import { saveMangaMetadata } from '#utils/chapter-meta'
import { ignoreMissingFile, pathExists } from '#utils/async-file'
import { pendingChapterRepairs, type RepairArchive } from '#utils/chapter-repair'
import {
  isGentlemanNamedCover,
  readGentlemanArchivePages,
  readGentlemanArchivePageSources,
} from '#utils/gentleman-archive-pages'

export { isGentlemanNamedCover } from '#utils/gentleman-archive-pages'

const nameOptions = { prefixDigits: 'auto', chapterDigits: 3, pageDigits: 3 } as const
const encodedPattern = createNamePattern(nameOptions.chapterDigits, nameOptions.pageDigits)
const zeroSpecialPattern = createZeroSpecialPattern(nameOptions.pageDigits)
const legacyPattern = /^(\d{1,5}(?:-\d+)?)_(\d[^_.]*)/
const pagePattern = /^\d{1,5}(?:[^\d].*)?$/
const standardFormat = { prefixDigits: 0, pattern: encodedPattern }
const noPrefixOffsets = { offsets: new Map<string, number>() }

function compareNames(left: string, right: string): number {
  return left.localeCompare(right, 'en', { numeric: true }) || left.localeCompare(right, 'en')
}

async function readSource(directory: string, isRoot: boolean, name = path.basename(directory)) {
  const imageFiles = (await fs.promises.readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && isImageFile(entry.name))
    .map(({ name }) => path.parse(name))
    .sort((left, right) => compareNames(left.base, right.base))

  const encodedImages = imageFiles.filter(
    (image) => !isGentlemanNamedCover(image.base) && encodedPattern.test(image.name)
  )
  const chapterMatch = isRoot
    ? null
    : name.match(/(\d+)(?:\s*[-~～—至到]\s*(\d+))?\s*[話话章]/)
  const singleChapter = chapterMatch && !chapterMatch[2] ? chapterMatch[1] : null
  const encodedSource = {
    directory,
    imageFiles: encodedImages.map((image) => ({ name: image.base })),
  }
  const format = inferPrefixFormat([encodedSource], nameOptions)
  return { directory, imageFiles, encodedSource, format, singleChapter }
}

async function copyMissing(source: string, target: string) {
  try {
    await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  }
}

async function copyExtra(source: string, directory: string, mangaDir: string, archive: string) {
  const extraDir = path.join(archive, '_extras')
  const name = path.basename(source)
  const target = path.join(extraDir, name)
  if (await copyMissing(source, target)) return

  const archived = await fs.promises.readFile(target)
  if (archived.equals(await fs.promises.readFile(source))) return

  const alternateDir = path.join(extraDir, path.relative(mangaDir, directory) || '_root')
  await fs.promises.mkdir(alternateDir, { recursive: true })
  await copyMissing(source, path.join(alternateDir, name))
}

export async function readGentlemanCoverJpeg(source: string): Promise<Buffer | null> {
  const buffer = await fs.promises.readFile(source)
  if (/\.jpe?g$/i.test(source)) return buffer
  try {
    return await sharp(buffer)
      .rotate()
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 92 })
      .toBuffer()
  } catch (error) {
    write_log(`[gentleman] 封面转换失败 ${source}: ${error}`)
    return null
  }
}

async function writeMissingCover(target: string, cover: Buffer) {
  await fs.promises.mkdir(path.dirname(target), { recursive: true })
  try {
    await fs.promises.writeFile(target, cover, { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

async function archiveCovers(
  archive: string,
  namedCover: string | undefined,
  specialCovers: string[],
  pagesByChapter: Map<string, string[]>
) {
  const meta = path.join(archive, '.smanga')
  const mainCover = path.join(meta, 'cover.jpg')
  if (namedCover) {
    const jpeg = await readGentlemanCoverJpeg(namedCover)
    if (jpeg) {
      await writeMissingCover(mainCover, jpeg)
      for (const entry of await fs.promises.readdir(archive, { withFileTypes: true })) {
        if (entry.isDirectory() && /^\d+(?:-\d+)?$/.test(entry.name)) {
          await writeMissingCover(path.join(archive, `${entry.name}.jpg`), jpeg)
        }
      }
    }
  }

  if (specialCovers.length > 0) {
    const existing = new Map<string, Buffer>()
    for (const entry of await fs.promises.readdir(meta, { withFileTypes: true }).catch(ignoreMissingFile) ?? []) {
      if (entry.isFile() && /^cover\d*\.jpg$/i.test(entry.name)) {
        existing.set(entry.name.toLowerCase(), await fs.promises.readFile(path.join(meta, entry.name)))
      }
    }

    let number = 1
    for (const source of specialCovers) {
      const jpeg = await readGentlemanCoverJpeg(source)
      if (!jpeg || [...existing.values()].some((cover) => cover.equals(jpeg))) continue
      let name: string
      do {
        name = number === 1 ? 'cover.jpg' : `cover${number}.jpg`
        number++
      } while (existing.has(name))
      await writeMissingCover(path.join(meta, name), jpeg)
      existing.set(name, jpeg)
    }
  }

  if (await pathExists(mainCover)) return
  const chapters = [...pagesByChapter.keys()].sort(compareNames)
  const firstChapter = chapters.find((chapter) => Number.parseInt(chapter, 10) > 0) ?? chapters[0]
  const pages = pagesByChapter.get(firstChapter)?.sort(compareNames) ?? []
  for (const page of pages) {
    const jpeg = await readGentlemanCoverJpeg(path.join(archive, firstChapter, page))
    if (jpeg) {
      await writeMissingCover(mainCover, jpeg)
      break
    }
  }
}

async function groupArchiveSources(mangaDir: string) {
  const sources = [await readSource(mangaDir, true)]
  const repairs = pendingChapterRepairs(mangaDir)
  const entries = (await fs.promises.readdir(mangaDir, { withFileTypes: true }))
    .sort((left, right) => compareNames(left.name, right.name))
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.endsWith('.downloading'))
      continue
    if (repairs.has(entry.name)) continue
    sources.push(await readSource(path.join(mangaDir, entry.name), false))
  }

  const archives = new Map<string, typeof sources>()
  for (const source of sources) {
    if (source.imageFiles.length === 0) continue
    const { outputMangaName } = resolveOutputMangaIdentity(mangaDir, [source.encodedSource])
    const archiveSources = archives.get(outputMangaName) ?? []
    archiveSources.push(source)
    archives.set(outputMangaName, archiveSources)
  }
  return archives
}

type ArchiveSource = Awaited<ReturnType<typeof readSource>>

function getChapterMaps(archiveSources: ArchiveSource[]) {
  // 同一版本的来源可能分别存放不同分部，需一起计算话号偏移。
  const sourcesByPrefix = new Map<number, ArchiveSource[]>()
  for (const source of archiveSources) {
    const sameFormat = sourcesByPrefix.get(source.format.prefixDigits) ?? []
    sameFormat.push(source)
    sourcesByPrefix.set(source.format.prefixDigits, sameFormat)
  }
  return new Map(
    [...sourcesByPrefix].map(([prefixDigits, sameFormat]) => [
      prefixDigits,
      buildSequentialPrefixChapterMap(
        sameFormat.map((source) => source.encodedSource),
        sameFormat[0].format
      ),
    ])
  )
}

function getArchiveImage(
  source: ArchiveSource,
  image: path.ParsedPath,
  chapterMap: ReturnType<typeof buildSequentialPrefixChapterMap> | typeof noPrefixOffsets
) {
  if (isGentlemanNamedCover(image.base)) return { kind: 'cover' } as const

  const encoded =
    parseEncodedImageName(image.name, source.format, chapterMap, nameOptions.chapterDigits) ??
    parseEncodedImageName(image.name, standardFormat, noPrefixOffsets, nameOptions.chapterDigits)
  const legacy = image.name.match(legacyPattern)
  if (!encoded && !legacy && zeroSpecialPattern.test(image.name))
    return { kind: 'special' } as const

  const plain = source.encodedSource.imageFiles.length === 0 && pagePattern.test(image.name)
  const chapter = encoded?.chapter ?? legacy?.[1] ?? (plain ? source.singleChapter : null)
  if (!chapter) return { kind: 'extra' } as const

  const page = encoded ? `${encoded.page}${encoded.suffix}` : (legacy?.[2] ?? image.name)
  return { kind: 'page', chapter, fileName: `${page}${image.ext}` } as const
}

function projectVerifiedPages(
  sources: ArchiveSource[],
  verifiedSources: Set<string>,
  maps: ReturnType<typeof getChapterMaps>
) {
  const chapters = new Map<string, Map<string, string>>()
  for (const source of sources) {
    if (!verifiedSources.has(source.directory)) continue
    const chapterMap = maps.get(source.format.prefixDigits) ?? noPrefixOffsets
    for (const image of source.imageFiles) {
      const target = getArchiveImage(source, image, chapterMap)
      if (target.kind !== 'page') continue
      const pages = chapters.get(target.chapter) ?? new Map<string, string>()
      if (!pages.has(target.fileName))
        pages.set(target.fileName, path.join(source.directory, image.base))
      chapters.set(target.chapter, pages)
    }
  }
  return chapters
}

/** 只投影已用源章节 imageCount 核实完整的下载目录。 */
export async function getGentlemanArchiveFiles(mangaDir: string, verifiedSources: Set<string>) {
  const expected = new Map<string, Map<string, Map<string, string>>>()
  for (const [name, sources] of await groupArchiveSources(mangaDir)) {
    // 未核验分部的起止话号可能已变化，无法据此重建旧归档的顺延编号。
    const uncertainPrefixes = new Set(
      sources
        .filter(
          (source) => source.format.prefixDigits > 0 && !verifiedSources.has(source.directory)
        )
        .map((source) => source.format.prefixDigits)
    )
    const stable = new Set(
      sources
        .filter(
          (source) =>
            verifiedSources.has(source.directory) &&
            !uncertainPrefixes.has(source.format.prefixDigits)
        )
        .map((source) => source.directory)
    )
    const chapters = projectVerifiedPages(sources, stable, getChapterMaps(sources))
    if (chapters.size) expected.set(name, chapters)
  }
  return expected
}

export async function projectGentlemanRepairPages(staged: string, chapterPath: string, archive: RepairArchive) {
  const projection = archive.projection!
  const chapter = path.basename(chapterPath)
  if (projection.sources) {
    const mangaDirectory = path.dirname(chapterPath)
    return new Map(projection.sources.map((source) => [
      source.page,
      path.join(source.chapter === chapter ? staged : path.join(mangaDirectory, source.chapter), source.file),
    ]))
  }

  // 旧归档没有逐页映射，只能重建话号可直接对应的章节。
  const source = await readSource(staged, false, chapter)
  if (source.format.prefixDigits > 0) return new Map<string, string>()
  const name = archive.name.slice(0, -4)
  const files = projectVerifiedPages([source], new Set([staged]), new Map())
  return files.get(name) ?? new Map<string, string>()
}

export async function readGentlemanMetadata(file: string) {
  try {
    const json = await fs.promises.readFile(file, 'utf8').catch(ignoreMissingFile)
    return json === undefined ? null : JSON.parse(json)
  } catch (error) {
    write_log(`[gentleman] 无法读取归档页数 ${file}: ${error}`)
    return null
  }
}

async function hasNonEmptyImages(source: ArchiveSource) {
  for (const image of source.imageFiles) {
    const stat = await fs.promises.stat(path.join(source.directory, image.base)).catch(ignoreMissingFile)
    if (!stat?.size) return false
  }
  return true
}

async function getVerifiedSources(mangaDir: string, sources: ArchiveSource[], chapters: unknown) {
  const verified = new Set<string>()
  if (!Array.isArray(chapters)) return verified
  const expected = new Map(
    chapters
      .filter((chapter) => Number.isSafeInteger(chapter?.imageCount) && chapter.imageCount > 0)
      .map((chapter) => [chapter.name, chapter.imageCount])
  )
  for (const source of sources) {
    if (
      source.directory === mangaDir ||
      expected.get(path.basename(source.directory)) !== source.imageFiles.length
    )
      continue
    if (await hasNonEmptyImages(source)) {
      verified.add(source.directory)
    }
  }
  return verified
}

export async function organizeGentlemanImages(mangaDir: string, outputDir: string) {
  const sourceMeta = path.join(mangaDir, '.smanga')
  const metadata = await readGentlemanMetadata(path.join(sourceMeta, 'meta.json'))
  for (const [name, archiveSources] of await groupArchiveSources(mangaDir)) {
    const archive = path.resolve(outputDir, name)
    if (isSameOrInside(archive, mangaDir) || isSameOrInside(mangaDir, archive)) {
      throw new Error(`[gentleman] 整理目录不能与下载目录重叠: ${archive}`)
    }

    const chapterMaps = getChapterMaps(archiveSources)
    const pagesByChapter = new Map<string, string[]>()
    const specialCovers: string[] = []
    let namedCover: string | undefined

    for (const source of archiveSources) {
      const chapterMap = chapterMaps.get(source.format.prefixDigits) ?? noPrefixOffsets
      const extras: string[] = []
      let recognized = false
      for (const image of source.imageFiles) {
        const file = path.join(source.directory, image.base)
        const target = getArchiveImage(source, image, chapterMap)
        if (target.kind === 'cover') {
          namedCover = file
          recognized = true
          continue
        }

        if (target.kind === 'special') {
          specialCovers.push(file)
          recognized = true
          continue
        }

        if (target.kind === 'extra') {
          extras.push(file)
          continue
        }

        const { chapter, fileName: pageName } = target
        let pages = pagesByChapter.get(chapter)
        if (!pages) {
          await fs.promises.mkdir(path.join(archive, chapter), { recursive: true })
          pages = []
          pagesByChapter.set(chapter, pages)
        }
        await copyMissing(file, path.join(archive, chapter, pageName))
        pages.push(pageName)
        recognized = true
      }

      if (recognized && extras.length > 0) {
        await fs.promises.mkdir(path.join(archive, '_extras'), { recursive: true })
        for (const extra of extras) await copyExtra(extra, source.directory, mangaDir, archive)
      }
    }

    if (pagesByChapter.size === 0 && !namedCover && specialCovers.length === 0) continue
    if (await pathExists(sourceMeta)) {
      const targetMeta = path.join(archive, '.smanga')
      const metaFile = path.join(targetMeta, 'meta.json')
      const previous = await readGentlemanMetadata(metaFile)
      const expected = readGentlemanArchivePages(previous)
      const pageSources = readGentlemanArchivePageSources(previous)
      const verified = await getVerifiedSources(mangaDir, archiveSources, metadata?.chapters)
      for (const [chapter, files] of projectVerifiedPages(archiveSources, verified, chapterMaps)) {
        expected.set(chapter, new Set([...(expected.get(chapter) ?? []), ...files.keys()]))
        const sources = pageSources.get(chapter) ?? new Map()
        for (const [page, file] of files) {
          if (!sources.has(page)) {
            sources.set(page, { page, chapter: path.basename(path.dirname(file)), file: path.basename(file) })
          }
        }
        pageSources.set(chapter, sources)
      }
      await fs.promises.cp(sourceMeta, targetMeta, { recursive: true })
      if (metadata && expected.size) {
        const archiveChapters = [...expected].map(([chapter, names]) => ({
          name: chapter,
          imageCount: names.size,
          pages: [...names],
          pageSources: [...(pageSources.get(chapter)?.values() ?? [])],
        }))
        await saveMangaMetadata(metaFile, { ...metadata, archiveChapters })
      }
    }
    await archiveCovers(archive, namedCover, specialCovers, pagesByChapter)
  }
}
