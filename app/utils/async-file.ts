import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'

export async function pathExists(file: string) {
  return fs.access(file).then(() => true, () => false)
}

export function ignoreMissingFile(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}

const pendingOperations = new Map<string, Promise<unknown>>()

export function queueFileOperation<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? file.toLowerCase() : file
  const result = (pendingOperations.get(key) ?? Promise.resolve()).catch(() => {}).then(operation)
  pendingOperations.set(key, result)
  const release = () => {
    if (pendingOperations.get(key) === result) pendingOperations.delete(key)
  }
  void result.then(release, release)
  return result
}

export async function writeFileAtomically(file: string, contents: string | Buffer) {
  const temporary = `${file}.${randomUUID()}.part`
  try {
    await fs.writeFile(temporary, contents)
    await fs.rename(temporary, file)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}
