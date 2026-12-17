import fs from 'node:fs'
import { mock } from 'node:test'
import { test } from '@japa/runner'
import { mangaTask } from '#api/task'
import SubscribesController from '#controllers/subscribes_controller'
import type { subsribeType } from '#type/index.js'
import {
  subscribe_add,
  subscribe_archive,
  subscribe_read,
  subscribe_remove,
  subscribe_reorder,
  subscribe_write,
} from '#api/subsribe'
import { subscriptionDatabase } from '#services/subscription-schema'
import { saveCatalogScan } from '#services/source-manga-catalog'
import { getTestDataFile, resetTestDataDir } from '#tests/helpers/test_data_dir'

function makeSubscribe(params: Partial<subsribeType>): subsribeType {
  return {
    website: params.website ?? 'toomics',
    id: params.id ?? 1,
    name: params.name ?? '漫画',
    url: params.url,
    moveEndSubscribe: params.moveEndSubscribe,
  }
}

test.group('subscribe file api', (group) => {
  const legacyFile = getTestDataFile('subscribe.json')
  let originalFile: Buffer | undefined

  group.each.setup(() => {
    resetTestDataDir()
    originalFile = fs.existsSync(legacyFile) ? fs.readFileSync(legacyFile) : undefined
    if (originalFile) fs.unlinkSync(legacyFile)
    subscriptionDatabase().exec("DELETE FROM subscriptions; DELETE FROM subscription_data_imports WHERE name = 'subscriptions'")
  })

  group.each.teardown(() => {
    if (originalFile) fs.writeFileSync(legacyFile, originalFile)
    else if (fs.existsSync(legacyFile)) fs.unlinkSync(legacyFile)
    subscriptionDatabase().exec('DELETE FROM subscriptions')
  })

  test('订阅文件不存在时返回空数组', ({ assert }) => {
    assert.deepEqual(subscribe_read(), [])
  })

  test('新增订阅时会按 website/id 去重', ({ assert }) => {
    subscribe_add(makeSubscribe({ id: 100, name: 'A' }))
    subscribe_add(makeSubscribe({ id: '100', name: 'A duplicate' }))

    const subscribes = subscribe_read()

    assert.equal(subscribes.length, 1)
    assert.equal(subscribes[0].name, 'A')
  })

  test('gentleman 订阅可按 url 精确删除', ({ assert }) => {
    subscribe_write([
      makeSubscribe({ website: 'gentleman', id: 0, name: 'A', url: 'https://example.test/a' }),
      makeSubscribe({ website: 'gentleman', id: 0, name: 'B', url: 'https://example.test/b' }),
    ])

    subscribe_remove({
      website: 'gentleman',
      id: 0,
      name: 'A',
      url: 'https://example.test/a',
    })

    const subscribes = subscribe_read()

    assert.equal(subscribes.length, 1)
    assert.equal(subscribes[0].name, 'B')
  })

  test('重排订阅时保留未出现在排序参数中的项目', ({ assert }) => {
    const first = makeSubscribe({ id: 1, name: 'A' })
    const second = makeSubscribe({ id: 2, name: 'B' })
    const third = makeSubscribe({ id: 3, name: 'C' })
    subscribe_write([first, second, third])

    const result = subscribe_reorder([third, first])

    assert.deepEqual(
      result.map((item) => item.name),
      ['C', 'A', 'B']
    )
  })

  test('订阅文件 JSON 损坏时返回空数组并备份原文件', ({ assert }) => {
    fs.writeFileSync(legacyFile, '{ broken json', 'utf-8')

    const result = subscribe_read()
    const backup = `${legacyFile}.invalid-${Math.trunc(fs.statSync(legacyFile).mtimeMs)}`

    assert.deepEqual(result, [])
    try {
      assert.equal(fs.readFileSync(backup, 'utf8'), '{ broken json')
    } finally {
      if (fs.existsSync(backup)) fs.unlinkSync(backup)
    }
  })

  test('旧订阅只导入一次，按语言独立归档并保留原 JSON', ({ assert }) => {
    const first = makeSubscribe({ id: 12, name: '繁体', url: 'https://toomics.com/tc/webtoon/detail/toon-12', moveEndSubscribe: false })
    const second = makeSubscribe({ id: 12, name: '简体', url: 'https://toomics.com/sc/webtoon/detail/toon-12', moveEndSubscribe: true })
    const legacy = JSON.stringify([first, second])
    fs.writeFileSync(legacyFile, legacy)

    assert.deepEqual(subscribe_read(), [first, second])
    assert.deepEqual(subscribe_archive({ website: 'toomics', id: 12, langTag: 'sc' }), second)
    assert.deepEqual(subscribe_read(), [first])
    assert.equal(fs.readFileSync(legacyFile, 'utf8'), legacy)
    assert.isTrue(subscribe_add(second))
    assert.deepEqual(subscribe_read(), [first, second])
  })

  test('OmegaScans 订阅通过 SQLite 目录解析漫画链接后入队', async ({ assert }) => {
    const id = 90000914
    const url = 'https://omegascans.org/comics/subscribe-test'
    saveCatalogScan('omegascans', [{ id, title: 'Omega test', series_slug: 'subscribe-test' }])
    const enqueue = mock.method(mangaTask, 'enqueueSubscriptionDownload', () => true)
    try {
      const controller = new SubscribesController()
      const result = await controller.add({ request: { all: () => ({ website: 'omegascans', mangaUrl: url }) } } as any)
      assert.equal(result.code, 200)
      assert.deepInclude(subscribe_read()[0], { id, url, name: 'Omega test', series_slug: 'subscribe-test' })
      assert.equal(enqueue.mock.callCount(), 1)
    } finally {
      enqueue.mock.restore()
      subscriptionDatabase().prepare("DELETE FROM source_manga_catalog WHERE website = 'omegascans' AND external_id = ?").run(id)
    }
  })
})
