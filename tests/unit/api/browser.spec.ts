import { test } from '@japa/runner'
import fs from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { UseBrowser, toomicsBrowser } from '#api/browser'
import { getTestDataFile, resetTestDataDir } from '#tests/helpers/test_data_dir'
import { readCookieText, removeCookieFile, writeCookieFile } from '#utils/cookie-file'

test('Cookie writes, reads and removals keep their order on each file', async ({ assert }) => {
  const directory = await fs.promises.mkdtemp(path.join(resetTestDataDir(), 'cookie-order-'))
  const first = path.join(directory, 'first.json')
  const second = path.join(directory, 'second.json')
  try {
    const save = writeCookieFile(first, [{ name: 'page', value: '1' }])
    const firstRead = readCookieText(first)
    const remove = removeCookieFile(first)
    const removedRead = readCookieText(first)
    const resave = writeCookieFile(first, [{ name: 'page', value: '2' }])
    const independent = writeCookieFile(second, [{ name: 'page', value: 'separate' }])
    await Promise.all([save, remove, resave, independent])
    assert.deepEqual(JSON.parse((await firstRead)!), [{ name: 'page', value: '1' }])
    assert.isUndefined(await removedRead)
    assert.deepEqual(JSON.parse((await readCookieText(first))!), [{ name: 'page', value: '2' }])
    assert.deepEqual(JSON.parse((await readCookieText(second))!), [{ name: 'page', value: 'separate' }])
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true })
  }
})

function makePage() {
  const listeners = new Map<string, Function[]>()

  return {
    async setExtraHTTPHeaders() {},
    async evaluateOnNewDocument() {},
    async setRequestInterception() {},
    on(event: string, listener: Function) {
      listeners.set(event, [...(listeners.get(event) || []), listener])
      return this
    },
  }
}

test.group('browser lifecycle', () => {
  test('关闭图片加载时会在请求层中断图片流量', async ({ assert }) => {
    const manager = new UseBrowser({ website: 'unit-test' })
    let aborted = 0
    let continued = 0
    const request = {
      resourceType: () => 'image',
      url: () => 'https://example.test/cover.jpg',
      abort: async () => {
        aborted++
      },
      continue: async () => {
        continued++
      },
    }

    manager.set_image_loading_enabled(false)
    await (manager as any).handleRequest({}, request)

    assert.equal(aborted, 1)
    assert.equal(continued, 0)

    manager.set_image_loading_enabled(true)
    await (manager as any).handleRequest({}, request)

    assert.equal(aborted, 1)
    assert.equal(continued, 1)
  })

  test('只拦截指定页面的图片请求', async ({ assert }) => {
    const manager = new UseBrowser({ website: 'unit-test' })
    const chapterPage = makePage()
    const downloadPage = makePage()
    const actions: string[] = []

    manager.block_images_on_page(chapterPage as any)
    for (const [page, resourceType] of [
      [chapterPage, 'image'],
      [chapterPage, 'document'],
      [chapterPage, 'script'],
      [downloadPage, 'image'],
    ] as const) {
      await (manager as any).handleRequest(page, {
        resourceType: () => resourceType,
        url: () => 'https://example.test/resource',
        abort: async () => actions.push(`abort ${resourceType}`),
        continue: async () => actions.push(`continue ${resourceType}`),
      })
    }

    assert.deepEqual(actions, [
      'abort image',
      'continue document',
      'continue script',
      'continue image',
    ])
  })

  test('close 会在等待 Chromium 退出前清空浏览器引用', async ({ assert }) => {
    const manager = new UseBrowser({ website: 'unit-test' })
    let releaseClose!: () => void
    let closeCalled = false
    const closing = new Promise<void>((resolve) => {
      releaseClose = resolve
    })

    manager.browser = {
      connected: true,
      async close() {
        closeCalled = true
        await closing
      },
    } as any

    const closePromise = manager.close()

    assert.isNull(manager.browser)
    assert.isTrue(closeCalled)

    releaseClose()
    await closePromise
  })

  test('new_page 遇到已断开的 Browser 引用时会重新启动并恢复 cookie', async ({ assert }) => {
    const manager = new UseBrowser({ website: 'unit-test' })
    const page = makePage()
    let initCount = 0
    let cookieCount = 0
    let newPageCount = 0

    manager.browser = {
      connected: false,
      async close() {},
    } as any
    manager.init = async () => {
      initCount++
      manager.browser = {
        connected: true,
        async newPage() {
          newPageCount++
          return page
        },
        async close() {},
      } as any
    }
    manager.get_cookie = async () => {
      cookieCount++
    }

    const result = await manager.new_page()

    assert.equal(result, page)
    assert.equal(initCount, 1)
    assert.equal(cookieCount, 1)
    assert.equal(newPageCount, 1)
  })

  test('Toomics 缓存写盘期间可使用内存图片，落盘完成后才响应缓存请求', async ({ assert }) => {
    resetTestDataDir()
    const directory = await fs.promises.mkdtemp(getTestDataFile('browser-cache-'))
    const cacheDir = mock.method(toomicsBrowser as any, 'getCacheDir', () => directory)
    const writeStarted = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const writeFile = fs.promises.writeFile
    const writeMock = mock.method(
      fs.promises,
      'writeFile',
      async (...args: Parameters<typeof writeFile>) => {
        const [file] = args
        if (typeof file === 'string' && path.dirname(file) === directory) {
          writeStarted.resolve()
          await releaseWrite.promise
        }
        await writeFile(...args)
      }
    )
    const url = 'https://example.test/cover.jpg'
    const buffer = Buffer.from('cover')
    const page = { url: () => 'https://example.test/detail/book' }
    const actions: string[] = []
    const request = {
      resourceType: () => 'image',
      url: () => url,
      continue: async () => { actions.push('network') },
      respond: async ({ body }: { body: Buffer }) => { actions.push(body.toString()) },
    }
    const cacheWrite = (toomicsBrowser as any).handleImageResponse(page, {
      request: () => request,
      ok: () => true,
      status: () => 200,
      headers: () => ({ 'content-type': 'image/jpeg' }),
      buffer: async () => buffer,
      url: () => url,
    })

    try {
      await writeStarted.promise
      assert.deepEqual(toomicsBrowser.buffs[url], buffer)
      await (toomicsBrowser as any).handleRequest(page, request)
      assert.deepEqual(actions, ['network'])

      releaseWrite.resolve()
      await cacheWrite
      await (toomicsBrowser as any).handleRequest(page, request)
      assert.deepEqual(actions, ['network', 'cover'])
    } finally {
      releaseWrite.resolve()
      await cacheWrite
      writeMock.mock.restore()
      cacheDir.mock.restore()
      toomicsBrowser.clear_buffs()
      await fs.promises.rm(directory, { recursive: true, force: true })
    }
  })
})
