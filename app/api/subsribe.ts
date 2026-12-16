import fs from 'node:fs'
import path from 'node:path'
import type { subsribeType } from '#type/index.js'
import { subscriptionDatabase } from '#services/subscription-schema'
import { subscriptionKey } from '#utils/source-manga-identity'
import { dataRoot, write_log } from '#utils/index'

const subscribeFile = path.join(dataRoot || '', 'data', 'subscribe.json')
const migration = 'subscriptions'
type SubscribeTarget = Partial<subsribeType> & { website: string }
type Row = { id: number; source_key: string; payload_json: string }

function openStore() {
  const db = subscriptionDatabase()
  return {
    list: db.prepare('SELECT id, source_key, payload_json FROM subscriptions WHERE archived_at IS NULL ORDER BY sort_order, id'),
    add: db.prepare(`INSERT INTO subscriptions (source_key, website, sort_order, payload_json)
      VALUES (?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM subscriptions WHERE archived_at IS NULL), 0), ?)
      ON CONFLICT (source_key) DO UPDATE SET archived_at = NULL, sort_order = excluded.sort_order,
        payload_json = excluded.payload_json WHERE subscriptions.archived_at IS NOT NULL`),
    reorder: db.prepare('UPDATE subscriptions SET sort_order = ? WHERE id = ?'),
    remove: db.prepare('DELETE FROM subscriptions WHERE id = ?'),
    archive: db.prepare('UPDATE subscriptions SET archived_at = ? WHERE id = ?'),
    clear: db.prepare('DELETE FROM subscriptions WHERE archived_at IS NULL'),
    imported: db.prepare('SELECT 1 FROM subscription_data_imports WHERE name = ?'),
    finishImport: db.prepare('INSERT INTO subscription_data_imports (name) VALUES (?)'),
  }
}

let statements: ReturnType<typeof openStore> | undefined

function store() {
  return statements ??= openStore()
}

function decode(row: Row): subsribeType {
  return JSON.parse(row.payload_json) as subsribeType
}

function append(item: subsribeType): boolean {
  return store().add.run(subscriptionKey(item), item.website, JSON.stringify(item)).changes > 0
}

function readLegacySubscriptions(): subsribeType[] | undefined {
  let json: unknown
  let modified = 0
  try {
    modified = fs.statSync(subscribeFile).mtimeMs
    const content = fs.readFileSync(subscribeFile, 'utf8').trim()
    json = content ? JSON.parse(content) : []
    if (!Array.isArray(json)) throw new Error('订阅文件必须是数组')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    if (modified) {
      const backup = `${subscribeFile}.invalid-${Math.trunc(modified)}`
      try {
        fs.copyFileSync(subscribeFile, backup, fs.constants.COPYFILE_EXCL)
        write_log(`[subscribe] 无法导入订阅，已备份到 ${backup}: ${error}`)
      } catch (backupError) {
        if ((backupError as NodeJS.ErrnoException).code !== 'EEXIST') {
          write_log(`[subscribe] 无法读取或备份 ${subscribeFile}: ${error}; ${backupError}`)
        }
      }
    } else {
      write_log(`[subscribe] 无法读取 ${subscribeFile}: ${error}`)
    }
    return
  }

  const imported = json.filter((item): item is subsribeType => (
    item && typeof item.website === 'string' && typeof item.name === 'string' &&
    (typeof item.id === 'number' || typeof item.id === 'string')
  ))
  if (imported.length !== json.length) write_log(`[subscribe] 有 ${json.length - imported.length} 条订阅无法识别，原文件已保留`)
  return imported
}

export function importLegacySubscriptions() {
  if (store().imported.get(migration)) return
  const items = readLegacySubscriptions()
  if (!items) return
  subscriptionDatabase().transaction(() => {
    if (store().imported.get(migration)) return
    for (const item of items) append(item)
    store().finishImport.run(migration)
  }).immediate()
}

export function subscribe_read(): subsribeType[] {
  importLegacySubscriptions()
  return (store().list.all() as Row[]).map(decode)
}

export function subscribe_write(items: subsribeType[]) {
  importLegacySubscriptions()
  subscriptionDatabase().transaction(() => {
    store().clear.run()
    for (const item of items) append(item)
  }).immediate()
}

export function subscribe_add(item: subsribeType) {
  importLegacySubscriptions()
  return append(item)
}

export function subscribe_reorder(ordered: subsribeType[]) {
  importLegacySubscriptions()
  return subscriptionDatabase().transaction(() => {
    const current = new Map((store().list.all() as Row[]).map((row) => [row.source_key, row]))
    const next: Row[] = []
    for (const item of ordered) {
      const key = subscriptionKey(item)
      const row = current.get(key)
      if (!row) continue
      next.push(row)
      current.delete(key)
    }
    next.push(...current.values())
    next.forEach((row, index) => store().reorder.run(index, row.id))
    return next.map(decode)
  }).immediate()
}

function updateSubscription(target: SubscribeTarget, archive: boolean) {
  importLegacySubscriptions()
  return subscriptionDatabase().transaction(() => {
    const rows = store().list.all() as Row[]
    // 旧绅士漫画记录可能只有名称。仅在缺少 URL 且名称唯一时回退。
    const matchesByName = target.website === 'gentleman' && !target.url && target.name
      ? rows.filter((entry) => {
          const subscription = decode(entry)
          return subscription.website === target.website && subscription.name === target.name
        })
      : []
    const row = rows.find((entry) => entry.source_key === subscriptionKey(target)) ??
      (matchesByName.length === 1 ? matchesByName[0] : undefined)
    if (!row) return
    if (archive) store().archive.run(new Date().toISOString(), row.id)
    else store().remove.run(row.id)
    return decode(row)
  }).immediate()
}

export function subscribe_remove(target: SubscribeTarget) {
  return updateSubscription(target, false)
}

export function subscribe_archive(target: SubscribeTarget) {
  return updateSubscription(target, true)
}

export function subscribe_clear() {
  importLegacySubscriptions()
  store().clear.run()
}
