import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataRoot } from '#utils/index'

export const sqliteFilename = process.env.NODE_ENV === 'test'
  ? fileURLToPath(new URL(`../tmp/smanga-get-test-${process.pid}.sqlite3`, import.meta.url))
  : path.resolve(dataRoot || '', 'data', 'smanga-get.sqlite3')
