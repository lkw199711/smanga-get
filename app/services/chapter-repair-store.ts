import path from 'node:path'
import { sqliteDatabase } from '#utils/sqlite'

export type ArchivePageSource = { page: string; chapter: string; file: string }
export type RepairArchive = {
  location: 'download' | 'archive' | 'organized'
  name: string
  projection?: { book: string; pages?: string[]; sources?: ArchivePageSource[] }
}

export type RepairAudit = {
  archive?: string
  expectedPages?: number
  localPages: number
  missingPages?: number
  details: string[]
}

export type RepairMark = {
  name: string
  backupId: string
  website?: string
  minimumPages?: number
  archives?: RepairArchive[]
  retryAfter?: number
  checkImageSize?: true
  blocked?: { reason: string; at: string; chapterUrl?: string; kind: 'source' | 'repair' }
  audit?: RepairAudit
}

export const chapterRepairSchema = [
  `CREATE TABLE IF NOT EXISTS chapter_repairs (
    manga_key TEXT NOT NULL,
    chapter_key TEXT NOT NULL,
    library_key TEXT NOT NULL,
    manga_path TEXT NOT NULL,
    chapter_name TEXT NOT NULL,
    backup_id TEXT NOT NULL,
    website TEXT,
    minimum_pages INTEGER,
    archives_json TEXT,
    retry_after INTEGER,
    check_image_size INTEGER NOT NULL,
    blocked_kind TEXT,
    blocked_reason TEXT,
    blocked_at TEXT,
    chapter_url TEXT,
    audit_archive TEXT,
    expected_pages INTEGER,
    local_pages INTEGER,
    missing_pages INTEGER,
    audit_details_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (manga_key, chapter_key)
  )`,
  `CREATE INDEX IF NOT EXISTS chapter_repairs_library ON chapter_repairs (library_key, manga_key)`,
  `CREATE TABLE IF NOT EXISTS chapter_repair_imports (library_key TEXT PRIMARY KEY NOT NULL)`,
]

type RepairRow = {
  chapter_name: string
  backup_id: string
  website: string | null
  minimum_pages: number | null
  archives_json: string | null
  retry_after: number | null
  check_image_size: number
  blocked_kind: NonNullable<RepairMark['blocked']>['kind'] | null
  blocked_reason: string | null
  blocked_at: string | null
  chapter_url: string | null
  audit_archive: string | null
  expected_pages: number | null
  local_pages: number | null
  missing_pages: number | null
  audit_details_json: string | null
}

export function repairPathKey(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name
}

// 修复和目录发布是同步操作，CLI 也需要走同一份数据库。
function openStore() {
  const db = sqliteDatabase()
  for (const statement of chapterRepairSchema) db.exec(statement)

  const select = db.prepare('SELECT * FROM chapter_repairs WHERE manga_key = ? AND chapter_key = ?')
  const selectManga = db.prepare('SELECT * FROM chapter_repairs WHERE manga_key = ? ORDER BY chapter_key')
  const selectIndex = db.prepare('SELECT * FROM chapter_repairs ORDER BY manga_key, chapter_key')
  const selectLibrary = db.prepare(`SELECT DISTINCT manga_key, manga_path FROM chapter_repairs
    WHERE library_key = ? ORDER BY manga_key`)
  const remove = db.prepare('DELETE FROM chapter_repairs WHERE manga_key = ? AND chapter_key = ?')
  const insert = `INSERT INTO chapter_repairs (
      manga_key, chapter_key, library_key, manga_path, chapter_name, backup_id, website,
      minimum_pages, archives_json, retry_after, check_image_size, blocked_kind, blocked_reason,
      blocked_at, chapter_url, audit_archive, expected_pages, local_pages, missing_pages,
      audit_details_json, created_at, updated_at
    ) VALUES (
      @manga, @chapter, @library, @mangaPath, @name, @backupId, @website,
      @minimumPages, @archives, @retryAfter, @checkImageSize, @blockedKind, @blockedReason,
      @blockedAt, @chapterUrl, @auditArchive, @expectedPages, @localPages, @missingPages,
      @auditDetails, @timestamp, @timestamp
    ) ON CONFLICT (manga_key, chapter_key) DO `
  const importRecord = db.prepare(`${insert}NOTHING`)
  const upsert = db.prepare(`${insert}UPDATE SET
    chapter_name = excluded.chapter_name, backup_id = excluded.backup_id, website = excluded.website,
    minimum_pages = excluded.minimum_pages, archives_json = excluded.archives_json,
    retry_after = excluded.retry_after, check_image_size = excluded.check_image_size,
    blocked_kind = excluded.blocked_kind, blocked_reason = excluded.blocked_reason,
    blocked_at = excluded.blocked_at, chapter_url = excluded.chapter_url,
    audit_archive = excluded.audit_archive, expected_pages = excluded.expected_pages,
    local_pages = excluded.local_pages, missing_pages = excluded.missing_pages,
    audit_details_json = excluded.audit_details_json, updated_at = excluded.updated_at`)
  const imported = db.prepare('SELECT 1 FROM chapter_repair_imports WHERE library_key = ?')
  const finishImport = db.prepare('INSERT OR IGNORE INTO chapter_repair_imports (library_key) VALUES (?)')

  return {
    get(manga: string, chapter: string): RepairMark | undefined {
      const row = select.get(repairPathKey(manga), repairPathKey(chapter)) as RepairRow | undefined
      return row && decodeRepair(row)
    },
    list(manga: string): RepairMark[] {
      return (selectManga.all(repairPathKey(manga)) as RepairRow[]).map(decodeRepair)
    },
    listIndexed() {
      return (selectIndex.all() as (RepairRow & { manga_path: string })[])
        .map((row) => ({ manga: row.manga_path, mark: decodeRepair(row) }))
    },
    listManga(library: string): string[] {
      return (selectLibrary.all(repairPathKey(library)) as { manga_path: string }[])
        .map(({ manga_path }) => manga_path)
    },
    delete(manga: string, chapter: string) {
      remove.run(repairPathKey(manga), repairPathKey(chapter))
    },
    save(manga: string, mark: RepairMark, legacyTimestamp?: string) {
      const statement = legacyTimestamp === undefined ? upsert : importRecord
      statement.run({
        manga: repairPathKey(manga),
        chapter: repairPathKey(mark.name),
        library: repairPathKey(path.dirname(manga)),
        mangaPath: manga,
        name: mark.name,
        backupId: mark.backupId,
        website: mark.website ?? null,
        minimumPages: mark.minimumPages ?? null,
        archives: mark.archives ? JSON.stringify(mark.archives) : null,
        retryAfter: mark.retryAfter ?? null,
        checkImageSize: Number(mark.checkImageSize === true),
        blockedKind: mark.blocked?.kind ?? null,
        blockedReason: mark.blocked?.reason ?? null,
        blockedAt: mark.blocked?.at ?? null,
        chapterUrl: mark.blocked?.chapterUrl ?? null,
        auditArchive: mark.audit?.archive ?? null,
        expectedPages: mark.audit?.expectedPages ?? null,
        localPages: mark.audit?.localPages ?? null,
        missingPages: mark.audit?.missingPages ?? null,
        auditDetails: mark.audit ? JSON.stringify(mark.audit.details) : null,
        timestamp: legacyTimestamp ?? new Date().toISOString(),
      })
    },
    isLibraryImported(library: string) {
      return Boolean(imported.get(repairPathKey(library)))
    },
    finishLibraryImport(library: string) {
      finishImport.run(repairPathKey(library))
    },
    write<T>(operation: () => T): T {
      return db.transaction(operation).immediate()
    },
  }
}

function decodeRepair(row: RepairRow): RepairMark {
  return {
    name: row.chapter_name,
    backupId: row.backup_id,
    website: row.website ?? undefined,
    minimumPages: row.minimum_pages ?? undefined,
    archives: row.archives_json ? JSON.parse(row.archives_json) : undefined,
    retryAfter: row.retry_after ?? undefined,
    checkImageSize: row.check_image_size ? true : undefined,
    blocked: row.blocked_kind ? {
      kind: row.blocked_kind,
      reason: row.blocked_reason!,
      at: row.blocked_at!,
      chapterUrl: row.chapter_url ?? undefined,
    } : undefined,
    audit: row.local_pages !== null ? {
      archive: row.audit_archive ?? undefined,
      expectedPages: row.expected_pages ?? undefined,
      localPages: row.local_pages,
      missingPages: row.missing_pages ?? undefined,
      details: row.audit_details_json ? JSON.parse(row.audit_details_json) : [],
    } : undefined,
  }
}

let store: ReturnType<typeof openStore> | undefined

export function chapterRepairStore() {
  return store ??= openStore()
}
