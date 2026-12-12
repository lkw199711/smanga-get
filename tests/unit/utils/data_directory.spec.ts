import { test } from '@japa/runner'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { checkDataDirectory } from '../../../start/check_data_directory.js'

test.group('startup data directory', (group) => {
  let root: string
  let originalDataDir: string | undefined

  group.each.setup(() => {
    originalDataDir = process.env.DATA_DIR
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'smanga-startup-'))
    process.env.DATA_DIR = root
  })

  group.each.teardown(() => {
    if (originalDataDir === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = originalDataDir
    fs.rmSync(root, { recursive: true, force: true })
  })

  test('可读写目录通过检查，首次创建 data 且清理探测文件', async ({ assert }) => {
    await checkDataDirectory()
    assert.deepEqual(fs.readdirSync(path.join(root, 'data')), [])
    fs.writeFileSync(path.join(root, 'data', 'existing.txt'), 'existing')
    await checkDataDirectory()
    assert.equal(fs.readFileSync(path.join(root, 'data', 'existing.txt'), 'utf8'), 'existing')
    assert.deepEqual(fs.readdirSync(path.join(root, 'data')), ['existing.txt'])
  }).timeout(15000)

  test('DATA_DIR 不存在时报错，不自动创建另一个数据根目录', async ({ assert }) => {
    process.env.DATA_DIR = path.join(root, 'missing')
    await assert.rejects(() => checkDataDirectory(), /数据目录不可访问.*missing/)
    assert.isFalse(fs.existsSync(process.env.DATA_DIR))
  }).timeout(10000)

  test('DATA_DIR 是文件时报错', async ({ assert }) => {
    const file = path.join(root, 'file')
    fs.writeFileSync(file, '')
    process.env.DATA_DIR = file
    await assert.rejects(() => checkDataDirectory(), /DATA_DIR 不是目录/)
  }).timeout(10000)

  test('data 路径被文件占用时报错', async ({ assert }) => {
    fs.writeFileSync(path.join(root, 'data'), '')
    await assert.rejects(() => checkDataDirectory(), /数据目录不可访问/)
  }).timeout(10000)

  test('检查超时会终止探测进程并报错', async ({ assert }) => {
    await assert.rejects(() => checkDataDirectory(1), /检查超时/)
  })
})
