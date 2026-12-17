import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { subscriptionDatabase } from '#services/subscription-schema'
import { dataRoot, get_config, write_log } from '#utils/index'
import { positiveMangaId, sourceMangaKey, toomicsLanguage } from '#utils/source-manga-identity'

type Website = 'toomics' | 'omegascans'
type Fields = Record<string, unknown>

export type CatalogManga = {
  website: Website
  language: string
  id: number
  name: string
  url?: string
  slug?: string
  cover?: string
  coverPath?: string
  status?: string
  totalChapters?: number
  downloadableChapters?: number
  payload: Fields
  observedAt: string
}

type CatalogRow = {
  website: Website; language: string; external_id: number; name: string; url: string | null
  slug: string | null; cover_url: string | null; cover_path: string | null; status: string | null
  total_chapters: number | null; downloadable_chapters: number | null
  payload_json: string; observed_at: string
}

const dataDirectory = path.join(dataRoot || '', 'data')
const defaultCoverDirectory = path.join(dataDirectory, 'toomics-covers')

function record(value: unknown): Fields | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Fields
}

function string(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
}

function webUrl(value: unknown): string | undefined {
  const url = string(value)
  if (url && /^https?:\/\//i.test(url)) return url
}

function chapterCount(value: unknown): number | undefined {
  if (typeof value !== 'number' && !string(value)) return
  const count = Number(value)
  if (Number.isFinite(count) && count >= 0) return count
}

function urls(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  return values.map(webUrl).filter((url): url is string => Boolean(url))
}

function fileNameForCover(url: string): string | undefined {
  try {
    return path.posix.basename(new URL(url).pathname) || undefined
  } catch {
    return undefined
  }
}

export function toomicsCoverFile(directory: string | undefined, language: string, id: number, url: string) {
  if (!directory || !toomicsLanguage(undefined, language)) return
  const name = fileNameForCover(url)
  if (!name) return
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 12)
  return path.join(directory, language, `${id}-${hash}-${name.slice(-120)}`)
}

export function toomicsCoverCandidates(directory: string | undefined, language: string, id: number, url: string) {
  const name = fileNameForCover(url)
  if (!directory || !name) return []
  const scoped = toomicsCoverFile(directory, language, id, url)
  // 老缓存按数字 ID 命名，保留读取兼容，新的缓存由语言区分。
  const legacy = path.join(directory, `${id}-${name}`)
  return scoped ? [scoped, legacy] : [legacy]
}

export function cachedToomicsCover(directory: string | undefined, language: string, id: number, url: string) {
  return toomicsCoverCandidates(directory, language, id, url).find((file) => fs.existsSync(file))
}

function normalizeManga(website: Website, value: unknown, observedAt: string, scanLanguage?: string, coverDirectory?: string): CatalogManga | undefined {
  const payload = record(value)
  if (!payload) return
  const id = positiveMangaId(payload.id)
  const name = string(website === 'omegascans' ? payload.title : payload.name)
  if (!id || !name) return

  if (website === 'toomics') {
    const url = webUrl(payload.url)
    const language = toomicsLanguage(url, scanLanguage ?? string(payload.langTag), string(payload.website))
    if (!language) return
    const cover = webUrl(payload.cover) ?? urls(payload.covers)[0]
    const finished = payload.finished ?? payload.finsihed
    return {
      website, language, id, name, url, cover,
      coverPath: cover ? cachedToomicsCover(coverDirectory, language, id, cover) : undefined,
      status: typeof finished === 'boolean' ? (finished ? 'Completed' : 'Ongoing') : undefined,
      totalChapters: chapterCount(payload.chapterCount) || undefined,
      payload: { ...payload, langTag: language, covers: [...new Set([...(cover ? [cover] : []), ...urls(payload.covers)])] },
      observedAt,
    }
  }

  const slug = string(payload.series_slug)
  const safeSlug = slug && /^[\w-]+$/.test(slug) ? slug : undefined
  const totalChapters = chapterCount(record(payload.meta)?.chapters_count)
  const paidChapters = Array.isArray(payload.paid_chapters) ? payload.paid_chapters.length : 0
  return {
    website, language: '', id, name,
    slug: safeSlug,
    url: safeSlug ? `https://omegascans.org/comics/${safeSlug}` : undefined,
    cover: webUrl(payload.thumbnail),
    status: string(payload.status),
    totalChapters,
    downloadableChapters: totalChapters === undefined ? undefined : Math.max(0, totalChapters - paidChapters),
    payload, observedAt,
  }
}

function decode(row: CatalogRow): CatalogManga {
  return {
    website: row.website, language: row.language, id: row.external_id, name: row.name,
    url: row.url ?? undefined, slug: row.slug ?? undefined, cover: row.cover_url ?? undefined,
    coverPath: row.cover_path ?? undefined, status: row.status ?? undefined,
    totalChapters: row.total_chapters ?? undefined, downloadableChapters: row.downloadable_chapters ?? undefined,
    payload: JSON.parse(row.payload_json) as Fields, observedAt: row.observed_at,
  }
}

function openCatalog() {
  const db = subscriptionDatabase()
  return {
    get: db.prepare('SELECT * FROM source_manga_catalog WHERE source_key = ?'),
    findSlug: db.prepare(`SELECT * FROM source_manga_catalog WHERE website = 'omegascans' AND slug = ?
      ORDER BY observed_at DESC, external_id LIMIT 1`),
    list: db.prepare('SELECT * FROM source_manga_catalog WHERE website = ?'),
    save: db.prepare(`INSERT INTO source_manga_catalog (source_key, website, language, external_id, name,
      url, slug, cover_url, cover_path, status, total_chapters, downloadable_chapters, payload_json, observed_at)
      VALUES (@key, @website, @language, @id, @name, @url, @slug, @cover, @coverPath, @status,
        @totalChapters, @downloadableChapters, @payload, @observedAt)
      ON CONFLICT (source_key) DO UPDATE SET name=excluded.name, url=excluded.url, slug=excluded.slug,
        cover_url=excluded.cover_url, cover_path=excluded.cover_path, status=excluded.status,
        total_chapters=excluded.total_chapters, downloadable_chapters=excluded.downloadable_chapters,
        payload_json=excluded.payload_json, observed_at=excluded.observed_at`),
    imported: db.prepare('SELECT 1 FROM subscription_data_imports WHERE name = ?'),
    finishImport: db.prepare('INSERT INTO subscription_data_imports (name) VALUES (?)'),
  }
}

let statements: ReturnType<typeof openCatalog> | undefined

function catalog() {
  return statements ??= openCatalog()
}

function saveManga(manga: CatalogManga) {
  const key = sourceMangaKey(manga.website, manga.id, manga.language)
  const existing = catalog().get.get(key) as CatalogRow | undefined
  const previous = existing && decode(existing)
  const latest = previous && previous.observedAt > manga.observedAt ? previous : manga
  const older = latest === manga ? previous : manga
  const cover = latest.cover ?? older?.cover
  const payload = { ...older?.payload, ...Object.fromEntries(Object.entries(latest.payload).filter(([, value]) => value != null && value !== '')) }
  if (manga.website === 'toomics') payload.covers = [...new Set([...urls(previous?.payload.covers), ...urls(manga.payload.covers)])]

  catalog().save.run({
    key, website: manga.website, language: manga.language, id: manga.id, name: latest.name,
    url: latest.url ?? older?.url ?? null, slug: latest.slug ?? older?.slug ?? null,
    cover: cover ?? null, coverPath: latest.coverPath ?? older?.coverPath ?? null,
    status: latest.status ?? older?.status ?? null,
    totalChapters: latest.totalChapters ?? older?.totalChapters ?? null,
    downloadableChapters: latest.downloadableChapters ?? older?.downloadableChapters ?? null,
    payload: JSON.stringify(payload), observedAt: latest.observedAt,
  })
}

function readLegacyFile(file: string): { value: unknown; observedAt: string } | undefined {
  try {
    const { mtime } = fs.statSync(file)
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')), observedAt: mtime.toISOString() }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') write_log(`[catalog] 无法读取 ${file} (${error})`)
  }
}

export function importLegacyCatalog(website: Website) {
  const migration = `catalog:${website}`
  const store = catalog()
  if (store.imported.get(migration)) return
  const coverDirectory = website === 'toomics' ? string(get_config('toomics')?.coverCache) ?? defaultCoverDirectory : undefined
  const merged = readLegacyFile(path.join(dataDirectory, website === 'toomics' ? 'toomics-all.json' : 'omegascans.json'))
  const directory = path.join(dataDirectory, 'snapshots', website)
  const seenScopes = new Set<string>()
  const mangas: CatalogManga[] = []
  function add(value: unknown, observedAt: string, language?: string) {
    if (!Array.isArray(value)) return false
    let count = 0
    for (const row of value) {
      const manga = normalizeManga(website, row, observedAt, language, coverDirectory)
      if (manga) { mangas.push(manga); count++ }
    }
    return count > 0
  }
  if (fs.existsSync(directory)) {
    for (const file of fs.readdirSync(directory).sort().reverse()) {
      const match = file.match(website === 'toomics' ? /^\d{4}-\d\d-\d\d-(tc|sc|en)(-all)?\.json$/ : /^\d{4}-\d\d-\d\d\.json$/)
      if (!match) continue
      const scope = `${match[1] ?? ''}${match[2] ?? ''}`
      if (seenScopes.has(scope)) continue
      const snapshot = readLegacyFile(path.join(directory, file))
      if (snapshot && add(record(snapshot.value)?.[website === 'toomics' ? 'mangas' : 'data'], snapshot.observedAt, match[1])) {
        seenScopes.add(scope)
      }
    }
  }
  const snapshots = mangas.splice(0)
  if (merged) add(merged.value, merged.observedAt)
  const snapshotsByKey = new Map<string, string>()
  for (const manga of snapshots) {
    const key = sourceMangaKey(website, manga.id, manga.language)
    const seenAt = snapshotsByKey.get(key)
    if (!seenAt || manga.observedAt < seenAt) snapshotsByKey.set(key, manga.observedAt)
  }
  for (const manga of mangas) {
    const seenAt = snapshotsByKey.get(sourceMangaKey(website, manga.id, manga.language))
    if (seenAt && seenAt < manga.observedAt) manga.observedAt = seenAt
  }
  mangas.push(...snapshots)
  subscriptionDatabase().transaction(() => {
    if (store.imported.get(migration)) return
    for (const manga of mangas) saveManga(manga)
    store.finishImport.run(migration)
  }).immediate()
}

export function saveCatalogScan(website: Website, rows: unknown[], options: { language?: string; observedAt?: string; coverDirectory?: string } = {}) {
  importLegacyCatalog(website)
  const observedAt = options.observedAt ?? new Date().toISOString()
  const coverDirectory = options.coverDirectory ?? (website === 'toomics' ? defaultCoverDirectory : undefined)
  const mangas = rows.flatMap((row) => {
    const manga = normalizeManga(website, row, observedAt, options.language, coverDirectory)
    return manga ? [manga] : []
  })
  subscriptionDatabase().transaction(() => {
    for (const manga of mangas) saveManga(manga)
  }).immediate()
  return mangas
}

export function getCatalogManga(website: Website, id: unknown, language = '') {
  const normalizedId = positiveMangaId(id)
  if (!normalizedId) return
  importLegacyCatalog(website)
  const row = catalog().get.get(sourceMangaKey(website, normalizedId, language)) as CatalogRow | undefined
  return row && decode(row)
}

export function findOmegaCatalogSlug(slug: string) {
  importLegacyCatalog('omegascans')
  const row = catalog().findSlug.get(slug) as CatalogRow | undefined
  return row && decode(row)
}

export function listSourceCatalog(website: Website) {
  importLegacyCatalog(website)
  return (catalog().list.all(website) as CatalogRow[]).map(decode)
}

export function listOmegaCatalog() {
  return listSourceCatalog('omegascans')
}
