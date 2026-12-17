import { parentPort } from 'node:worker_threads'
import { useLogTransport } from '#utils/index'
import { storageOperations, type StorageOperation } from './storage-operations.js'

if (!parentPort) throw new Error('Storage worker requires a parent port')
const port = parentPort
useLogTransport((message) => port.postMessage({ log: message }))

port.on('message', async ({ id, operation, args }: { id: number; operation: StorageOperation; args: unknown[] }) => {
  try {
    const handler = storageOperations[operation] as (...parameters: unknown[]) => unknown
    port.postMessage({ id, value: await handler(...args) })
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    port.postMessage({
      id, failure: { name: failure.constructor.name, message: failure.message, stack: failure.stack,
        code: (failure as NodeJS.ErrnoException).code },
    })
  }
})
