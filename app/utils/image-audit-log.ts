import { promises as fs } from 'node:fs'
import path from 'node:path'
import { dataRoot } from '#utils/index'
import { ignoreMissingFile } from '#utils/async-file'
import { appendLogLine, flushLogOperations, readLogFile } from '#utils/log-file'

const logDirectory = path.join(dataRoot, 'data', 'logs', 'image-audit')
const datePattern = /^\d{4}-\d{2}-\d{2}$/

export function appendImageAuditLog(message: string): void {
  const now = new Date().toISOString()
  appendLogLine(path.join(logDirectory, `${now.slice(0, 10)}.log`), `${now} ${message}\n`)
}

export async function readImageAuditLog(date = new Date().toISOString().slice(0, 10)): Promise<string> {
  if (!datePattern.test(date)) return ''
  return readLogFile(path.join(logDirectory, `${date}.log`))
}

export async function listImageAuditLogDates(): Promise<string[]> {
  await flushLogOperations()
  const files = await fs.readdir(logDirectory, { withFileTypes: true }).catch(ignoreMissingFile)
  return (files ?? [])
    .filter((entry) => entry.isFile() && entry.name.endsWith('.log'))
    .map((entry) => entry.name.slice(0, -4))
    .filter((date) => datePattern.test(date))
    .sort()
    .reverse()
}
