import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { test } from '@japa/runner'
import { mangaTask, MangaTask } from '#api/task'
import { getCatalogManga, importLegacyCatalog, saveCatalogScan } from '#services/source-manga-catalog'
import { subscriptionDatabase } from '#services/subscription-schema'
import { publishToomicsScan } from '#services/toomics-catalog-scan'
import { getTestDataFile } from '#tests/helpers/test_data_dir'

test('Toomics legacy snapshots keep language variants and subsequent scans merge history', ({ assert }) => {
  const id = 90000111
  const directory = getTestDataFile(path.join('snapshots', 'toomics'))
  const merged = getTestDataFile('toomics-all.json')
  const tc = path.join(directory, '2099-01-01-tc-all.json')
  const sc = path.join(directory, '2099-01-01-sc-all.json')
  const original = [merged, tc, sc].map((file) => [file, fs.existsSync(file) ? fs.readFileSync(file) : undefined] as const)
  const db = subscriptionDatabase()
  db.prepare('DELETE FROM subscription_data_imports WHERE name = ?').run('catalog:toomics')
  fs.mkdirSync(directory, { recursive: true })
  try {
    fs.writeFileSync(merged, JSON.stringify([{ id, name: '旧繁体', url: `https://toomics.com/tc/webtoon/detail/toon-${id}`,
      cover: 'https://img.example/old.jpg' }]))
    fs.writeFileSync(tc, JSON.stringify({ mangas: [{ id, name: '繁体', cover: 'https://img.example/tc.jpg' }] }))
    fs.writeFileSync(sc, JSON.stringify({ mangas: [{ id, name: '简体', cover: 'https://img.example/sc.jpg' }] }))
    importLegacyCatalog('toomics')
    assert.equal(getCatalogManga('toomics', id, 'tc')?.name, '繁体')
    assert.equal(getCatalogManga('toomics', id, 'sc')?.name, '简体')

    saveCatalogScan('toomics', [{ id, name: '繁体更新' }], { language: 'tc', observedAt: '2100-01-01T00:00:00.000Z' })
    const updated = getCatalogManga('toomics', id, 'tc')
    assert.equal(updated?.name, '繁体更新')
    assert.equal(updated?.cover, 'https://img.example/tc.jpg')
    assert.sameMembers(updated?.payload.covers as string[], ['https://img.example/tc.jpg', 'https://img.example/old.jpg'])
    assert.equal(getCatalogManga('toomics', id, 'sc')?.name, '简体')
  } finally {
    for (const [file, content] of original) {
      if (content) fs.writeFileSync(file, content)
      else if (fs.existsSync(file)) fs.unlinkSync(file)
    }
    db.prepare("DELETE FROM source_manga_catalog WHERE website = 'toomics' AND external_id = ?").run(id)
  }
})

test('Toomics stores a scan before queuing the download for its language', async ({ assert }) => {
  const id = 90000112
  const add = mock.method(mangaTask, 'add', (task: { langTag?: string }) => {
    assert.equal(task.langTag, 'en')
    assert.equal(getCatalogManga('toomics', id, 'en')?.name, 'English')
  })
  try {
    await publishToomicsScan([{ website: 'toomics', id, name: 'English' }], 'en', new Date().toISOString())
    assert.equal(add.mock.callCount(), 1)
  } finally {
    add.mock.restore()
  }
})

test('subscription automation deduplicates queue entries per source and edition', ({ assert }) => {
  const queue = new MangaTask([])
  mock.method(queue, 'run', async () => {})
  const first = { website: 'toomics', id: 55, langTag: 'tc', name: '繁体' }
  assert.isTrue(queue.enqueueSubscriptionDownload(first))
  assert.isFalse(queue.enqueueSubscriptionDownload({ ...first, id: '55', name: '同一本漫画' }))
  assert.isTrue(queue.enqueueSubscriptionDownload({ ...first, langTag: 'sc' }))
  queue.removeSubscriptionDownload(first)
  assert.deepEqual(queue.get().map(({ langTag }) => langTag), ['sc'])
  const simplified = { ...first, langTag: 'sc' }
  assert.isFalse(queue.enqueueSubscriptionDownload({ ...simplified, fromCatalogScan: true }))
  queue.removeSubscriptionDownload(simplified)
  assert.deepEqual(queue.get().map(({ langTag }) => langTag), ['sc'])
})
