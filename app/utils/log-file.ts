import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ignoreMissingFile } from '#utils/async-file'

const pendingOperations = new Map<string, Promise<void>>()

function queueOperation<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = pendingOperations.get(file) ?? Promise.resolve()
  const result = previous.then(operation)
  const settled = result.then(() => {}, () => {})
  pendingOperations.set(file, settled)
  void settled.then(() => {
    if (pendingOperations.get(file) === settled) pendingOperations.delete(file)
  })
  return result
}

export function appendLogLine(file: string, line: string): void {
  void queueOperation(file, async () => {
    try {
      await fs.appendFile(file, line, 'utf-8')
    } catch (error) {
      ignoreMissingFile(error as NodeJS.ErrnoException)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.appendFile(file, line, 'utf-8')
    }
  }).catch((error) => {
    console.error(`[log] 无法写入日志 ${file}:`, error)
  })
}

export function readLogFile(file: string): Promise<string> {
  return queueOperation(file, async () => (await fs.readFile(file, 'utf-8').catch(ignoreMissingFile)) ?? '')
}

export function clearLogFile(file: string): Promise<void> {
  return queueOperation(file, async () => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, '', 'utf-8')
  })
}

export async function flushLogOperations(): Promise<void> {
  await Promise.all(pendingOperations.values())
}
