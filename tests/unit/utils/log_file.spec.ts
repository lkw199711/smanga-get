import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { test } from '@japa/runner'
import { getTestDataFile, resetTestDataDir } from '#tests/helpers/test_data_dir'
import { appendLogLine, clearLogFile, flushLogOperations, readLogFile } from '#utils/log-file'

test('日志按调用顺序追加，读取和清空等待先前操作，其他日志可独立写入', async ({ assert }) => {
  resetTestDataDir()
  const directory = await fs.promises.mkdtemp(getTestDataFile('ordered-log-'))
  const file = path.join(directory, 'today.log')
  const other = path.join(directory, 'audit', 'today.log')
  const firstStarted = Promise.withResolvers<void>()
  const releaseFirst = Promise.withResolvers<void>()
  const appendFile = fs.promises.appendFile
  const appendMock = mock.method(
    fs.promises,
    'appendFile',
    async (...args: Parameters<typeof appendFile>) => {
      const [target, line] = args
      if (target === file && line === 'first\n') {
        firstStarted.resolve()
        await releaseFirst.promise
      }
      await appendFile(...args)
    }
  )

  try {
    appendLogLine(file, 'first\n')
    await firstStarted.promise
    appendLogLine(file, 'second\n')
    const beforeClear = readLogFile(file)
    const cleared = clearLogFile(file)
    appendLogLine(file, 'after clear\n')

    appendLogLine(other, 'independent\n')
    assert.equal(await readLogFile(other), 'independent\n')

    releaseFirst.resolve()
    assert.equal(await beforeClear, 'first\nsecond\n')
    await cleared
    await flushLogOperations()
    assert.equal(await readLogFile(file), 'after clear\n')
  } finally {
    releaseFirst.resolve()
    await flushLogOperations()
    appendMock.mock.restore()
    await fs.promises.rm(directory, { recursive: true, force: true })
  }
})
