import fs from 'node:fs/promises'
import { createReadStream, type ReadStream } from 'node:fs'
import path from 'node:path'
import unzipper from 'unzipper'
import { isGentlemanNamedCover } from '#utils/gentleman-archive-pages'
import { isImageFile } from '../utils/manga-image-names.mjs'

export const minimumPageSize = 250

export type PageFile = { name: string; size: number; validSmallLastPage?: boolean }

export async function isCompleteSmallChapterImage(buffer: Buffer): Promise<boolean> {
  if (!buffer.length || buffer.length >= minimumPageSize) return false
  try {
    const { default: sharp } = await import('sharp')
    const image = sharp(buffer, { failOn: 'warning', limitInputPixels: 16_000_000, animated: true })
    const { format } = await image.metadata()
    // Some decoders can still return pixels when the file terminator is missing.
    if (format === 'jpeg' && buffer.readUInt16BE(buffer.length - 2) !== 0xffd9) return false
    if (format === 'png' && !buffer.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) return false
    if (format === 'webp' && buffer.readUInt32LE(4) + 8 !== buffer.length) return false
    if (format === 'gif' && buffer.at(-1) !== 0x3b) return false
    await image.raw().toBuffer()
    return true
  } catch {
    return false
  }
}

function isSmallChapterPage(file: PageFile): boolean {
  return file.size < minimumPageSize && !file.validSmallLastPage
}

export function hasNonEmptyChapterPage(files: PageFile[]): boolean {
  return files.some(({ name, size }) => size > 0 && !isGentlemanNamedCover(name))
}

export function hasSmallChapterPage(files: PageFile[]): boolean {
  return files.some((file) => file.size > 0 && isSmallChapterPage(file) && !isGentlemanNamedCover(file.name))
}

type PageRange = [firstPage: number, lastPage: number]
type AuditStatus = 'issue' | 'unverified' | 'verified'

export function getPageFileNumber(name: string): number | undefined {
  const base = path.posix.basename(name.replace(/\\/g, '/'))
  const index = path.parse(base).name
  if (!isImageFile(base) || !/^\d+$/.test(index)) return
  const number = Number(index)
  if (Number.isSafeInteger(number + 1)) return number
}

function getPageGaps(sorted: number[], first: number, last: number): PageRange[] {
  const missing: PageRange[] = []
  let next = first
  for (const page of sorted) {
    if (page > last) break
    if (page > next) missing.push([next, page - 1])
    next = page + 1
  }
  if (next <= last) missing.push([next, last])
  return missing
}

export function checkNumberedPageFiles(
  files: PageFile[],
  expectedPages: number | null,
  checkLeading = true
) {
  const pages = new Set<number>()
  const duplicates = new Set<number>()
  const smallPages = new Set<number>()
  const nonEmptyPages = new Set<number>()

  for (const file of files) {
    const { name, size } = file
    const index = getPageFileNumber(name)
    if (index === undefined) continue
    const page = index + 1
    if (pages.has(page)) duplicates.add(page)
    if (isSmallChapterPage(file)) smallPages.add(page)
    if (size > 0) nonEmptyPages.add(page)
    pages.add(page)
  }

  const numberedPages = [...pages].sort((a, b) => a - b)
  // 只有已知总页数时，才能检查最后一张本地图之后的页。
  const lastPage = expectedPages ?? numberedPages.at(-1) ?? 0
  const firstPage = checkLeading ? 1 : (numberedPages[0] ?? 1)
  const missingPages = getPageGaps(numberedPages, firstPage, lastPage)
  const extraPages = numberedPages.filter((page) => page > lastPage)

  const hasIssues = missingPages.length || extraPages.length || duplicates.size || smallPages.size
  const status: AuditStatus = hasIssues
    ? 'issue'
    : expectedPages === null
      ? 'unverified'
      : 'verified'
  return {
    status,
    localPages: pages.size,
    expectedPages,
    missingPages,
    extraPages,
    duplicatePages: [...duplicates].sort((a, b) => a - b),
    smallPages: [...smallPages].sort((a, b) => a - b),
    emptyPages: numberedPages.filter((page) => page <= lastPage && !nonEmptyPages.has(page)),
  }
}

export function inspectPageFiles(files: PageFile[]) {
  const names = new Set<string>()
  const nonEmpty = new Set<string>()
  const empty = new Map<string, string>()
  const small = new Set<string>()
  const duplicates = new Set<string>()
  for (const file of files) {
    const name = file.name.toLowerCase()
    if (names.has(name)) duplicates.add(file.name)
    names.add(name)
    if (file.size === 0) empty.set(name, file.name)
    else {
      nonEmpty.add(name)
      if (isSmallChapterPage(file)) small.add(file.name)
    }
  }
  return {
    nonEmpty,
    empty: [...empty.values()],
    small: [...small],
    duplicates: [...duplicates],
  }
}

export function formatPageRanges(ranges: PageRange[]): string[] {
  return ranges.map(([first, last]) => (first === last ? `${first}` : `${first}-${last}`))
}

export function countMissingPages(ranges: PageRange[]): number {
  return ranges.reduce((total, [first, last]) => total + last - first + 1, 0)
}

/** Gentleman 的长编号含话号，按组核对已有首尾之间的页码。 */
export function findGentlemanPageGaps(files: PageFile[]): { details: string[]; count: number } {
  const groups = new Map<string, Set<number>>()
  const schemes = new Set<string>()
  for (const { name } of files) {
    if (isGentlemanNamedCover(name)) continue
    const stem = path.parse(name).name
    const encoded = stem.match(/^(\d{3,6})(\d{3})(?:[a-z]|_[a-z][\w-]*)?$/i)
    const legacy = stem.match(/^(\d{1,5}(?:-\d+)?)_(\d{1,5})[a-z]?$/i)
    const plain = stem.match(/^(\d{1,3})(?:[a-z]|_[a-z][\w-]*)?$/i)
    const grouped = encoded ?? legacy
    const page = grouped?.[2] ?? plain?.[1]
    if (page === undefined) return { details: [], count: 0 }

    schemes.add(encoded ? 'encoded' : legacy ? 'legacy' : 'plain')
    // 同一个目录混用不同编码时，不能假定各自的页码属于同一序列。
    if (schemes.size > 1) return { details: [], count: 0 }
    const group = grouped?.[1] ?? ''
    const pages = groups.get(group) ?? new Set<number>()
    pages.add(Number(page))
    groups.set(group, pages)
  }

  const details: string[] = []
  let count = 0
  for (const [group, pages] of groups) {
    const sorted = [...pages].sort((a, b) => a - b)
    const ranges = getPageGaps(sorted, sorted[0], sorted[sorted.length - 1])
    if (ranges.length > 0) {
      details.push(`${group ? `编号组 ${group} ` : ''}断号 ${formatPageRanges(ranges).join('、')}`)
      count += countMissingPages(ranges)
    }
  }
  return { details, count }
}

export async function readChapterPageFiles(
  chapterPath: string,
  archive: boolean,
  smallLastPageNumber?: number
): Promise<PageFile[]> {
  const shouldValidate = ({ name, size }: PageFile) =>
    smallLastPageNumber !== undefined && size > 0 && size < minimumPageSize &&
    getPageFileNumber(name) === smallLastPageNumber - 1

  if (archive) {
    const streams: { reader: ReadStream; closed: Promise<void> }[] = []
    try {
      const { files } = await unzipper.Open.custom({
        size: async () => (await fs.stat(chapterPath)).size,
        stream(start, length) {
          const reader = createReadStream(chapterPath, {
            start,
            end: length ? start + length - 1 : undefined,
          })
          const closed = new Promise<void>((resolve) => reader.once('close', resolve))
          streams.push({ reader, closed })
          return reader
        },
      })
      const entries = files
        .filter((file) => file.type === 'File' && isImageFile(file.path))
        .filter(
          (file) =>
            !file.path.split(/[\\/]/).some((part) => part.startsWith('.') || part === '__MACOSX')
        )
      const pages: PageFile[] = []
      for (const file of entries) {
        const page: PageFile = {
          name: path.posix.basename(file.path.replace(/\\/g, '/')),
          size: file.uncompressedSize,
        }
        if (shouldValidate(page)) {
          const chunks: Buffer[] = []
          let size = 0
          for await (const chunk of file.stream()) {
            size += chunk.length
            if (size > page.size) break
            chunks.push(chunk)
          }
          page.validSmallLastPage = size === page.size && await isCompleteSmallChapterImage(Buffer.concat(chunks))
        }
        pages.push(page)
      }
      return pages
    } finally {
      // 目录读取完成后归档可能立即被替换，Windows 要求先关闭所有读句柄。
      for (const { reader } of streams) reader.destroy()
      await Promise.all(streams.map(({ closed }) => closed))
    }
  }

  const files: PageFile[] = []
  for (const entry of await fs.readdir(chapterPath, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith('.') || !isImageFile(entry.name)) continue
    const file = path.join(chapterPath, entry.name)
    const stat = await fs.stat(file)
    const page: PageFile = { name: entry.name, size: stat.size }
    if (shouldValidate(page)) page.validSmallLastPage = await isCompleteSmallChapterImage(await fs.readFile(file))
    files.push(page)
  }
  return files
}
