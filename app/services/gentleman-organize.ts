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

const nameOptions = { prefixDigits: 'auto', chapterDigits: 3, pageDigits: 3 } as const
const encodedPattern = createNamePattern(nameOptions.chapterDigits, nameOptions.pageDigits)
const zeroSpecialPattern = createZeroSpecialPattern(nameOptions.pageDigits)
const legacyPattern = /^(\d{1,5}(?:-\d+)?)_(\d[^_.]*)/
const pagePattern = /^\d{1,5}(?:[^\d].*)?$/
const standardFormat = { prefixDigits: 0, pattern: encodedPattern }
const noPrefixOffsets = { offsets: new Map<string, number>() }

export function isGentlemanNamedCover(name: string): boolean {
  const stem = path.parse(name).name
  return (
    isImageFile(name) &&
    /cover|logo/i.test(stem) &&
    !encodedPattern.test(stem) &&
    !zeroSpecialPattern.test(stem)
  )
}

function compareNames(left: string, right: string): number {
  return left.localeCompare(right, 'en', { numeric: true }) || left.localeCompare(right, 'en')
}

function readSource(directory: string, isRoot: boolean) {
  const imageFiles = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isImageFile(entry.name))
    .map(({ name }) => path.parse(name))
    .sort((left, right) => compareNames(left.base, right.base))

  const encodedImages = imageFiles.filter(
    (image) => !isGentlemanNamedCover(image.base) && encodedPattern.test(image.name)
  )
  const chapterMatch = isRoot
    ? null
    : path.basename(directory).match(/(\d+)(?:\s*[-~～—至到]\s*(\d+))?\s*[話话章]/)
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

function writeMissingCover(target: string, cover: Buffer) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.writeFileSync(target, cover, { flag: 'wx' })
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
      writeMissingCover(mainCover, jpeg)
      for (const entry of fs.readdirSync(archive, { withFileTypes: true })) {
        if (entry.isDirectory() && /^\d+(?:-\d+)?$/.test(entry.name)) {
          writeMissingCover(path.join(archive, `${entry.name}.jpg`), jpeg)
        }
      }
    }
  }

  if (specialCovers.length > 0) {
    const existing = new Map<string, Buffer>()
    if (fs.existsSync(meta)) {
      for (const entry of fs.readdirSync(meta, { withFileTypes: true })) {
        if (entry.isFile() && /^cover\d*\.jpg$/i.test(entry.name)) {
          existing.set(entry.name.toLowerCase(), fs.readFileSync(path.join(meta, entry.name)))
        }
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
      writeMissingCover(path.join(meta, name), jpeg)
      existing.set(name, jpeg)
    }
  }

  if (fs.existsSync(mainCover)) return
  const chapters = [...pagesByChapter.keys()].sort(compareNames)
  const firstChapter = chapters.find((chapter) => Number.parseInt(chapter, 10) > 0) ?? chapters[0]
  const pages = pagesByChapter.get(firstChapter)?.sort(compareNames) ?? []
  for (const page of pages) {
    const jpeg = await readGentlemanCoverJpeg(path.join(archive, firstChapter, page))
    if (jpeg) {
      writeMissingCover(mainCover, jpeg)
      break
    }
  }
}

export async function organizeGentlemanImages(mangaDir: string, outputDir: string) {
  const sources = [readSource(mangaDir, true)]
  const entries = fs
    .readdirSync(mangaDir, { withFileTypes: true })
    .sort((left, right) => compareNames(left.name, right.name))
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.endsWith('.downloading'))
      continue
    sources.push(readSource(path.join(mangaDir, entry.name), false))
  }

  const archives = new Map<string, typeof sources>()
  for (const source of sources) {
    if (source.imageFiles.length === 0) continue
    const { outputMangaName } = resolveOutputMangaIdentity(mangaDir, [source.encodedSource])
    const archive = path.resolve(outputDir, outputMangaName)
    const archiveSources = archives.get(archive) ?? []
    archiveSources.push(source)
    archives.set(archive, archiveSources)
  }

  for (const [archive, archiveSources] of archives) {
    if (isSameOrInside(archive, mangaDir) || isSameOrInside(mangaDir, archive)) {
      throw new Error(`[gentleman] 整理目录不能与下载目录重叠: ${archive}`)
    }

    // 同一版本的各个来源可能分别存放不同分部，需要一起计算话号偏移。
    const sourcesByPrefix = new Map<number, typeof archiveSources>()
    for (const source of archiveSources) {
      const sameFormat = sourcesByPrefix.get(source.format.prefixDigits) ?? []
      sameFormat.push(source)
      sourcesByPrefix.set(source.format.prefixDigits, sameFormat)
    }
    const chapterMaps = new Map(
      [...sourcesByPrefix].map(([prefixDigits, sameFormat]) => [
        prefixDigits,
        buildSequentialPrefixChapterMap(
          sameFormat.map((source) => source.encodedSource),
          sameFormat[0].format
        ),
      ])
    )
    const pagesByChapter = new Map<string, string[]>()
    const specialCovers: string[] = []
    let namedCover: string | undefined

    for (const source of archiveSources) {
      const chapterMap = chapterMaps.get(source.format.prefixDigits) ?? noPrefixOffsets
      const extras: string[] = []
      let recognized = false
      for (const image of source.imageFiles) {
        const file = path.join(source.directory, image.base)
        if (isGentlemanNamedCover(image.base)) {
          namedCover = file
          recognized = true
          continue
        }

        const encoded =
          parseEncodedImageName(image.name, source.format, chapterMap, nameOptions.chapterDigits) ??
          parseEncodedImageName(
            image.name,
            standardFormat,
            noPrefixOffsets,
            nameOptions.chapterDigits
          )
        const legacy = image.name.match(legacyPattern)
        if (!encoded && !legacy && zeroSpecialPattern.test(image.name)) {
          specialCovers.push(file)
          recognized = true
          continue
        }

        const plain = source.encodedSource.imageFiles.length === 0 && pagePattern.test(image.name)
        const chapter = encoded?.chapter ?? legacy?.[1] ?? (plain ? source.singleChapter : null)
        if (!chapter) {
          extras.push(file)
          continue
        }

        const page = encoded ? `${encoded.page}${encoded.suffix}` : (legacy?.[2] ?? image.name)
        const pageName = `${page}${image.ext}`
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
    const sourceMeta = path.join(mangaDir, '.smanga')
    if (fs.existsSync(sourceMeta)) {
      await fs.promises.cp(sourceMeta, path.join(archive, '.smanga'), { recursive: true })
    }
    await archiveCovers(archive, namedCover, specialCovers, pagesByChapter)
  }
}
