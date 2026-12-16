import { sqliteDatabase } from '#utils/sqlite'

export const subscriptionSchema = [
  `CREATE TABLE IF NOT EXISTS source_manga_catalog (
    source_key TEXT PRIMARY KEY NOT NULL,
    website TEXT NOT NULL,
    language TEXT NOT NULL,
    external_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    url TEXT,
    slug TEXT,
    cover_url TEXT,
    cover_path TEXT,
    status TEXT,
    total_chapters REAL,
    downloadable_chapters REAL,
    payload_json TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    UNIQUE (website, language, external_id)
  )`,
  `CREATE INDEX IF NOT EXISTS source_manga_catalog_slug ON source_manga_catalog (website, slug)`,
  `CREATE TABLE IF NOT EXISTS subscriptions (
    id INTEGER PRIMARY KEY,
    source_key TEXT NOT NULL UNIQUE,
    website TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    archived_at TEXT,
    payload_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS subscriptions_active_order ON subscriptions (archived_at, sort_order, id)`,
  `CREATE TABLE IF NOT EXISTS subscription_data_imports (name TEXT PRIMARY KEY NOT NULL)`,
]

let initialized = false

export function subscriptionDatabase() {
  const db = sqliteDatabase()
  if (!initialized) {
    for (const statement of subscriptionSchema) db.exec(statement)
    initialized = true
  }
  return db
}
