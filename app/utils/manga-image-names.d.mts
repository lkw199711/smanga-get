type ImageSource = {
  directory: string
  imageFiles: ReadonlyArray<{ name: string }>
}

type NameFormat = {
  prefixDigits: number
  pattern: RegExp
}

type PrefixChapterMap = {
  offsets: Map<string, number>
}

export function isImageFile(name: string): boolean
export function isSameOrInside(candidate: string, parent: string): boolean
export function createNamePattern(chapterDigits: number, pageDigits: number): RegExp
export function createZeroSpecialPattern(pageDigits: number): RegExp
export function inferPrefixFormat(
  sources: readonly ImageSource[],
  options: { prefixDigits: number | 'auto'; chapterDigits: number; pageDigits: number }
): NameFormat
export function buildSequentialPrefixChapterMap(
  sources: readonly ImageSource[],
  prefixFormat: NameFormat
): PrefixChapterMap
export function parseEncodedImageName(
  stem: string,
  prefixFormat: NameFormat,
  prefixChapterMap: PrefixChapterMap,
  chapterDigits: number
): { chapter: string; page: string; suffix: string } | null
export function resolveOutputMangaIdentity(
  mangaDir: string,
  sources: readonly ImageSource[]
): { outputMangaName: string; sourceVersion: number | null }
