import { Worker } from 'node:worker_threads'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { basename } from 'node:path'
import { write_log, isTaskAbortError, isTaskPauseError, isTaskSkipError, TaskSkipError } from '#utils/index'
import { ChapterSourceError, ChapterUnavailableError } from '#utils/chapter-repair'
import type { StorageOperation, storageOperations } from './storage-operations.js'

type Failure = { name: string; message: string; stack?: string; code?: string }
type Reply = { id: number; value?: unknown; failure?: Failure } | { log: string }
type Pending = { resolve: (value: unknown) => void; reject: (error: unknown) => void }

let worker: Worker | undefined
let requestId = 0
const pending = new Map<number, Pending>()

function launch() {
  const entry = new URL('./storage-worker.js', import.meta.url)
  const current = import.meta.url.endsWith('.ts')
    ? new Worker(new URL('data:text/javascript,' + encodeURIComponent(
      `await import(${JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('ts-node-maintained/register/esm')).href)}); await import(${JSON.stringify(entry.href)});`
    )), { execArgv: [] })
    : new Worker(entry)

  const fail = (error: Error) => {
    if (worker !== current) return
    worker = undefined
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  current.on('error', fail)
  current.on('exit', (code) => fail(new Error(`存储线程已退出 (${code})`)))
  current.on('message', (reply: Reply) => {
    if ('log' in reply) {
      write_log(reply.log)
      return
    }
    const job = pending.get(reply.id)
    if (!job) return
    pending.delete(reply.id)
    if (reply.failure) {
      const { name, message, stack, code } = reply.failure
      const error = name === 'ChapterSourceError' ? new ChapterSourceError(message) : new Error(message)
      job.reject(Object.assign(error, { name, stack, code }))
    } else {
      job.resolve(reply.value)
    }
    if (!pending.size) current.unref()
  })
  current.unref()
  return current
}

export function storage<K extends StorageOperation>(
  operation: K,
  ...args: Parameters<(typeof storageOperations)[K]>
): Promise<Awaited<ReturnType<(typeof storageOperations)[K]>>> {
  return new Promise((resolve, reject) => {
    const running = worker ??= launch()
    const id = ++requestId
    pending.set(id, { resolve: (value) => resolve(value as Awaited<ReturnType<(typeof storageOperations)[K]>>), reject })
    running.ref()
    try {
      running.postMessage({ id, operation, args })
    } catch (error) {
      pending.delete(id)
      if (!pending.size) running.unref()
      reject(error)
    }
  })
}

export async function stopAfterChapterFailureAsync(
  chapterPath: string, chapterUrl: string, error: unknown, website: string
): Promise<never> {
  if (isTaskAbortError(error) || isTaskPauseError(error) || isTaskSkipError(error)) throw error
  const sourceFailure = error instanceof ChapterSourceError || error instanceof ChapterUnavailableError
  const reason = error instanceof Error ? error.message : String(error)
  const safeReason = await storage('recordChapterFailure', chapterPath, chapterUrl, reason, sourceFailure, website)
  if (safeReason === undefined) throw error
  throw new TaskSkipError(`${basename(chapterPath)} 已记录故障，本次下载结束，跳过打包。 ${safeReason}`)
}

export const chapterStorage = {
  publish(...args: Parameters<(typeof storageOperations)['publishChapter']>) {
    return storage('publishChapter', ...args)
  },
}
