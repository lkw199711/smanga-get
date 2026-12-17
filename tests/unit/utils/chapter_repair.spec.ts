import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { test } from '@japa/runner'
import { chapterRepairStore } from '#services/chapter-repair-store'
import { chapterStorage, storage } from '#services/storage-client'
import {
  chapterRepairFolder,
  blockChapterRepair,
  importLegacyChapterRepairs,
  markChapterForRepair,
  pendingChapterRepairs,
  publishChapterDirectory,
} from '#utils/chapter-repair'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'
import { readChapterPageFiles } from '#services/chapter-page-audit'

test('failed repair restores the old chapter and a successful publication clears its mark', ({
  assert,
}) => {
  const manga = fs.mkdtempSync(path.join(getTestDataRoot(), 'chapter-publish-'))
  const chapter = path.join(manga, 'Chapter 1')
  const staged = `${chapter}.downloading`
  try {
    fs.mkdirSync(chapter)
    fs.writeFileSync(path.join(chapter, 'old.jpg'), 'old')
    markChapterForRepair(chapter, 2)
    assert.isFalse(fs.existsSync(path.join(manga, chapterRepairFolder)))
    assert.throws(() => publishChapterDirectory(staged, chapter, 1), /少于原记录/)
    assert.throws(() => publishChapterDirectory(staged, chapter, 2), /ENOENT/)
    assert.equal(fs.readFileSync(path.join(chapter, 'old.jpg'), 'utf-8'), 'old')
    assert.deepEqual([...pendingChapterRepairs(manga)], ['Chapter 1'])

    fs.mkdirSync(staged)
    fs.writeFileSync(path.join(staged, '00000.jpg'), 'new first')
    fs.writeFileSync(path.join(staged, '00001.jpg'), 'new last')
    assert.throws(() => publishChapterDirectory(staged, chapter, 2, undefined, () => {
      throw new Error('ZIP is locked')
    }), /ZIP is locked/)
    assert.equal(fs.readFileSync(path.join(chapter, 'old.jpg'), 'utf-8'), 'old')
    assert.deepEqual([...pendingChapterRepairs(manga)], ['Chapter 1'])
    publishChapterDirectory(staged, chapter, 2)
    assert.deepEqual(fs.readdirSync(chapter).sort(), ['00000.jpg', '00001.jpg'])
    assert.deepEqual(fs.readdirSync(path.join(manga, chapterRepairFolder)), [])
  } finally {
    fs.rmSync(manga, { force: true, recursive: true })
  }
})

test('storage worker preserves the old chapter, ZIP and repair mark after failed publication', async ({ assert }) => {
  const manga = await fs.promises.mkdtemp(path.join(getTestDataRoot(), 'chapter-worker-'))
  const chapter = { name: 'Chapter 1' }
  const target = path.join(manga, chapter.name)
  const staged = `${target}.downloading`
  const archive = `${target}.zip`
  const metaFile = path.join(manga, '.smanga', 'meta.json')
  const metadata = { metaFile, chapter, key: 'name' as const }
  try {
    await fs.promises.mkdir(target)
    await fs.promises.mkdir(staged)
    await fs.promises.writeFile(path.join(target, 'old.jpg'), 'old chapter')
    await fs.promises.writeFile(path.join(staged, '00000.jpg'), 'new page')
    await fs.promises.writeFile(archive, 'old zip')
    await storage('markChapterForRepair', target, 1, { location: 'download', name: path.basename(archive) })

    await assert.rejects(() => chapterStorage.publish(staged, target, 1, metadata, {}), /ENOENT/)
    assert.equal(await fs.promises.readFile(path.join(target, 'old.jpg'), 'utf8'), 'old chapter')
    assert.equal(await fs.promises.readFile(archive, 'utf8'), 'old zip')
    assert.isTrue(await storage('hasChapterRepair', target))

    await chapterStorage.publish(staged, target, 1, {
      ...metadata, initialMetadata: { title: 'Book', website: 'omegascans' },
    }, {})
    assert.equal(await fs.promises.readFile(path.join(target, '00000.jpg'), 'utf8'), 'new page')
    assert.deepEqual((await readChapterPageFiles(archive, true)).map(({ name }) => name), ['00000.jpg'])
    assert.isFalse(await storage('hasChapterRepair', target))
  } finally {
    await fs.promises.rm(manga, { recursive: true, force: true })
  }
})

test('a blocked repair retains its source reason after another audit', ({ assert }) => {
  const manga = fs.mkdtempSync(path.join(getTestDataRoot(), 'chapter-blocked-'))
  const chapter = path.join(manga, 'Chapter 3')
  try {
    markChapterForRepair(chapter, 2, { location: 'archive', name: 'Chapter 3.zip' })
    blockChapterRepair(chapter, 'HTTP 404 https://cdn.example.test/image.jpg?token=secret', 'https://example.test/chapter/3?session=secret')
    markChapterForRepair(chapter, 3)
    assert.deepEqual([...pendingChapterRepairs(manga)], ['Chapter 3'])
    assert.deepEqual([...pendingChapterRepairs(manga, 'ready')], [])
    assert.deepEqual([...pendingChapterRepairs(manga, 'blocked')], ['Chapter 3'])

    const mark = chapterRepairStore().get(manga, 'Chapter 3')!
    assert.deepEqual(mark.archives, [{ location: 'archive', name: 'Chapter 3.zip' }])
    assert.equal(mark.minimumPages, 3)
    assert.equal(mark.blocked?.reason, 'HTTP 404 https://cdn.example.test/image.jpg')
    assert.equal(mark.blocked?.chapterUrl, 'https://example.test/chapter/3')
    assert.equal(mark.blocked?.kind, 'source')
  } finally {
    fs.rmSync(manga, { force: true, recursive: true })
  }
})

test('legacy marks move to SQLite without moving repair caches, and still recover an interrupted swap', async ({
  assert,
}) => {
  const library = fs.mkdtempSync(path.join(getTestDataRoot(), 'chapter-recover-'))
  const manga = path.join(library, 'Manga')
  try {
    const name = 'Chapter 2'
    const chapter = path.join(manga, name)
    const backupId = randomUUID()
    const markerFolder = path.join(manga, chapterRepairFolder)
    const backup = path.join(markerFolder, `${backupId}.previous`)
    fs.mkdirSync(backup, { recursive: true })
    fs.writeFileSync(path.join(backup, 'old.jpg'), 'old')
    fs.writeFileSync(path.join(markerFolder, 'cache.tmp'), 'cache')
    const hash = createHash('sha256').update(process.platform === 'win32' ? name.toLowerCase() : name).digest('hex')
    const marker = path.join(markerFolder, `${hash}.json`)
    fs.writeFileSync(marker, JSON.stringify({ name, backupId, minimumPages: 3, retryAfter: 1 }))

    await importLegacyChapterRepairs(library, 'omegascans')
    await importLegacyChapterRepairs(library, 'omegascans')
    assert.isFalse(fs.existsSync(marker))
    assert.isTrue(fs.existsSync(backup))
    assert.deepEqual(chapterRepairStore().listManga(library), [manga])
    assert.include(chapterRepairStore().get(manga, name)!, { backupId, minimumPages: 3, website: 'omegascans' })
    assert.deepEqual([...pendingChapterRepairs(manga, 'ready')], [])
    assert.deepEqual([...pendingChapterRepairs(manga, 'blocked')], [name])
    assert.equal(fs.readFileSync(path.join(chapter, 'old.jpg'), 'utf-8'), 'old')
    assert.equal(fs.readFileSync(path.join(markerFolder, 'cache.tmp'), 'utf-8'), 'cache')
  } finally {
    fs.rmSync(library, { force: true, recursive: true })
  }
})
