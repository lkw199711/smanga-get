import path from 'node:path'

const IMAGE_EXTENSIONS = new Set([
  '.avif',
  '.bmp',
  '.gif',
  '.jpeg',
  '.jpg',
  '.png',
  '.tif',
  '.tiff',
  '.webp',
])

const AUTO_SOURCE_MIN_RECOGNIZED_RATIO = 0.8
function createNamePattern(chapterDigits, pageDigits) {
  return new RegExp(`^(\\d{${chapterDigits}})(\\d{${pageDigits}})(.*)$`)
}

function createZeroSpecialPattern(pageDigits) {
  return new RegExp(`^0{${pageDigits}}.*$`)
}

function isImageFile(name) {
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase())
}

function isSameOrInside(candidate, parent) {
  const relative = path.relative(parent, candidate)
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  )
}

function getMissingPages(pageNumbers) {
  if (pageNumbers.length === 0) return []
  const unique = [...new Set(pageNumbers)].sort((left, right) => left - right)
  const start = unique[0] === 0 ? 0 : 1
  const end = unique[unique.length - 1]
  const present = new Set(unique)
  const missing = []
  for (let page = start; page <= end; page++) {
    if (!present.has(page)) missing.push(page)
  }
  return missing
}

function findDeclaredChapterRange(sources) {
  const rangePattern = /(\d+)\s*[-~～—至到]\s*(\d+)\s*(?:話|话|章)/i
  for (const source of sources) {
    const match = path.basename(source.directory).match(rangePattern)
    if (match) return { start: Number(match[1]), end: Number(match[2]) }
  }
  return null
}

function createPrefixedNamePattern(prefixDigits, chapterDigits, pageDigits) {
  return new RegExp(`^\\d{${prefixDigits}}(\\d{${chapterDigits}})(\\d{${pageDigits}})(.*)$`)
}

function isAuxiliaryPage(pageNumber, suffix) {
  return pageNumber >= 500 && /[^0-9]/.test(suffix)
}

function calculatePrefixScore(sources, prefixDigits, options, declaredRange) {
  const pattern = createPrefixedNamePattern(prefixDigits, options.chapterDigits, options.pageDigits)
  const groups = new Map()
  let matchedCount = 0
  let withinDeclaredCount = 0
  const standardPattern = createPrefixedNamePattern(0, options.chapterDigits, options.pageDigits)
  const standardMatchedCount = sources.reduce(
    (total, source) =>
      total +
      source.imageFiles.filter((entry) => standardPattern.test(path.parse(entry.name).name)).length,
    0
  )

  for (const source of sources) {
    for (const entry of source.imageFiles) {
      const stem = path.parse(entry.name).name
      const match = stem.match(pattern)
      if (!match) continue
      const chapterNumber = Number(match[1])
      const pageNumber = Number(match[2])
      const suffix = match[3]
      matchedCount++
      if (
        declaredRange &&
        chapterNumber >= declaredRange.start &&
        chapterNumber <= declaredRange.end + 5
      ) {
        withinDeclaredCount++
      }
      if (isAuxiliaryPage(pageNumber, suffix)) continue
      const pages = groups.get(match[1]) || []
      pages.push(pageNumber)
      groups.set(match[1], pages)
    }
  }

  let missingCount = 0
  for (const pages of groups.values()) missingCount += getMissingPages(pages).length
  const coverage = standardMatchedCount === 0 ? 0 : matchedCount / standardMatchedCount
  const withinRatio = declaredRange && matchedCount > 0 ? withinDeclaredCount / matchedCount : 0.5
  const missingRatio =
    matchedCount + missingCount === 0 ? 1 : missingCount / (matchedCount + missingCount)
  const score = coverage * 2 + withinRatio * 2 - missingRatio - prefixDigits * 0.01
  return { prefixDigits, pattern, matchedCount, coverage, missingCount, score }
}

function inferPrefixFormat(sources, options) {
  if (options.prefixDigits !== 'auto') {
    return calculatePrefixScore(
      sources,
      options.prefixDigits,
      options,
      findDeclaredChapterRange(sources)
    )
  }

  const declaredRange = findDeclaredChapterRange(sources)
  const candidates = [0, 1, 2, 3].map((prefixDigits) =>
    calculatePrefixScore(sources, prefixDigits, options, declaredRange)
  )
  const standard = candidates[0]
  const eligible = candidates.filter(
    (candidate) =>
      candidate.prefixDigits === 0 || candidate.coverage >= AUTO_SOURCE_MIN_RECOGNIZED_RATIO
  )
  eligible.sort((left, right) => right.score - left.score)
  const best = eligible[0] || standard
  return best.prefixDigits > 0 && best.score >= standard.score + 0.25 ? best : standard
}

function buildSequentialPrefixChapterMap(sources, prefixFormat) {
  const offsets = new Map()
  if (prefixFormat.prefixDigits === 0) return { offsets, ranges: [] }

  const statsByPrefix = new Map()
  for (const source of sources) {
    for (const entry of source.imageFiles) {
      const stem = path.parse(entry.name).name
      const match = stem.match(prefixFormat.pattern)
      if (!match) continue
      const prefix = stem.slice(0, prefixFormat.prefixDigits)
      const chapter = Number(match[1])
      const stats = statsByPrefix.get(prefix) || {
        prefix,
        minChapter: chapter,
        maxChapter: chapter,
      }
      stats.minChapter = Math.min(stats.minChapter, chapter)
      stats.maxChapter = Math.max(stats.maxChapter, chapter)
      statsByPrefix.set(prefix, stats)
    }
  }

  const parts = [...statsByPrefix.values()].sort((left, right) =>
    left.prefix.localeCompare(right.prefix, 'en', { numeric: true })
  )
  if (parts.length <= 1) {
    for (const part of parts) offsets.set(part.prefix, 0)
    return { offsets, ranges: [] }
  }

  const ranges = []
  let previousTargetEnd = null
  for (const part of parts) {
    // 已经使用全局连续话号的后续分部保持原号；只有话号从头重置并与
    // 前一分部重叠时，才顺延到下一话。这样也能保留原始编号中的空档。
    const targetStart =
      previousTargetEnd === null
        ? part.minChapter
        : Math.max(part.minChapter, previousTargetEnd + 1)
    const offset = targetStart - part.minChapter
    const targetEnd = part.maxChapter + offset
    offsets.set(part.prefix, offset)
    ranges.push({ ...part, targetStart, targetEnd, offset })
    previousTargetEnd = targetEnd
  }
  return { offsets, ranges }
}

function readDirectoryVersion(directoryName) {
  const match = directoryName.match(/v(\d+)\s*$/i)
  if (!match) return null
  const version = Number(match[1])
  return Number.isInteger(version) && version >= 2 ? version : null
}

function resolveOutputMangaIdentity(mangaDir, sources) {
  const mangaName = path.basename(mangaDir)
  const rootVersion = readDirectoryVersion(mangaName)
  const versions = [rootVersion]
  for (const source of sources) {
    versions.push(readDirectoryVersion(path.basename(source.directory)))
  }
  const sourceVersion = Math.max(0, ...versions.filter((version) => version !== null))
  if (sourceVersion < 2) return { outputMangaName: mangaName, sourceVersion: null }

  if (rootVersion !== null) {
    const outputMangaName = mangaName.replace(/v\d+\s*$/i, `v${sourceVersion}`)
    return { outputMangaName, sourceVersion }
  }
  return { outputMangaName: `${mangaName} v${sourceVersion}`, sourceVersion }
}

function parseEncodedImageName(stem, prefixFormat, prefixChapterMap, chapterDigits) {
  const match = stem.match(prefixFormat.pattern)
  if (!match) return null
  const prefix = stem.slice(0, prefixFormat.prefixDigits)
  const chapter = Number(match[1]) + (prefixChapterMap.offsets.get(prefix) || 0)
  return {
    chapter: String(chapter).padStart(chapterDigits, '0'),
    page: match[2],
    suffix: match[3],
  }
}

export {
  AUTO_SOURCE_MIN_RECOGNIZED_RATIO,
  buildSequentialPrefixChapterMap,
  createNamePattern,
  createZeroSpecialPattern,
  findDeclaredChapterRange,
  getMissingPages,
  inferPrefixFormat,
  isAuxiliaryPage,
  isImageFile,
  isSameOrInside,
  parseEncodedImageName,
  resolveOutputMangaIdentity,
}
