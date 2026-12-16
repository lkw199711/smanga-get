import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { test } from '@japa/runner'
import { chapterRepairStore } from '#services/chapter-repair-store'
import {
  chapterRepairFolder,
  blockChapterRepair,
  importLegacyChapterRepairs,
  markChapterForRepair,
  pendingChapterRepairs,
  publishChapterDirectory,
} from '#utils/chapter-repair'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'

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
