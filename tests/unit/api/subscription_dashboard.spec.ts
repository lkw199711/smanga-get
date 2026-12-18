import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { HttpContextFactory, RequestFactory } from '@adonisjs/core/factories/http'
import { test } from '@japa/runner'
import { subscribe_read, subscribe_write } from '#api/subsribe'
import { mangaTask } from '#api/task'
import SubscribesController from '#controllers/subscribes_controller'
import { chapterRepairStore } from '#services/chapter-repair-store'
import { saveCatalogScan } from '#services/source-manga-catalog'
import { subscriptionDatabase } from '#services/subscription-schema'
import { getTestDataRoot } from '#tests/helpers/test_data_dir'
import { blockChapterRepair, chapterRepairFolder, markChapterForRepair, pendingChapterRepairs, selectedChapterRepairs } from '#utils/chapter-repair'
import { get_config, replace_config } from '#utils/index'
import { zip_directory } from '#utils/zip'

function request(values: Record<string, unknown>) {
  return { request: { input: (key: string) => values[key] } } as any
}

test('subscription dashboard displays the three sources and queues only the selected repair chapters', async ({ assert }) => {
  const config = get_config() ?? {}
  const subscriptions = subscribe_read()
  const root = fs.mkdtempSync(path.join(getTestDataRoot(), 'subscription-dashboard-'))
  const title = 'Dashboard story'
  const id = 9011210
  const tc = path.join(root, 'tc')
  const manga = path.join(tc, title)
  const chapter = (name: string) => path.join(manga, name)
  const cron = mock.method(mangaTask, 'run', async () => {})
  const originalTasks = new Set(mangaTask.get().map((task) => task.taskId))
  const controller = new SubscribesController()
  try {
    fs.mkdirSync(manga, { recursive: true })
    replace_config({ ...config, 'toomics-tc': { downloadPath: tc } })
    subscribe_write([{ website: 'gentleman', id: 0, name: title, url: 'https://example.test/?q=Dashboard',
      cover: 'https://example.test/gentleman.jpg' }])
    saveCatalogScan('toomics', [{ id, name: title, cover: 'https://example.test/tc.jpg' }], { language: 'tc' })
    saveCatalogScan('toomics', [{ id, name: title, cover: 'https://example.test/sc.jpg' }], { language: 'sc' })
    saveCatalogScan('omegascans', [{ id, title, series_slug: 'dashboard-story', thumbnail: 'https://example.test/omega.jpg' }])
    markChapterForRepair(chapter('Ready'), 4, undefined, { website: 'toomics-tc' })
    blockChapterRepair(chapter('Blocked'), 'HTTP 404', undefined, 'source', 'toomics-tc')

    const tcResponse = await controller.dashboard(request({ site: 'toomics', mode: 'issues', keyword: title }))
    const [book] = tcResponse.data?.books ?? []
    assert.include(book, { name: title, issueCount: 2, language: 'tc', remoteCover: 'https://example.test/tc.jpg' })
    for (const site of ['omegascans', 'gentleman']) {
      const response = await controller.dashboard(request({ site, keyword: title }))
      assert.include(response.data?.books[0], { name: title, issueCount: 0 })
      assert.match(response.data?.books[0].remoteCover ?? '', /^https:/)
    }

    const values = { site: 'toomics', key: book.key }
    // The web UI's query serializer leaves commas in the book key unescaped.
    const query = new URLSearchParams(values).toString().replaceAll('%2C', ',')
    const issueRequest = new RequestFactory().merge({ url: `/subscribe/issues?${query}` }).create()
    const issueContext = new HttpContextFactory().merge({ request: issueRequest }).create()
    const issues = await controller.issues(issueContext)
    assert.equal(issues.code, 200)
    assert.sameMembers(issues.data?.map(({ name }) => name) ?? [], ['Ready', 'Blocked'])
    assert.isTrue(issues.data?.find(({ name }) => name === 'Blocked')?.blocked)
    const response = await controller.repair(request({ ...values, chapters: ['Blocked'] }))
    assert.equal(response.code, 200)
    const task = mangaTask.get().find((item) => item.taskId === response.data?.taskId)
    assert.include(task, { repairOnly: true, id, langTag: 'tc' })
    assert.deepEqual([...selectedChapterRepairs(manga, task?.repairSelection)], ['Blocked'])
    assert.deepEqual([...pendingChapterRepairs(manga, 'ready')], ['Ready'])
    assert.equal((await controller.repair(request({ ...values, chapters: ['Blocked'] }))).data?.taskId, task?.taskId)
    assert.equal((await controller.repair(request({ ...values, chapters: ['Ready'] }))).code, 409)
    assert.equal((await controller.repair(request({ ...values, chapters: ['../other'] }))).code, 400)

    markChapterForRepair(chapter('Combined first'), undefined, undefined,
      { website: 'toomics-tc', audit: { archive: 'Merged.zip', localPages: 0, missingPages: 2, details: [] } })
    markChapterForRepair(chapter('Combined last'), undefined, {
      location: 'organized', name: 'Merged.zip', projection: { book: title, sources: [
        { page: '001.jpg', chapter: 'Combined first', file: '001.jpg' },
        { page: '002.jpg', chapter: 'Combined last', file: '002.jpg' },
      ] },
    }, { website: 'toomics-tc' })
    const combined = await controller.issues(issueContext)
    assert.sameMembers(combined.data?.find(({ name }) => name === 'Combined first')?.related ?? [], ['Combined first', 'Combined last'])
    assert.equal((await controller.repair(request({ ...values, chapters: ['Combined first'] }))).code, 400)

    const reference = (name: string) => {
      const issue = combined.data!.find((entry) => entry.name === name)!
      return { name, backupId: issue.backupId }
    }
    const clear = (...chapters: ReturnType<typeof reference>[]) => controller.clearIssues(request({ ...values, chapters }))
    assert.equal((await clear(reference('Blocked'))).code, 409)
    const image = path.join(chapter('Combined first'), '001.jpg')
    fs.mkdirSync(path.dirname(image))
    const originalImage = Buffer.alloc(300, 8)
    fs.writeFileSync(image, originalImage)
    const zip = path.join(manga, 'Merged.zip')
    await zip_directory(path.dirname(image), zip)
    const originalZip = fs.readFileSync(zip)
    const first = reference('Combined first')
    const ready = reference('Ready')
    assert.equal((await clear(first, { ...ready, backupId: first.backupId })).code, 409)
    assert.isDefined(chapterRepairStore().get(manga, first.name))

    const result = await clear(first)
    assert.deepEqual(result, { code: 200, data: { cleared: 1, remaining: 3 } })
    assert.deepEqual(fs.readFileSync(image), originalImage)
    assert.deepEqual(fs.readFileSync(zip), originalZip)
    assert.sameMembers((await controller.issues(issueContext)).data!.map(({ name }) => name),
      ['Ready', 'Blocked', 'Combined last'])
    const updated = await controller.dashboard(request({ site: 'toomics', mode: 'issues', keyword: title }))
    assert.equal(updated.data?.books[0].issueCount, 3)

    const backup = path.join(manga, chapterRepairFolder, `${ready.backupId}.previous`)
    fs.mkdirSync(backup, { recursive: true })
    fs.writeFileSync(path.join(backup, '001.jpg'), originalImage)
    assert.equal((await clear(ready)).code, 409)
    assert.isDefined(chapterRepairStore().get(manga, ready.name))
    assert.deepEqual(fs.readFileSync(path.join(backup, '001.jpg')), originalImage)
  } finally {
    for (const task of [...mangaTask.get()]) {
      if (task.taskId && !originalTasks.has(task.taskId)) mangaTask.remove({ taskId: task.taskId })
    }
    cron.mock.restore()
    for (const { name } of chapterRepairStore().list(manga)) chapterRepairStore().delete(manga, name)
    subscriptionDatabase().prepare('DELETE FROM source_manga_catalog WHERE external_id = ?').run(id)
    subscribe_write(subscriptions)
    replace_config(config)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
