import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { sqliteFilename } from '#config/database_filename'

const require = createRequire(import.meta.url)
type Statement = { get(...args: unknown[]): unknown; all(...args: unknown[]): unknown[]; run(...args: unknown[]): { changes: number } }
type Sqlite = {
  exec(sql: string): void
  prepare(sql: string): Statement
  transaction<T>(operation: () => T): { immediate(): T }
}

let database: Sqlite | undefined

export function sqliteDatabase(): Sqlite {
  if (!database) {
    fs.mkdirSync(path.dirname(sqliteFilename), { recursive: true })
    const Database = require('better-sqlite3')
    database = new Database(sqliteFilename) as Sqlite
  }
  return database
}
