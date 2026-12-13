import fs from 'node:fs'
import path from 'node:path'
import { dataRoot } from '#utils/index'

const logDirectory = path.join(dataRoot, 'data', 'logs', 'image-audit')
const datePattern = /^\d{4}-\d{2}-\d{2}$/

export function appendImageAuditLog(message: string): void {
  const now = new Date().toISOString()
  fs.mkdirSync(logDirectory, { recursive: true })
  fs.appendFileSync(
    path.join(logDirectory, `${now.slice(0, 10)}.log`),
    `${now} ${message}\n`,
    'utf-8'
  )
}

export function readImageAuditLog(date = new Date().toISOString().slice(0, 10)): string {
  if (!datePattern.test(date)) return ''
  const file = path.join(logDirectory, `${date}.log`)
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : ''
}

export function listImageAuditLogDates(): string[] {
  if (!fs.existsSync(logDirectory)) return []
  return fs
    .readdirSync(logDirectory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.log'))
    .map((entry) => entry.name.slice(0, -4))
    .filter((date) => datePattern.test(date))
    .sort()
    .reverse()
}
