import { defineConfig } from '@adonisjs/lucid'
import fs from 'node:fs'
import path from 'node:path'
import { sqliteFilename } from './database_filename.js'

fs.mkdirSync(path.dirname(sqliteFilename), { recursive: true })

const dbConfig = defineConfig({
  connection: 'sqlite',
  connections: {
    sqlite: {
      client: 'better-sqlite3',
      connection: {
        filename: sqliteFilename,
      },
      useNullAsDefault: true,
      migrations: {
        naturalSort: true,
        paths: ['database/migrations'],
      },
    },
  },
})

export default dbConfig
