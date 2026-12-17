import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ignoreMissingFile, queueFileOperation, writeFileAtomically } from '#utils/async-file'

export function readCookieText(file: string) {
  const target = path.resolve(file)
  return queueFileOperation(target, () => fs.readFile(target, 'utf8').catch(ignoreMissingFile))
}

export function writeCookieFile(file: string, cookies: unknown[]) {
  const target = path.resolve(file)
  const content = JSON.stringify(cookies, null, 2)
  return queueFileOperation(target, async () => {
    await fs.mkdir(path.dirname(target), { recursive: true })
    await writeFileAtomically(target, content)
  })
}

export function removeCookieFile(file: string) {
  const target = path.resolve(file)
  return queueFileOperation(target, () => fs.rm(target, { force: true }))
}
