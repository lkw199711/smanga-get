import fs from 'node:fs'
import path from 'node:path'
import { test } from '@japa/runner'
import { chapterRepairStore } from '#services/chapter-repair-store'
import { auditChapterImages } from '#services/image-audit'
import { organizeGentlemanImages, projectGentlemanRepairPages } from '#services/gentleman-organize'
import { publishChapterWithArchives } from '#services/chapter-archive-repair'
import { MangaTask } from '#api/task'
import { get_config, replace_config } from '#utils/index'
import { readImageAuditLog, listImageAuditLogDates } from '#utils/image-audit-log'
import { zip_directory } from '#utils/zip'
import { hasChapterRepair } from '#utils/chapter-repair'
import { readChapterPageFiles } from '#services/chapter-page-audit'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'

function writePages(directory: string, pages: string[]) {
  fs.mkdirSync(directory, { recursive: true })
  for (const name of pages) fs.writeFileSync(path.join(directory, name), Buffer.alloc(300))
}

function writeMetadata(book: string, chapters: object[]) {
  const metadata = path.join(book, '.smanga')
  fs.mkdirSync(metadata, { recursive: true })
  fs.writeFileSync(path.join(metadata, 'meta.json'), JSON.stringify({ chapters }))
}

test('the Toomics queue task uses configured paths and writes the separate audit log', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'image-audit-queue-'))
  const config = get_config() ?? {}
  try {
    const book = path.join(root, 'Library', 'Book')
    const source = path.join(root, 'ZIP fixture')
    const archive = path.join(book, 'Chapter 1.zip')
    writeMetadata(book, [{ name: 'Chapter 1', imageCount: 2 }])
    writePages(source, ['00000.jpg'])
    await zip_directory(source, archive)
    replace_config({
      ...config,
      'toomics': {},
      'toomics-sc': {},
      'toomics-en': {},
      'toomics-tc': { downloadPath: path.join(root, 'Download'), compressPath: path.dirname(book) },
    })
    const queue = new MangaTask([{ website: 'toomics-image-audit', id: 0, name: '测试缺图检测' }])
    await queue.run()
    assert.isTrue(fs.existsSync(archive))
    assert.isTrue(hasChapterRepair(path.join(root, 'Download', 'Book', 'Chapter 1')))
    const log = await readImageAuditLog()
    const chapterLines = log.split('\n').filter((line) => line.includes(archive))
    assert.lengthOf(chapterLines, 1)
    assert.include(chapterLines[0], `[toomics][mark] ${archive} | 缺图`)
    assert.include(chapterLines[0], '已保留 ZIP 并标记待修复')
    assert.include(log, '[toomics][start] 开始离线缺图检测')
    assert.include(log, '[toomics][end] 已检查')
    assert.isTrue(log.endsWith('\n\n'))
    assert.include(await listImageAuditLogDates(), new Date().toISOString().slice(0, 10))
  } finally {
    replace_config(config)
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('audits mark a damaged directory and rebuild a damaged ZIP from the complete source', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'image-audit-numbered-'))
  const download = path.join(root, 'download')
  const archive = path.join(root, 'archive')
  const rawBook = path.join(download, 'Book')
  const zipBook = path.join(archive, 'Book')
  const incomplete = path.join(rawBook, 'Chapter 1')
  const complete = path.join(rawBook, 'Chapter 2')
  const healthyZip = path.join(zipBook, 'Chapter 1.zip')
  const missingZip = path.join(zipBook, 'Chapter 2.zip')
  const legacyZip = path.join(zipBook, 'Chapter 3.zip')
  const unreadableZip = path.join(zipBook, 'Chapter 4.zip')
  const messages: string[] = []

  try {
    writeMetadata(rawBook, [
      { name: 'Chapter 1', imageCount: 2 },
      { name: 'Chapter 2', imageCount: 2 },
      { name: 'Chapter 3', imageNum: 2 },
      { name: 'Chapter 4', imageCount: 2 },
    ])
    writePages(incomplete, ['00000.jpg'])
    writePages(complete, ['00000.jpg', '00001.jpg'])
    fs.mkdirSync(zipBook, { recursive: true })
    await zip_directory(complete, healthyZip)
    await zip_directory(incomplete, missingZip)
    await zip_directory(incomplete, legacyZip)
    fs.writeFileSync(unreadableZip, 'not a ZIP')

    const result = await auditChapterImages(
      'omegascans',
      [
        [
          { directory: download, role: 'download' },
          { directory: archive, role: 'archive' },
        ],
      ],
      { deleteMissingArchives: true, log: (message) => messages.push(message) }
    )

    assert.deepEqual(result, {
      checked: 5,
      incomplete: 2,
      marked: 1,
      rebuilt: 1,
      deleted: 0,
      warnings: 0,
      withoutCount: 1,
      errors: 1,
    })
    assert.isTrue(fs.existsSync(healthyZip))
    assert.isTrue(fs.existsSync(legacyZip))
    assert.isTrue(fs.existsSync(unreadableZip))
    assert.isTrue(fs.existsSync(path.join(incomplete, '00000.jpg')))
    assert.isTrue(hasChapterRepair(incomplete))
    const mark = chapterRepairStore().get(rawBook, 'Chapter 1')
    assert.equal(mark?.website, 'omegascans')
    assert.deepInclude(mark?.audit ?? {}, { expectedPages: 2, localPages: 1, missingPages: 1 })
    assert.isFalse(hasChapterRepair(complete))
    assert.deepEqual(
      (await readChapterPageFiles(missingZip, true)).map((page) => page.name).sort(),
      ['00000.jpg', '00001.jpg']
    )
    const rebuilt = messages.filter((message) => message.includes(missingZip))
    assert.lengthOf(rebuilt, 1)
    assert.include(rebuilt[0], `[omegascans][warn] ${missingZip} | 缺图`)
    assert.include(rebuilt[0], '已用完整原图重新压缩 ZIP')
    assert.include(messages[0], '[omegascans][start]')
    const lastMessage = messages.at(-1) ?? ''
    assert.include(lastMessage, '[omegascans][end]')
    assert.isTrue(lastMessage.endsWith('\n'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('legacy chapters still check gaps, empty images, small files, and duplicate page numbers', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'image-audit-legacy-'))
  const book = path.join(root, 'Book')
  const fixture = path.join(root, 'fixtures')
  const messages: string[] = []
  try {
    writeMetadata(book, [{ name: 'Contiguous', imageNum: 4 }])
    const gap = path.join(fixture, 'Gap')
    const empty = path.join(fixture, 'Empty')
    const suspicious = path.join(fixture, 'Suspicious')
    const contiguous = path.join(fixture, 'Contiguous')
    writePages(gap, ['00000.jpg', '00002.jpg'])
    writePages(empty, ['00000.jpg', '00001.jpg'])
    fs.writeFileSync(path.join(empty, '00000.jpg'), '')
    writePages(suspicious, ['00000.jpg', '00000.png', '00001.jpg'])
    fs.writeFileSync(path.join(suspicious, '00000.jpg'), Buffer.alloc(120))
    writePages(contiguous, ['00000.jpg', '00001.jpg'])
    writePages(path.join(book, 'Raw gap'), ['00000.jpg', '00002.jpg'])
    writePages(path.join(book, 'Recoverable'), ['00000.jpg', '00001.jpg', '00002.jpg'])
    for (const chapter of [gap, empty, suspicious, contiguous]) {
      await zip_directory(chapter, path.join(book, `${path.basename(chapter)}.zip`))
    }
    const recoverableZip = path.join(book, 'Recoverable.zip')
    await zip_directory(gap, recoverableZip)

    const result = await auditChapterImages(
      'toomics',
      [[{ directory: book, role: 'download', singleManga: true }]],
      { deleteMissingArchives: true, log: (message) => messages.push(message) }
    )

    assert.deepEqual(result, {
      checked: 7,
      incomplete: 4,
      marked: 4,
      rebuilt: 1,
      deleted: 0,
      warnings: 2,
      withoutCount: 7,
      errors: 0,
    })
    assert.isTrue(fs.existsSync(path.join(book, 'Gap.zip')))
    assert.isTrue(fs.existsSync(path.join(book, 'Empty.zip')))
    assert.isTrue(hasChapterRepair(path.join(book, 'Gap')))
    assert.isTrue(hasChapterRepair(path.join(book, 'Empty')))
    assert.isTrue(fs.existsSync(path.join(book, 'Suspicious.zip')))
    assert.isTrue(hasChapterRepair(path.join(book, 'Suspicious')))
    assert.isTrue(fs.existsSync(path.join(book, 'Contiguous.zip')))
    assert.deepEqual(
      (await readChapterPageFiles(recoverableZip, true)).map((file) => file.name).sort(),
      ['00000.jpg', '00001.jpg', '00002.jpg']
    )
    assert.isTrue(fs.existsSync(path.join(book, 'Raw gap', '00000.jpg')))
    assert.isTrue(hasChapterRepair(path.join(book, 'Raw gap')))
    assert.isTrue(messages.some((message) => message.includes('断号 2')))
    const suspiciousZip = path.join(book, 'Suspicious.zip')
    const suspiciousLog = messages.filter((message) => message.includes(suspiciousZip))
    assert.lengthOf(suspiciousLog, 1)
    assert.include(suspiciousLog[0], `[toomics][mark] ${suspiciousZip}`)
    assert.include(suspiciousLog[0], '不足 250 字节')
    assert.include(suspiciousLog[0], '重复页码 1')
    assert.include(suspiciousLog[0], '已保留 ZIP 并标记待修复')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

for (const site of ['toomics', 'gentleman', 'omegascans'] as const) {
  test(`${site} distinguishes empty archives, empty directories, and small images`, async ({
    assert,
  }) => {
    const root = fs.mkdtempSync(path.join(getTestDataRoot(), `image-audit-${site}-empty-`))
    const downloadBook = path.join(root, 'Download', 'Book')
    const archiveBook = path.join(root, 'Archive', 'Book')
    const paidChapter = path.join(downloadBook, 'Paid')
    const emptyArchive = path.join(archiveBook, 'Zero bytes.zip')
    const noPagesArchive = path.join(archiveBook, 'No pages.zip')
    const recoverable = path.join(archiveBook, 'Recoverable.zip')
    const smallArchive = path.join(archiveBook, 'Small.zip')
    const messages: string[] = []

    try {
      fs.mkdirSync(paidChapter, { recursive: true })
      writePages(path.join(downloadBook, 'Recoverable'), ['00000.jpg'])
      fs.writeFileSync(path.join(downloadBook, 'Recoverable', 'cover.jpg'), Buffer.alloc(40))
      fs.mkdirSync(archiveBook, { recursive: true })
      fs.writeFileSync(emptyArchive, '')
      const fixture = path.join(root, 'Small')
      fs.mkdirSync(fixture)
      fs.writeFileSync(path.join(fixture, 'readme.txt'), 'metadata')
      await zip_directory(fixture, noPagesArchive)
      fs.writeFileSync(path.join(fixture, '00000.jpg'), Buffer.alloc(120))
      await zip_directory(fixture, smallArchive)
      await zip_directory(fixture, recoverable)

      const result = await auditChapterImages(
        site,
        [[
          { directory: downloadBook, role: 'download', singleManga: true },
          { directory: archiveBook, role: 'archive', singleManga: true },
        ]],
        { deleteMissingArchives: true, log: (message) => messages.push(message) }
      )

      assert.equal(result.incomplete, 2)
      assert.equal(result.marked, 3)
      assert.equal(result.rebuilt, 1)
      assert.equal(result.errors, 0)
      assert.equal(fs.statSync(emptyArchive).size, 0)
      assert.isTrue(hasChapterRepair(path.join(downloadBook, 'Zero bytes')))
      assert.isTrue(hasChapterRepair(path.join(downloadBook, 'No pages')))
      assert.isFalse(hasChapterRepair(paidChapter))
      assert.include(messages, `[${site}][warn] ${paidChapter} | 未发现图片文件`)
      assert.isTrue(hasChapterRepair(path.join(downloadBook, 'Small')))
      assert.deepEqual(
        (await readChapterPageFiles(recoverable, true)).map(({ name }) => name).sort(),
        ['00000.jpg', 'cover.jpg']
      )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}

test('Gentleman checks legacy ZIP sequences without comparing separate chapter groups', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'image-audit-gentleman-legacy-'))
  const book = path.join(root, 'Book')
  const split = path.join(root, 'split')
  const gap = path.join(root, 'gap')
  const ambiguous = path.join(root, 'ambiguous')
  const messages: string[] = []
  try {
    fs.mkdirSync(book)
    writePages(split, ['010002.jpg', '010003.jpg', '011001.jpg', '011002.jpg'])
    writePages(gap, ['001.jpg', '003.jpg'])
    writePages(ambiguous, ['001.jpg', 'unnumbered.jpg', '003.jpg'])
    for (const [name, source] of [
      ['010', gap],
      ['011', split],
      ['012', ambiguous],
    ]) {
      await zip_directory(source, path.join(book, `${name}.zip`))
    }

    const result = await auditChapterImages(
      'gentleman',
      [[
        { directory: path.join(root, 'download'), role: 'download' },
        { directory: book, role: 'archive', singleManga: true },
      ]],
      { deleteMissingArchives: true, log: (message) => messages.push(message) }
    )

    assert.equal(result.checked, 3)
    assert.equal(result.withoutCount, 3)
    assert.equal(result.incomplete, 1)
    assert.equal(result.deleted, 0)
    assert.isTrue(fs.existsSync(path.join(book, '010.zip')))
    assert.isTrue(messages.some((message) => message.includes('无法确定整理 ZIP 对应的原始下载章节')))
    assert.isTrue(fs.existsSync(path.join(book, '011.zip')))
    assert.isTrue(fs.existsSync(path.join(book, '012.zip')))
    assert.isTrue(
      messages.some((message) => message.includes('010.zip') && message.includes('断号 2'))
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a merged Gentleman chapter checks the ZIPs against the pages routed to each archive chapter', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'image-audit-gentleman-'))
  const download = path.join(root, 'download')
  const archive = path.join(root, 'archive')
  const rawBook = path.join(download, 'Book')
  const sourceName = 'Book 10-11話'
  const missingZip = path.join(archive, 'Book', '010.zip')
  const completeZip = path.join(archive, 'Book', '011.zip')

  try {
    writeMetadata(rawBook, [{ name: sourceName, imageCount: 4 }])
    writePages(path.join(rawBook, sourceName), [
      '010001.jpg',
      '010002.jpg',
      '011001.jpg',
      'cover.jpg',
    ])
    const normalized = path.join(root, 'zip-source')
    writePages(normalized, ['001.jpg'])
    fs.mkdirSync(path.dirname(missingZip), { recursive: true })
    await zip_directory(normalized, missingZip)
    await zip_directory(normalized, completeZip)

    const result = await auditChapterImages(
      'gentleman',
      [
        [
          { directory: download, role: 'download' },
          { directory: archive, role: 'archive' },
        ],
      ],
      { deleteMissingArchives: true, log() {} }
    )

    assert.deepEqual(result, {
      checked: 3,
      incomplete: 1,
      marked: 0,
      rebuilt: 1,
      deleted: 0,
      warnings: 0,
      withoutCount: 0,
      errors: 0,
    })
    assert.deepEqual(
      (await readChapterPageFiles(missingZip, true)).map((file) => file.name).sort(),
      ['001.jpg', '002.jpg']
    )
    assert.isTrue(fs.existsSync(completeZip))

    const organized = path.join(root, 'organized')
    await organizeGentlemanImages(rawBook, organized)
    const archiveMetadata = path.join(path.dirname(missingZip), '.smanga')
    fs.mkdirSync(archiveMetadata)
    const meta = JSON.parse(fs.readFileSync(path.join(organized, 'Book', '.smanga', 'meta.json'), 'utf8'))
    assert.equal(meta.archiveChapters[0].pageSources[0].chapter, sourceName)
    for (const chapter of meta.archiveChapters) delete chapter.pageSources
    fs.writeFileSync(path.join(archiveMetadata, 'meta.json'), JSON.stringify(meta))
    fs.writeFileSync(missingZip, '')
    const downloadForRepair = path.join(root, 'new-download')
    const archiveOnly = await auditChapterImages(
      'gentleman',
      [[
        { directory: downloadForRepair, role: 'download' },
        { directory: archive, role: 'archive' },
      ]],
      {
        deleteMissingArchives: true,
        log() {},
      }
    )
    assert.deepEqual(archiveOnly, {
      checked: 2,
      incomplete: 1,
      marked: 1,
      rebuilt: 0,
      deleted: 0,
      warnings: 0,
      withoutCount: 0,
      errors: 0,
    })
    assert.equal(fs.statSync(missingZip).size, 0)
    const repairedChapter = path.join(downloadForRepair, 'Book', sourceName)
    assert.isTrue(hasChapterRepair(repairedChapter))
    const staged = `${repairedChapter}.downloading`
    fs.cpSync(path.join(rawBook, sourceName), staged, { recursive: true })
    await publishChapterWithArchives(staged, repairedChapter, 4, undefined, {
      archiveRoot: archive,
      project: (item) => projectGentlemanRepairPages(staged, repairedChapter, item),
    })
    assert.deepEqual(
      (await readChapterPageFiles(missingZip, true)).map((file) => file.name).sort(),
      ['001.jpg', '002.jpg']
    )
    assert.isFalse(hasChapterRepair(repairedChapter))
    assert.isTrue(fs.existsSync(completeZip))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a Gentleman ZIP with multiple sources is replaced after the last source is verified', async ({
  assert,
}) => {
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'image-audit-multiple-sources-'))
  const download = path.join(root, 'download')
  const book = path.join(download, 'Book')
  const archive = path.join(root, 'archive')
  const sources = ['Album A', 'Album B']
  const target = path.join(archive, 'Book', '001.zip')
  try {
    writeMetadata(book, sources.map((name) => ({ name, imageCount: 1 })))
    writePages(path.join(book, sources[0]), ['001001.jpg'])
    writePages(path.join(book, sources[1]), ['001002.jpg'])
    await organizeGentlemanImages(book, archive)
    const partial = path.join(root, 'partial')
    writePages(partial, ['001.jpg'])
    await zip_directory(partial, target)
    const oldZip = fs.readFileSync(target)
    fs.renameSync(path.join(archive, 'Book', '001'), path.join(root, 'organized-original'))
    for (const [index, name] of sources.entries()) {
      fs.renameSync(path.join(book, name), path.join(root, `saved-${index}`))
    }

    const scanned = await auditChapterImages('gentleman', [[
      { directory: download, role: 'download' },
      { directory: archive, role: 'organized' },
    ]], { deleteMissingArchives: true, log() {} })
    assert.equal(scanned.marked, 2)
    for (const [index, name] of sources.entries()) {
      const chapter = path.join(book, name)
      const staged = `${chapter}.downloading`
      fs.renameSync(path.join(root, `saved-${index}`), staged)
      await publishChapterWithArchives(staged, chapter, 1, undefined, {
        organizedRoot: archive,
        project: (item) => projectGentlemanRepairPages(staged, chapter, item),
      })
      assert.isFalse(hasChapterRepair(chapter))
      if (index === 0) assert.deepEqual(fs.readFileSync(target), oldZip)
    }
    assert.deepEqual((await readChapterPageFiles(target, true)).map(({ name }) => name).sort(), [
      '001.jpg', '002.jpg',
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
