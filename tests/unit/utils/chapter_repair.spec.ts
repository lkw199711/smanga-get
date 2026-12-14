import fs from 'node:fs'
import path from 'node:path'
import { test } from '@japa/runner'
import {
  chapterRepairFolder,
  blockChapterRepair,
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
    assert.throws(() => publishChapterDirectory(staged, chapter, 1), /少于原记录/)
    assert.throws(() => publishChapterDirectory(staged, chapter, 2), /ENOENT/)
    assert.equal(fs.readFileSync(path.join(chapter, 'old.jpg'), 'utf-8'), 'old')
    assert.deepEqual([...pendingChapterRepairs(manga)], ['Chapter 1'])

    fs.mkdirSync(staged)
    fs.writeFileSync(path.join(staged, '00000.jpg'), 'new first')
    fs.writeFileSync(path.join(staged, '00001.jpg'), 'new last')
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

    const folder = path.join(manga, chapterRepairFolder)
    const [file] = fs.readdirSync(folder)
    const mark = JSON.parse(fs.readFileSync(path.join(folder, file), 'utf-8'))
    assert.deepEqual(mark.archives, [{ location: 'archive', name: 'Chapter 3.zip' }])
    assert.equal(mark.minimumPages, 3)
    assert.equal(mark.blocked.reason, 'HTTP 404 https://cdn.example.test/image.jpg')
    assert.equal(mark.blocked.chapterUrl, 'https://example.test/chapter/3')
    assert.equal(mark.blocked.kind, 'source')

    // 升级前已到期的延期记录也不得重新进入扫描队列。
    delete mark.blocked
    mark.retryAfter = 1
    fs.writeFileSync(path.join(folder, file), JSON.stringify(mark))
    assert.deepEqual([...pendingChapterRepairs(manga, 'ready')], [])
  } finally {
    fs.rmSync(manga, { force: true, recursive: true })
  }
})

test('an interrupted directory swap recovers the old chapter and leaves the repair pending', ({
  assert,
}) => {
  const manga = fs.mkdtempSync(path.join(getTestDataRoot(), 'chapter-recover-'))
  try {
    const chapter = path.join(manga, 'Chapter 2')
    fs.mkdirSync(chapter)
    fs.writeFileSync(path.join(chapter, 'old.jpg'), 'old')
    markChapterForRepair(chapter)
    const markerFolder = path.join(manga, chapterRepairFolder)
    const marker = fs.readdirSync(markerFolder)[0]
    const { backupId } = JSON.parse(fs.readFileSync(path.join(markerFolder, marker), 'utf-8'))
    fs.renameSync(chapter, path.join(markerFolder, `${backupId}.previous`))

    assert.deepEqual([...pendingChapterRepairs(manga)], ['Chapter 2'])
    assert.equal(fs.readFileSync(path.join(chapter, 'old.jpg'), 'utf-8'), 'old')
  } finally {
    fs.rmSync(manga, { force: true, recursive: true })
  }
})
